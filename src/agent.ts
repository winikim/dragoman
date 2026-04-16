export type PhaseCallback = (label: string) => void;

export interface AgentContext {
  userId: string;
  channelId: string;
  threadTs?: string;
}

export interface Agent {
  id: string;
  displayName: string;
  triggers: string[];
  ask(
    prompt: string,
    ctx: AgentContext,
    abort: AbortController,
    onPhase: PhaseCallback,
  ): Promise<string>;
  cleanupInactive?(): void;
}

export function matchPrefix(text: string, prefixes: string[]): string | null {
  if (!prefixes || prefixes.length === 0) return null;
  const t = text.trim();
  for (const prefix of prefixes) {
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`^${escaped}[:\\s]+(.+)$`, 'is');
    const m = t.match(re);
    if (m) return m[1].trim();
  }
  return null;
}
