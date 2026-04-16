export interface GuardConfig {
  globalConcurrency: number;
  perUserConcurrency: number;
  requestsPerMinute: number;
  dailyMessageBudget: number;
  maxQueueSize?: number;             // max queued requests (default: 100)
}

export interface Messages {
  loading: string;
  rateLimit: string;
  busy: string;
  queued: string;                      // shown when request is queued; {position} placeholder
  budgetExhausted: string;
  noResponse: string;
  error: string;
}

export interface AgentConfig {
  id: string;
  runtime: 'claude-code' | 'codex';
  displayName: string;
  triggers?: string[];
  cwd?: string;                       // working directory (both runtimes)
  // Claude Code fields
  systemPrompt?: string;
  mcpConfigPath?: string;
  allowedTools?: string[];
  disallowedTools?: string[];
  permissionMode?: 'default' | 'acceptEdits' | 'bypassPermissions';
  // Codex fields
  bin?: string;
  model?: string;
  reasoningEffort?: string;
}

export interface Preset {
  name: string;
  primaryAgent: string;
  agents: AgentConfig[];
  reviewTriggers?: string[];
  reviewWith?: string;
  guards: GuardConfig;
  messages?: Partial<Messages>;
}
