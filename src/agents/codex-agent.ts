import { spawn } from 'child_process';
import { Agent, AgentContext, PhaseCallback } from '../agent';

export interface CodexAgentConfig {
  id: string;
  displayName: string;
  triggers?: string[];
  bin?: string;
  model?: string;
  reasoningEffort?: string;
  cwd?: string;
}

export class CodexAgent implements Agent {
  id: string;
  displayName: string;
  triggers: string[];

  constructor(private config: CodexAgentConfig) {
    this.id = config.id;
    this.displayName = config.displayName;
    this.triggers = config.triggers || [];
  }

  ask(
    prompt: string,
    _ctx: AgentContext,
    abort: AbortController,
    onPhase: PhaseCallback,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const bin = this.config.bin || process.env.CODEX_BIN || 'codex';
      const model = this.config.model || process.env.CODEX_MODEL || '';
      const effort = this.config.reasoningEffort || process.env.CODEX_REASONING_EFFORT || '';
      const cwd = this.config.cwd || process.env.CODEX_CWD || '';

      const args = ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only'];
      if (cwd) args.push('-C', cwd);
      if (model) args.push('--model', model);
      if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
      args.push('-');

      const child = spawn(bin, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: process.env,
        cwd: cwd || undefined,
      });

      const onAbort = () => {
        if (!child.killed) child.kill('SIGTERM');
        setTimeout(() => { if (!child.killed) child.kill('SIGKILL'); }, 2000).unref();
      };
      abort.signal.addEventListener('abort', onAbort);

      child.stdin.write(prompt);
      child.stdin.end();

      let stderrBuf = '';
      child.stderr.on('data', (c) => { stderrBuf += c.toString(); });

      let stdoutBuffer = '';
      let finalAnswer = '';

      child.stdout.on('data', (c) => {
        stdoutBuffer += c.toString();
        let idx;
        while ((idx = stdoutBuffer.indexOf('\n')) >= 0) {
          const line = stdoutBuffer.slice(0, idx).trim();
          stdoutBuffer = stdoutBuffer.slice(idx + 1);
          if (!line) continue;
          try {
            const ev = JSON.parse(line);
            const label = this.eventLabel(ev);
            if (label) onPhase(label);
            if (
              ev.type === 'item.completed' &&
              ev.item?.type === 'agent_message' &&
              typeof ev.item?.text === 'string'
            ) {
              finalAnswer = ev.item.text;
            }
          } catch {
            // non-JSON banner/warning — ignore
          }
        }
      });

      child.on('error', (e) => {
        abort.signal.removeEventListener('abort', onAbort);
        reject(e);
      });
      child.on('close', (code) => {
        abort.signal.removeEventListener('abort', onAbort);
        if (abort.signal.aborted) return resolve('');
        if (code !== 0) {
          return reject(new Error(`codex exited ${code}: ${stderrBuf.slice(0, 300)}`));
        }
        resolve(finalAnswer.trim());
      });
    });
  }

  private eventLabel(ev: any): string | null {
    if (!ev || typeof ev !== 'object') return null;
    if (ev.type === 'thread.started') return `🤖 ${this.displayName} starting…`;
    if (ev.type === 'turn.started') return `💭 ${this.displayName} thinking…`;
    if (ev.type === 'item.started') {
      const t = ev.item?.type;
      if (t === 'web_search') return '🔍 Searching web…';
      if (t === 'command_exec' || t === 'local_shell') return '⚙️ Running command…';
      if (t === 'file_read') return '📖 Reading file…';
      if (t === 'reasoning') return '💭 Reasoning…';
      if (t === 'agent_message') return '✍️ Composing answer…';
      return null;
    }
    if (ev.type === 'item.completed') {
      const t = ev.item?.type;
      if (t === 'web_search') {
        const q = ev.item?.action?.query || '';
        return q ? `🔍 Web: ${String(q).slice(0, 60)}` : '🔍 Web search done';
      }
      if (t === 'command_exec' || t === 'local_shell') {
        const cmd = ev.item?.command || ev.item?.action?.command || '';
        return cmd ? `⚙️ Ran: ${String(cmd).slice(0, 60)}` : '⚙️ Command done';
      }
      return null;
    }
    return null;
  }
}
