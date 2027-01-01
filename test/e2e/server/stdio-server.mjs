#!/usr/bin/env node
// Minimal stdio MCP server used by e2e tests to create a live stdio session
// without any network access (the official @modelcontextprotocol/sdk is a local
// dependency). It completes the MCP initialize handshake so the bridge reports
// the session as "live", and exposes four tools: `env`, which returns the value of
// an environment variable of this process — so a test can prove that the `env`
// of a config entry reaches the server, and only the server (see
// suites/stdio/env-security.test.sh), `image`, which returns an inline image
// of any size (see suites/sessions/ipc-size-limit.test.sh), `crash`, which ends
// this process without a reply (see suites/stdio/server-crash.test.sh), and `ask`, which
// asks the client for input (see suites/stdio/elicitation.test.sh). Uses the
// low-level Server API so it needs no zod import (zod is not a direct dependency of
// this repo).
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const server = new Server(
  { name: 'e2e-stdio', version: '1.0.0' },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'env',
      description: 'Return the value of an environment variable of the server process',
      inputSchema: {
        type: 'object',
        properties: { name: { type: 'string', description: 'Variable name' } },
        required: ['name'],
      },
    },
    {
      name: 'image',
      description: 'Return an inline image content block of the given size',
      inputSchema: {
        type: 'object',
        properties: { mb: { type: 'number', description: 'Base64 size in MB' } },
        required: ['mb'],
      },
    },
    {
      name: 'crash',
      description: 'End the server process without answering',
      inputSchema: { type: 'object' },
    },
    {
      name: 'ask',
      description: 'Ask the client for a name and return the answer, after an optional delay',
      inputSchema: {
        type: 'object',
        properties: { message: { type: 'string' }, delayMs: { type: 'number' } },
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  if (name === 'image') {
    const data = 'A'.repeat(Number(args?.mb) * 1024 * 1024);
    return { content: [{ type: 'image', mimeType: 'image/png', data }] };
  }
  if (name === 'crash') {
    process.exit(1);
  }
  if (name === 'ask') {
    await new Promise((resolve) => setTimeout(resolve, Number(args?.delayMs ?? 0)));
    const answer = await server.elicitInput({
      message: String(args?.message ?? 'Who are you?'),
      requestedSchema: {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
      },
    });
    return { content: [{ type: 'text', text: JSON.stringify(answer) }] };
  }
  if (name !== 'env') {
    throw new Error(`Unknown tool: ${name}`);
  }
  return { content: [{ type: 'text', text: process.env[String(args?.name)] ?? '' }] };
});

await server.connect(new StdioServerTransport());
