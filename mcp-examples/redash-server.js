#!/usr/bin/env node
/**
 * Redash MCP server — pre-registered query runner.
 *
 * Executes only the query IDs listed in REDASH_QUERIES below. Never accepts
 * ad-hoc SQL. Before using, replace the example query ids with your own and
 * document what each one returns.
 */
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} = require('@modelcontextprotocol/sdk/types.js');

const fs = require('fs');
const path = require('path');

const REDASH_URL = process.env.REDASH_URL;
const REDASH_API_KEY = process.env.REDASH_API_KEY;

// Load queries from an external JSON file if REDASH_QUERIES_FILE is set,
// otherwise fall back to built-in examples.
const BUILTIN_QUERIES = {
  example_metric_recent: { id: 1234, description: 'Example: rolling-hour metric snapshot' },
  example_metric_by_segment: { id: 1235, description: 'Example: metric grouped by segment' },
};

const REDASH_QUERIES = process.env.REDASH_QUERIES_FILE
  ? JSON.parse(fs.readFileSync(path.resolve(process.cwd(), process.env.REDASH_QUERIES_FILE), 'utf8'))
  : BUILTIN_QUERIES;

async function runQuery(queryName, params = {}) {
  const q = REDASH_QUERIES[queryName];
  if (!q) throw new Error(`Unknown query: ${queryName}`);

  const maxAge = Number(process.env.REDASH_MAX_AGE_SEC || 3600);
  const pollSeconds = Number(process.env.REDASH_POLL_SECONDS || 180);
  const res = await fetch(`${REDASH_URL}/api/queries/${q.id}/results`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Key ${REDASH_API_KEY}`,
    },
    body: JSON.stringify({ parameters: params, max_age: maxAge }),
  });
  if (!res.ok) throw new Error(`Redash ${res.status}: ${await res.text()}`);
  const data = await res.json();
  const job = data.job;
  if (job) {
    for (let i = 0; i < pollSeconds; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const poll = await fetch(`${REDASH_URL}/api/jobs/${job.id}`, {
        headers: { Authorization: `Key ${REDASH_API_KEY}` },
      }).then((r) => r.json());
      if (poll.job.status === 3) {
        const result = await fetch(
          `${REDASH_URL}/api/query_results/${poll.job.query_result_id}`,
          { headers: { Authorization: `Key ${REDASH_API_KEY}` } },
        ).then((r) => r.json());
        return result.query_result.data;
      }
      if (poll.job.status === 4) throw new Error(`Redash job failed: ${poll.job.error}`);
    }
    throw new Error('Redash job timeout');
  }
  return data.query_result?.data;
}

const server = new Server(
  { name: 'redash', version: '0.1.0' },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'list_queries',
      description: 'List pre-registered Redash queries that can be run',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'run_query',
      description: 'Run a pre-registered Redash query by name',
      inputSchema: {
        type: 'object',
        properties: {
          query_name: { type: 'string', enum: Object.keys(REDASH_QUERIES) },
          params: { type: 'object' },
        },
        required: ['query_name'],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params;
  if (name === 'list_queries') {
    return {
      content: [
        {
          type: 'text',
          text: Object.entries(REDASH_QUERIES)
            .map(([k, v]) => `- ${k}: ${v.description}`)
            .join('\n'),
        },
      ],
    };
  }
  if (name === 'run_query') {
    const data = await runQuery(args.query_name, args.params || {});
    const rows = data?.rows?.slice(0, 50) || [];
    return {
      content: [
        {
          type: 'text',
          text: `query=${args.query_name}, rows=${rows.length}\n${JSON.stringify(rows, null, 2)}`,
        },
      ],
    };
  }
  throw new Error(`Unknown tool: ${name}`);
});

(async () => {
  const transport = new StdioServerTransport();
  await server.connect(transport);
})();
