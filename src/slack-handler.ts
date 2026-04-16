import { App } from '@slack/bolt';
import { Agent, matchPrefix } from './agent';
import { ConcurrencyGuard } from './concurrency-guard';
import { RateLimiter } from './rate-limiter';
import { UsageTracker } from './usage-tracker';
import { Messages, Preset } from './types';

const DEFAULT_MESSAGES: Messages = {
  loading: '🤔 Working on it…',
  rateLimit: '⏳ Too many requests right now. Please try again in a moment.',
  busy: '⏳ Still writing your previous answer. It will be processed right after.',
  queued: '⏳ {position} request(s) ahead of you. Will respond once a slot opens.',
  budgetExhausted: '⚠️ 5-hour usage budget nearly exhausted ({used}/{budget}). Please try again later.',
  noResponse: '_(no response)_',
  error: '❌ Error: {message}',
};

const SINGLE_AGENT_TIMEOUT_MS = 5 * 60 * 1000;
const REVIEW_TIMEOUT_MS = 10 * 60 * 1000;
const TICK_MS = 20_000;

interface MessageEvent {
  user: string;
  channel: string;
  thread_ts?: string;
  ts: string;
  text?: string;
}

interface ThreadMessage {
  role: 'user' | 'assistant';
  text: string;
}

export class SlackHandler {
  private activeAborts = new Map<string, AbortController>();
  private activeRuns = new Map<string, Promise<void>>();
  private botUserId?: string;
  private msg: Messages;
  private primary: Agent;
  private nonPrimary: Agent[];
  private reviewAgent: Agent | undefined;
  private reviewTriggers: string[];

  constructor(
    private app: App,
    private agents: Agent[],
    preset: Preset,
    private guard: ConcurrencyGuard,
    private rate: RateLimiter,
    private usage: UsageTracker,
  ) {
    this.msg = { ...DEFAULT_MESSAGES, ...(preset.messages || {}) };
    const byId = new Map(agents.map((a) => [a.id, a]));
    const primary = byId.get(preset.primaryAgent);
    if (!primary) {
      throw new Error(`primaryAgent "${preset.primaryAgent}" not found among declared agents`);
    }
    this.primary = primary;
    this.nonPrimary = agents.filter((a) => a.id !== preset.primaryAgent);
    this.reviewTriggers = preset.reviewTriggers || [];
    const reviewId = preset.reviewWith || this.nonPrimary[0]?.id;
    this.reviewAgent = reviewId ? byId.get(reviewId) : undefined;
  }

  private sessionKey(e: MessageEvent) {
    return `${e.user}-${e.channel}-${e.thread_ts || e.ts}`;
  }

  private async fetchThreadHistory(channel: string, threadTs: string): Promise<ThreadMessage[]> {
    try {
      const result = await this.app.client.conversations.replies({
        channel,
        ts: threadTs,
        limit: 50,
      });
      const messages: ThreadMessage[] = [];
      for (const m of result.messages || []) {
        if (!m.text || (m as any).subtype) continue;
        const isBot = (m as any).bot_id || m.user === this.botUserId;
        const text = (m.text || '').replace(/<@[^>]+>/g, '').trim();
        if (!text) continue;
        messages.push({ role: isBot ? 'assistant' : 'user', text });
      }
      return messages;
    } catch {
      return [];
    }
  }

  private buildPromptWithHistory(history: ThreadMessage[], currentText: string): string {
    if (history.length <= 1) return currentText;
    const loadingText = this.msg.loading.replace(/^[^\s]+\s*/, '');
    const prior = history.slice(0, -1).filter((m) => !m.text.includes(loadingText));
    if (prior.length === 0) return currentText;
    const formatted = prior.map((m) => `[${m.role}]: ${m.text}`).join('\n');
    return `Here is the conversation so far in this thread:\n\n${formatted}\n\n[user]: ${currentText}\n\nPlease respond to the latest message with full thread context.`;
  }

  private createProgress(loadingTs: string | undefined, channel: string) {
    let currentLabel = '';
    let phaseStart = Date.now();
    let tickInterval: NodeJS.Timeout | null = null;

    const writeProgress = async (text: string) => {
      if (!loadingTs) return;
      try {
        await this.app.client.chat.update({ channel, ts: loadingTs, text });
      } catch {}
    };
    const clearTick = () => {
      if (tickInterval) {
        clearInterval(tickInterval);
        tickInterval = null;
      }
    };
    const setPhase = (label: string) => {
      clearTick();
      currentLabel = label;
      phaseStart = Date.now();
      writeProgress(label);
      tickInterval = setInterval(() => {
        const elapsed = Math.floor((Date.now() - phaseStart) / 1000);
        writeProgress(`${currentLabel} (${elapsed}s)`);
      }, TICK_MS);
    };
    return { setPhase, clearTick };
  }

  /** Convert Markdown to Slack blocks (section for text, native table for tables) and post. */
  private async postMarkdown(say: any, body: string, threadTs: string) {
    const segments = this.toSlackSegments(body);
    const blocks: any[] = [];
    const MAX = 3000;

    for (const seg of segments) {
      if (seg.type === 'text') {
        const mrkdwn = this.inlineToMrkdwn(seg.content);
        if (!mrkdwn.trim()) continue;
        for (let i = 0; i < mrkdwn.length; i += MAX) {
          blocks.push({ type: 'section', text: { type: 'mrkdwn', text: mrkdwn.slice(i, i + MAX) } });
        }
      } else {
        // Native Slack table block
        const rows: any[][] = [];
        // Header row (bold)
        rows.push(seg.headers.map((h) => ({
          type: 'rich_text',
          elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: h, style: { bold: true } }] }],
        })));
        // Data rows
        for (const row of seg.rows) {
          rows.push(row.map((cell) => ({
            type: 'rich_text',
            elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: cell }] }],
          })));
        }
        blocks.push({ type: 'table', rows });
      }
    }

    const fallback = body.replace(/[*_`~>|\-#\[\]()]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
    await say({
      text: fallback || body.slice(0, 200),
      blocks,
      thread_ts: threadTs,
    });
  }

  /** Split markdown into text segments and table segments. */
  private toSlackSegments(md: string): Array<{ type: 'text'; content: string } | { type: 'table'; headers: string[]; rows: string[][] }> {
    const lines = md.split('\n');
    const segments: Array<{ type: 'text'; content: string } | { type: 'table'; headers: string[]; rows: string[][] }> = [];
    let textBuf: string[] = [];
    let inCodeBlock = false;
    let i = 0;

    const flushText = () => {
      if (textBuf.length > 0) {
        segments.push({ type: 'text', content: textBuf.join('\n') });
        textBuf = [];
      }
    };

    const isTableRow = (line: string) => {
      const t = line.trim();
      return t.startsWith('|') && t.endsWith('|');
    };

    while (i < lines.length) {
      // Track fenced code blocks — never parse their contents as tables
      if (lines[i].trim().startsWith('```')) {
        inCodeBlock = !inCodeBlock;
        textBuf.push(lines[i]);
        i++;
        continue;
      }

      if (!inCodeBlock && isTableRow(lines[i])) {
        flushText();
        const tableLines: string[] = [];
        while (i < lines.length && isTableRow(lines[i])) {
          // Skip separator rows (|---|---|)
          if (!/^\|[\s\-:|]+\|$/.test(lines[i].trim())) {
            tableLines.push(lines[i]);
          }
          i++;
        }
        if (tableLines.length > 0) {
          const parsed = tableLines.map((l) =>
            l.split('|').slice(1, -1).map((c) => c.replace(/`/g, '').trim() || ' '),
          );
          // Normalize column count across all rows
          const colCount = Math.max(...parsed.map((r) => r.length));
          for (const row of parsed) {
            while (row.length < colCount) row.push(' ');
          }
          segments.push({ type: 'table', headers: parsed[0], rows: parsed.slice(1) });
        }
      } else {
        textBuf.push(lines[i]);
        i++;
      }
    }
    flushText();
    return segments;
  }

  /** Convert inline Markdown formatting to Slack mrkdwn. */
  private inlineToMrkdwn(text: string): string {
    return text
      .replace(/\*\*(.+?)\*\*/g, '*$1*')
      .replace(/__(.+?)__/g, '*$1*')
      .replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
      .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '<$2|$1>')
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<$2|$1>')
      .replace(/^---+$/gm, '───────────────');
  }

  private async deleteLoading(channel: string, loadingTs?: string) {
    if (!loadingTs) return;
    try { await this.app.client.chat.delete({ channel, ts: loadingTs }); } catch {}
  }

  private async reactDone(channel: string, ts: string) {
    this.app.client.reactions.remove({ channel, timestamp: ts, name: 'hourglass_flowing_sand' }).catch(() => {});
    this.app.client.reactions.add({ channel, timestamp: ts, name: 'white_check_mark' }).catch(() => {});
  }

  private async reactFail(channel: string, ts: string) {
    this.app.client.reactions.remove({ channel, timestamp: ts, name: 'hourglass_flowing_sand' }).catch(() => {});
    this.app.client.reactions.add({ channel, timestamp: ts, name: 'x' }).catch(() => {});
  }

  async handle(event: MessageEvent, say: any) {
    const { text } = event;
    if (!text) return;
    const threadTs = event.thread_ts || event.ts;

    // Cancel any in-flight request for this thread and wait for cleanup
    // so the user semaphore is released before the new request enters tryRun.
    const sk = this.sessionKey(event);
    const prevAbort = this.activeAborts.get(sk);
    if (prevAbort) {
      prevAbort.abort();
      const prevRun = this.activeRuns.get(sk);
      if (prevRun) await prevRun.catch(() => {});
    }

    if (!this.rate.canSend()) {
      await say({ text: this.msg.rateLimit, thread_ts: threadTs });
      return;
    }
    if (!this.usage.canSpend()) {
      const s = this.usage.status();
      await say({
        text: this.msg.budgetExhausted
          .replace('{used}', String(s.used))
          .replace('{budget}', String(s.budget)),
        thread_ts: threadTs,
      });
      return;
    }

    const reviewQuestion = matchPrefix(text, this.reviewTriggers);
    let runPromise: Promise<void>;
    if (reviewQuestion && this.reviewAgent) {
      runPromise = this.runReview(event, say, reviewQuestion);
    } else {
      let matched = false;
      for (const agent of this.nonPrimary) {
        const stripped = matchPrefix(text, agent.triggers);
        if (stripped) {
          runPromise = this.runAgent(agent, event, say, stripped, {
            useHistory: false,
            wrap: `🤖 *${agent.displayName}*`,
          });
          matched = true;
          break;
        }
      }
      if (!matched) {
        runPromise = this.runAgent(this.primary, event, say, text, { useHistory: true });
      }
    }
    this.activeRuns.set(sk, runPromise!);
    runPromise!.finally(() => {
      if (this.activeRuns.get(sk) === runPromise) this.activeRuns.delete(sk);
    });
    return runPromise!;
  }

  private async runAgent(
    agent: Agent,
    event: MessageEvent,
    say: any,
    question: string,
    opts: { useHistory?: boolean; wrap?: string } = {},
  ) {
    const { user, channel, thread_ts, ts } = event;
    const threadTs = thread_ts || ts;
    const sk = this.sessionKey(event);

    const abort = new AbortController();
    this.activeAborts.set(sk, abort);

    let timedOut = false;
    const overallTimeout = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, SINGLE_AGENT_TIMEOUT_MS);

    const initialLabel = this.msg.loading;
    const loadingResp: any = await say({ text: initialLabel, thread_ts: threadTs });
    const loadingTs: string | undefined = loadingResp?.ts || loadingResp?.message?.ts;
    this.app.client.reactions.add({ channel, timestamp: ts, name: 'hourglass_flowing_sand' }).catch(() => {});

    const { setPhase, clearTick } = this.createProgress(loadingTs, channel);
    setPhase(initialLabel);

    try {
      const outcome = await this.guard.tryRun(user, async () => {
        this.rate.record();
        this.usage.spend();

        let prompt = question;
        if (opts.useHistory && thread_ts) {
          const history = await this.fetchThreadHistory(channel, threadTs);
          prompt = this.buildPromptWithHistory(history, question);
        }

        let answer = await agent.ask(
          prompt,
          { userId: user, channelId: channel, threadTs },
          abort,
          setPhase,
        );
        clearTick();
        if (abort.signal.aborted) return;

        answer = answer.trim() || this.msg.noResponse;
        const body = opts.wrap ? `${opts.wrap}\n\n${answer}` : answer;

        await this.deleteLoading(channel, loadingTs);
        await this.postMarkdown(say, body, threadTs);
        await this.reactDone(channel, ts);
      }, (position) => {
        // Notify user of queue position before blocking
        const queueMsg = this.msg.queued.replace('{position}', String(position));
        this.app.client.chat.update({ channel, ts: loadingTs!, text: queueMsg }).catch(() => {});
      }, abort.signal);
      if (outcome.rejected) {
        clearTick();
        await this.deleteLoading(channel, loadingTs);
        if (outcome.rejected !== 'cancelled') {
          await say({ text: this.msg.busy, thread_ts: threadTs });
          await this.reactFail(channel, ts);
        }
      }
    } catch (err: any) {
      clearTick();
      await this.reactFail(channel, ts);
      await this.deleteLoading(channel, loadingTs);
      if (timedOut) {
        await say({
          text: this.msg.error.replace('{message}', `Timed out after ${SINGLE_AGENT_TIMEOUT_MS / 60000} minutes`),
          thread_ts: threadTs,
        });
      } else if (err.name !== 'AbortError') {
        await say({ text: this.msg.error.replace('{message}', err.message), thread_ts: threadTs });
      }
    } finally {
      clearTimeout(overallTimeout);
      clearTick();
      if (this.activeAborts.get(sk) === abort) this.activeAborts.delete(sk);
    }
  }

  private async runReview(event: MessageEvent, say: any, question: string) {
    const reviewer = this.reviewAgent;
    if (!reviewer) return;

    const { user, channel, thread_ts, ts } = event;
    const threadTs = thread_ts || ts;
    const sk = this.sessionKey(event);

    const abort = new AbortController();
    this.activeAborts.set(sk, abort);

    let timedOut = false;
    const overallTimeout = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, REVIEW_TIMEOUT_MS);

    const initialLabel = `🧠 ${this.primary.displayName} preparing…`;
    const loadingResp: any = await say({ text: initialLabel, thread_ts: threadTs });
    const loadingTs: string | undefined = loadingResp?.ts || loadingResp?.message?.ts;
    this.app.client.reactions.add({ channel, timestamp: ts, name: 'hourglass_flowing_sand' }).catch(() => {});

    const { setPhase, clearTick } = this.createProgress(loadingTs, channel);
    setPhase(initialLabel);

    try {
      const outcome = await this.guard.tryRun(user, async () => {
        this.rate.record();
        this.usage.spend();

        const history = thread_ts ? await this.fetchThreadHistory(channel, threadTs) : [];
        const prompt = this.buildPromptWithHistory(history, question);

        let primaryAnswer = await this.primary.ask(
          prompt,
          { userId: user, channelId: channel, threadTs },
          abort,
          setPhase,
        );
        clearTick();
        if (abort.signal.aborted) return;
        primaryAnswer = primaryAnswer.trim() || this.msg.noResponse;

        await this.postMarkdown(
          say,
          `🧠 *${this.primary.displayName}*\n\n${primaryAnswer}`,
          threadTs,
        );

        setPhase(`🔍 ${reviewer.displayName} reviewing…`);

        const critique = [
          `The following is another AI agent (${this.primary.displayName})'s answer to a user question.`,
          'Please critically review this answer.',
          '',
          'Review criteria:',
          '- Are the facts and evidence correct? Any misinformation?',
          '- Are there missing perspectives or points that must be mentioned?',
          '- Would you approach or supplement anything differently?',
          '- If the answer is largely valid, say so and provide brief reinforcement.',
          '',
          'No unnecessary flattery. Clearly state agreement/disagreement with evidence.',
          '',
          '## User Question',
          question,
          '',
          `## ${this.primary.displayName}'s Answer`,
          primaryAnswer,
          '',
          '## Your Review',
        ].join('\n');

        let review = await reviewer.ask(
          critique,
          { userId: user, channelId: channel, threadTs },
          abort,
          setPhase,
        );
        clearTick();
        if (abort.signal.aborted) return;
        if (!review) review = `_(${reviewer.displayName} returned an empty review)_`;

        await this.deleteLoading(channel, loadingTs);
        await this.postMarkdown(
          say,
          `🔍 *${reviewer.displayName} review*\n\n${review}`,
          threadTs,
        );
        await this.reactDone(channel, ts);
      }, (position) => {
        const queueMsg = this.msg.queued.replace('{position}', String(position));
        this.app.client.chat.update({ channel, ts: loadingTs!, text: queueMsg }).catch(() => {});
      }, abort.signal);
      if (outcome.rejected) {
        clearTick();
        await this.deleteLoading(channel, loadingTs);
        if (outcome.rejected !== 'cancelled') {
          await say({ text: this.msg.busy, thread_ts: threadTs });
          await this.reactFail(channel, ts);
        }
      }
    } catch (err: any) {
      clearTick();
      await this.reactFail(channel, ts);
      await this.deleteLoading(channel, loadingTs);
      if (timedOut) {
        await say({
          text: this.msg.error.replace('{message}', `Timed out after ${REVIEW_TIMEOUT_MS / 60000} minutes`),
          thread_ts: threadTs,
        });
      } else if (err.name !== 'AbortError') {
        await say({ text: this.msg.error.replace('{message}', err.message), thread_ts: threadTs });
      }
    } finally {
      clearTimeout(overallTimeout);
      clearTick();
      if (this.activeAborts.get(sk) === abort) this.activeAborts.delete(sk);
    }
  }

  register() {
    this.app.client.auth.test().then((res) => {
      this.botUserId = res.user_id as string;
      console.log(`[dragoman] bot user id: ${this.botUserId}`);
    }).catch(() => {});

    this.app.message(async ({ message, say }) => {
      const m = message as any;
      if (m.subtype !== undefined) return;
      if (!('user' in m)) return;
      if (m.user === this.botUserId) return;

      const isDM = m.channel_type === 'im';
      const rawText: string = m.text || '';
      const mentioned = this.botUserId ? rawText.includes(`<@${this.botUserId}>`) : false;
      if (!isDM && !mentioned) return;

      const text = rawText.replace(/<@[^>]+>/g, '').trim();
      await this.handle({ ...m, text }, say);
    });

    setInterval(() => {
      for (const a of this.agents) a.cleanupInactive?.();
    }, 5 * 60 * 1000);
  }
}
