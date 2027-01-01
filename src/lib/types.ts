/**
 * Type definitions for mcpc
 * Re-exports MCP SDK types and defines additional application-specific types
 */

// Import types for use in interface definitions
import type {
  Tool,
  Resource,
  Prompt,
  PromptArgument,
  Implementation,
  DiscoverResult,
  ClientCapabilities,
  ServerCapabilities,
  InitializeRequest,
  InitializeResult,
  CallToolRequest,
  CallToolResult,
  ListToolsRequest,
  ListToolsResult,
  ListResourcesRequest,
  ListResourcesResult,
  ReadResourceRequest,
  ReadResourceResult,
  ListPromptsRequest,
  ListPromptsResult,
  GetPromptRequest,
  GetPromptResult,
  CompleteRequestParams,
  CompleteResult,
  SubscribeRequest,
  UnsubscribeRequest,
  LoggingLevel,
  ListResourceTemplatesResult,
  PrimitiveSchemaDefinition,
  Task,
} from '@modelcontextprotocol/client';
import type {
  EventDescriptor,
  EventOccurrence,
  SubscribeEventsResult,
} from '@modelcontextprotocol/core/ext/events';
import type { JsonRpcErrorObject } from './errors.js';

/**
 * A single resource template entry. The SDK v2 does not export this type directly,
 * so it is derived from the list result it appears in.
 */
export type ResourceTemplate = ListResourceTemplatesResult['resourceTemplates'][number];

// Re-export core MCP types for external use
export type {
  Tool,
  Resource,
  Prompt,
  PromptArgument,
  Implementation,
  DiscoverResult,
  ClientCapabilities,
  ServerCapabilities,
  InitializeRequest,
  InitializeResult,
  CallToolRequest,
  CallToolResult,
  ListToolsRequest,
  ListToolsResult,
  ListResourcesRequest,
  ListResourcesResult,
  ReadResourceRequest,
  ReadResourceResult,
  ListPromptsRequest,
  ListPromptsResult,
  GetPromptRequest,
  GetPromptResult,
  CompleteRequestParams,
  CompleteResult,
  SubscribeRequest,
  UnsubscribeRequest,
  LoggingLevel,
  PrimitiveSchemaDefinition,
  Task,
};

/** Keepalive ping interval in milliseconds (30 seconds) */
export const KEEPALIVE_INTERVAL_MILLIS = 30_000;

/** Threshold for considering a session disconnected (bridge alive but server unreachable) */
export const DISCONNECTED_THRESHOLD_MILLIS = 2 * KEEPALIVE_INTERVAL_MILLIS + 5000; // ~2 missed pings + 5s buffer

/**
 * Upper bound on server instructions persisted in sessions.json (see `SessionData.instructions`).
 * The file is read by every mcpc command, so oversized instructions are trimmed rather than
 * slowing down the whole CLI.
 */
export const MAX_PERSISTED_INSTRUCTIONS_CHARS = 32_768;

/** Marks the end of server instructions trimmed to MAX_PERSISTED_INSTRUCTIONS_CHARS. */
export const TRIMMED_INSTRUCTIONS_NOTICE = '\n\n[... trimmed excessive length]';

/** Valid x402 scheme preferences. Canonical source for CLI validation and type-narrowing. */
export const X402_SCHEME_PREFERENCES = ['auto', 'upto', 'exact'] as const;
export type X402SchemePreference = (typeof X402_SCHEME_PREFERENCES)[number];

/**
 * Configuration for a connection to MCP server
 * Used both for config file format and internal representation
 */
export interface ServerConfig {
  url?: string; // Mandatory tor http transport
  headers?: Record<string, string>; // For http transport
  command?: string; // Mandatory for stdio transport
  args?: string[]; // For stdio transport
  env?: Record<string, string>; // Environment variables for stdio transport (values live in the keychain; redacted in sessions.json)
  timeout?: number; // Request timeout in SECONDS (field name kept as `timeout` for mcp.json / sessions.json compatibility)
  protocolVersion?: string; // Pin the MCP protocol version (strict, no fallback; absent = auto-negotiate)
}

/**
 * Configuration for proxy MCP server
 * When enabled, bridge launches an HTTP MCP server that forwards requests
 * to upstream server without exposing original auth tokens
 */
export interface ProxyConfig {
  host: string; // Host to bind proxy server (default: 127.0.0.1)
  port: number; // Port to bind proxy server
}

/**
 * Session status
 * - active: Session is healthy and can be used
 * - connecting: Bridge is starting up for the first time (initial connect in progress)
 * - reconnecting: Bridge crashed and is being automatically restarted
 * - unauthorized: Server rejected authentication (401/403) or token refresh failed. Recovery: login then restart.
 * - expired: Server indicated session is no longer valid (e.g., 404 response). Recovery: restart.
 * - crashed: Bridge process crashed, session might or might not be usable. Bridge will be restarted on next command.
 */
export type SessionStatus =
  'active' | 'connecting' | 'reconnecting' | 'unauthorized' | 'expired' | 'crashed';

/**
 * The connection's session model — whether the MCP connection carries server-side session state.
 * - stateful: a persistent connection — a stdio child process, or a Streamable HTTP
 *   server that assigned a session id (legacy `initialize`, or the optional
 *   `sessions/create` in 2026-07-28+), in which case it is resumable via `MCP-Session-Id`.
 * - stateless: a Streamable HTTP server that assigned no session id (the `2026-07-28`
 *   model where any request may hit any server instance). Not resumable; cannot "expire".
 * - unknown: not yet determined (e.g. before the first successful connect).
 * Derived at connect time from the transport and the presence of a session id.
 */
export type ConnectionMode = 'stateful' | 'stateless' | 'unknown';

/**
 * Transport carrying the MCP connection: a local child process speaking over stdin/stdout,
 * or Streamable HTTP. Derived from the live transport, so it reflects what is actually in
 * use rather than what the config asked for.
 */
export type TransportKind = 'stdio' | 'streamable-http';

/**
 * Notification timestamps for list change events
 * Tracks when the server last notified about changes to tools, prompts, or resources
 */
export interface SessionNotifications {
  tools?: {
    listChangedAt?: string; // ISO 8601 timestamp of last tools/list_changed notification
  };
  prompts?: {
    listChangedAt?: string; // ISO 8601 timestamp of last prompts/list_changed notification
  };
  resources?: {
    listChangedAt?: string; // ISO 8601 timestamp of last resources/list_changed notification
  };
}

/**
 * Session data stored in sessions.json
 */
export interface SessionData {
  name: string;
  server: ServerConfig; // Transport configuration (header and stdio env values redacted to "<redacted>")
  // The connection settings below are explicitly clearable: reconnecting a session
  // writes each of them from the `connect` command at hand, so the record always describes
  // the bridge that command started rather than keeping a setting from an earlier one.
  profileName?: string | undefined; // Name of auth profile (for OAuth servers)
  /**
   * x402 auto-payment scheme preference. Presence enables x402 for the session;
   * the value is the preference (`auto` = prefer upto, fall back to exact).
   * Absent / undefined means x402 is disabled.
   */
  x402?: X402SchemePreference | undefined;
  /**
   * Total USDC (in USD) the session may authorize in x402 payments over its lifetime, set
   * by `connect --x402-budget`. The server names the amount of every payment; this is the
   * bound it cannot move. Absent on a session that predates budgets: the default applies.
   */
  x402BudgetUsd?: number | undefined;
  /**
   * Sum of the x402 payments the session has authorized so far, in atomic USDC units
   * (decimal string). Written by the bridge before a signed payment is used, so the
   * budget survives bridge restarts; reset only by a new `connect`.
   */
  x402AuthorizedAtomic?: string | undefined;
  insecure?: boolean | undefined; // Skip TLS certificate verification
  /**
   * Whether the server may ask the user for input (`connect --elicit`). The `elicitation`
   * client capability is declared when the bridge connects, so the setting is fixed for the
   * lifetime of the connection; every restart of the bridge declares it again.
   */
  elicitation?: boolean | undefined;
  /**
   * Directory a stdio server runs in: the working directory of the `mcpc connect` that
   * created the session. Every later start of the bridge uses it, so the server's command
   * is never resolved against whatever directory some later `mcpc` command is run from.
   * Absent for HTTP sessions and for stdio sessions created before mcpc recorded it.
   * Explicitly clearable: reconnecting the session to an HTTP target must drop it.
   */
  cwd?: string | undefined;
  pid?: number; // Bridge process PID
  protocolVersion?: string; // Negotiated MCP version
  /**
   * Every protocol version the server advertised in its `server/discover` result
   * (2026-07-28 connections only — see `ServerDetails.supportedVersions`).
   */
  supportedVersions?: string[];
  /**
   * Server-assigned MCP session ID for resumption (stateful Streamable HTTP only).
   * Explicitly clearable: a reconnect that ends up without a session id must drop the
   * stored one, or every later bridge start would keep resuming a session that is gone.
   */
  mcpSessionId?: string | undefined;
  connectionMode?: ConnectionMode; // Whether the connection carries server-side session state (derived at connect)
  /** Server identity, as reported by the handshake (`initialize`) or `server/discover`. */
  serverInfo?: Implementation;
  /**
   * Server capabilities reported by the initialize handshake. Persisted because a
   * resumed session reuses the server-side session and therefore skips the handshake,
   * leaving the client with no capabilities of its own.
   */
  capabilities?: ServerCapabilities;
  /**
   * Server instructions reported by the initialize handshake, persisted alongside
   * `capabilities`. Trimmed to {@link MAX_PERSISTED_INSTRUCTIONS_CHARS} (sessions.json is
   * read on every command), and omitted when the server sends none.
   */
  instructions?: string | undefined;
  /**
   * `_meta` of the server's `server/discover` result, verbatim (2026-07-28 connections
   * only — see `ServerDetails._meta`). Persisted alongside `capabilities` so a resumed
   * session can still report it.
   */
  _meta?: Record<string, unknown>;
  status?: SessionStatus; // Session health status (default: active)
  proxy?: ProxyConfig | undefined; // Proxy server configuration (if enabled)
  notifications?: SessionNotifications; // Last list change notification timestamps
  activeTasks?: Record<string, ActiveTaskEntry>; // Active async tasks for crash recovery
  resourceSubscriptions?: Record<string, ResourceSubscriptionEntry>; // Resource→file syncs, keyed by URI
  eventSubscriptions?: EventSubscriptionEntry[]; // Webhooks registered with events-subscribe
  // Timestamps (ISO 8601 strings)
  createdAt: string; // When the session was created
  lastSeenAt?: string; // Last successful server response (ping, command, etc.)
  lastConnectionAttemptAt?: string; // Last connection/reconnection attempt (ISO 8601, for cooldown)
}

/**
 * Entry for an active async task persisted for crash recovery
 */
export interface ActiveTaskEntry {
  taskId: string;
  toolName: string;
  createdAt: string;
}

/**
 * A resource subscription that keeps a local file in sync with a server resource.
 * Created by `resources-subscribe <uri> <file>`. The bridge re-reads the resource
 * and rewrites the file whenever the server sends `notifications/resources/updated`.
 * Persisted in sessions.json so subscriptions survive bridge restarts.
 */
export interface ResourceSubscriptionEntry {
  uri: string;
  filePath: string; // Absolute path of the local sync target
  subscribedAt: string; // ISO 8601
  lastSyncedAt?: string; // ISO 8601 — last successful file write
  lastError?: string; // Last sync/re-subscribe failure (cleared on next success)
}

/**
 * A webhook registered with `events-subscribe`. The protocol has no way to list them on the
 * server, so the session remembers its own. The signing secret is never stored.
 */
export interface EventSubscriptionEntry extends WebhookTarget {
  id: string; // Sent to the webhook as the X-MCP-Subscription-Id header
  subscribedAt: string; // ISO 8601, of the last events-subscribe
  refreshBefore: string | null; // ISO 8601 expiry granted by the server, null for none
}

/**
 * Result of subscribing a resource to a local file (returned by the bridge)
 */
export interface ResourceSyncResult {
  uri: string;
  file: string; // Absolute path of the local sync target
  bytes: number; // Size of the synced content in bytes
  mimeType?: string;
}

/**
 * Result of unsubscribing a resource (returned by the bridge; the file is kept)
 */
export interface ResourceUnsubscribeResult {
  uri: string;
  file: string; // Absolute path of the local file that is kept
}

/**
 * Sessions storage structure (sessions.json)
 */
export interface SessionsStorage {
  sessions: Record<string, SessionData>; // sessionName -> SessionData
}

/**
 * OAuth grant type used by a profile.
 * - authorization_code: interactive, browser-based flow (the default; assumed when absent)
 * - client_credentials: machine-to-machine flow (no user), per the MCP extension
 *   `io.modelcontextprotocol/oauth-client-credentials`
 * - id_jag: enterprise-managed authorization (SEP-990): SSO at the enterprise IdP,
 *   then identity-assertion JWT authorization grants (ID-JAG) for the MCP server,
 *   per the MCP extension `io.modelcontextprotocol/enterprise-managed-authorization`
 */
export type OAuthGrant = 'authorization_code' | 'client_credentials' | 'id_jag';

/**
 * Authentication profile data stored in ~/.mcpc/profiles.json
 * Only OAuth authentication is supported for profiles
 * NOTE: Tokens and client-credentials secrets are stored securely in the OS
 * keychain, not in this file
 */
export interface AuthProfile {
  name: string;
  serverUrl: string;
  authType: 'oauth';
  /**
   * OAuth grant the profile authenticates with. Absent ⇒ 'authorization_code'
   * (backward compatible with profiles written before client-credentials support).
   */
  oauthGrant?: OAuthGrant;
  // OAuth metadata
  oauthIssuer: string;
  /**
   * RFC 8707 resource indicator the login sent to the authorization server (the MCP
   * server's canonical URL, as selected via its protected resource metadata). Token
   * refresh repeats it: servers that bind tokens to a resource reject a refresh
   * without it (#395). Absent when the login sent none, or for profiles written
   * before mcpc recorded it.
   */
  oauthResource?: string;
  /** Enterprise IdP issuer URL (id_jag grant only). */
  idpIssuer?: string;
  scopes?: string[];
  // User info (from OIDC id_token, if available)
  userEmail?: string;
  userName?: string;
  userSubject?: string; // 'sub' claim - unique user identifier
  // Timestamps (ISO 8601 strings)
  createdAt: string;
  authenticatedAt?: string; // Last time the token was successfully used for authentication
  refreshedAt?: string; // Last time the token was refreshed
}

/**
 * Auth profiles storage structure (~/.mcpc/profiles.json)
 */
export interface AuthProfilesStorage {
  profiles: Record<string, Record<string, AuthProfile>>; // serverUrl -> profileName -> AuthProfile
}

/**
 * Enterprise-managed authorization (SEP-990) material for the `id_jag` grant.
 * Stored as one keychain blob per profile and delivered to the bridge via IPC.
 * The bridge exchanges `idToken` at the IdP for an ID-JAG (RFC 8693 token
 * exchange) and the ID-JAG at the MCP authorization server for an access token
 * (RFC 7523 jwt-bearer) — both handled by the MCP SDK.
 */
export interface IdJagCredentials {
  /** Enterprise IdP issuer URL. */
  idpIssuer: string;
  /** IdP token endpoint, discovered and pinned at login so the bridge never re-discovers. */
  idpTokenEndpoint: string;
  /** Client pre-registered at the enterprise IdP. */
  idpClientId: string;
  /** IdP client secret (absent for public IdP clients). */
  idpClientSecret?: string;
  /** Current OIDC ID token from the IdP — the subject of the RFC 8693 exchange. */
  idToken: string;
  /** ID token expiry (`exp` claim, unix seconds). */
  idTokenExpiresAt?: number;
  /** IdP refresh token; renews the ID token when the IdP granted offline access. */
  idpRefreshToken?: string;
  /** Client registered at the MCP authorization server. */
  mcpClientId: string;
  /** Secret for the MCP authorization server client (required by the SDK provider). */
  mcpClientSecret: string;
  /**
   * Authorization server of the MCP server, as discovered at login (RFC 9728). The SDK
   * provider is bound to it (SEP-2352), so the MCP client secret is only ever sent
   * there. Absent for profiles written before mcpc recorded it; re-login records it.
   */
  mcpAuthorizationServer?: string;
  /** Space-separated scopes requested for the MCP server. */
  scope?: string;
}

/**
 * IPC message types for CLI-bridge communication
 */
export type IpcMessageType =
  | 'request'
  | 'response'
  | 'shutdown'
  | 'task-update'
  | 'stream-update'
  | 'set-auth-credentials'
  | 'set-x402-wallet'
  | 'elicit-request'
  | 'elicit-response'
  | 'elicit-cancel';

/**
 * Auth credentials sent from CLI to bridge via IPC
 * Supports both OAuth (with refresh token) and HTTP headers
 */
export interface AuthCredentials {
  serverUrl: string;
  profileName: string;
  // OAuth credentials (for refresh flow)
  clientId?: string;
  refreshToken?: string;
  // OAuth access token (used as static Bearer token when no refresh token available)
  accessToken?: string;
  /**
   * OAuth grant for this profile. When 'client_credentials', the bridge builds an
   * SDK client-credentials provider from the fields below instead of using the
   * refresh-token / access-token flow above.
   */
  oauthGrant?: OAuthGrant;
  // Client secret (sent via IPC, never CLI args). Authorization-code grant: the
  // confidential client's secret, presented on token refresh. Client-credentials
  // grant: the client_secret_basic variant of the material below.
  clientSecret?: string;
  /**
   * Authorization server the profile authenticated with (`AuthProfile.oauthIssuer`).
   * Pins token refresh to that server instead of re-resolving it from whatever the
   * MCP server's metadata points at now. Absent for profiles written before mcpc
   * recorded the issuer.
   */
  oauthIssuer?: string;
  /**
   * RFC 8707 resource indicator the login sent (`AuthProfile.oauthResource`), repeated
   * on token refresh. Absent when the login sent none or the profile predates it; the
   * bridge then derives it from the server's protected resource metadata.
   */
  oauthResource?: string;
  // Client-credentials grant material (machine-to-machine; sent via IPC, never CLI args)
  privateKeyPem?: string; // private_key_jwt variant (RFC 7523): PEM-encoded signing key
  keyAlg?: string; // JWT signing algorithm for the private_key_jwt variant (e.g. RS256)
  scope?: string; // space-separated scopes requested by the client-credentials grant
  tokenEndpoint?: string; // explicit token endpoint (--token-endpoint); bypasses discovery
  /**
   * Authorization server the client-credentials material is bound to (SEP-2352), as
   * recorded by `login` (`OAuthClientCredentialsInfo.issuer`). Absent for profiles
   * written before mcpc recorded it.
   */
  clientCredentialsIssuer?: string;
  // Enterprise-managed authorization material (id_jag grant; sent via IPC, never CLI args)
  idJag?: IdJagCredentials;
  // HTTP headers (from --header flags, stored in keychain)
  headers?: Record<string, string>;
  // Environment variables for a stdio server (from the config entry's `env`, stored in
  // keychain). Delivered over IPC so the resolved values never appear in the bridge's argv.
  env?: Record<string, string>;
  // Bearer token the bridge's proxy server requires (from --proxy-bearer-token).
  // Read by the CLI before spawn and delivered via IPC so the bridge never reads it
  // from the keychain itself — keeping the bridge's only keychain access on the
  // sanctioned OAuth-refresh path (see #55).
  proxyBearerToken?: string;
}

/**
 * x402 wallet credentials sent from CLI to bridge via IPC
 */
export interface X402WalletCredentials {
  address: string;
  privateKey: string; // Hex with 0x prefix
}

/**
 * Lifecycle states of a task. Identical in the 2025-11-25 core protocol and the
 * 2026-07-28 `io.modelcontextprotocol/tasks` extension.
 */
export type TaskStatus = Task['status'];

/** The JSON-RPC error a `failed` task carries (2026-07-28 Tasks extension). */
export interface TaskError {
  code: number;
  message: string;
  data?: unknown;
}

/**
 * A task as the `io.modelcontextprotocol/tasks` extension (MCP 2026-07-28) shapes it: the
 * flat `Task` fields plus the status-specific payload that `tasks/get` inlines — `result`
 * once completed, `error` once failed, `inputRequests` while the server waits for input.
 * `CreateTaskResult`, the `tasks/get` result and `notifications/tasks` all carry this
 * shape (the wire `resultType` discriminator is stripped before it reaches mcpc).
 *
 * The 2025-11-25 core protocol's `Task` (imported from the SDK above) differs in field
 * names (`ttl`/`pollInterval`) and never inlines the result — `tasks/result` fetches it.
 *
 * Spec: https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md
 */
export interface ExtensionTask {
  taskId: string;
  status: TaskStatus;
  statusMessage?: string;
  /** ISO 8601 */
  createdAt: string;
  /** ISO 8601 */
  lastUpdatedAt: string;
  /** Time-to-live from creation in milliseconds; `null` means unlimited. */
  ttlMs: number | null;
  /** Polling interval the server asks clients to honor, in milliseconds. */
  pollIntervalMs?: number;
  /** The original request's result (a `CallToolResult` for `tools/call`); status `completed` only. */
  result?: Record<string, unknown>;
  /** The JSON-RPC error that failed the task; status `failed` only. */
  error?: TaskError;
  /** Outstanding server-to-client requests, keyed by id; status `input_required` only. */
  inputRequests?: Record<string, unknown>;
  /** Anything else the server attached (for example `_meta`) passes through. */
  [key: string]: unknown;
}

/**
 * A task in whichever shape the connection's protocol era uses: the SDK's 2025-11-25
 * `Task`, or the extension's {@link ExtensionTask}. Everything mcpc prints about a task —
 * id, status, message, timestamps — is common to both.
 */
export type AnyTask = Task | ExtensionTask;

/**
 * Whether a task came from the 2026-07-28 extension. Every normalized {@link ExtensionTask}
 * carries `ttlMs`, and the 2025 core `Task` never does (the SDK's schema strips unknown
 * fields), so that field alone decides — whatever else a server attached, `ttl` included.
 */
export function isExtensionTask(task: AnyTask): task is ExtensionTask {
  return 'ttlMs' in task;
}

/**
 * One page of tasks: the server's `tasks/list` on 2025-11-25 connections, or — since the
 * extension defines no listing — the tasks this session created on 2026-07-28 ones.
 */
export interface TasksPage {
  tasks: AnyTask[];
  nextCursor?: string | undefined;
}

/**
 * What a detached tool call (`tools-call --detach`) produced. Exactly one field is set:
 * the task the server created, or the tool result when a 2026-07-28 server — which
 * decides per call whether to create a task — answered synchronously instead.
 */
export interface DetachedToolCall {
  task?: AnyTask;
  result?: CallToolResult;
}

/**
 * Task status update sent from bridge to CLI during task-augmented tool calls
 */
export interface TaskUpdate {
  taskId: string;
  status: TaskStatus;
  statusMessage?: string;
  progressMessage?: string; // Message from notifications/progress
  progress?: number; // Current progress value from notifications/progress
  progressTotal?: number; // Total progress value from notifications/progress
  createdAt?: string;
  lastUpdatedAt?: string;
}

/**
 * A file belonging to a skill, with the digest and size of its content
 * (`io.modelcontextprotocol/skills`).
 */
export interface SkillResource {
  /** Resource URI of the file. */
  uri: string;
  /** SHA-256 digest of the file's raw bytes, as `sha256:<64 lowercase hex chars>`. */
  digest: string;
  /** Length in bytes of the file's raw content — the same bytes `digest` covers. */
  size: number;
}

/**
 * The entry for a single skill, as returned by `skills/list` and `skills/get`.
 * Identical in shape and meaning in each.
 */
export interface Skill {
  /** Resource URI of the skill's SKILL.md, readable via `resources/read`. */
  uri: string;
  /**
   * The skill's SKILL.md YAML frontmatter, verbatim. `name` and `description` are
   * always present; every other field the author wrote passes through unchanged.
   */
  frontmatter: {
    name: string;
    description: string;
    [key: string]: unknown;
  };
  /**
   * The skill's complete file manifest (SKILL.md included), or the string `"dynamic"`
   * when the content is generated such that stable digests cannot be published.
   */
  resources: SkillResource[] | 'dynamic';
  /** Keys defined by the extension use the `io.modelcontextprotocol.skills/` prefix. */
  _meta?: Record<string, unknown>;
}

/** Result of `skills/list` (paginated; `ttlMs`/`cacheScope` are the caching hints). */
export interface ListSkillsResult {
  skills: Skill[];
  nextCursor?: string;
  ttlMs?: number;
  cacheScope?: string;
}

/** Result of `skills/get`. */
export interface GetSkillResult {
  skill: Skill;
  ttlMs?: number;
  cacheScope?: string;
}

/** Result of `resources/directory/read` (paginated; `ttlMs`/`cacheScope` are the caching hints). */
export interface ReadResourceDirectoryResult {
  resources: Resource[];
  nextCursor?: string;
  ttlMs?: number;
  cacheScope?: string;
}

// Events extension (`io.modelcontextprotocol/events`)
export type { EventDescriptor, EventOccurrence, SubscribeEventsResult };

/** Which events to get: the parameters `events-poll` and `events-stream` share. */
export interface EventsRequest {
  /** Event type, as listed by `events/list`. */
  name: string;
  arguments?: Record<string, unknown>;
  /** Continue after this point; without it, only events from now on count. */
  cursor?: string;
  /** With `cursor`: skip events older than this. */
  maxAgeMs?: number;
}

/** The events that arrived since the cursor, and the cursor to continue from. */
export interface PollEventsOutcome {
  events: EventOccurrence[];
  /** Null when the event type cannot replay past events, so there is nothing to continue from. */
  cursor: string | null;
  /** The server no longer had some of the events after the given cursor. */
  truncated?: true;
}

/** What identifies a webhook subscription for its owner: change any of it and it is another one. */
export interface WebhookTarget {
  /** Event type, as listed by `events/list`. */
  name: string;
  arguments?: Record<string, unknown>;
  /** Where the server sends the events. */
  url: string;
}

/** A webhook to register, or to renew when the server already has it. */
export interface SubscribeEventsRequest extends EventsRequest, WebhookTarget {
  /** Signs what the server sends (`whsec_...`). Never log or store it. */
  secret: string;
  /** Suggested lifetime; null asks for a subscription that never expires. */
  ttlMs?: number | null;
}

/** What happens on an open event stream, in order. */
export type EventStreamUpdate =
  | { type: 'active' } // Subscribed: events from now on (or from the cursor) will arrive
  | { type: 'event'; event: EventOccurrence }
  | { type: 'gap' }; // Some events before the next one may have been lost

/**
 * Elicitation support the CLI declares on a `type: 'request'` IPC message. Absent when the
 * CLI predates elicitation: the bridge then never pushes an `elicit-request` at it.
 */
export interface ElicitRequestOptions {
  supported: true;
  /** Whether the CLI can prompt a user (stdin and stderr are TTYs). */
  interactive?: boolean;
}

/** The flat object schema of a form elicitation: primitive fields only, no nesting. */
export interface ElicitRequestedSchema {
  type: 'object';
  properties: Record<string, PrimitiveSchemaDefinition>;
  required?: string[];
}

export type ElicitAction = 'accept' | 'decline' | 'cancel';

/** Value types of accepted form content (`string[]` is a multi-select). */
export type ElicitContentValue = string | number | boolean | string[];

/** The answer to an elicitation. `content` is present only on an accepted form. */
export interface ElicitAnswer {
  action: ElicitAction;
  content?: Record<string, ElicitContentValue>;
}

/**
 * Elicitation pushed from the bridge to the CLI (`type: 'elicit-request'`). The message's
 * `id` is that of the IPC request the elicitation belongs to, as for `task-update`.
 */
export interface ElicitRequestPayload {
  /** Correlates the response and cancel messages of this elicitation. */
  elicitId: string;
  mode: 'form' | 'url';
  /** The server's explanation. Server-controlled: sanitize before display. */
  message: string;
  /** Form mode: the fields to collect. */
  requestedSchema?: ElicitRequestedSchema;
  /** URL mode: where the user should go (http/https, checked by the bridge). */
  url?: string;
  /** When the request times out (ISO 8601); absent when nothing is timing it. */
  deadlineAt?: string;
  /** The task that needs the input, if it is one. */
  taskId?: string;
}

/** The CLI's answer to an `elicit-request` (`type: 'elicit-response'`). */
export interface ElicitResponsePayload extends ElicitAnswer {
  elicitId: string;
}

/**
 * Why the bridge calls an elicitation off (`type: 'elicit-cancel'`):
 * - `server-cancel`: the server withdrew it
 * - `complete`: a URL step finished (`notifications/elicitation/complete`)
 * - `request-ended`: the request it belongs to is over, for example timed out
 */
export type ElicitCancelReason = 'server-cancel' | 'complete' | 'request-ended';

export interface ElicitCancelPayload {
  elicitId: string;
  reason: ElicitCancelReason;
}

/**
 * IPC message structure
 */
export interface IpcMessage {
  type: IpcMessageType;
  id?: string; // Request ID for correlation
  method?: string; // MCP method name
  params?: unknown; // Method parameters
  timeoutSecs?: number; // Per-request timeout in seconds (overrides default)
  result?: unknown; // Response result
  taskUpdate?: TaskUpdate; // Task progress update (for type='task-update')
  streamUpdate?: EventStreamUpdate; // Event stream progress (for type='stream-update')
  authCredentials?: AuthCredentials; // Auth credentials (for type='set-auth-credentials')
  x402Wallet?: X402WalletCredentials; // x402 wallet (for type='set-x402-wallet')
  elicit?: ElicitRequestOptions; // Elicitation support of the CLI (on type='request')
  elicitRequest?: ElicitRequestPayload; // For type='elicit-request'
  elicitResponse?: ElicitResponsePayload; // For type='elicit-response'
  elicitCancel?: ElicitCancelPayload; // For type='elicit-cancel'
  error?: {
    code: number;
    message: string;
    rpcError?: JsonRpcErrorObject; // The server's JSON-RPC error, for errors that carry it
  };
}

/**
 * Output format modes
 */
export type OutputMode = 'human' | 'json';

/**
 * Standard options passed to command handlers
 */
export interface CommandOptions {
  outputMode: OutputMode;
  config?: string;
  headers?: string[];
  timeoutSecs?: number; // Per-request timeout in seconds (from --timeout)
  verbose?: boolean;
  insecure?: boolean; // Skip TLS certificate verification (for self-signed certs)
  hideTarget?: boolean; // Suppress session info prefix
  schema?: string; // Path to expected schema file for validation
  schemaMode?: 'strict' | 'compatible' | 'ignore'; // Schema validation mode
  maxChars?: number; // Maximum output characters for tool/prompt results (truncate if exceeded)
}

/**
 * Log levels matching MCP SDK
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * Configuration file format (compatible with Claude Desktop)
 */
export interface McpConfig {
  mcpServers: Record<string, ServerConfig>;
}

/**
 * x402 wallet data stored in ~/.mcpc/wallets.json
 * Only a single wallet is supported (no names needed)
 */
export interface WalletData {
  address: string;
  privateKey: string; // Hex string starting with 0x
  createdAt: string; // ISO 8601
}

/**
 * Wallets storage structure (~/.mcpc/wallets.json)
 * Versioned for future migration (e.g. multi-wallet support)
 */
export interface WalletsStorage {
  version: 1;
  wallet?: WalletData;
}

/**
 * Combined server details returned by getServerDetails()
 *
 * One era-neutral shape for both handshakes: the fields that MCP `InitializeResult`
 * (2025-11-25 `initialize`) and `DiscoverResult` (2026-07-28 `server/discover`) have in
 * common, plus the discover-only `supportedVersions` and `_meta`, plus the fields mcpc
 * adds itself (`connectionMode`, `transport`, `clientCapabilities`). On a 2026-07-28 connection the result
 * satisfies both schemas: `serverInfo` is lifted out of the discover result's `_meta`, and
 * `protocolVersion` is the version actually negotiated (the discover result only lists the
 * versions on offer).
 *
 * Fetched once during initialization, cached locally
 */
export interface ServerDetails {
  /** Negotiated protocol version */
  protocolVersion?: string;
  /**
   * Every protocol version the server advertises (`DiscoverResult.supportedVersions`).
   * 2026-07-28 connections only: the legacy `initialize` handshake reports nothing but the
   * single version it agreed on.
   */
  supportedVersions?: string[];
  /** Server capabilities */
  capabilities?: ServerCapabilities;
  /** Server implementation details (name, version, etc.) - matches MCP serverInfo field */
  serverInfo?: Implementation;
  /** Server-provided instructions for the client */
  instructions?: string;
  /**
   * `_meta` of the server's `server/discover` result, verbatim. 2026-07-28 connections
   * only (the SDK does not surface the legacy `initialize` result's `_meta`). Holds the
   * spec's `io.modelcontextprotocol/serverInfo` — the identity 2026-07-28 servers stamp on
   * every response, lifted into `serverInfo` above — plus any extension metadata the
   * server attached to it.
   */
  _meta?: Record<string, unknown>;
  /** Whether the connection carries server-side session state (derived from transport + session id) */
  connectionMode?: ConnectionMode;
  /** Transport carrying the connection (derived from the live transport) */
  transport?: TransportKind;
  /**
   * Capabilities this connection declared to the server. Reported by the running bridge, not
   * derived from the CLI version, so it says what the server was actually told.
   */
  clientCapabilities?: ClientCapabilities;
}

/**
 * Common interface for MCP clients
 * Both McpClient (direct SDK wrapper) and SessionClient (bridge IPC wrapper) implement this
 *
 * Note: Server info methods return Promises to accommodate SessionClient's IPC calls.
 * McpClient wraps synchronous SDK calls in resolved Promises for consistency.
 */
export interface IMcpClient {
  // Connection management
  close(): Promise<void>;

  // Server information (capabilities, instructions, version etc.)
  // single call returns all info to avoid multiple IPC roundtrips)
  getServerDetails(): Promise<ServerDetails>;

  // MCP operations
  ping(): Promise<void>;
  /**
   * Live `server/discover` request (2026-07-28+ only — throws on legacy connections).
   * Unlike getServerDetails(), which reports the connection's handshake snapshot.
   */
  discover(): Promise<DiscoverResult>;
  /**
   * Send any JSON-RPC request and return the server's `result` exactly as received, with no
   * validation. Methods that need a dedicated command are refused (see core/raw-request.ts);
   * a JSON-RPC error answer is thrown as `RpcError`.
   */
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
  listTools(cursor?: string): Promise<ListToolsResult>;
  listAllTools(options?: { refreshCache?: boolean }): Promise<ListToolsResult>;
  callTool(
    name: string,
    args?: Record<string, unknown>,
    meta?: Record<string, unknown>
  ): Promise<CallToolResult>;
  listResources(cursor?: string): Promise<ListResourcesResult>;
  listResourceTemplates(cursor?: string): Promise<ListResourceTemplatesResult>;
  readResource(uri: string): Promise<ReadResourceResult>;
  // Note: resource subscriptions (resources-subscribe/-unsubscribe) are not part of this
  // interface — they sync files via the persistent bridge process and live on SessionClient.
  // McpClient keeps the raw protocol ops (subscribeResource/unsubscribeResource) for the bridge.
  /**
   * Skills extension (`io.modelcontextprotocol/skills`): list the skills the server
   * serves, get one skill's entry by the URI of its SKILL.md, and read a directory
   * resource's direct children. All three require the server to declare the extension
   * (the last one additionally `directoryRead: true`) on a 2026-07-28+ connection.
   */
  listSkills(cursor?: string): Promise<ListSkillsResult>;
  getSkill(uri: string): Promise<GetSkillResult>;
  readResourceDirectory(uri: string, cursor?: string): Promise<ReadResourceDirectoryResult>;
  /**
   * Events extension (`io.modelcontextprotocol/events`). Requires the server to declare it
   * on a 2026-07-28+ connection. Both ways of getting events work whether the server offers
   * polling, a push stream, or both.
   */
  listEvents(): Promise<EventDescriptor[]>;
  /**
   * The events that arrived since `cursor`. With `wait`, holds on until there is at least
   * one or the request timeout runs out.
   */
  pollEvents(request: EventsRequest & { wait?: boolean }): Promise<PollEventsOutcome>;
  /**
   * Report events as they arrive until `signal` aborts (resolves) or the server ends the
   * subscription (rejects).
   */
  streamEvents(
    request: EventsRequest,
    onUpdate: (update: EventStreamUpdate) => void | Promise<void>,
    signal: AbortSignal
  ): Promise<void>;
  /** Have the server send events to a webhook, or renew the subscription if it exists. */
  subscribeEvents(request: SubscribeEventsRequest): Promise<SubscribeEventsResult>;
  /** Rejects when the server has no such subscription (any more). */
  unsubscribeEvents(target: WebhookTarget): Promise<void>;
  listPrompts(cursor?: string): Promise<ListPromptsResult>;
  getPrompt(name: string, args?: Record<string, string>): Promise<GetPromptResult>;
  /**
   * Ask the server to suggest values for a prompt argument or resource-template variable
   * (`completion/complete`). Requires the server to declare the `completions` capability.
   */
  complete(params: CompleteRequestParams): Promise<CompleteResult>;
  setLoggingLevel(level: LoggingLevel): Promise<void>;

  /**
   * Task operations (async tool execution). Era-aware: the 2025-11-25 core `tasks/*`
   * requests on legacy connections, the `io.modelcontextprotocol/tasks` extension on
   * 2026-07-28 ones — see McpClient for the differences.
   */
  callToolWithTask(
    name: string,
    args?: Record<string, unknown>,
    onUpdate?: (update: TaskUpdate) => void,
    meta?: Record<string, unknown>
  ): Promise<CallToolResult>;
  callToolDetached(
    name: string,
    args?: Record<string, unknown>,
    meta?: Record<string, unknown>
  ): Promise<DetachedToolCall>;
  pollTask(taskId: string, onUpdate?: (update: TaskUpdate) => void): Promise<CallToolResult>;
  listTasks(cursor?: string): Promise<TasksPage>;
  getTask(taskId: string): Promise<AnyTask>;
  getTaskResult(taskId: string): Promise<CallToolResult>;
  cancelTask(taskId: string): Promise<AnyTask>;
}
