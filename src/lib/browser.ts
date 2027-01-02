/**
 * Opening a server-supplied URL in the user's browser: the OAuth login, and the browser
 * steps a server asks for (elicitation).
 */

import { AuthError } from './errors.js';
import { createLogger } from './logger.js';

const logger = createLogger('browser');

/** How long a launcher gets to report a problem. */
const LAUNCH_TIMEOUT_MILLIS = 1_000;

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
 * Returns true if the browser was opened successfully, false otherwise. A launcher that is
 * still running after a moment has opened it: some stay until the browser is closed.
 * Throws if the URL is not http(s) — that is a bad server, not a missing browser,
 * so it must not fall back to "paste this URL into your browser".
 */
export async function tryOpenBrowser(url: URL): Promise<boolean> {
  const { command, args } = getBrowserOpenCommand(url);
  const { spawn } = await import('child_process');

  const problem = await new Promise<string | undefined>((resolve) => {
    // Never a shell (see above). unref: mcpc can exit while the launcher is running
    const child = spawn(command, args, { stdio: 'ignore' });
    child.unref();
    const timer = setTimeout(() => resolve(undefined), LAUNCH_TIMEOUT_MILLIS);
    child.once('error', (error) => {
      clearTimeout(timer);
      resolve(error.message);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? undefined : `${command} exited with code ${code}`);
    });
  });
  if (problem !== undefined) logger.warn(`Failed to open browser: ${problem}`);
  else logger.debug('Browser opened successfully');
  return problem === undefined;
}
