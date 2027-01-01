#!/usr/bin/env node
// Minimal stdio MCP server used by e2e tests to create a live stdio session
// without any network access (the official @modelcontextprotocol/sdk is a local
// dependency). It completes the MCP initialize handshake so the bridge reports
// the session as "live", and exposes three tools: `env`, which returns the value of
// an environment variable of this process — so a test can prove that the `env`
// of a config entry reaches the server, and only the server (see
// suites/stdio/env-security.test.sh), `image`, which returns an inline image
// of any size (see suites/sessions/ipc-size-limit.test.sh), and `crash`, which ends
// this process without a reply (see suites/stdio/server-crash.test.sh). Uses the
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
  if (name !== 'env') {
    throw new Error(`Unknown tool: ${name}`);
  }
  return { content: [{ type: 'text', text: process.env[String(args?.name)] ?? '' }] };
});

await server.connect(new StdioServerTransport());
