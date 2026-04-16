#!/usr/bin/env node
/**
 * Consult-Codex MCP server — exposes a single tool that delegates a question
 * to the Codex CLI (`codex exec`) and returns the answer as text.
 *
 * Read-only sandbox by default so the consulted agent cannot modify the repo.
 * Requires the `codex` binary on PATH (override via CODEX_BIN).
 */
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} = require('@modelcontextprotocol/sdk/types.js');
const { spawn } = require('child_process');

const CODEX_BIN = process.env.CODEX_BIN || 'codex';
const CODEX_MODEL = process.env.CODEX_MODEL || '';
const CODEX_REASONING_EFFORT = process.env.CODEX_REASONING_EFFORT || '';
const CODEX_TIMEOUT_MS = Number(process.env.CODEX_TIMEOUT_MS || 120000);

function runCodex(prompt) {
  return new Promise((resolve, reject) => {
    const args = ['exec', '--skip-git-repo-check', '--sandbox', 'read-only'];
    if (CODEX_MODEL) args.push('--model', CODEX_MODEL);
    if (CODEX_REASONING_EFFORT) {
      args.push('-c', `model_reasoning_effort="${CODEX_REASONING_EFFORT}"`);
    }
    args.push('-');

    const child = spawn(CODEX_BIN, args, { stdio: ['pipe', 'pipe', 'pipe'] });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGTERM'); } catch {}
      reject(new Error(`codex exec timed out after ${CODEX_TIMEOUT_MS}ms`));
    }, CODEX_TIMEOUT_MS);

    child.stdout.on('data', (c) => { stdout += c.toString(); });
    child.stderr.on('data', (c) => { stderr += c.toString(); });
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve(stdout.trim() || '(empty response)');
      else reject(new Error(`codex exec exited ${code}: ${stderr.slice(0, 500)}`));
    });

    child.stdin.write(prompt);
    child.stdin.end();
  });
}

function buildPrompt(question, context) {
  const parts = [
    'You are being consulted as a second-opinion expert by another AI agent.',
    'Answer the question concisely and directly. Do not modify any files.',
    '',
  ];
  if (context && context.trim()) {
    parts.push('## Context');
    parts.push(context.trim());
    parts.push('');
  }
  parts.push('## Question');
  parts.push(question.trim());
  return parts.join('\n');
}

const server = new Server(
  { name: 'consult-codex', version: '0.1.0' },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'consult_codex',
      description:
        'Ask Codex (a separate AI agent) a question and get its answer. ' +
        'Use for second opinions, alternative viewpoints, or cross-checking reasoning. ' +
        'Codex runs in read-only mode and cannot modify files.',
      inputSchema: {
        type: 'object',
        properties: {
          question: {
            type: 'string',
            description: 'The question to ask Codex.',
          },
          context: {
            type: 'string',
            description: 'Optional background context for the question.',
          },
        },
        required: ['question'],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params;
  if (name !== 'consult_codex') throw new Error(`Unknown tool: ${name}`);
  if (!args || typeof args.question !== 'string' || !args.question.trim()) {
    throw new Error('question is required');
  }
  const prompt = buildPrompt(args.question, args.context);
  try {
    const answer = await runCodex(prompt);
    return { content: [{ type: 'text', text: answer }] };
  } catch (e) {
    return {
      content: [{ type: 'text', text: `Codex consultation failed: ${e.message}` }],
      isError: true,
    };
  }
});

(async () => {
  const transport = new StdioServerTransport();
  await server.connect(transport);
})();
