/**
 * Claude Code CLI subprocess wrapper. No SDK dependency.
 *
 * - Spawns `claude -p <prompt> --output-format stream-json` and reads the NDJSON stream.
 * - Thread context is provided by prepending prior messages to the prompt (see SlackHandler).
 * - Uses the local Claude Code subscription login (~/.claude). No API key required.
 * - On AbortController signal, kills the child process.
 *
 * Flag names may drift across CC CLI versions; run `claude -p --help` once after upgrades to verify.
 */
import { spawn, ChildProcessWithoutNullStreams } from 'child_process';
import * as path from 'path';

export interface ClaudeCodeRuntimeConfig {
  systemPrompt: string;
  mcpConfigPath: string;
  allowedTools: string[];
  disallowedTools: string[];
  permissionMode: 'default' | 'acceptEdits' | 'bypassPermissions';
  cwd?: string;
}

export interface Session {
  userId: string;
  channelId: string;
  threadTs?: string;
  lastActivity: Date;
}

export interface ClaudeMessage {
  type: string;
  subtype?: string;
  message?: any;
  result?: string;
  [key: string]: any;
}

const CLAUDE_BIN = process.env.CLAUDE_BIN || 'claude';

export class ClaudeHandler {
  private sessions = new Map<string, Session>();
  private mcpConfigAbs: string;

  constructor(private config: ClaudeCodeRuntimeConfig) {
    this.mcpConfigAbs = path.resolve(process.cwd(), config.mcpConfigPath);
  }

  private key(userId: string, channelId: string, threadTs?: string) {
    return `${userId}-${channelId}-${threadTs || 'dm'}`;
  }

  getOrCreateSession(userId: string, channelId: string, threadTs?: string): Session {
    const k = this.key(userId, channelId, threadTs);
    let s = this.sessions.get(k);
    if (!s) {
      s = { userId, channelId, threadTs, lastActivity: new Date() };
      this.sessions.set(k, s);
    }
    s.lastActivity = new Date();
    return s;
  }

  private buildArgs(_session: Session): string[] {
    return [
      '-p',
      '--verbose',
      '--output-format', 'stream-json',
      '--append-system-prompt', this.config.systemPrompt,
      '--mcp-config', this.mcpConfigAbs,
      '--allowed-tools', this.config.allowedTools.join(','),
      '--disallowed-tools', this.config.disallowedTools.join(','),
      '--permission-mode', this.config.permissionMode,
    ];
  }

  async *ask(
    prompt: string,
    session: Session,
    abort: AbortController,
  ): AsyncGenerator<ClaudeMessage> {
    const args = this.buildArgs(session);
    const child: ChildProcessWithoutNullStreams = spawn(CLAUDE_BIN, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
      cwd: this.config.cwd || undefined,
    });

    const onAbort = () => {
      if (!child.killed) child.kill('SIGTERM');
      setTimeout(() => {
        if (!child.killed) child.kill('SIGKILL');
      }, 2000).unref();
    };
    abort.signal.addEventListener('abort', onAbort);

    child.stdin.write(prompt);
    child.stdin.end();

    let buffer = '';
    let stderrBuf = '';
    child.stderr.on('data', (c) => {
      stderrBuf += c.toString();
    });

    try {
      for await (const chunk of child.stdout) {
        if (abort.signal.aborted) break;
        buffer += chunk.toString();
        let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line) continue;
          let msg: ClaudeMessage;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          yield msg;
        }
      }
      if (buffer.trim()) {
        try {
          yield JSON.parse(buffer.trim());
        } catch {}
      }
      const code: number = await new Promise((res) => child.on('close', res));
      if (code !== 0 && !abort.signal.aborted) {
        throw new Error(`claude exited with code ${code}: ${stderrBuf.slice(0, 500)}`);
      }
    } finally {
      abort.signal.removeEventListener('abort', onAbort);
      if (!child.killed) child.kill('SIGTERM');
    }
  }

  cleanupInactive(maxAgeMs = 30 * 60 * 1000) {
    const now = Date.now();
    for (const [k, s] of this.sessions.entries()) {
      if (now - s.lastActivity.getTime() > maxAgeMs) this.sessions.delete(k);
    }
  }
}
