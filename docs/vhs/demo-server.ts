/**
 * MCP server (2026-07-28) that events.tape and elicitation.tape are recorded against, as
 * https://mcp.example.com. It serves plausible demo data; see skills/record-demo/SKILL.md for
 * how to run it.
 *
 *   Events extension - event types of a CI system, with a build finishing every 1.2 seconds
 *   Elicitation      - a `book-flight` tool that asks for passenger details with a form, then
 *                      for a payment in the browser
 *
 * Environment variables: TLS_CERT and TLS_KEY (paths of PEM files), PORT (default 443)
 */

import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import https from 'node:https';
import {
  McpServer,
  createMcpHandler,
  fromJsonSchema,
  inputRequired,
} from '@modelcontextprotocol/server';
import { EventsExtension } from '@modelcontextprotocol/server/ext/events';
import { toNodeHandler } from '@modelcontextprotocol/node';

const HOST = 'mcp.example.com';
const BUILD_INTERVAL_MILLIS = 1200;
const PAYMENT_MILLIS = 2500;

// ── Events ───────────────────────────────────────────────────

type Build = { build: number; branch: string; status: 'passed' | 'failed' };

const builds: { eventId: string; timestamp: string; data: Build }[] = [];
const BRANCHES = ['main', 'fix-login', 'main', 'dark-mode'];

setInterval(() => {
  const i = builds.length;
  builds.push({
    eventId: `evt_${1842 + i}`,
    timestamp: new Date().toISOString(),
    data: {
      build: 1842 + i,
      branch: BRANCHES[i % BRANCHES.length] as string,
      status: i % 6 === 2 ? 'failed' : 'passed',
    },
  });
}, BUILD_INTERVAL_MILLIS);

const events = new EventsExtension({
  checkIntervalMs: 200,
  webhookTtlMs: 3_600_000,
  webhookSender: async () => ({ error: 'connection_refused' }),
  getPrincipal: () => 'demo-user',
});

const branchInput = fromJsonSchema<{ branch?: string }>({
  type: 'object',
  properties: { branch: { type: 'string', description: 'Only this branch' } },
  additionalProperties: false,
});

events.registerEvent('build.finished', {
  description: 'A CI build has passed or failed.',
  inputSchema: branchInput,
  payloadSchema: fromJsonSchema<Build>({
    type: 'object',
    properties: {
      build: { type: 'integer', description: 'Build number' },
      branch: { type: 'string', description: 'Branch the build ran on' },
      status: { type: 'string', enum: ['passed', 'failed'] },
    },
    required: ['build', 'branch', 'status'],
  }),
  // The cursor is the number of builds before it
  check: (_ctx, args, cursor) => ({
    events: builds
      .slice(cursor === null ? builds.length : Number(cursor))
      .filter(({ data }) => !args.branch || data.branch === args.branch),
    cursor: String(builds.length),
    hasMore: false,
    nextPollMs: 200,
  }),
});

events.registerEvent('deploy.finished', {
  description: 'A release has been deployed.',
  inputSchema: fromJsonSchema<{ environment?: string }>({
    type: 'object',
    properties: { environment: { type: 'string', enum: ['staging', 'production'] } },
  }),
  payloadSchema: fromJsonSchema<{ version: string }>({
    type: 'object',
    properties: { version: { type: 'string' } },
    required: ['version'],
  }),
  delivery: { webhook: false },
  check: (_ctx, _args, cursor) => ({ events: [], cursor: cursor ?? '0', hasMore: false }),
});

// ── Elicitation ──────────────────────────────────────────────

type Passenger = { name: string; cabin: string; insurance: boolean };
type Booking = { to: string; passenger?: Passenger; paidAt?: number };

/** Bookings in progress, by the `requestState` that the client sends back with its answers. */
const bookings = new Map<string, Booking>();

function createServer(): McpServer {
  const server = new McpServer({ name: 'example', version: '1.0.0' }, { extensions: [events] });
  server.registerTool(
    'book-flight',
    {
      description: 'Book a flight',
      inputSchema: fromJsonSchema<{ to: string }>({
        type: 'object',
        properties: { to: { type: 'string', description: 'Destination city' } },
        required: ['to'],
      }),
    },
    ({ to }, ctx) => {
      const { requestState: state, inputResponses } = ctx.mcpReq as {
        requestState?: () => unknown;
        inputResponses?: Record<string, { action?: string; content?: unknown }>;
      };
      const id = String(state?.() ?? randomUUID().slice(0, 8));
      const booking = bookings.get(id) ?? { to };
      bookings.set(id, booking);

      const answer = inputResponses?.passenger ?? inputResponses?.payment;
      if (answer && answer.action !== 'accept') {
        return { content: [{ type: 'text', text: 'Booking cancelled.' }] };
      }
      if (inputResponses?.passenger) booking.passenger = answer?.content as Passenger;

      if (!booking.passenger) {
        return inputRequired({
          requestState: id,
          inputRequests: {
            passenger: inputRequired.elicit({
              message: `Who is flying to ${to}?`,
              requestedSchema: {
                type: 'object',
                properties: {
                  name: { type: 'string', description: 'Name as in the passport' },
                  cabin: {
                    type: 'string',
                    enum: ['economy', 'business'],
                    default: 'economy',
                    description: 'Cabin class',
                  },
                  insurance: {
                    type: 'boolean',
                    default: false,
                    description: 'Add travel insurance',
                  },
                },
                required: ['name'],
              },
            }),
          },
        });
      }
      if (!booking.paidAt || Date.now() < booking.paidAt) {
        return inputRequired({
          requestState: id,
          inputRequests: {
            payment: inputRequired.elicitUrl({
              message: 'Pay $240 to confirm the booking',
              url: `https://${HOST}/pay/${id}`,
            }),
          },
        });
      }
      const { name, cabin } = booking.passenger;
      return {
        content: [{ type: 'text', text: `Booked: ${name}, ${cabin} class to ${booking.to}.` }],
      };
    }
  );
  return server;
}

// ── HTTPS ────────────────────────────────────────────────────

const mcp = toNodeHandler(createMcpHandler(createServer, { legacy: 'reject' }));

https
  .createServer(
    {
      cert: readFileSync(process.env.TLS_CERT as string),
      key: readFileSync(process.env.TLS_KEY as string),
    },
    (req, res) => {
      // The payment page: opening it pays, after the time a person would need
      const booking = bookings.get(req.url?.match(/^\/pay\/(.+)$/)?.[1] ?? '');
      if (booking) {
        booking.paidAt ??= Date.now() + PAYMENT_MILLIS;
        res.end('Paid, you can close this page.');
        return;
      }
      void mcp(req, res);
    }
  )
  .listen(Number(process.env.PORT ?? 443), '127.0.0.1', () => {
    console.log(`Demo server running as https://${HOST}`);
  });
