/**
 * Interactive OAuth 2.1 flow with PKCE
 * Handles browser-based authorization with local callback server
 * Falls back to manual URL paste when browser is unavailable
 */

import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'http';
import type { Socket } from 'net';
import { URL } from 'url';
import { createInterface } from 'readline';
import { timingSafeEqual } from 'crypto';
import { auth as sdkAuth, OAuthError as SdkOAuthError } from '@modelcontextprotocol/client';
import { OAuthProvider, type OAuthProviderOptions } from './oauth-provider.js';
import { getServerHost } from '../utils.js';
import { AuthError, ClientError } from '../errors.js';
import { createLogger } from '../logger.js';
import { describeAuthError } from './client-credentials.js';
import type { AuthProfile } from '../types.js';
import {
  MCPC_OAUTH_CALLBACK_PORTS,
  validateClientMetadataUrl,
  getOAuthServerUrl,
} from './oauth-utils.js';
import { renderAuthPage } from './auth-page.js';
import { getAuthProfile } from './profiles.js';
import { proxyFetch } from '../proxy.js';
import { parseBearerChallenge, unionScopes } from './scope-challenge.js';

const logger = createLogger('oauth-flow');

/**
 * Parameters extracted from the authorization callback. `iss` is the RFC 9207
 * issuer identifier; when present the SDK validates it against the discovered
 * authorization server before redeeming the code (mix-up attack defense).
 */
export interface CallbackResult {
  code: string;
  state?: string;
  iss?: string;
}

/** Matches the MCP SDK error thrown when a server exposes no `registration_endpoint`. */
const DCR_UNSUPPORTED_PATTERN = /does not support dynamic client registration/i;

/**
 * OAuth `error` codes that mean the authorization server rejected mcpc as a
 * client, as opposed to a malformed request or a server-side fault.
 */
const CLIENT_REJECTED_CODES = new Set(['invalid_client', 'unauthorized_client', 'access_denied']);

/**
 * Cap on how much of the server's error response is echoed back to the user.
 * The SDK embeds the full raw response body in its message, which can be an
 * entire HTML error page.
 */
const MAX_DETAIL_LENGTH = 400;

/**
 * Rewrite a raw MCP SDK OAuth error into an actionable one when the failure
 * happened during dynamic client registration (DCR) — that is, before the user
 * was ever redirected to the authorization endpoint.
 *
 * Many hosted MCP servers do not allow open DCR: they either expose no
 * `registration_endpoint` (Asana's V2 MCP server delegates to
 * `app.asana.com`, which only knows clients pre-registered in Asana's
 * developer console), or the endpoint rejects unknown clients. Figma's remote
 * MCP server is a concrete example of the latter — its registration endpoint
 * returns a bare `403 Forbidden` for any client not on its approved allow-list.
 * Because that body is not valid OAuth-error JSON, the SDK surfaces it as the
 * opaque `HTTP 403: Invalid OAuth error response: ... Raw body: Forbidden`,
 * which gives the user no idea what to do next. Retrying cannot help; the user
 * must supply pre-registered client credentials (or a custom CIMD document).
 *
 * The suggested commands repeat the full server URL, not just its host: the
 * path is part of the resource identity, and dropping it can select a
 * different authorization server (Asana's `/v2/mcp` delegates to
 * `app.asana.com`, while the bare host is served by a separate, deprecated
 * authorization server that does support DCR).
 *
 * Phase detection: before the authorization redirect the only SDK request that
 * surfaces {@link SdkOAuthError} is client registration — discovery failures
 * are swallowed by the SDK, and the token exchange (plus its refresh variant,
 * disabled here by `forceReauth`) only runs after the redirect. Errors thrown
 * after the redirect, and pre-redirect errors unrelated to registration
 * (network faults, user cancellation), are returned unchanged so their own
 * messaging is preserved.
 *
 * @param error - The error thrown by the SDK auth flow.
 * @param context - The normalized server URL and whether the flow reached the
 *   authorization redirect.
 * @returns An {@link AuthError} with remediation guidance when the failure is
 *   registration-related, otherwise the original error unchanged.
 */
export function explainOAuthRegistrationFailure(
  error: unknown,
  context: { serverUrl: string; reachedAuthorization: boolean }
): unknown {
  // A failure after the authorization redirect (token exchange, user
  // cancellation, callback problems) is not a registration problem.
  if (context.reachedAuthorization) {
    return error;
  }

  const detail = describeAuthError(error);
  const dcrUnsupported = DCR_UNSUPPORTED_PATTERN.test(detail);
  const isRegistrationError = error instanceof SdkOAuthError;
  // The HTTP status only appears in the message for non-JSON error bodies
  // (the SDK's `Invalid OAuth error response` case); OAuth-coded rejections
  // carry a machine-readable errorCode instead. Keeping the status fallback
  // independent of the instanceof check also preserves the rewrite if the SDK
  // ever stops throwing typed errors from the registration path.
  const status = /\bHTTP (\d{3})\b/.exec(detail)?.[1];
  const rejectedByServer =
    status === '401' ||
    status === '403' ||
    (error instanceof SdkOAuthError && CLIENT_REJECTED_CODES.has(error.code));

  if (!dcrUnsupported && !isRegistrationError && !rejectedByServer) {
    return error;
  }

  const host = getServerHost(context.serverUrl);
  const truncatedDetail =
    detail.length > MAX_DETAIL_LENGTH ? `${detail.slice(0, MAX_DETAIL_LENGTH)}…` : detail;

  const lines: string[] = [];
  if (dcrUnsupported) {
    lines.push(
      `${host} does not support Dynamic Client Registration, and no pre-registered ` +
        `client credentials were provided.`
    );
  } else if (rejectedByServer) {
    lines.push(
      `${host} refused to register mcpc as an OAuth client${status ? ` (HTTP ${status})` : ''}.`,
      `Some MCP servers only accept a fixed allow-list of approved clients and reject ` +
        `Dynamic Client Registration from everyone else (Figma's remote MCP server behaves ` +
        `this way). When that happens there is no self-service client for mcpc to register.`
    );
  } else {
    // Any other registration failure (e.g. a 5xx outage or a rejected client
    // metadata field): report it honestly without claiming an allow-list.
    lines.push(`Client registration with ${host} failed: ${truncatedDetail}`);
  }

  // Keep the full server URL (scheme and path) in the suggested commands, so
  // that following them targets the same resource — and the same
  // authorization server — as the command that just failed.
  const loginTarget = context.serverUrl;
  const redirectUrl = `http://127.0.0.1:${MCPC_OAUTH_CALLBACK_PORTS[0]}/callback`;
  lines.push(
    '',
    'To authenticate, supply a client the server already recognizes:',
    `  • pre-registered client:  mcpc login ${loginTarget} --client-id <id> [--client-secret <secret>]`,
    `  • custom CIMD document:   mcpc login ${loginTarget} --client-metadata-url <https-url>`,
    '',
    `When registering a client with the provider, use ${redirectUrl} as its redirect URL ` +
      `(or pass --callback-host/--callback-port to match an already registered one), and ` +
      `pass --client-secret if the provider issued one — authorization servers that only ` +
      `accept confidential clients require it.`,
    '',
    `If the server restricts MCP access to specific approved clients, check with the ` +
      `provider whether third-party clients such as mcpc are supported.`
  );

  if (rejectedByServer && !dcrUnsupported) {
    lines.push('', `Server response: ${truncatedDetail}`);
  }

  return new AuthError(lines.join('\n'), { originalError: detail });
}

// Special key codes
const ESCAPE_KEY = '\x1b';
const CTRL_C = '\x03';
const ENTER_CR = '\r';
const ENTER_LF = '\n';

/**
 * Result from key handler callback
 */
type KeyHandlerResult<T> =
  { done: true; value: T } | { done: true; error: Error } | { done: false };

/**
 * Set up raw mode keypress listener
 * Returns cleanup function and allows custom key handling via callback
 */
function setupKeyListener<T>(onKey: (char: string) => KeyHandlerResult<T>): {
  promise: Promise<T>;
  cleanup: () => void;
} {
  let cleanup = (): void => {};
  let cleaned = false;

  const promise = new Promise<T>((resolve, reject) => {
    // Only set up key listener if stdin is a TTY
    if (!process.stdin.isTTY) {
      return; // Promise will never resolve, which is fine for non-TTY
    }

    const onData = (key: Buffer): void => {
      const result = onKey(key.toString());
      if (result.done) {
        cleanup();
        if ('error' in result) {
          reject(result.error);
        } else {
          resolve(result.value);
        }
      }
    };

    // Enable raw mode to capture individual keypresses
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('data', onData);

    cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      process.stdin.off('data', onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
    };
  });

  return { promise, cleanup };
}

/**
 * Wait for user to press Escape key
 * Returns a promise that rejects when Escape is pressed
 */
function waitForEscapeKey(): { promise: Promise<never>; cleanup: () => void } {
  const { promise, cleanup } = setupKeyListener<never>((char) => {
    if (char === ESCAPE_KEY || char === CTRL_C) {
      return { done: true, error: new ClientError('Authentication cancelled by user') };
    }
    return { done: false };
  });
  return { promise, cleanup };
}

/**
 * Prompt user to press Enter to continue
 * Returns true if Enter was pressed, false otherwise
 */
async function waitForEnterKey(prompt: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    return true;
  }

  process.stderr.write(prompt);

  const { promise } = setupKeyListener<boolean>((char) => {
    console.error(''); // Print newline after keypress
    if (char === ENTER_CR || char === ENTER_LF) {
      return { done: true, value: true };
    }
    // Any other key cancels
    return { done: true, value: false };
  });

  return promise;
}

/**
 * Result of OAuth flow
 */
export interface OAuthFlowResult {
  profile: AuthProfile;
  success: boolean;
}

/**
 * Start a local HTTP server for OAuth callback
 * Returns the server, a promise that resolves with the authorization code, and a destroy function
 *
 * The callback URI is a fixed, well-known loopback port, so any web page open
 * during a login can request it (a plain GET needs no CORS preflight). The
 * server therefore acts only on a callback whose `state` echoes the value
 * registered via `expectState()` for this login; every other request gets a
 * 400 page and is otherwise ignored — it neither resolves nor rejects
 * `codePromise`, so a foreign hit can neither abort the login nor plant its
 * own authorization code (login CSRF).
 *
 * Exported for unit tests.
 */
export function startCallbackServer(
  port: number,
  context: { serverUrl: string; profileName: string; scope?: string }
): {
  server: Server;
  codePromise: Promise<CallbackResult>;
  destroyConnections: () => void;
  expectState: (state: string) => void;
} {
  let resolveCode: (value: CallbackResult) => void;
  let rejectCode: (error: Error) => void;
  let expectedState: string | undefined;

  const codePromise = new Promise<CallbackResult>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  // The flow attaches its handlers only once the SDK has finished discovery
  // and registration and the user has confirmed the browser launch. A
  // callback that arrives before that (a stale tab reloading an old
  // `?error=` redirect) must not become an unhandled rejection that crashes
  // the CLI; the race below still observes the rejection.
  codePromise.catch(() => {});

  // Track active connections so we can forcibly close them
  const sockets = new Set<Socket>();

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    // Validate Host header to prevent DNS rebinding attacks.
    // Only allow requests explicitly targeting localhost or 127.0.0.1.
    const host = req.headers.host || '';
    const hostWithoutPort = host.split(':')[0] || '';
    if (hostWithoutPort !== 'localhost' && hostWithoutPort !== '127.0.0.1') {
      logger.warn(`Rejected OAuth callback request with unexpected Host header: ${host}`);
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    const url = new URL(req.url || '/', `http://localhost:${port}`);

    if (url.pathname === '/callback') {
      const code = url.searchParams.get('code');
      const error = url.searchParams.get('error');
      const errorDescription = url.searchParams.get('error_description');
      const state = url.searchParams.get('state') || undefined;
      // RFC 9207 issuer identification — validated by the SDK before redeeming the code
      const iss = url.searchParams.get('iss') || undefined;

      const info = [
        { label: 'Server', value: getServerHost(context.serverUrl) },
        { label: 'Profile', value: context.profileName },
        { label: 'Scopes', value: context.scope },
      ];

      // Discard callbacks that do not belong to this login (OAuth 2.1 §7.15,
      // MCP security best practices). Checked before `error` on purpose: an
      // attacker-sent `?error=` must not abort the login either.
      if (expectedState === undefined || state === undefined || !safeEqual(state, expectedState)) {
        logger.warn(
          `Ignored OAuth callback with ${state === undefined ? 'no' : 'a mismatched'} state parameter`
        );
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          renderAuthPage({
            success: false,
            title: 'mcpc login: callback ignored',
            message:
              'This callback does not match the login mcpc is waiting for, so it was ignored.',
            detail: 'Return to the terminal and complete the authorization from the URL it shows.',
            info,
          })
        );
        return;
      }

      if (error) {
        const message = errorDescription || error;
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          renderAuthPage({
            success: false,
            title: 'mcpc login failed',
            message: 'The authorization server returned an error.',
            detail: message,
            info,
          })
        );
        rejectCode(new ClientError(`OAuth error: ${message}`));
        return;
      }

      if (!code) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          renderAuthPage({
            success: false,
            title: 'mcpc login failed',
            message: 'No authorization code was received from the server.',
            info,
          })
        );
        rejectCode(new ClientError('No authorization code in callback'));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        renderAuthPage({
          success: true,
          title: 'mcpc login succeeded',
          message:
            'Your authentication profile has been securely saved. You can now use it in your mcpc sessions.',
          info,
        })
      );
      const result: CallbackResult = { code };
      if (state !== undefined) {
        result.state = state;
      }
      if (iss !== undefined) {
        result.iss = iss;
      }
      resolveCode(result);
    } else {
      res.writeHead(404);
      res.end('Not found');
    }
  });

  // Track connections for cleanup
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => {
      sockets.delete(socket);
    });
  });

  // Function to forcibly close all connections
  const destroyConnections = (): void => {
    for (const socket of sockets) {
      socket.destroy();
    }
    sockets.clear();
  };

  const expectState = (state: string): void => {
    expectedState = state;
  };

  return { server, codePromise, destroyConnections, expectState };
}

/**
 * Constant-time string comparison for the OAuth `state` echo. The state is
 * random and single-use, so timing hardly matters, but the comparison is
 * cheap and removes the question.
 */
function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

/**
 * The `state` the authorization URL carries. Every interactive login must
 * send one, otherwise the callback server could not tell this login's
 * callback from a foreign request on the same loopback port.
 */
function requireState(authorizationUrl: URL): string {
  const state = authorizationUrl.searchParams.get('state');
  if (!state) {
    throw new ClientError('Internal error: authorization URL carries no state parameter');
  }
  return state;
}

/**
 * Find an available port for the OAuth callback server.
 * Tries each port in `ports` in order and returns the first free one.
 * Throws if all ports are occupied.
 */
async function findAvailablePort(ports: readonly number[]): Promise<number> {
  for (const port of ports) {
    try {
      await new Promise<void>((resolve, reject) => {
        const testServer = createServer();
        testServer.once('error', reject);
        testServer.once('listening', () => {
          testServer.close(() => resolve());
        });
        testServer.listen(port, '127.0.0.1');
      });
      return port;
    } catch {
      // Port is in use, try next one
    }
  }
  throw new ClientError(
    `Could not find available port for OAuth callback server (tried ports ${ports.join(', ')}). ` +
      'Another mcpc login may be in progress — wait for it to finish and try again.'
  );
}

/**
 * Reject authorization URLs that are not plain `http:`/`https:` before they are
 * shown to the user or handed to the browser launcher.
 *
 * The URL comes from the authorization server's metadata, i.e. from whatever
 * server the user typed into `mcpc login` (or a server it pointed to). The MCP
 * security best practices require clients to only open `http://` and
 * `https://` authorization URLs — anything else (`javascript:`, `file:`,
 * custom app schemes) must never reach the OS URL handler.
 */
export function assertHttpAuthorizationUrl(url: URL): void {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new AuthError(
      `Authorization server returned an authorization URL with unsupported scheme "${url.protocol}" ` +
        '(only http: and https: are allowed). Refusing to open it.'
    );
  }
}

/**
 * Build the platform command that opens `url` in the default browser.
 *
 * Exported for tests. Two invariants are enforced here and guarded by unit
 * tests, because the URL is server-controlled:
 *
 * - The URL must be `http:`/`https:` (see `assertHttpAuthorizationUrl`).
 * - The command is never a shell. In particular, Windows must not use
 *   `cmd.exe /c start`: libuv only quotes arguments containing whitespace or
 *   double quotes, so `&`, `|`, `^` and `%VAR%` in a URL reach `cmd.exe`
 *   unescaped and are interpreted as commands. `rundll32 url.dll,FileProtocolHandler`
 *   hands the URL straight to the shell-execute API (the approach used by the
 *   GitHub CLI and Go's `pkg/browser`), with no command interpreter in between.
 */
export function getBrowserOpenCommand(
  url: URL,
  platform: NodeJS.Platform = process.platform
): { command: string; args: string[] } {
  assertHttpAuthorizationUrl(url);
  // WHATWG URL serialisation percent-encodes whitespace and double quotes, so the
  // string is always a single, unambiguous argument for the launcher.
  const target = url.toString();

  if (platform === 'darwin') {
    return { command: 'open', args: [target] };
  }
  if (platform === 'win32') {
    return { command: 'rundll32', args: ['url.dll,FileProtocolHandler', target] };
  }
  return { command: 'xdg-open', args: [target] };
}

/**
 * Open a URL in the default browser
 * Uses platform-specific commands (see `getBrowserOpenCommand`)
 * Returns true if the browser was opened successfully, false otherwise.
 * Throws if the URL is not http(s) — that is a bad server, not a missing browser,
 * so it must not fall back to "paste this URL into your browser".
 */
async function tryOpenBrowser(url: URL): Promise<boolean> {
  const { command, args } = getBrowserOpenCommand(url);

  const { execFile } = await import('child_process');
  const { promisify } = await import('util');
  const execFileAsync = promisify(execFile);

  try {
    await execFileAsync(command, args);
    logger.debug('Browser opened successfully');
    return true;
  } catch (error) {
    logger.warn(`Failed to open browser: ${(error as Error).message}`);
    return false;
  }
}

/**
 * Extract authorization code, state, and issuer (RFC 9207 `iss`) from a callback URL
 * Parses URLs like: http://localhost:8000/callback?code=abc123&state=xyz
 * The `state` must echo `expectedState`, like on the callback server.
 */
export function extractCodeFromUrl(callbackUrl: string, expectedState: string): CallbackResult {
  try {
    // Handle both full URLs and just query strings
    const url = callbackUrl.startsWith('http')
      ? new URL(callbackUrl)
      : new URL(callbackUrl, 'http://localhost');

    const code = url.searchParams.get('code');
    const error = url.searchParams.get('error');
    const errorDescription = url.searchParams.get('error_description');
    const state = url.searchParams.get('state') || undefined;
    const iss = url.searchParams.get('iss') || undefined;

    if (state === undefined || !safeEqual(state, expectedState)) {
      throw new ClientError(
        'The pasted URL does not belong to this login (missing or mismatched state parameter). ' +
          'Paste the callback URL the browser reached from the authorization URL shown above.'
      );
    }

    if (error) {
      const message = errorDescription || error;
      throw new ClientError(`OAuth error: ${message}`);
    }

    if (!code) {
      throw new ClientError(
        'No authorization code found in the URL. Make sure you copied the full URL from the browser address bar after authorizing.'
      );
    }

    const result: CallbackResult = { code };
    if (state !== undefined) {
      result.state = state;
    }
    if (iss !== undefined) {
      result.iss = iss;
    }
    return result;
  } catch (e) {
    if (e instanceof ClientError) throw e;
    throw new ClientError(
      'Invalid URL. Please paste the full URL from the browser address bar after authorizing.'
    );
  }
}

/**
 * Prompt user to paste the callback URL from their browser
 * Uses readline (not raw mode) so it works in all terminal environments
 */
function promptForCallbackUrl(expectedState: string): {
  promise: Promise<CallbackResult>;
  cleanup: () => void;
} {
  const rl = createInterface({
    input: process.stdin,
    output: process.stderr,
  });

  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    rl.close();
    // Closing readline only pauses stdin. When stdin is a pipe whose writer stays open
    // (an agent harness, `ssh -T`, `docker exec -i`), the paused pipe still keeps the
    // process alive, so a finished login would hang forever.
    (process.stdin as { unref?: () => void }).unref?.();
  };

  const promise = new Promise<CallbackResult>((resolve, reject) => {
    rl.question('\nPaste the callback URL from your browser here:\n> ', (answer: string) => {
      cleanup();
      const trimmed = answer.trim();
      if (!trimmed) {
        reject(new ClientError('Authentication cancelled by user'));
        return;
      }
      try {
        resolve(extractCodeFromUrl(trimmed, expectedState));
      } catch (e) {
        reject(e);
      }
    });

    rl.on('close', () => {
      // Handle Ctrl+C / Ctrl+D
      if (!cleaned) {
        cleaned = true;
        reject(new ClientError('Authentication cancelled by user'));
      }
    });
  });

  return { promise, cleanup };
}

/**
 * Find an available loopback port for the OAuth callback server: the exact
 * `--callback-port` when given, otherwise the first free port from mcpc's
 * fixed callback port list.
 */
export async function findCallbackPort(callbackPort?: number): Promise<number> {
  return findAvailablePort(callbackPort ? [callbackPort] : MCPC_OAUTH_CALLBACK_PORTS);
}

/**
 * Drive one interactive authorization redirect: start the loopback callback
 * server on `port`, show the authorization URL, ask for confirmation before
 * opening the browser (with paste-the-callback-URL fallback when the browser
 * cannot be opened, and Esc to cancel), and wait for the authorization code.
 *
 * Used by login flows that build their own authorization URL — e.g. the
 * enterprise IdP SSO of the id-jag grant. `performOAuthFlow` below keeps its
 * own copy of this choreography because it is interleaved with the SDK's
 * `auth()` orchestration.
 */
export async function runInteractiveAuthorization(
  authorizationUrl: URL,
  port: number,
  context: { serverUrl: string; profileName: string; scope?: string }
): Promise<CallbackResult> {
  const expectedState = requireState(authorizationUrl);
  const { server, codePromise, destroyConnections, expectState } = startCallbackServer(
    port,
    context
  );
  expectState(expectedState);
  let escapeHandler: ReturnType<typeof waitForEscapeKey> | null = null;
  let pasteHandler: ReturnType<typeof promptForCallbackUrl> | null = null;

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        logger.debug(`Callback server listening on port ${port}`);
        resolve();
      });
    });

    // Refuse non-http(s) URLs before showing them — the user would otherwise
    // be invited to paste them into a browser if the launcher fails.
    assertHttpAuthorizationUrl(authorizationUrl);

    // Interactive chatter goes to stderr so stdout stays clean for --json output.
    console.error(`\nAuthorization URL: ${authorizationUrl.toString()}`);
    const confirmed = await waitForEnterKey(
      'Press Enter to open browser (any other key to cancel): '
    );
    if (!confirmed) {
      throw new ClientError('Authentication cancelled by user');
    }

    console.error('Opening browser...');
    const opened = await tryOpenBrowser(authorizationUrl);

    const racers: Promise<CallbackResult>[] = [codePromise];
    if (opened) {
      console.error('If the browser does not open automatically, please visit the URL above.');
      console.error('Press Esc to cancel.\n');
      escapeHandler = waitForEscapeKey();
      racers.push(escapeHandler.promise as Promise<CallbackResult>);
    } else {
      console.error(
        '\nCould not open browser. Please open the authorization URL above in your browser.'
      );
      console.error(
        'After authorizing, copy the full callback URL from the browser address bar and paste it here.'
      );
      pasteHandler = promptForCallbackUrl(expectedState);
      racers.push(pasteHandler.promise);
    }

    return await Promise.race(racers);
  } finally {
    escapeHandler?.cleanup();
    pasteHandler?.cleanup();
    destroyConnections();
    server.close();
  }
}

/** How long the unauthenticated probe for the server's 401 challenge may take. */
const AUTH_CHALLENGE_PROBE_TIMEOUT_MILLIS = 10_000;

/** What an MCP server's `WWW-Authenticate` challenge told an unauthenticated probe. */
export interface AuthChallenge {
  /** The `scope` parameter: the scopes the server wants a client to request. */
  scope?: string;
  /** The `resource_metadata` parameter: where the server's RFC 9728 document lives. */
  resourceMetadataUrl?: URL;
}

/**
 * Ask the MCP server, without credentials, which scopes it wants.
 *
 * The MCP authorization spec puts the `scope` parameter of the server's 401
 * `WWW-Authenticate` challenge first in the scope selection order, ahead of the
 * `scopes_supported` list in its protected resource metadata. The SDK's `auth()`
 * never sends a request to the MCP server itself, so mcpc issues one JSON-RPC
 * `ping` and reads the challenge. Any failure, or a server that answers without
 * a challenge, yields undefined and leaves scope selection to the metadata.
 */
export async function probeAuthChallenge(serverUrl: string): Promise<AuthChallenge | undefined> {
  try {
    const response = await proxyFetch(serverUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'ping' }),
      signal: AbortSignal.timeout(AUTH_CHALLENGE_PROBE_TIMEOUT_MILLIS),
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.status !== 401 && response.status !== 403) {
      logger.debug(`Auth challenge probe: server answered HTTP ${response.status}, no challenge`);
      return undefined;
    }
    const challenge = parseBearerChallenge(response.headers.get('www-authenticate'));
    if (!challenge) {
      logger.debug(`Auth challenge probe: HTTP ${response.status} without a Bearer challenge`);
      return undefined;
    }
    logger.debug(
      `Auth challenge probe: HTTP ${response.status}, scope: ${challenge.scope ?? 'none'}, ` +
        `resource_metadata: ${challenge.resourceMetadata ?? 'none'}`
    );
    let resourceMetadataUrl: URL | undefined;
    if (challenge.resourceMetadata) {
      try {
        resourceMetadataUrl = new URL(challenge.resourceMetadata);
      } catch {
        logger.debug('Auth challenge probe: ignoring malformed resource_metadata URL');
      }
    }
    return {
      ...(challenge.scope ? { scope: challenge.scope } : {}),
      ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
    };
  } catch (error) {
    logger.debug(`Auth challenge probe failed: ${(error as Error).message}`);
    return undefined;
  }
}

/**
 * Decide which scopes the login requests (MCP spec "Scope Selection Strategy" and
 * "Step-Up Authorization Flow"):
 *
 * - `--scope` wins verbatim; the user asked for exactly these.
 * - Otherwise the union of the server's 401 challenge scope and the scopes the
 *   profile being refreshed was granted before, so a re-login after a 403
 *   `insufficient_scope` keeps every permission it already had.
 * - Nothing known: undefined, and the SDK falls back to `scopes_supported`.
 */
export async function resolveLoginScope(
  serverUrl: string,
  profileName: string,
  explicitScope: string | undefined,
  challenge: AuthChallenge | undefined
): Promise<{ scope: string | undefined; reason: string | undefined }> {
  if (explicitScope !== undefined) {
    return { scope: explicitScope, reason: undefined };
  }
  const existing = await getAuthProfile(serverUrl, profileName).catch(() => undefined);
  const granted = existing?.scopes ?? [];
  const scope = unionScopes(challenge?.scope, granted);
  if (!scope) return { scope: undefined, reason: undefined };
  const sources: string[] = [];
  if (challenge?.scope) sources.push("the server's WWW-Authenticate challenge");
  if (granted.length > 0) sources.push(`the scopes profile "${profileName}" already holds`);
  return { scope, reason: sources.join(' and ') };
}

/**
 * Perform interactive OAuth flow
 * Opens browser for user authentication and handles callback
 * Falls back to manual URL paste when browser cannot be opened
 */
export async function performOAuthFlow(
  serverUrl: string,
  profileName: string,
  scope?: string,
  clientCredentials?: { clientId?: string; clientSecret?: string; clientMetadataUrl?: string },
  callbackPort?: number,
  callbackHost?: string,
  clientName?: string
): Promise<OAuthFlowResult> {
  logger.debug(`Starting OAuth flow for ${serverUrl} (profile: ${profileName})`);

  // Normalize the server URL for OAuth. Any query string (e.g. Apify's
  // `?tools=` tool filter) is a connection-level concern, not part of the
  // server's OAuth identity; leaving it in corrupts SDK discovery and makes
  // registration fall back to `POST <origin>/register` (a 404 on the MCP
  // server). Strip it so `login <url>?tools=...` behaves like `login <url>`.
  const normalizedServerUrl = getOAuthServerUrl(serverUrl);

  // Warn about OAuth over plain HTTP (except localhost)
  const parsedUrl = new URL(normalizedServerUrl);
  if (
    parsedUrl.protocol === 'http:' &&
    parsedUrl.hostname !== 'localhost' &&
    parsedUrl.hostname !== '127.0.0.1'
  ) {
    console.warn('\nWarning: OAuth over plain HTTP is insecure. Only use for local development.\n');
  }

  // When --callback-port is set, use that exact port. Otherwise try the
  // fixed mcpc port list that matches the hosted CIMD's redirect_uris.
  const port = await findAvailablePort(callbackPort ? [callbackPort] : MCPC_OAUTH_CALLBACK_PORTS);
  // --callback-host only changes the redirect URI string handed to the
  // authorization server (some pre-registered clients accept only the
  // `localhost` form). The callback server below always binds the loopback
  // IP literal, never a hostname, per RFC 8252 §8.3 — browsers that resolve
  // localhost to ::1 first fall back to 127.0.0.1 on connection refusal.
  const redirectUrl = `http://${callbackHost || '127.0.0.1'}:${port}/callback`;

  logger.debug(`Using redirect URL: ${redirectUrl}`);

  // Validate --client-metadata-url (CIMD) early so users get a clear error
  if (clientCredentials?.clientMetadataUrl) {
    validateClientMetadataUrl(clientCredentials.clientMetadataUrl);
  }

  // When client credentials are provided, the provider uses them instead of
  // dynamic registration. Either way the registration stored in the keychain
  // is left alone until the new login has produced tokens: a fresh client-id
  // is obtained (an old one may carry a different redirect URI, or the server
  // may now support CIMD), but a cancelled or failed login must leave the
  // existing profile refreshable. See OAuthProvider for the deferred write.
  let resolvedClientCredentials: { clientId: string; clientSecret?: string } | undefined;
  if (clientCredentials?.clientId) {
    logger.debug(`Using provided client credentials for ${profileName} @ ${normalizedServerUrl}`);
    resolvedClientCredentials = { clientId: clientCredentials.clientId };
    if (clientCredentials.clientSecret) {
      resolvedClientCredentials.clientSecret = clientCredentials.clientSecret;
    }
  }

  // Create OAuth provider in auth flow mode with forceReauth=true
  // This allows users to change scope or switch accounts
  // Old tokens and the old client registration are only overwritten after
  // successful authentication
  const providerOptions: OAuthProviderOptions = {
    serverUrl: normalizedServerUrl,
    profileName,
    redirectUrl,
    forceReauth: true,
  };
  if (resolvedClientCredentials) {
    providerOptions.clientCredentials = resolvedClientCredentials;
  }
  if (clientCredentials?.clientMetadataUrl) {
    providerOptions.clientMetadataUrl = clientCredentials.clientMetadataUrl;
  }
  if (clientName) {
    providerOptions.clientName = clientName;
  }
  const provider = new OAuthProvider(providerOptions);

  // Start callback server
  const callbackContext: { serverUrl: string; profileName: string; scope?: string } = {
    serverUrl: normalizedServerUrl,
    profileName,
  };
  const { server, codePromise, destroyConnections, expectState } = startCallbackServer(
    port,
    callbackContext
  );

  // Track whether browser failed so we can fall back to URL paste
  let browserFailed = false;

  // The `state` this login sent; set once the SDK hands over the authorization URL
  let expectedState: string | undefined;

  // Track whether the flow reached the authorization redirect. Used to
  // distinguish discovery/registration failures (before this point) from
  // failures during user interaction or code exchange (after this point).
  let reachedAuthorization = false;

  // Handler refs for cleanup
  const pasteHandlerRef: { current: { cleanup: () => void } | null } = { current: null };

  // What the server's 401 challenge said, and the scope this login requests
  let challenge: AuthChallenge | undefined;
  let requestedScope: string | undefined;

  try {
    // Start server
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        logger.debug(`Callback server listening on port ${port}`);
        resolve();
      });
    });

    // Scope selection: --scope verbatim, else the server's 401 challenge unioned
    // with what this profile already holds (see resolveLoginScope). Runs after the
    // callback server is up: the probe is one more request to the MCP server, and
    // a server that stalls it must not delay the redirect port being bound.
    challenge = scope === undefined ? await probeAuthChallenge(normalizedServerUrl) : undefined;
    const resolved = await resolveLoginScope(normalizedServerUrl, profileName, scope, challenge);
    requestedScope = resolved.scope;
    if (requestedScope !== undefined) {
      if (resolved.reason) {
        console.error(`Requesting scopes: ${requestedScope} (from ${resolved.reason})`);
      }
      provider.setRequestedScope(requestedScope);
      callbackContext.scope = requestedScope;
    }

    // Escape handler - set up after browser opens (use object wrapper to avoid TypeScript closure narrowing)
    const escapeHandlerRef: { current: ReturnType<typeof waitForEscapeKey> | null } = {
      current: null,
    };

    // Override redirectToAuthorization to open browser
    provider.redirectToAuthorization = async (authorizationUrl: URL) => {
      // Reaching this point means discovery and client registration both
      // succeeded — any later failure is not a registration problem.
      reachedAuthorization = true;

      // The SDK adds the `state` from `provider.state()`. Should it ever not
      // (it is RECOMMENDED, not REQUIRED, in OAuth 2.1), send the provider's
      // value anyway: the callback server only accepts callbacks that echo it,
      // and some authorization servers require the parameter outright.
      if (!authorizationUrl.searchParams.has('state')) {
        authorizationUrl.searchParams.set('state', await provider.state());
      }
      expectedState = requireState(authorizationUrl);
      expectState(expectedState);

      // Refuse non-http(s) URLs before showing them — the user would otherwise
      // be invited to paste them into a browser if the launcher fails.
      assertHttpAuthorizationUrl(authorizationUrl);

      logger.debug('Opening browser for authorization...');
      // Interactive chatter goes to stderr so stdout stays clean for --json output.
      console.error(`\nAuthorization URL: ${authorizationUrl.toString()}`);

      // Ask for confirmation before opening browser
      const confirmed = await waitForEnterKey(
        'Press Enter to open browser (any other key to cancel): '
      );
      if (!confirmed) {
        throw new ClientError('Authentication cancelled by user');
      }

      console.error('Opening browser...');
      const opened = await tryOpenBrowser(authorizationUrl);

      if (opened) {
        console.error('If the browser does not open automatically, please visit the URL above.');
        console.error('Press Esc to cancel.\n');
        // Set up escape key handler AFTER Enter confirmation (to avoid raw mode conflicts)
        escapeHandlerRef.current = waitForEscapeKey();
      } else {
        browserFailed = true;
        console.error(
          '\nCould not open browser. Please open the authorization URL above in your browser.'
        );
        console.error(
          'After authorizing, copy the full callback URL from the browser address bar and paste it here.'
        );
      }
    };

    try {
      // Start OAuth flow
      logger.debug('Calling SDK auth()...');
      const authOptions: { serverUrl: string; scope?: string; resourceMetadataUrl?: URL } = {
        serverUrl: normalizedServerUrl,
      };
      if (requestedScope !== undefined) {
        authOptions.scope = requestedScope;
      }
      // The challenge's resource_metadata points straight at the RFC 9728 document,
      // which may live somewhere the well-known probes would not find.
      if (challenge?.resourceMetadataUrl) {
        authOptions.resourceMetadataUrl = challenge.resourceMetadataUrl;
      }
      const result = await sdkAuth(provider, authOptions);

      if (result === 'REDIRECT') {
        // Wait for callback with authorization code, or user pressing Escape
        logger.debug('Waiting for authorization code...');
        const racers: Promise<CallbackResult>[] = [codePromise];

        if (browserFailed) {
          // Browser didn't open - also accept pasted callback URL
          if (expectedState === undefined) {
            throw new ClientError('Internal error: authorization was not started');
          }
          const urlHandler = promptForCallbackUrl(expectedState);
          pasteHandlerRef.current = urlHandler;
          racers.push(urlHandler.promise);
        } else if (escapeHandlerRef.current) {
          racers.push(escapeHandlerRef.current.promise as Promise<CallbackResult>);
        }

        const { code, iss } = await Promise.race(racers);

        // Exchange code for tokens. The `iss` callback parameter (RFC 9207) is passed
        // through so the SDK validates the issuer before redeeming the code.
        logger.debug('Exchanging authorization code for tokens...');
        const tokenOptions: {
          serverUrl: string;
          authorizationCode: string;
          scope?: string;
          iss?: string;
        } = {
          serverUrl: normalizedServerUrl,
          authorizationCode: code,
        };
        if (requestedScope !== undefined) {
          tokenOptions.scope = requestedScope;
        }
        if (iss !== undefined) {
          tokenOptions.iss = iss;
        }
        await sdkAuth(provider, tokenOptions);
      }
    } finally {
      // Clean up escape key handler and paste handler
      escapeHandlerRef.current?.cleanup();
      pasteHandlerRef.current?.cleanup();
    }

    // Get the saved profile
    const profile = (provider as unknown as { _authProfile?: AuthProfile })._authProfile;
    if (!profile) {
      throw new ClientError('Failed to save authentication profile');
    }

    logger.debug('OAuth flow completed successfully');
    return {
      profile,
      success: true,
    };
  } catch (error) {
    logger.debug(`OAuth flow failed: ${(error as Error).message}`);
    throw explainOAuthRegistrationFailure(error, {
      serverUrl: normalizedServerUrl,
      reachedAuthorization,
    });
  } finally {
    // Clean up paste handler in case of error
    pasteHandlerRef.current?.cleanup();
    // Close callback server and destroy all connections
    destroyConnections();
    server.close();
  }
}
