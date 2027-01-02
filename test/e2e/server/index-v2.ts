#!/usr/bin/env npx tsx
/**
 * Configurable MCP test server for E2E testing (MCP SDK v2, protocol
 * 2026-07-28 — the "modern" era column of the protocol-version test matrix;
 * see index.ts for the 2025-11-25 counterpart serving the same surface).
 *
 * Serves the same tools, resources, prompts, skills, and control endpoints as
 * index.ts (shared via fixtures.ts), over the stateless 2026-07-28 protocol:
 * no sessions, per-request identity `_meta`, and `subscriptions/listen`
 * streams instead of `resources/subscribe` + unsolicited notifications.
 *
 * Environment variables: same as index.ts, plus
 *   LEGACY_MODE - how 2025-era requests are answered (default: reject)
 *     reject    - v2-only strict mode: legacy requests get the
 *                 unsupported-protocol-version error, proving that clients
 *                 talk pure 2026-07-28 to this server
 *     stateless - serve 2025-era requests statelessly (no session IDs)
 *   WITH_EVENTS - declare the io.modelcontextprotocol/events extension with the event
 *                 types of events.ts, driven by the emit-event and forget-events controls,
 *                 and with a webhook receiver at /webhook/*
 *   WITH_ELICITATION - also serve the elicit-* tools, which ask the client for input
 *   NO_TASKS    - withhold the io.modelcontextprotocol/tasks extension, so
 *                 --task/--detach must refuse and slow-task runs synchronously
 *
 * Tasks: this server declares the 2026-07-28 Tasks extension and answers a
 * `slow-task` call from a declaring client with a task handle
 * (`resultType: "task"`), then serves `tasks/get`, `tasks/cancel` and
 * `tasks/update` for it — the server-directed model of the extension, where
 * the client never asks for a task. SDK 2.3.0 serves the three `tasks/*`
 * methods once they are registered with explicit schemas (and checks their
 * `Mcp-Name` header itself), but it insists on a `content` array in every
 * `tools/call` result, which a CreateTaskResult does not have — so that one
 * answer is served in front of the SDK handler, at the HTTP level.
 *
 * Control endpoints: same as index.ts where applicable, plus
 * `get-task-routing` (GET) — the `Mcp-Name` header the latest tasks/* requests
 * carried, so a suite can check the routing header the spec requires.
 * Session-oriented endpoints (get-active-sessions, get-deleted-sessions,
 * get-subscriptions, expire-session) respond with 501 — the 2026-07-28
 * protocol has no session state; suites that need them are legacy-era-specific.
 */

import {
  McpServer,
  createMcpHandler,
  ProtocolError,
  MissingRequiredClientCapabilityError,
  INVALID_PARAMS,
  INTERNAL_ERROR,
  CLIENT_CAPABILITIES_META_KEY,
  inputRequired,
  type CallToolResult,
  type InputRequiredResult,
  type McpRequestContext,
  type ServerCapabilities,
} from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import http from 'http';
import { randomUUID } from 'crypto';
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
  passthroughSchema,
  paginate,
  callTestTool,
  readTestResource,
  getTestPrompt,
  completeTestArgument,
  handleOAuthEndpoints,
  applyScopeGate,
  type ScopeGateConfig,
} from './fixtures.js';
import { createTestEvents } from './events.js';

// Configuration from environment (same variables as index.ts)
const PORT = parseInt(process.env.PORT || '13456', 10);
const PAGINATION_SIZE = parseInt(process.env.PAGINATION_SIZE || '0', 10);
const LATENCY_MS = parseInt(process.env.LATENCY_MS || '0', 10);
const REQUIRE_AUTH = process.env.REQUIRE_AUTH === 'true';
// With REQUIRE_AUTH, demand this exact bearer token rather than any well-formed one,
// so a test can prove a credential survived storage byte for byte.
const EXPECTED_BEARER_TOKEN = process.env.EXPECTED_BEARER_TOKEN || '';
const NO_TOOLS = process.env.NO_TOOLS === 'true';
const NO_RESOURCES = process.env.NO_RESOURCES === 'true';
const NO_PROMPTS = process.env.NO_PROMPTS === 'true';
// Withhold the Tasks extension, so `--task`/`--detach` must refuse
const NO_TASKS = process.env.NO_TASKS === 'true';
const NO_COMPLETIONS = process.env.NO_COMPLETIONS === 'true';
const WITH_SKILLS = process.env.WITH_SKILLS === 'true';
const testEvents = process.env.WITH_EVENTS === 'true' ? createTestEvents(PORT) : undefined;
// Serve the tools that ask the client for input (elicit-*)
const WITH_ELICITATION = process.env.WITH_ELICITATION === 'true';
const WITH_OTHER_EXTENSIONS = process.env.WITH_OTHER_EXTENSIONS === 'true';
const SKILLS_TAMPER = process.env.SKILLS_TAMPER;
const WITH_OAUTH = process.env.WITH_OAUTH === 'true';
const OAUTH_CLIENT_ID = process.env.OAUTH_CLIENT_ID || 'test-client';
const OAUTH_CLIENT_SECRET = process.env.OAUTH_CLIENT_SECRET || 's3cr3t';
const OAUTH_NO_METADATA = process.env.OAUTH_NO_METADATA === 'true';
// Step-up authorization fixture: SCOPE_GATE_TOOL calls need SCOPE_GATE_SCOPE (see applyScopeGate)
const SCOPE_GATE: ScopeGateConfig | undefined = process.env.SCOPE_GATE_TOOL
  ? {
      tool: process.env.SCOPE_GATE_TOOL,
      requiredScope: process.env.SCOPE_GATE_SCOPE || 'files:write',
    }
  : undefined;
const LEGACY_MODE = process.env.LEGACY_MODE === 'stateless' ? 'stateless' : 'reject';

// Control state (manipulated via /control/* endpoints). Module-level so it is
// shared across the per-request server instances the factory creates.
let failNextCount = 0;

// Client capabilities from the `_meta` envelope of the latest tools/call, so tests can
// check that mcpc declares its extensions on every request, not just server/discover
let lastClientCapabilities: unknown = null;

// Mutable counter resource state (bumped via /control/bump-counter)
let counterValue = 0;

// ---------------------------------------------------------------------------
// Tasks extension (io.modelcontextprotocol/tasks, MCP 2026-07-28)
// ---------------------------------------------------------------------------

const TASKS_EXTENSION_KEY = 'io.modelcontextprotocol/tasks';
const PROTOCOL_VERSION = '2026-07-28';
/** Polling cadence handed to clients — short, so suites finish fast. */
const TASK_POLL_INTERVAL_MS = 200;

type TaskStatus = 'working' | 'input_required' | 'completed' | 'failed' | 'cancelled';

/** A task in the extension's flat shape, with the status-specific payload inlined. */
interface ExtensionTask {
  taskId: string;
  status: TaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs: number;
  result?: { content: Array<{ type: 'text'; text: string }> };
  error?: { code: number; message: string };
  inputRequests?: Record<string, unknown>;
}

interface TaskEntry {
  task: ExtensionTask;
  abort: AbortController;
  /** Resolves the wait of a task parked in input_required (tasks/update). */
  resumeInput?: (responses?: Record<string, unknown>) => void;
}

const taskStore = new Map<string, TaskEntry>();

// The Mcp-Name routing header of the latest tasks/* requests, newest last (the spec
// requires it to carry params.taskId), for the get-task-routing control endpoint
const taskRoutingLog: { method: string; taskId: string; mcpName: string | null }[] = [];
const TASK_ROUTING_LOG_SIZE = 20;

const isTerminal = (status: TaskStatus): boolean =>
  status === 'completed' || status === 'failed' || status === 'cancelled';

function touch(entry: TaskEntry, patch: Partial<ExtensionTask>): void {
  Object.assign(entry.task, patch, { lastUpdatedAt: new Date().toISOString() });
}

/**
 * Start `slow-task` as a task: `steps` progress steps spread over `ms`, then the same
 * result the synchronous tool returns. With `needsInput`, the task parks in
 * `input_required` after the first step, asking for a name, until `tasks/update` answers
 * or `tasks/cancel` ends it. With `immediate`, the task is handed out already completed:
 * the seed a client receives carries no result (a `CreateTaskResult` never does), so the
 * client has to fetch the outcome with `tasks/get`.
 */
function startSlowTask(args: Record<string, unknown>): ExtensionTask {
  const ms = Number(args.ms || 3000);
  const steps = Number(args.steps || 3);
  const needsInput = args.needsInput === true;
  const immediate = args.immediate === true;
  const now = new Date().toISOString();
  const task: ExtensionTask = {
    taskId: randomUUID(),
    status: 'working',
    statusMessage: 'Starting...',
    createdAt: now,
    lastUpdatedAt: now,
    ttlMs: 300_000,
    pollIntervalMs: TASK_POLL_INTERVAL_MS,
  };
  const entry: TaskEntry = { task, abort: new AbortController() };
  taskStore.set(task.taskId, entry);

  if (immediate) {
    touch(entry, {
      status: 'completed',
      statusMessage: 'Done before the task was handed out',
      result: { content: [{ type: 'text', text: 'Completed immediately' }] },
    });
    return task;
  }

  void (async () => {
    const stepDuration = ms / steps;
    for (let i = 1; i <= steps; i++) {
      await new Promise((resolve) => setTimeout(resolve, stepDuration));
      if (entry.abort.signal.aborted) return;
      if (i === 1 && needsInput) {
        touch(entry, {
          status: 'input_required',
          statusMessage: 'Waiting for a name',
          inputRequests: {
            name: {
              method: 'elicitation/create',
              params: {
                mode: 'form',
                message: 'Please enter your name.',
                requestedSchema: {
                  type: 'object',
                  properties: { name: { type: 'string' } },
                  required: ['name'],
                },
              },
            },
          },
        });
        await new Promise<void>((resolve) => {
          entry.resumeInput = () => resolve();
        });
        if (entry.abort.signal.aborted) return;
        touch(entry, { status: 'working', statusMessage: 'Name received' });
        delete entry.task.inputRequests;
      }
      if (i < steps) {
        touch(entry, { statusMessage: `Processing step ${i}/${steps}` });
      } else {
        touch(entry, {
          status: 'completed',
          statusMessage: `Done (${steps} steps)`,
          result: { content: [{ type: 'text', text: `Completed ${steps} steps in ${ms}ms` }] },
        });
      }
    }
  })();

  return task;
}

/**
 * Start `elicit-task`: asks for input after `delayMs`, and completes with the answer.
 */
function startElicitTask(args: Record<string, unknown>): ExtensionTask {
  const now = new Date().toISOString();
  const task: ExtensionTask = {
    taskId: randomUUID(),
    status: 'working',
    createdAt: now,
    lastUpdatedAt: now,
    ttlMs: 300_000,
    pollIntervalMs: TASK_POLL_INTERVAL_MS,
  };
  const entry: TaskEntry = { task, abort: new AbortController() };
  taskStore.set(task.taskId, entry);
  void (async () => {
    await new Promise((resolve) => setTimeout(resolve, Number(args.delayMs ?? 500)));
    if (entry.abort.signal.aborted) return;
    const answered = new Promise<Record<string, unknown> | undefined>((resolve) => {
      entry.resumeInput = resolve;
    });
    touch(entry, {
      status: 'input_required',
      inputRequests: {
        details: inputRequired.elicit({
          message: 'The task needs input to continue',
          requestedSchema: ELICIT_DEMO_SCHEMA,
        }),
      },
    });
    const responses = await answered;
    if (entry.abort.signal.aborted) return;
    delete entry.task.inputRequests;
    touch(entry, {
      status: 'completed',
      result: { content: [{ type: 'text', text: JSON.stringify(responses?.details) }] },
    });
  })();
  return task;
}

/** When the browser steps of elicit-url are finished, by the `requestState` of the call. */
const urlStepsDoneAt = new Map<string, number>();

/**
 * The tools that ask for input in the middle of a call. On 2026-07-28 that is an
 * `input_required` result, and the client repeats the call with the answers.
 */
function callElicitTool(params: {
  name: string;
  arguments?: Record<string, unknown> | undefined;
  inputResponses?: Record<string, unknown> | undefined;
  requestState?: string | undefined;
}): CallToolResult | InputRequiredResult {
  const args = params.arguments ?? {};
  const answer = params.inputResponses?.details as { action?: string } | undefined;
  const text = (value: unknown): CallToolResult => ({
    content: [{ type: 'text', text: JSON.stringify(value) }],
  });

  if (params.name === 'elicit-demo') {
    if (answer) return text(answer);
    return inputRequired({
      inputRequests: {
        details: inputRequired.elicit({
          message: String(args.message ?? 'Test input'),
          requestedSchema: (args.unsupported
            ? ELICIT_UNSUPPORTED_SCHEMA
            : ELICIT_DEMO_SCHEMA) as typeof ELICIT_DEMO_SCHEMA,
        }),
      },
    });
  }

  if (params.name === 'elicit-url') {
    if (answer && answer.action !== 'accept') return text(answer);
    const requestState = params.requestState ?? randomUUID();
    if (answer) {
      const doneAt =
        urlStepsDoneAt.get(requestState) ?? Date.now() + Number(args.completeAfterMs ?? 500);
      urlStepsDoneAt.set(requestState, doneAt);
      if (Date.now() >= doneAt) return text({ ...answer, completed: true });
    }
    return inputRequired({
      requestState,
      inputRequests: {
        details: inputRequired.elicitUrl({
          message: ELICIT_URL_MESSAGE,
          url: `http://localhost:${PORT}/challenge/${requestState}`,
        }),
      },
    });
  }

  throw new ProtocolError(INVALID_PARAMS, `${params.name} runs only as a task`);
}

/** A JSON-RPC result response the way the 2026-07-28 transport expects it. */
function jsonRpcResult(id: unknown, result: Record<string, unknown>): Response {
  return Response.json(
    { jsonrpc: '2.0', id, result },
    { headers: { 'mcp-protocol-version': PROTOCOL_VERSION } }
  );
}

/** A JSON-RPC error response (HTTP 200: the error is at the JSON-RPC layer). */
function jsonRpcError(id: unknown, code: number, message: string, data?: unknown): Response {
  return Response.json(
    { jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } },
    { headers: { 'mcp-protocol-version': PROTOCOL_VERSION } }
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Answer a `slow-task` or `elicit-task` call from a client that declares the Tasks extension with a task
 * handle, or return `undefined` to let the SDK handler take the request.
 *
 * This is the one piece of the extension served outside the SDK: a `tools/call` handler
 * may return `resultType: "task"`, but the SDK then validates the result as a tool result
 * and fills in a `content` array — which a spec-shaped CreateTaskResult does not carry and
 * mcpc must never come to rely on. The `tasks/*` methods are served by the SDK, see
 * createTestServer(). A client that did not declare the extension falls through to the
 * SDK's synchronous tool: a server MUST NOT hand a task to such a client.
 */
async function serveTasksExtension(request: Request): Promise<Response | undefined> {
  if (NO_TASKS || NO_TOOLS || request.method !== 'POST') return undefined;

  let message: unknown;
  try {
    message = await request.clone().json();
  } catch {
    return undefined;
  }
  if (!isRecord(message) || message.method !== 'tools/call') return undefined;
  const params = isRecord(message.params) ? message.params : {};
  const isElicitTask = WITH_ELICITATION && params.name === 'elicit-task';
  if (params.name !== 'slow-task' && !isElicitTask) return undefined;
  const meta = isRecord(params._meta) ? params._meta : {};
  const clientCapabilities = meta[CLIENT_CAPABILITIES_META_KEY];
  const declared =
    isRecord(clientCapabilities) &&
    isRecord(clientCapabilities.extensions) &&
    clientCapabilities.extensions[TASKS_EXTENSION_KEY] !== undefined;
  if (!declared) return undefined;

  // The server decides per call; here every slow-task call from a declaring client
  // becomes a task.
  lastClientCapabilities = clientCapabilities;
  await maybeDelay();
  if (shouldFail()) return jsonRpcError(message.id, INTERNAL_ERROR, 'Simulated failure');
  // A CreateTaskResult is the bare Task: the status payload (result, error,
  // inputRequests) belongs to tasks/get, so hand out the seed without it.
  const {
    result: _result,
    error: _error,
    inputRequests: _inputRequests,
    ...seed
  } = (isElicitTask ? startElicitTask : startSlowTask)(
    isRecord(params.arguments) ? params.arguments : {}
  );
  return jsonRpcResult(message.id, { resultType: 'task', ...seed });
}

// Compute the effective skills resource list and content map at startup.
const {
  resources: SKILLS_RESOURCES,
  contents: SKILL_CONTENTS,
  skills: SKILLS,
  directories: SKILL_DIRECTORIES,
} = computeSkillsFixtures(WITH_SKILLS, SKILLS_TAMPER);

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

// Create a new MCP server instance. createMcpHandler calls this once per HTTP
// request (the stateless 2026-07-28 serving model), so it must be cheap and
// all mutable state must live at module level. `ctx` carries the HTTP request
// the instance serves, when it is created for one.
function createTestServer(ctx?: McpRequestContext): McpServer {
  // Build capabilities based on env config. No `tasks` capability: the
  // 2025-11-25 experimental tasks moved to the io.modelcontextprotocol/tasks
  // extension in 2026-07-28, declared under `extensions` below.
  const capabilities: ServerCapabilities = {
    logging: {},
  };
  if (!NO_TOOLS) {
    capabilities.tools = { listChanged: true };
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
  // Declare the Skills extension, with directory reads, when skills are served.
  // Skills are modern-era only: the extension is specified against 2026-07-28 and
  // later, so index.ts (2025-11-25) serves none.
  if (WITH_SKILLS && !NO_RESOURCES) {
    capabilities.extensions = { 'io.modelcontextprotocol/skills': { directoryRead: true } };
  }

  // Declare the Tasks extension (served by the HTTP-level tasks layer, see above) unless
  // a suite asked for a server without task support.
  if (!NO_TOOLS && !NO_TASKS) {
    capabilities.extensions = {
      ...((capabilities.extensions as Record<string, unknown>) || {}),
      [TASKS_EXTENSION_KEY]: {},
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

  // Only McpServer takes extensions; everything else is registered on the server inside it
  const mcpServer = new McpServer(
    {
      name: 'e2e-test-server',
      version: '2.0.0',
      description: 'A fake MCP server that exists only to exercise the mcpc CLI.',
      websiteUrl: 'https://example.com/e2e-test-server',
    },
    {
      capabilities,
      ...(testEvents && { extensions: [testEvents.extension] }),
      instructions:
        'E2E test server for mcpc. Provides sample tools, resources, and prompts for testing.',
    }
  );
  const { server } = mcpServer;

  // Tools (only register handlers if capability is enabled)
  if (!NO_TOOLS) {
    server.setRequestHandler('tools/list', async (request) => {
      await maybeDelay();
      if (shouldFail()) {
        throw new Error('Simulated failure');
      }

      const { items, nextCursor } = paginate(
        [...TOOLS, ...(WITH_ELICITATION ? ELICIT_TOOLS : [])],
        request.params?.cursor,
        PAGINATION_SIZE
      );
      return { tools: items, ...(nextCursor !== undefined ? { nextCursor } : {}) };
    });

    server.setRequestHandler('tools/call', async (request, ctx) => {
      lastClientCapabilities = server.getClientCapabilities() ?? null;
      await maybeDelay();
      if (shouldFail()) {
        throw new Error('Simulated failure');
      }

      const { name, arguments: args } = request.params;
      if (WITH_ELICITATION && name.startsWith('elicit-')) {
        const { inputResponses, requestState } = ctx.mcpReq;
        return callElicitTool({
          name,
          arguments: args,
          inputResponses,
          requestState: requestState(),
        });
      }
      return callTestTool(name, args);
    });
  }

  // Tasks extension: tasks/get, tasks/cancel and tasks/update. Registered with explicit
  // schemas — that is what lets the SDK serve these names on 2026-07-28, where two of them
  // are otherwise known only as 2025-11-25 core methods. The SDK stamps
  // `resultType: "complete"` on each result and rejects a request whose `Mcp-Name` header
  // does not mirror `params.taskId` before it gets here. The task-creating `tools/call`
  // answer is served in serveTasksExtension() instead, see there.
  if (!NO_TOOLS && !NO_TASKS) {
    const taskParams = passthroughSchema<{ taskId: string }>();

    /** The task a request names, after the checks every tasks/* request shares. */
    const lookupTask = (method: string, params: { taskId: string }): TaskEntry => {
      taskRoutingLog.push({
        method,
        taskId: params.taskId,
        mcpName: ctx?.requestInfo?.headers.get('mcp-name') ?? null,
      });
      if (taskRoutingLog.length > TASK_ROUTING_LOG_SIZE) taskRoutingLog.shift();
      // A server MUST NOT serve the extension to a client that did not declare it
      if (server.getClientCapabilities()?.extensions?.[TASKS_EXTENSION_KEY] === undefined) {
        throw new MissingRequiredClientCapabilityError(
          { requiredCapabilities: { extensions: { [TASKS_EXTENSION_KEY]: {} } } },
          'Missing required client capability'
        );
      }
      const entry = taskStore.get(params.taskId);
      if (!entry) throw new ProtocolError(INVALID_PARAMS, `Unknown task: ${params.taskId}`);
      return entry;
    };

    server.setRequestHandler('tasks/get', { params: taskParams }, async (params) => {
      return { ...lookupTask('tasks/get', params).task };
    });

    server.setRequestHandler('tasks/cancel', { params: taskParams }, async (params) => {
      const entry = lookupTask('tasks/cancel', params);
      // Honored right away when the task is still running (cooperative in the spec, but a
      // test server has no reason to make clients wait for it)
      if (!isTerminal(entry.task.status)) {
        entry.abort.abort();
        entry.resumeInput?.();
        delete entry.task.inputRequests;
        touch(entry, { status: 'cancelled', statusMessage: 'Cancelled by request' });
      }
      return {};
    });

    server.setRequestHandler('tasks/update', { params: taskParams }, async (params, updateCtx) => {
      const entry = lookupTask('tasks/update', params);
      // The SDK takes the answers out of the params
      const { inputResponses } = updateCtx.mcpReq;
      // Any answer to the outstanding request resumes the task
      if (entry.task.status === 'input_required' && inputResponses) {
        entry.resumeInput?.(inputResponses);
      }
      return {};
    });
  }

  // Resources (only register handlers if capability is enabled)
  if (!NO_RESOURCES) {
    server.setRequestHandler('resources/list', async (request) => {
      await maybeDelay();
      if (shouldFail()) {
        throw new Error('Simulated failure');
      }

      const all = [...RESOURCES, ...SKILLS_RESOURCES];
      const { items, nextCursor } = paginate(all, request.params?.cursor, PAGINATION_SIZE);
      return { resources: items, ...(nextCursor !== undefined ? { nextCursor } : {}) };
    });

    server.setRequestHandler('resources/templates/list', async (request) => {
      await maybeDelay();
      if (shouldFail()) {
        throw new Error('Simulated failure');
      }

      const { items, nextCursor } = paginate(
        RESOURCE_TEMPLATES,
        request.params?.cursor,
        PAGINATION_SIZE
      );
      return { resourceTemplates: items, ...(nextCursor !== undefined ? { nextCursor } : {}) };
    });

    server.setRequestHandler('resources/read', async (request) => {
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

    // resources/subscribe and resources/unsubscribe exist only in the 2025-era
    // protocol (2026-07-28 uses subscriptions/listen streams, which
    // createMcpHandler serves itself). Registered for the legacy-stateless
    // serving mode; never reached in the default v2-only reject mode.
    server.setRequestHandler('resources/subscribe', async (request) => {
      await maybeDelay();
      if (shouldFail()) {
        throw new Error('Simulated failure');
      }

      const { uri } = request.params;
      const known = [...RESOURCES, ...SKILLS_RESOURCES].some((r) => r.uri === uri);
      if (!known) {
        throw new Error(`Resource not found: ${uri}`);
      }
      return {};
    });

    server.setRequestHandler('resources/unsubscribe', async () => {
      await maybeDelay();
      if (shouldFail()) {
        throw new Error('Simulated failure');
      }

      return {};
    });

    // Skills extension: skills/list, skills/get and the optional
    // resources/directory/read. Registered with explicit schemas because the SDK
    // carries no built-in vocabulary for extension methods.
    if (WITH_SKILLS) {
      server.setRequestHandler(
        'skills/list',
        { params: passthroughSchema<{ cursor?: string }>() },
        async (params) => {
          await maybeDelay();
          if (shouldFail()) {
            throw new Error('Simulated failure');
          }

          const { items, nextCursor } = paginate(SKILLS, params?.cursor, PAGINATION_SIZE);
          return {
            skills: items,
            ...(nextCursor !== undefined ? { nextCursor } : {}),
            ttlMs: 300000,
            cacheScope: 'public',
          };
        }
      );

      server.setRequestHandler(
        'skills/get',
        { params: passthroughSchema<{ uri: string }>() },
        async (params) => {
          await maybeDelay();
          if (shouldFail()) {
            throw new Error('Simulated failure');
          }

          const skill = SKILLS.find((entry) => entry.uri === params.uri);
          if (!skill) {
            throw new ProtocolError(INVALID_PARAMS, `No skill is served at ${params.uri}`);
          }
          return { skill, ttlMs: 300000, cacheScope: 'public' };
        }
      );

      server.setRequestHandler(
        'resources/directory/read',
        { params: passthroughSchema<{ uri: string; cursor?: string }>() },
        async (params) => {
          await maybeDelay();
          if (shouldFail()) {
            throw new Error('Simulated failure');
          }

          const children = SKILL_DIRECTORIES[params.uri];
          if (!children) {
            throw new ProtocolError(INVALID_PARAMS, `${params.uri} is not a directory resource`);
          }
          const { items, nextCursor } = paginate(children, params.cursor, PAGINATION_SIZE);
          return {
            resources: items,
            ...(nextCursor !== undefined ? { nextCursor } : {}),
            ttlMs: 300000,
            cacheScope: 'public',
          };
        }
      );
    }
  }

  // Prompts (only register handlers if capability is enabled)
  if (!NO_PROMPTS) {
    server.setRequestHandler('prompts/list', async (request) => {
      await maybeDelay();
      if (shouldFail()) {
        throw new Error('Simulated failure');
      }

      const { items, nextCursor } = paginate(PROMPTS, request.params?.cursor, PAGINATION_SIZE);
      return { prompts: items, ...(nextCursor !== undefined ? { nextCursor } : {}) };
    });

    server.setRequestHandler('prompts/get', async (request) => {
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
  }

  // Completions for the shared prompts and resource templates (the SDK refuses the
  // handler unless the capability above is declared)
  if (!NO_COMPLETIONS) {
    server.setRequestHandler('completion/complete', async (request) => {
      await maybeDelay();
      if (shouldFail()) {
        throw new Error('Simulated failure');
      }

      const { ref, argument, context } = request.params;
      const result = completeTestArgument(ref, argument, context);
      if (!result) {
        throw new ProtocolError(
          INVALID_PARAMS,
          `Nothing to complete for ${JSON.stringify(ref)} argument ${argument.name}`
        );
      }
      return result;
    });
  }

  return mcpServer;
}

// Create HTTP server with the MCP handler and control endpoints
async function main() {
  const mcpHandler = createMcpHandler((ctx) => createTestServer(ctx), {
    legacy: LEGACY_MODE,
    onerror: (error) => {
      console.error('MCP handler error:', error.message);
    },
  });
  // The tasks layer answers what it knows and hands everything else to the SDK handler
  const nodeHandler = toNodeHandler({
    fetch: async (request, options) =>
      (await serveTasksExtension(request)) ?? mcpHandler.fetch(request, options),
  });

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

      // Session-oriented endpoints have no 2026-07-28 analogue (stateless
      // protocol, no session IDs) — answer 501 loudly so a suite that should
      // be marked legacy-era-specific fails visibly instead of silently.
      if (
        action === 'get-deleted-sessions' ||
        action === 'get-active-sessions' ||
        action === 'get-subscriptions' ||
        action === 'expire-session'
      ) {
        res.writeHead(501, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({ error: `${action} is not applicable to the 2026-07-28 test server` })
        );
        return;
      }

      if (action === 'get-client-capabilities' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ capabilities: lastClientCapabilities }));
        return;
      }

      if (action === 'get-task-routing' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ routing: taskRoutingLog }));
        return;
      }

      if (req.method !== 'POST') {
        res.writeHead(404);
        res.end('Unknown control action');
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

        case 'reset':
          failNextCount = 0;
          counterValue = 0;
          lastClientCapabilities = null;
          taskRoutingLog.length = 0;
          res.writeHead(200);
          res.end('State reset');
          return;

        // Change notifications are published onto the handler's
        // subscriptions/listen bus: every open listen stream that opted in to
        // the notification type receives it (the 2026-07-28 delivery model).
        case 'notify-tools-changed':
          mcpHandler.notify.toolsChanged();
          res.writeHead(200);
          res.end('Sent tools/list_changed notification');
          return;

        case 'notify-prompts-changed':
          mcpHandler.notify.promptsChanged();
          res.writeHead(200);
          res.end('Sent prompts/list_changed notification');
          return;

        case 'notify-resources-changed':
          mcpHandler.notify.resourcesChanged();
          res.writeHead(200);
          res.end('Sent resources/list_changed notification');
          return;

        case 'bump-counter': {
          // Increment the counter resource and notify listen streams
          // subscribed to it
          counterValue++;
          mcpHandler.notify.resourceUpdated('test://dynamic/counter');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ counter: counterValue }));
          return;
        }

        case 'emit-event': {
          const emitted = testEvents?.emit(
            url.searchParams.get('type') ?? '',
            JSON.parse(url.searchParams.get('data') ?? '{}'),
            Number(url.searchParams.get('ageMillis') ?? 0)
          );
          res.writeHead(emitted ? 200 : 404);
          res.end(emitted ? 'Event emitted' : 'Unknown event type');
          return;
        }

        case 'forget-events':
          testEvents?.forgetOldEvents();
          res.writeHead(200);
          res.end('Old events forgotten');
          return;

        case 'add-webhook-secret':
          testEvents?.webhook.addSecret(url.searchParams.get('secret') ?? '');
          res.writeHead(200);
          res.end('Webhook secret added');
          return;

        case 'webhook-events':
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(testEvents?.webhook.received ?? []));
          return;

        case 'notify-resource-updated': {
          // Publish resources/updated for an arbitrary URI. Unlike the v1
          // server there is no "all sessions" fan-out to bypass: the bus
          // delivers only to listen streams whose honored filter includes the
          // URI (server-side filtering is inherent to the 2026-07-28 model).
          const uri = url.searchParams.get('uri') || 'test://dynamic/counter';
          mcpHandler.notify.resourceUpdated(uri);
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

    // The user's webhook, played by this server too (see events.ts)
    if (testEvents && url.pathname.startsWith('/webhook/')) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const request = new Request(url, {
        method: req.method ?? 'POST',
        headers: req.headers as Record<string, string>,
        body: Buffer.concat(chunks),
      });
      const response = await testEvents.webhook.receive(request);
      res.writeHead(response.status);
      res.end(await response.text());
      return;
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

    // MCP endpoint
    if (url.pathname === '/' || url.pathname === '/mcp') {
      // Step-up authorization fixture: 403 insufficient_scope for the gated tool
      if (SCOPE_GATE && req.method === 'POST') {
        const gate = await applyScopeGate(req, res, SCOPE_GATE);
        if (gate.handled) return;
        await nodeHandler(req, res, gate.parsedBody);
        return;
      }
      await nodeHandler(req, res);
      return;
    }

    // 404 for unknown paths
    res.writeHead(404);
    res.end('Not found');
  });

  httpServer.listen(PORT, () => {
    console.log(`E2E test server (2026-07-28) running on http://localhost:${PORT}`);
    console.log(
      `  Pagination: ${PAGINATION_SIZE > 0 ? `${PAGINATION_SIZE} items/page` : 'disabled'}`
    );
    console.log(`  Latency: ${LATENCY_MS}ms`);
    console.log(`  Auth required: ${REQUIRE_AUTH}`);
    console.log(`  Legacy (2025-era) requests: ${LEGACY_MODE}`);
    if (NO_TOOLS) console.log(`  Tools: DISABLED`);
    if (NO_RESOURCES) console.log(`  Resources: DISABLED`);
    if (NO_PROMPTS) console.log(`  Prompts: DISABLED`);
    if (NO_TASKS) console.log(`  Tasks extension: DISABLED`);
    if (NO_COMPLETIONS) console.log(`  Completions: DISABLED`);
    if (WITH_SKILLS) {
      console.log(`  Skills: ENABLED${SKILLS_TAMPER ? ` (tampered: ${SKILLS_TAMPER})` : ''}`);
    }
  });

  // Graceful shutdown
  const shutdown = () => {
    console.log('Shutting down...');
    void mcpHandler.close().catch(() => {});
    httpServer.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((error) => {
  console.error('Server error:', error);
  process.exit(1);
});
