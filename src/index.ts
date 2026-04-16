import 'dotenv/config';
import * as fs from 'fs';
import * as path from 'path';
import { App, LogLevel } from '@slack/bolt';
import { Agent } from './agent';
import { ClaudeCodeAgent } from './agents/claude-code-agent';
import { CodexAgent } from './agents/codex-agent';
import { ClaudeHandler } from './claude-handler';
import { ConcurrencyGuard } from './concurrency-guard';
import { RateLimiter } from './rate-limiter';
import { UsageTracker } from './usage-tracker';
import { SlackHandler } from './slack-handler';
import { AgentConfig, Preset } from './types';

function loadPreset(): Preset {
  const presetPath = path.resolve(
    process.cwd(),
    process.env.DRAGOMAN_PRESET || './presets/default.json',
  );
  if (!fs.existsSync(presetPath)) {
    throw new Error(`Preset not found: ${presetPath}`);
  }
  return JSON.parse(fs.readFileSync(presetPath, 'utf8')) as Preset;
}

function buildAgent(cfg: AgentConfig): Agent {
  if (cfg.runtime === 'claude-code') {
    if (!cfg.systemPrompt || !cfg.mcpConfigPath) {
      throw new Error(`Agent "${cfg.id}": claude-code runtime requires systemPrompt and mcpConfigPath`);
    }
    const handler = new ClaudeHandler({
      systemPrompt: cfg.systemPrompt,
      mcpConfigPath: cfg.mcpConfigPath,
      allowedTools: cfg.allowedTools || [],
      disallowedTools: cfg.disallowedTools || [],
      permissionMode: cfg.permissionMode || 'default',
      cwd: cfg.cwd,
    });
    return new ClaudeCodeAgent(cfg.id, cfg.displayName, cfg.triggers || [], handler);
  }
  if (cfg.runtime === 'codex') {
    return new CodexAgent({
      id: cfg.id,
      displayName: cfg.displayName,
      triggers: cfg.triggers || [],
      bin: cfg.bin,
      model: cfg.model,
      reasoningEffort: cfg.reasoningEffort,
      cwd: cfg.cwd,
    });
  }
  throw new Error(`Unknown runtime for agent "${cfg.id}": ${(cfg as any).runtime}`);
}

async function main() {
  const preset = loadPreset();
  const agents = preset.agents.map(buildAgent);
  console.log(
    `[dragoman] preset=${preset.name} agents=${agents.map((a) => a.id).join(',')} primary=${preset.primaryAgent}`,
  );

  const app = new App({
    token: process.env.SLACK_BOT_TOKEN,
    appToken: process.env.SLACK_APP_TOKEN,
    signingSecret: process.env.SLACK_SIGNING_SECRET,
    socketMode: true,
    logLevel: LogLevel.DEBUG,
  });

  const guard = new ConcurrencyGuard(
    preset.guards.globalConcurrency,
    preset.guards.perUserConcurrency,
    preset.guards.maxQueueSize ?? 100,
  );
  const rate = new RateLimiter(preset.guards.requestsPerMinute);
  const usage = new UsageTracker(preset.guards.dailyMessageBudget);

  const handler = new SlackHandler(app, agents, preset, guard, rate, usage);
  handler.register();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[dragoman] received ${signal}, stopping gracefully...`);
    try {
      await app.stop();
      console.log('[dragoman] stopped cleanly');
      process.exit(0);
    } catch (e) {
      console.error('[dragoman] error during shutdown:', e);
      process.exit(1);
    }
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  await app.start();
  console.log(`⚡ dragoman running (preset=${preset.name})`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
