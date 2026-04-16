import { Agent, AgentContext, PhaseCallback } from '../agent';
import { ClaudeHandler } from '../claude-handler';

export class ClaudeCodeAgent implements Agent {
  constructor(
    public id: string,
    public displayName: string,
    public triggers: string[],
    private handler: ClaudeHandler,
  ) {}

  async ask(
    prompt: string,
    ctx: AgentContext,
    abort: AbortController,
    onPhase: PhaseCallback,
  ): Promise<string> {
    const session = this.handler.getOrCreateSession(ctx.userId, ctx.channelId, ctx.threadTs);
    let answer = '';
    for await (const msg of this.handler.ask(prompt, session, abort)) {
      if (abort.signal.aborted) break;
      if (msg.type === 'assistant' && msg.message?.content) {
        for (const block of msg.message.content) {
          if (block?.type === 'tool_use' && block.name) {
            onPhase(this.toolLabel(block.name));
          }
        }
      }
      if (msg.type === 'result' && msg.subtype === 'success') {
        answer = (msg as any).result || '';
      }
    }
    return answer.trim();
  }

  cleanupInactive(): void {
    this.handler.cleanupInactive();
  }

  private toolLabel(name: string): string {
    if (name.startsWith('mcp__redash')) return '📊 Querying Redash…';
    if (name.startsWith('mcp__consult-codex')) return '🤖 Consulting Codex…';
    if (name === 'Read') return '📖 Reading file…';
    if (name === 'Grep') return '🔎 Searching files…';
    if (name === 'Glob') return '📁 Scanning files…';
    return `🛠️ ${name}…`;
  }
}
