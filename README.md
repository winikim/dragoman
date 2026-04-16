# dragoman

[한국어](README.ko.md)

> A chat-platform bot that routes messages to CLI-based AI agents.

**Dragoman** forwards messages from chat platforms (Slack today; Discord / Google Chat planned) to CLI-based AI agents — **Claude Code** and **Codex** — and relays the answers. Multiple agents can coexist in a single preset with trigger-based routing, cross-agent review, and MCP servers for tool access. Built-in concurrency, rate-limit, and quota guards keep usage under control.

The name comes from the historical *dragoman* — an interpreter who bridged languages and cultures at the crossroads of empires.

## Design goals

1. **CLI-native** — spawns the local `claude` and/or `codex` binary as a subprocess. No API key required — whatever authentication the CLI already has is used as-is.
2. **Read-only by default** — the core guarantees a safe Q&A scope: MCP read tools and text generation only. `Bash`, `Write`, `Edit`, `MultiEdit`, `WebFetch`, `WebSearch` are disabled by default.
3. **Multi-agent** — a preset can define multiple agents (Claude Code, Codex, or both). Messages are routed by trigger keywords, with a primary agent handling everything else.
4. **Preset-driven** — the bot's personality, agents, tools, and guard thresholds live in a JSON preset file. The core code contains **no domain-specific wording**.
5. **Review mode** — optionally route a message through two agents sequentially for cross-verification (e.g., Claude answers, Codex critiques).

## Architecture

```
Slack Bolt (SocketMode)
    └─ SlackHandler
        ├─ RateLimiter        (sliding window)
        ├─ UsageTracker       (rolling budget)
        ├─ ConcurrencyGuard   (global + per-user semaphore)
        └─ Agent routing
              ├─ ClaudeCodeAgent  (spawns `claude -p`, parses NDJSON)
              ├─ CodexAgent       (spawns `codex exec --json`, streaming events)
              └─ MCP servers      (configured per-agent via mcp-servers.json)
                    ├─ redash-server.js          (pre-registered queries, read-only)
                    └─ consult-codex-server.js   (cross-agent consultation)
```

### Message routing

1. Check if the message matches `reviewTriggers` → run **review mode** (primary answers, then `reviewWith` agent critiques)
2. Check if the message matches any secondary agent's `triggers` → route to that agent
3. No match → route to `primaryAgent`

**Trigger syntax.** Triggers match the **beginning of the message** followed by a colon or space. This is *not* keyword-contains matching.

```
✅ "codex: explain this code"      → matches trigger "codex"
✅ "codex explain this code"       → matches trigger "codex"
❌ "ask codex about this"          → does NOT match (codex is not at the start)
```

### Context and sessions

- **Thread-based context.** When a user replies in a Slack thread, Dragoman prepends previous messages from that thread to the prompt, giving the agent multi-turn context. **You must reply in a thread** to maintain conversation context — top-level messages are independent.
- **Cancellation.** A new message in the same thread aborts any in-flight request for that thread.
### Guards

Every incoming message passes through three guards in order before reaching an agent. Users always get immediate feedback — never silent blocking.

```
Message → RateLimiter → UsageTracker → ConcurrencyGuard → Agent
```

| Guard | What it does | How it works | Config field |
|-------|-------------|-------------|-------------|
| **RateLimiter** | Prevents burst traffic | 60-second sliding window. If the number of requests in the last minute exceeds the limit, the request is rejected. | `requestsPerMinute` (default: 30) |
| **UsageTracker** | Caps total usage over time | 5-hour rolling window. Counts every agent invocation; once the budget is reached, further requests are rejected until older entries expire. Protects against CLI throttling or unexpected API costs. | `dailyMessageBudget` (default: 300) |
| **ConcurrencyGuard** | Limits parallel agent processes | Two-level semaphore: global cap + per-user cap. When global slots are full, requests are **queued** — the user sees "N request(s) ahead of you" and is served automatically when a slot opens. Per-user overflow and queue overflow are rejected immediately. | `globalConcurrency` (default: 5), `perUserConcurrency` (default: 1), `maxQueueSize` (default: 100) |

Each guard has a matching customizable message (`rateLimit`, `budgetExhausted`, `busy`, `queued`) in the preset's `messages` block. The `queued` message supports a `{position}` placeholder.

### Slack formatting

AI agents output standard Markdown, but Slack uses its own markup format (mrkdwn). Dragoman automatically converts the response before posting:

| Markdown | Slack result |
|----------|-------------|
| `**bold**` | `*bold*` (Slack bold) |
| `# Heading` | `*Heading*` (bold text) |
| `[text](url)` | `<url\|text>` (Slack link) |
| `---` | `───────────────` (horizontal rule) |
| Markdown tables | Native Slack **table blocks** with bold headers |

Tables are rendered as first-class Slack `table` blocks — no code-block workarounds.

## Prerequisites

1. **Node.js >= 22** — [download](https://nodejs.org/)
2. **Claude Code CLI** — `npm i -g @anthropic-ai/claude-code && claude login`
3. **A Slack app** with Socket Mode enabled (see setup below)
4. *(Optional)* **Codex CLI** for multi-agent setups

## Quick start

> If you already have a Slack app and Claude CLI logged in, this takes under 5 minutes.

```bash
git clone <your-repo-url>
cd dragoman
npm install
cp .env.example .env
```

Edit `.env` with your Slack tokens:
```bash
SLACK_BOT_TOKEN=xoxb-your-token
SLACK_APP_TOKEN=xapp-your-token
SLACK_SIGNING_SECRET=your-secret
```

Start the bot:
```bash
npm run dev
```

You should see `⚡ dragoman running (preset=default)`. Now mention your bot in Slack:

```
@YourBot what can you do?
```

### Slack app setup (first time)

1. Create a new Slack app at [api.slack.com](https://api.slack.com).
2. Enable **Socket Mode** and generate an App-Level Token with `connections:write` scope → `SLACK_APP_TOKEN`.
3. Bot scopes: `app_mentions:read`, `chat:write`, `channels:history`, `im:history`, `im:read`, `im:write`, `mpim:history`, `mpim:read`, `mpim:write`.
4. Subscribe to events: `app_mention`, `message.im`, `message.mpim`.
5. Install the app to your workspace and copy the Bot Token (`xoxb-...`) → `SLACK_BOT_TOKEN`.
6. Copy the Signing Secret from Basic Information → `SLACK_SIGNING_SECRET`.

### How to use

| Action | Example |
|--------|---------|
| Ask the primary agent | `@bot what is our refund policy?` |
| Route to a specific agent | `@bot codex: explain this architecture` |
| Multi-turn conversation | Reply **in the same thread** to continue context |
| Cross-agent review | `@bot review: is this design correct?` |

## Environment variables

| Variable | Required | Description |
|----------|----------|-------------|
| `SLACK_BOT_TOKEN` | Yes | Slack bot token (`xoxb-...`) |
| `SLACK_APP_TOKEN` | Yes | Slack app-level token (`xapp-...`) for Socket Mode |
| `SLACK_SIGNING_SECRET` | Yes | Slack signing secret |
| `DRAGOMAN_PRESET` | No | Path to preset file (default: `./presets/default.json`) |
| `CLAUDE_BIN` | No | Path to Claude Code binary (default: `claude`) |
| `REDASH_URL` | No | Redash instance URL (for Redash MCP server) |
| `REDASH_API_KEY` | No | Redash API key |
| `REDASH_QUERIES_FILE` | No | Path to JSON file mapping query names to Redash query IDs |
| `REDASH_MAX_AGE_SEC` | No | Redash query cache max age in seconds (default: 3600) |
| `REDASH_POLL_SECONDS` | No | Redash job poll timeout in seconds (default: 180) |
| `CODEX_BIN` | No | Path to Codex binary (default: `codex`) |
| `CODEX_MODEL` | No | Codex model name |
| `CODEX_REASONING_EFFORT` | No | Codex reasoning effort level |
| `CODEX_CWD` | No | Working directory for Codex agent |
| `CODEX_TIMEOUT_MS` | No | Codex execution timeout in ms (default: 120000) |

## Presets

A **preset** is a JSON file that configures a single Dragoman instance: which agents to run, how to route messages, and guard thresholds. Presets are the only place domain-specific wording should live.

### Preset schema

```ts
interface Preset {
  name: string;
  primaryAgent: string;              // ID of the default agent
  agents: AgentConfig[];             // one or more agents
  reviewTriggers?: string[];         // keywords that activate review mode
  reviewWith?: string;               // agent ID for review/critique
  guards: {
    globalConcurrency: number;       // max concurrent requests (default: 5)
    perUserConcurrency: number;      // max per user (default: 1)
    requestsPerMinute: number;       // rate limit (default: 30)
    dailyMessageBudget: number;      // rolling message budget (default: 300)
    maxQueueSize?: number;           // max queued requests (default: 100)
  };
  messages?: {                       // customize bot messages (optional)
    loading?: string;               // shown while agent is processing
    rateLimit?: string;             // shown when rate-limited
    busy?: string;                  // shown when per-user or queue overflow
    queued?: string;                // shown when queued; supports {position}
    budgetExhausted?: string;       // shown when quota exceeded
    noResponse?: string;            // shown when agent returns empty
    error?: string;                 // shown on error
  };
}

interface AgentConfig {
  id: string;
  runtime: 'claude-code' | 'codex';
  displayName: string;
  triggers?: string[];               // keywords that route to this agent
  cwd?: string;                      // working directory (both runtimes, see below)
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
```

### Default preset

`presets/default.json` ships as a minimal, generic Q&A bot with a single Claude Code agent. Read-only, no domain-specific wording.

### Writing your own preset

1. Copy `presets/default.json` to `presets/<your-name>.local.json` (gitignored).
2. Define your agents in the `agents` array. Each agent needs `id`, `runtime`, and `displayName`.
3. Set `primaryAgent` to the agent ID that handles unmatched messages.
4. Add `triggers` to secondary agents for keyword-based routing.
5. Optionally set `reviewTriggers` and `reviewWith` for cross-agent review.
6. Set `DRAGOMAN_PRESET=./presets/<your-name>.local.json` in `.env`.

### Knowledge base via `cwd`

The `cwd` field sets the **working directory** for an agent's subprocess. For Claude Code agents, this is especially useful: Claude Code automatically loads `CLAUDE.md` from its working directory, so `cwd` acts as the **knowledge entry point**.

```json
{
  "id": "assistant",
  "runtime": "claude-code",
  "cwd": "/path/to/your/knowledge",
  "systemPrompt": "You are a Q&A bot..."
}
```

With this setup:
- Claude Code runs inside `/path/to/your/knowledge` and auto-loads its `CLAUDE.md`
- The `CLAUDE.md` in your knowledge directory defines the structure, glossary, and rules the agent follows
- `Read`, `Grep`, `Glob` calls resolve relative to this directory
- The dragoman process itself is unaffected — only the spawned agent subprocess uses this `cwd`

If `cwd` is omitted, the agent inherits dragoman's own working directory.

### Example: multi-agent preset

```json
{
  "name": "my-team",
  "primaryAgent": "assistant",
  "agents": [
    {
      "id": "assistant",
      "runtime": "claude-code",
      "displayName": "Assistant",
      "systemPrompt": "You are the internal Slack bot for the engineering team...",
      "mcpConfigPath": "./mcp-servers.json",
      "allowedTools": [],
      "disallowedTools": ["Bash", "Write", "Edit", "MultiEdit", "WebFetch", "WebSearch"],
      "permissionMode": "bypassPermissions"
    },
    {
      "id": "codex",
      "runtime": "codex",
      "displayName": "Codex",
      "triggers": ["codex", "ask codex"],
      "model": "o4-mini",
      "reasoningEffort": "high"
    }
  ],
  "reviewTriggers": ["review", "debate"],
  "reviewWith": "codex",
  "guards": {
    "globalConcurrency": 5,
    "perUserConcurrency": 1,
    "requestsPerMinute": 30,
    "dailyMessageBudget": 300
  }
}
```

## MCP servers

The `mcp-examples/` directory contains reference implementations:

| Server | Description |
|--------|-------------|
| `redash-server.js` | Runs **pre-registered** Redash query IDs only. Never accepts ad-hoc SQL. Supports parameterized queries and configurable poll timeout. |
| `consult-codex-server.js` | Forwards prompts to Codex CLI for cross-agent consultation via MCP. |

Register servers in `mcp-servers.json`. Environment variable substitution (`${REDASH_URL}`, `${REDASH_API_KEY}`, etc.) is supported by the Claude Code CLI.

You can add any MCP server — Dragoman does not care about specific servers, only the allow list in your preset. For example, add a knowledge-search MCP for markdown docs, a Notion MCP for wiki pages, or a database MCP for internal dashboards.

## Customizing for your team

1. **Preset** — write your team's role, rules, and vocabulary in a `.local.json` preset.
2. **Knowledge** — set `cwd` in your agent config to point at a directory of markdown docs your team maintains. Claude Code auto-loads `CLAUDE.md` from that directory, making it the bot's searchable knowledge base.
3. **Data sources** — add MCP servers for any read-only data sources (Redash, Metabase, Notion, Confluence, Google Docs, Linear, etc.).
4. **Agents** — add a Codex agent for second opinions, or multiple Claude Code agents with different system prompts for different roles.
5. **Guards** — tune `globalConcurrency` / `dailyMessageBudget` in your preset. The defaults (5 / 300) are a safe starting point for small teams.

### Example presets

The `presets/examples/` directory contains ready-to-use starting points:

| File | Description |
|------|-------------|
| `simple-qa.json` | Minimal single-agent Q&A bot with a neutral tone |
| `persona-bot.json` | Bot with a custom persona — name, personality, tone, and custom messages |
| `multi-agent.json` | Claude Code + Codex dual agents with review mode |
| `knowledge-bot.json` | Knowledge base Q&A via `cwd` with domain routing |

Copy one to `presets/my-bot.local.json`, edit to taste, and set `DRAGOMAN_PRESET=./presets/my-bot.local.json`.

## Production deployment

Requires [pm2](https://pm2.keymetrics.io/) (`npm i -g pm2`):

```bash
npm run build
npm run pm2:start     # starts with pm2
npm run pm2:restart   # restarts with env reload
npm run pm2:stop      # stops
npm run pm2:logs      # tail logs
```

## Limitations

1. **Check your provider's ToS.** Dragoman itself is MIT-licensed, but routing multiple users through a single CLI login may or may not comply with your AI provider's terms of service. Review the applicable ToS (Anthropic, OpenAI, etc.) for your deployment scenario.
2. **No PII redaction.** If your MCP servers return sensitive data, design them to return aggregates or masked values. Dragoman does not redact for you.
3. **Permission hardening is your job.** For sensitive tools, add a user allow-list check in your preset's system prompt or at the MCP server level.
4. **CLI drift.** The `claude -p` and `codex exec` flag sets may change between versions. After upgrading, verify the args in `src/agents/claude-code-agent.ts` and `src/agents/codex-agent.ts`.

## File layout

```
dragoman/
├── package.json
├── tsconfig.json
├── ecosystem.config.js       # pm2 configuration
├── .env.example
├── .gitignore
├── LICENSE
├── README.md
├── README.ko.md              # Korean README
├── mcp-servers.json          # MCP server registry (consumed by claude CLI)
├── presets/
│   ├── default.json          # generic OSS default (single Claude Code agent)
│   └── examples/
│       ├── simple-qa.json    # minimal Q&A
│       ├── persona-bot.json  # custom persona (name, tone, messages)
│       ├── multi-agent.json  # Claude Code + Codex with review mode
│       └── knowledge-bot.json # knowledge base Q&A via cwd
├── src/
│   ├── index.ts              # entrypoint; loads preset, builds agents, wires handlers
│   ├── types.ts              # Preset, AgentConfig, GuardConfig interfaces
│   ├── agent.ts              # Agent interface + trigger matching utility
│   ├── slack-handler.ts      # Slack events → routing → guards → agents
│   ├── claude-handler.ts     # `claude -p` subprocess wrapper + session map
│   ├── concurrency-guard.ts  # global + per-user semaphore
│   ├── rate-limiter.ts       # sliding window rate limiter
│   ├── usage-tracker.ts      # rolling quota guard
│   └── agents/
│       ├── claude-code-agent.ts  # Claude Code runtime (NDJSON, session resume)
│       └── codex-agent.ts        # Codex runtime (JSON event stream)
└── mcp-examples/
    ├── redash-server.js          # pre-registered Redash queries (read-only)
    └── consult-codex-server.js   # cross-agent Codex consultation
```

## Roadmap

- **Phase K2** — more MCP server examples (Notion, Confluence, vector search)
- **Phase K3** — optional per-user long-term memory via a memory MCP server
- **Phase A1** — Discord and Google Chat adapters
- **Phase D1** — CLI contract tests + snapshot tests for drift adaptation
- **Phase W1** — PR creation mode with worktree isolation and human approval gate

## License

[MIT](LICENSE)
