#!/usr/bin/env npx ts-node
/**
 * Configurable MCP test server for E2E testing (MCP SDK v1, protocol
 * 2025-11-25 — the "legacy" era column of the protocol-version test matrix;
 * see index-v2.ts for the 2026-07-28 counterpart serving the same surface).
 *
 * Environment variables:
 *   PORT - HTTP port (default: 13456)
 *   PAGINATION_SIZE - items per page, 0 = no pagination (default: 0)
 *   LATENCY_MS - artificial latency in ms (default: 0)
 *   REQUIRE_AUTH - require Authorization header (default: false)
 *   EXPECTED_BEARER_TOKEN - with REQUIRE_AUTH, the exact token to demand (default: any)
 *   SCOPE_GATE_TOOL / SCOPE_GATE_SCOPE - answer tools/call of that tool (`*`: every request) with 403 insufficient_scope
 *     unless the bearer token was issued by this server's /token with that scope (default scope: files:write)
 *   NO_TOOLS - disable tools capability (default: false)
 *   NO_TASKS - serve tools but withhold the tasks capability, so --task/--detach
 *     must be refused rather than silently run synchronously (default: false)
 *   NO_RESOURCES - disable resources capability (default: false)
 *   NO_PROMPTS - disable prompts capability (default: false)
 *   NO_COMPLETIONS - withhold the completions capability, so completion-complete
 *     must be refused client-side instead of sent (default: false)
 *   WITH_SKILLS - declare the io.modelcontextprotocol/skills extension and expose
 *     the skill:// files as ordinary resources (default: false). The extension's
 *     own methods are 2026-07-28-only and live in index-v2.ts; serving them here
 *     would invent a dialect no server promises — this server exists so tests can
 *     prove the client refuses skills on a legacy connection.
 *   WITH_OTHER_EXTENSIONS - also declare extensions mcpc does not implement (MCP Apps)
 *     and one vendor extension it cannot know, so tests can pin how they are reported
 *     (default: false)
 *   WITH_ELICITATION - also serve the elicit-* tools, which ask the client for input
 *     (default: false)
 *
 * Control endpoints (for test manipulation):
 *   GET  /health - health check
 *   GET  /control/get-deleted-sessions - list session IDs that received DELETE
 *   GET  /control/get-active-sessions - list active MCP session IDs
 *   GET  /control/get-subscriptions - resource URIs subscribed per session
 *   GET  /control/get-client-capabilities - capabilities the client declared (latest tools/call)
 *   POST /control/fail-next?count=N - fail next N MCP requests
 *   POST /control/expire-session - expire current session
 *   POST /control/bump-counter - increment test://dynamic/counter + notify subscribers
 *   POST /control/notify-resource-updated?uri=U - send resources/updated to all sessions
 *   POST /control/reset - reset all control state
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  SubscribeRequestSchema,
  UnsubscribeRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
  CompleteRequestSchema,
  ListResourceTemplatesRequestSchema,
  GetTaskRequestSchema,
  GetTaskPayloadRequestSchema,
  ListTasksRequestSchema,
  CancelTaskRequestSchema,
  UrlElicitationRequiredError,
  ElicitResultSchema,
  type Task,
  type Result,
} from '@modelcontextprotocol/sdk/types.js';
import { randomUUID } from 'crypto';
import http from 'http';
import {
  TOOLS,
  ELICIT_TOOLS,
  ELICIT_DEMO_SCHEMA,
  ELICIT_UNSUPPORTED_SCHEMA,
  ELICIT_URL_MESSAGE,
  RESOURCES,
  RESOURCE_TEMPLATES,
  PROMPTS,
  computeSkillsFixtures,
  paginate,
  callTestTool,
  readTestResource,
  getTestPrompt,
  completeTestArgument,
  handleOAuthEndpoints,
  applyScopeGate,
  type ScopeGateConfig,
} from './fixtures.js';

// Configuration from environment
const PORT = parseInt(process.env.PORT || '13456', 10);
const PAGINATION_SIZE = parseInt(process.env.PAGINATION_SIZE || '0', 10);
const LATENCY_MS = parseInt(process.env.LATENCY_MS || '0', 10);
const REQUIRE_AUTH = process.env.REQUIRE_AUTH === 'true';
// With REQUIRE_AUTH, demand this exact bearer token rather than any well-formed one,
// so a test can prove a credential survived storage byte for byte.
const EXPECTED_BEARER_TOKEN = process.env.EXPECTED_BEARER_TOKEN || '';
const NO_TOOLS = process.env.NO_TOOLS === 'true';
// Serve tools but withhold the tasks capability, so `--task`/`--detach` must refuse
const NO_TASKS = process.env.NO_TASKS === 'true';
const NO_RESOURCES = process.env.NO_RESOURCES === 'true';
const NO_PROMPTS = process.env.NO_PROMPTS === 'true';
const NO_COMPLETIONS = process.env.NO_COMPLETIONS === 'true';
const WITH_SKILLS = process.env.WITH_SKILLS === 'true';
// Serve the tools that ask the client for input (elicit-*)
const WITH_ELICITATION = process.env.WITH_ELICITATION === 'true';
const WITH_OTHER_EXTENSIONS = process.env.WITH_OTHER_EXTENSIONS === 'true';
// OAuth client-credentials grant test endpoints (metadata + /token). Opt-in so
// other suites are unaffected. Expected credentials default to test values.
const WITH_OAUTH = process.env.WITH_OAUTH === 'true';
const OAUTH_CLIENT_ID = process.env.OAUTH_CLIENT_ID || 'test-client';
const OAUTH_CLIENT_SECRET = process.env.OAUTH_CLIENT_SECRET || 's3cr3t';
// When true, serve /token but NOT the .well-known metadata, so discovery fails and
// only an explicit --token-endpoint can locate the token endpoint.
const OAUTH_NO_METADATA = process.env.OAUTH_NO_METADATA === 'true';
// Step-up authorization fixture: SCOPE_GATE_TOOL calls need SCOPE_GATE_SCOPE (see applyScopeGate)
const SCOPE_GATE: ScopeGateConfig | undefined = process.env.SCOPE_GATE_TOOL
  ? {
      tool: process.env.SCOPE_GATE_TOOL,
      requiredScope: process.env.SCOPE_GATE_SCOPE || 'files:write',
    }
  : undefined;

// Control state (manipulated via /control/* endpoints)
let failNextCount = 0;
let sessionExpired = false;
const deletedSessions: string[] = [];

// Mutable counter resource state (bumped via /control/bump-counter)
let counterValue = 0;

// Client capabilities in effect for the latest tools/call (declared in `initialize`),
// so tests can check what mcpc advertises on the wire
let lastClientCapabilities: unknown = null;

// Resource URIs subscribed per MCP server instance (resources/subscribe)
const serverSubscriptions = new WeakMap<Server, Set<string>>();

// The task-augmented slow-task and elicit-task tools advertise optional task support
// (2025-11-25 experimental tasks — v1 server only; in 2026-07-28 tasks are the
// io.modelcontextprotocol/tasks extension, which index-v2.ts serves, and the
// per-tool `execution` hint no longer exists).
const V1_TOOLS = [...TOOLS, ...(WITH_ELICITATION ? ELICIT_TOOLS : [])].map((tool) =>
  tool.name === 'slow-task' || tool.name === 'elicit-task'
    ? { ...tool, execution: { taskSupport: 'optional' as const } }
    : tool
);

// Compute the effective skills resource list and content map at startup.
const { resources: SKILLS_RESOURCES, contents: SKILL_CONTENTS } =
  computeSkillsFixtures(WITH_SKILLS);

// Helper for artificial latency
async function maybeDelay(): Promise<void> {
  if (LATENCY_MS > 0) {
    await new Promise((resolve) => setTimeout(resolve, LATENCY_MS));
  }
}

// Helper to check if we should fail
function shouldFail(): boolean {
  if (failNextCount > 0) {
    failNextCount--;
    return true;
  }
  return false;
}

// Task store for async tool execution
interface TaskEntry {
  task: Task;
  result?: Result;
  abortController?: AbortController;
}
const taskStore = new Map<string, TaskEntry>();

// Active MCP server instances, keyed by session ID
const mcpServers = new Map<string, Server>();

/**
 * The tools that ask for input. elicit-demo and elicit-url ask on the stream of the call
 * (`relatedRequestId`), as the spec wants it; elicit-task asks after its call was answered,
 * on the standalone stream, and names the task in `_meta`.
 */
async function callElicitTool(
  server: Server,
  name: string,
  args: Record<string, unknown>,
  requestId: string | number
): Promise<{ content: { type: 'text'; text: string }[] }> {
  const text = (value: string): { content: { type: 'text'; text: string }[] } => ({
    content: [{ type: 'text', text: value }],
  });

  if (name === 'elicit-demo') {
    if (!server.getClientCapabilities()?.elicitation) {
      throw new Error('Client does not support form elicitation');
    }
    // Sent as a plain request: server.elicitInput() refuses to send an unsupported schema
    const result = await server.request(
      {
        method: 'elicitation/create',
        params: {
          mode: 'form',
          message: String(args.message ?? 'Test input'),
          requestedSchema: (args.unsupported
            ? ELICIT_UNSUPPORTED_SCHEMA
            : ELICIT_DEMO_SCHEMA) as typeof ELICIT_DEMO_SCHEMA,
        },
      },
      ElicitResultSchema,
      args.standalone ? {} : { relatedRequestId: requestId }
    );
    return text(JSON.stringify(result));
  }

  if (name === 'elicit-url') {
    const elicitationId = randomUUID();
    const params = {
      mode: 'url' as const,
      message: ELICIT_URL_MESSAGE,
      elicitationId,
      url: `http://localhost:${PORT}/challenge/${elicitationId}`,
    };
    if (!server.getClientCapabilities()?.elicitation?.url) {
      throw new UrlElicitationRequiredError([params]);
    }
    const result = await server.elicitInput(params, { relatedRequestId: requestId });
    if (result.action !== 'accept') return text(JSON.stringify(result));
    await new Promise((resolve) => setTimeout(resolve, Number(args.completeAfterMs ?? 500)));
    await server.notification({
      method: 'notifications/elicitation/complete',
      params: { elicitationId },
    });
    return text(JSON.stringify({ ...result, completed: true }));
  }

  const now = new Date().toISOString();
  const task: Task = {
    taskId: randomUUID(),
    status: 'working',
    ttl: null,
    createdAt: now,
    lastUpdatedAt: now,
    statusMessage: 'Starting...',
  };
  const entry: TaskEntry = { task };
  taskStore.set(task.taskId, entry);
  void (async () => {
    await new Promise((resolve) => setTimeout(resolve, Number(args.delayMs ?? 500)));
    const answer = await server
      .elicitInput({
        message: 'The task needs input to continue',
        requestedSchema: ELICIT_DEMO_SCHEMA,
        _meta: { 'io.modelcontextprotocol/related-task': { taskId: task.taskId } },
      })
      .then(JSON.stringify, (error: Error) => `failed: ${error.message}`);
    entry.result = text(answer);
    task.status = 'completed';
    task.statusMessage = 'Done';
    task.lastUpdatedAt = new Date().toISOString();
  })();
  return { task } as unknown as { content: { type: 'text'; text: string }[] };
}

// Create a new MCP server instance (one per session)
function createMcpServer(): Server {
  // Build capabilities based on env config
  const capabilities: Record<string, unknown> = {
    logging: {},
  };
  if (!NO_TOOLS) {
    capabilities.tools = { listChanged: true };
    if (!NO_TASKS) {
      capabilities.tasks = {
        list: {},
        cancel: {},
        requests: { tools: { call: {} } },
      };
    }
  }
  if (!NO_RESOURCES) {
    capabilities.resources = { subscribe: true, listChanged: true };
  }
  if (!NO_PROMPTS) {
    capabilities.prompts = { listChanged: true };
  }
  if (!NO_COMPLETIONS) {
    capabilities.completions = {};
  }
  // Declare the Skills extension, as an out-of-era server might. Its methods are
  // not served here (see the header) — the client is expected to refuse them on a
  // 2025-era connection rather than try.
  if (WITH_SKILLS && !NO_RESOURCES) {
    capabilities.extensions = {
      ...((capabilities.extensions as Record<string, unknown>) || {}),
      'io.modelcontextprotocol/skills': {},
    };
  }

  // Extensions beyond the ones mcpc implements. A server declares what it serves on its
  // own terms, so the client has to name these without offering commands for them.
  if (WITH_OTHER_EXTENSIONS) {
    capabilities.extensions = {
      ...((capabilities.extensions as Record<string, unknown>) || {}),
      'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
      'com.example/widgets': {},
    };
  }

  const server = new Server(
    {
      name: 'e2e-test-server',
      version: '1.0.0',
      description: 'A fake MCP server that exists only to exercise the mcpc CLI.',
      websiteUrl: 'https://example.com/e2e-test-server',
    },
    {
      capabilities,
      instructions:
        'E2E test server for mcpc. Provides sample tools, resources, and prompts for testing.',
    }
  );

  // Tools (only register handlers if capability is enabled)
  if (!NO_TOOLS) {
    server.setRequestHandler(ListToolsRequestSchema, async (request) => {
      await maybeDelay();
      if (shouldFail()) {
        throw new Error('Simulated failure');
      }

      const { items, nextCursor } = paginate(V1_TOOLS, request.params?.cursor, PAGINATION_SIZE);
      return { tools: items, nextCursor };
    });

    server.setRequestHandler(CallToolRequestSchema, async (request, { requestId }) => {
      lastClientCapabilities = server.getClientCapabilities() ?? null;
      await maybeDelay();
      if (shouldFail()) {
        throw new Error('Simulated failure');
      }

      const { name, arguments: args } = request.params;

      if (name === 'slow-task' && request.params.task) {
        // Task-augmented execution: create task and run in background
        const ms = Number(args?.ms || 3000);
        const steps = Number(args?.steps || 3);
        const taskId = randomUUID();
        const now = new Date().toISOString();
        const task: Task = {
          taskId,
          status: 'working',
          ttl: null,
          createdAt: now,
          lastUpdatedAt: now,
          statusMessage: 'Starting...',
        };
        const abortController = new AbortController();
        taskStore.set(taskId, { task, abortController });

        // Run the work in background
        void (async () => {
          const stepDuration = ms / steps;
          for (let i = 1; i <= steps; i++) {
            await new Promise((resolve) => setTimeout(resolve, stepDuration));
            if (abortController.signal.aborted) {
              return;
            }
            const entry = taskStore.get(taskId);
            if (entry) {
              entry.task.status = i < steps ? 'working' : 'completed';
              entry.task.statusMessage =
                i < steps ? `Processing step ${i}/${steps}` : `Done (${steps} steps)`;
              entry.task.lastUpdatedAt = new Date().toISOString();
              if (i === steps) {
                entry.result = {
                  content: [
                    {
                      type: 'text',
                      text: `Completed ${steps} steps in ${ms}ms`,
                    },
                  ],
                };
              }
            }
          }
        })();

        // Return CreateTaskResult immediately
        return { task } as unknown as { content: { type: string; text: string }[] };
      }

      if (WITH_ELICITATION && name.startsWith('elicit-')) {
        return callElicitTool(server, name, args ?? {}, requestId);
      }

      return callTestTool(name, args);
    });

    // Task management handlers. Skipped under NO_TASKS: the SDK refuses to register a
    // handler for a capability the server did not declare.
    if (!NO_TASKS) {
      server.setRequestHandler(GetTaskRequestSchema, async (request) => {
        const { taskId } = request.params;
        const entry = taskStore.get(taskId);
        if (!entry) {
          throw new Error(`Task not found: ${taskId}`);
        }
        return entry.task;
      });

      server.setRequestHandler(GetTaskPayloadRequestSchema, async (request) => {
        const { taskId } = request.params;
        const entry = taskStore.get(taskId);
        if (!entry) {
          throw new Error(`Task not found: ${taskId}`);
        }
        // Block until task reaches terminal state
        while (entry.task.status === 'working' || entry.task.status === 'input_required') {
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        if (entry.result) {
          return entry.result;
        }
        throw new Error(`Task ${taskId} has no result (status: ${entry.task.status})`);
      });

      server.setRequestHandler(ListTasksRequestSchema, async () => {
        const allTasks = Array.from(taskStore.values()).map((e) => e.task);
        return { tasks: allTasks };
      });

      server.setRequestHandler(CancelTaskRequestSchema, async (request) => {
        const { taskId } = request.params;
        const entry = taskStore.get(taskId);
        if (!entry) {
          throw new Error(`Task not found: ${taskId}`);
        }
        if (
          entry.task.status === 'completed' ||
          entry.task.status === 'failed' ||
          entry.task.status === 'cancelled'
        ) {
          throw new Error(`Cannot cancel task in terminal state: ${entry.task.status}`);
        }
        entry.task.status = 'cancelled';
        entry.task.lastUpdatedAt = new Date().toISOString();
        entry.abortController?.abort();
        return entry.task;
      });
    } // end if (!NO_TASKS)
  } // end if (!NO_TOOLS)

  // Resources (only register handlers if capability is enabled)
  if (!NO_RESOURCES) {
    server.setRequestHandler(ListResourcesRequestSchema, async (request) => {
      await maybeDelay();
      if (shouldFail()) {
        throw new Error('Simulated failure');
      }

      // Combine standard test resources with skill resources (when enabled)
      // so listResources can drive the skills resource-scan fallback path.
      const all = [...RESOURCES, ...SKILLS_RESOURCES];
      const { items, nextCursor } = paginate(all, request.params?.cursor, PAGINATION_SIZE);
      return { resources: items, nextCursor };
    });

    server.setRequestHandler(ListResourceTemplatesRequestSchema, async (request) => {
      await maybeDelay();
      if (shouldFail()) {
        throw new Error('Simulated failure');
      }

      const { items, nextCursor } = paginate(
        RESOURCE_TEMPLATES,
        request.params?.cursor,
        PAGINATION_SIZE
      );
      return { resourceTemplates: items, nextCursor };
    });

    server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
      await maybeDelay();
      if (shouldFail()) {
        throw new Error('Simulated failure');
      }

      const { uri } = request.params;
      const contents = readTestResource(uri, counterValue, SKILL_CONTENTS);
      if (!contents) {
        throw new Error(`Resource not found: ${uri}`);
      }
      return contents;
    });

    // Resource subscriptions (resources/subscribe, resources/unsubscribe).
    // Subscribed URIs are tracked per server instance so control endpoints can
    // send notifications/resources/updated to the right sessions.
    const subscribedUris = new Set<string>();
    server.setRequestHandler(SubscribeRequestSchema, async (request) => {
      await maybeDelay();
      if (shouldFail()) {
        throw new Error('Simulated failure');
      }

      const { uri } = request.params;
      const known = [...RESOURCES, ...SKILLS_RESOURCES].some((r) => r.uri === uri);
      if (!known) {
        throw new Error(`Resource not found: ${uri}`);
      }
      subscribedUris.add(uri);
      return {};
    });

    server.setRequestHandler(UnsubscribeRequestSchema, async (request) => {
      await maybeDelay();
      if (shouldFail()) {
        throw new Error('Simulated failure');
      }

      subscribedUris.delete(request.params.uri);
      return {};
    });
    serverSubscriptions.set(server, subscribedUris);
  } // end if (!NO_RESOURCES)

  // Prompts (only register handlers if capability is enabled)
  if (!NO_PROMPTS) {
    server.setRequestHandler(ListPromptsRequestSchema, async (request) => {
      await maybeDelay();
      if (shouldFail()) {
        throw new Error('Simulated failure');
      }

      const { items, nextCursor } = paginate(PROMPTS, request.params?.cursor, PAGINATION_SIZE);
      return { prompts: items, nextCursor };
    });

    server.setRequestHandler(GetPromptRequestSchema, async (request) => {
      await maybeDelay();
      if (shouldFail()) {
        throw new Error('Simulated failure');
      }

      const { name, arguments: args } = request.params;
      const prompt = getTestPrompt(name, args);
      if (!prompt) {
        throw new Error(`Prompt not found: ${name}`);
      }
      return prompt;
    });
  } // end if (!NO_PROMPTS)

  // Completions for the shared prompts and resource templates (the SDK refuses the
  // handler unless the capability above is declared)
  if (!NO_COMPLETIONS) {
    server.setRequestHandler(CompleteRequestSchema, async (request) => {
      await maybeDelay();
      if (shouldFail()) {
        throw new Error('Simulated failure');
      }

      const { ref, argument, context } = request.params;
      const result = completeTestArgument(ref, argument, context);
      if (!result) {
        throw new Error(`Nothing to complete for ${JSON.stringify(ref)} argument ${argument.name}`);
      }
      return result;
    });
  }

  return server;
}

// Create HTTP server with MCP transport and control endpoints
async function main() {
  const transports = new Map<string, StreamableHTTPServerTransport>();

  const httpServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://localhost:${PORT}`);

    // Health check
    if (url.pathname === '/health' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }

    // Control endpoints
    if (url.pathname.startsWith('/control/')) {
      const action = url.pathname.slice('/control/'.length);

      // GET endpoints
      if (req.method === 'GET') {
        if (action === 'get-deleted-sessions') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ deletedSessions }));
          return;
        }
        if (action === 'get-active-sessions') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ activeSessions: Array.from(transports.keys()) }));
          return;
        }
        if (action === 'get-client-capabilities') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ capabilities: lastClientCapabilities }));
          return;
        }
        if (action === 'get-subscriptions') {
          // Resource URIs subscribed per active MCP session
          const subscriptions: Record<string, string[]> = {};
          for (const [sessionId, server] of mcpServers) {
            subscriptions[sessionId] = Array.from(serverSubscriptions.get(server) ?? []);
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ subscriptions }));
          return;
        }
        res.writeHead(404);
        res.end('Unknown control action');
        return;
      }

      if (req.method !== 'POST') {
        res.writeHead(405);
        res.end('Method not allowed');
        return;
      }

      switch (action) {
        case 'fail-next': {
          const count = parseInt(url.searchParams.get('count') || '1', 10);
          failNextCount = count;
          res.writeHead(200);
          res.end(`Will fail next ${count} requests`);
          return;
        }

        case 'expire-session':
          sessionExpired = true;
          res.writeHead(200);
          res.end('Session marked as expired');
          return;

        case 'reset':
          failNextCount = 0;
          sessionExpired = false;
          deletedSessions.length = 0;
          counterValue = 0;
          lastClientCapabilities = null;
          res.writeHead(200);
          res.end('State reset');
          return;

        case 'notify-tools-changed':
          await Promise.all([...mcpServers.values()].map((s) => s.sendToolListChanged()));
          res.writeHead(200);
          res.end('Sent tools/list_changed notification');
          return;

        case 'notify-prompts-changed':
          await Promise.all([...mcpServers.values()].map((s) => s.sendPromptListChanged()));
          res.writeHead(200);
          res.end('Sent prompts/list_changed notification');
          return;

        case 'notify-resources-changed':
          await Promise.all([...mcpServers.values()].map((s) => s.sendResourceListChanged()));
          res.writeHead(200);
          res.end('Sent resources/list_changed notification');
          return;

        case 'bump-counter': {
          // Increment the counter resource and notify sessions subscribed to it
          counterValue++;
          const uri = 'test://dynamic/counter';
          await Promise.all(
            [...mcpServers.values()]
              .filter((s) => serverSubscriptions.get(s)?.has(uri))
              .map((s) => s.sendResourceUpdated({ uri }).catch(() => {}))
          );
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ counter: counterValue }));
          return;
        }

        case 'notify-resource-updated': {
          // Fault injection: send notifications/resources/updated to ALL sessions,
          // regardless of server-side subscription state (exercises client filtering)
          const uri = url.searchParams.get('uri') || 'test://dynamic/counter';
          await Promise.all(
            [...mcpServers.values()].map((s) => s.sendResourceUpdated({ uri }).catch(() => {}))
          );
          res.writeHead(200);
          res.end(`Sent resources/updated for ${uri}`);
          return;
        }

        default:
          res.writeHead(404);
          res.end('Unknown control action');
          return;
      }
    }

    // OAuth client-credentials endpoints (opt-in via WITH_OAUTH). These must be
    // reachable without a Bearer token, so they precede the REQUIRE_AUTH check.
    if (WITH_OAUTH) {
      const handled = await handleOAuthEndpoints(req, res, url, {
        port: PORT,
        clientId: OAUTH_CLIENT_ID,
        clientSecret: OAUTH_CLIENT_SECRET,
        noMetadata: OAUTH_NO_METADATA,
        authCode: process.env.OAUTH_AUTH_CODE === 'true',
      });
      if (handled) {
        return;
      }
    }

    // Auth check
    if (REQUIRE_AUTH) {
      const auth = req.headers.authorization;
      if (!auth || !auth.startsWith('Bearer ')) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
      if (EXPECTED_BEARER_TOKEN && auth.slice('Bearer '.length) !== EXPECTED_BEARER_TOKEN) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized: unexpected token' }));
        return;
      }
    }

    // Session expiration check
    if (sessionExpired) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Session expired' }));
      return;
    }

    // MCP endpoint
    if (url.pathname === '/' || url.pathname === '/mcp') {
      // Handle MCP requests via StreamableHTTPServerTransport
      const mcpSessionId = req.headers['mcp-session-id'] as string | undefined;

      // Handle DELETE first (session termination) - must check before regular session lookup
      if (req.method === 'DELETE') {
        if (mcpSessionId && transports.has(mcpSessionId)) {
          const oldTransport = transports.get(mcpSessionId)!;
          await oldTransport.close();
          transports.delete(mcpSessionId);
          mcpServers.delete(mcpSessionId);
          deletedSessions.push(mcpSessionId);
        }
        res.writeHead(200);
        res.end();
        return;
      }

      let transport: StreamableHTTPServerTransport;

      if (mcpSessionId && transports.has(mcpSessionId)) {
        transport = transports.get(mcpSessionId)!;
      } else if (req.method === 'POST' && !mcpSessionId) {
        // New session - create a fresh Server + transport per connection
        const sessionServer = createMcpServer();
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () =>
            `e2e-session-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          onsessioninitialized: (newSessionId) => {
            transports.set(newSessionId, transport);
            mcpServers.set(newSessionId, sessionServer);
          },
        });

        // Connect the fresh server instance to the transport
        // Type assertion needed due to exactOptionalPropertyTypes incompatibility with MCP SDK
        // @ts-ignore
        await sessionServer.connect(transport as Parameters<typeof sessionServer.connect>[0]);
      } else if (mcpSessionId && !transports.has(mcpSessionId)) {
        // Session ID provided but not found - per MCP spec, return 404
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Session ID ${mcpSessionId} not found` }));
        return;
      } else {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid request' }));
        return;
      }

      // Step-up authorization fixture: 403 insufficient_scope for the gated tool
      let parsedBody: unknown;
      if (SCOPE_GATE && req.method === 'POST') {
        const gate = await applyScopeGate(req, res, SCOPE_GATE);
        if (gate.handled) return;
        parsedBody = gate.parsedBody;
      }

      // Let transport handle the request
      await transport.handleRequest(req, res, parsedBody);
      return;
    }

    // 404 for unknown paths
    res.writeHead(404);
    res.end('Not found');
  });

  httpServer.listen(PORT, () => {
    console.log(`E2E test server running on http://localhost:${PORT}`);
    console.log(
      `  Pagination: ${PAGINATION_SIZE > 0 ? `${PAGINATION_SIZE} items/page` : 'disabled'}`
    );
    console.log(`  Latency: ${LATENCY_MS}ms`);
    console.log(`  Auth required: ${REQUIRE_AUTH}`);
    if (NO_TOOLS) console.log(`  Tools: DISABLED`);
    if (NO_RESOURCES) console.log(`  Resources: DISABLED`);
    if (NO_PROMPTS) console.log(`  Prompts: DISABLED`);
    if (NO_COMPLETIONS) console.log(`  Completions: DISABLED`);
    if (WITH_SKILLS) {
      console.log(`  Skills: resources only (the extension's methods are 2026-07-28-only)`);
    }
  });

  // Graceful shutdown
  process.on('SIGTERM', () => {
    console.log('Shutting down...');
    httpServer.close();
    process.exit(0);
  });

  process.on('SIGINT', () => {
    console.log('Shutting down...');
    httpServer.close();
    process.exit(0);
  });
}

main().catch((error) => {
  console.error('Server error:', error);
  process.exit(1);
});
