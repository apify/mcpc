/**
 * Compares a running session with the settings of a `mcpc connect` command. Such a command
 * describes the whole session, so `connect` fails when the running one was connected with
 * other settings, rather than reporting a session that does not do what was asked for.
 */

import type { ProxyConfig, ServerConfig, SessionData } from '../lib/types.js';
import { formatHostPort, hasHeader } from '../lib/utils.js';
import { DEFAULT_AUTH_PROFILE } from '../lib/auth/oauth-utils.js';
import {
  readKeychainProxyBearerToken,
  readKeychainSessionEnv,
  readKeychainSessionHeaders,
} from '../lib/auth/keychain.js';
import { DEFAULT_X402_BUDGET_USD } from '../lib/x402/budget.js';

/** The settings a `connect` command asks for. */
export interface RequestedSettings {
  /** Header and env values in plain text. */
  server: ServerConfig;
  profile?: string | undefined;
  noProfile?: boolean | undefined;
  proxy?: ProxyConfig | undefined;
  proxyBearerToken?: string | undefined;
  x402?: string | undefined;
  x402BudgetUsd?: number | undefined;
  insecure?: boolean | undefined;
  elicitation?: boolean | undefined;
}

/** Setting name, as the user knows it, to its value. Undefined means off. */
type Settings = Record<string, string | undefined>;

/**
 * Describe each setting that a running session has differently from what a `connect` command
 * asks for, as `<name>: <running> → <requested>`. Empty when they are the same. Headers, env
 * and the proxy token are compared by value, but no value of theirs is part of the result.
 */
export async function listSettingChanges(
  session: SessionData,
  requested: RequestedSettings
): Promise<string[]> {
  const plain = compare(
    { '--profile': session.profileName, ...plainSettings(session) },
    { '--profile': requestedProfile(session, requested), ...plainSettings(requested) },
    (running = 'off', wanted = 'off') => `${running} → ${wanted}`
  );

  // sessions.json has only the names of headers and env variables, the keychain the values
  const { headers, env } = session.server;
  const secret = compare(
    secretSettings(
      headers && { ...headers, ...(await readKeychainSessionHeaders(session.name)) },
      env && { ...env, ...(await readKeychainSessionEnv(session.name)) },
      session.proxy && (await readKeychainProxyBearerToken(session.name))
    ),
    secretSettings(requested.server.headers, requested.server.env, requested.proxyBearerToken),
    (running, wanted) =>
      running === undefined ? 'off → set' : wanted === undefined ? 'set → off' : 'different value'
  );

  return [...plain, ...secret];
}

function plainSettings(settings: Omit<RequestedSettings, 'profile' | 'noProfile'>): Settings {
  const { server, proxy, x402, x402BudgetUsd, insecure, elicitation } = settings;
  return {
    '--protocol-version': server.protocolVersion,
    '--timeout': server.timeout === undefined ? undefined : `${server.timeout}s`,
    '--proxy': proxy && formatHostPort(proxy.host, proxy.port),
    '--x402': x402,
    '--x402-budget': x402 && `$${x402BudgetUsd ?? DEFAULT_X402_BUDGET_USD}`,
    '--insecure': insecure ? 'on' : undefined,
    '--elicit': elicitation ? 'on' : undefined,
  };
}

function secretSettings(
  headers: Record<string, string> = {},
  env: Record<string, string> = {},
  proxyBearerToken?: string
): Settings {
  const settings: Settings = { '--proxy-bearer-token': proxyBearerToken };
  for (const [name, value] of Object.entries(headers)) {
    settings[`header ${name.toLowerCase()}`] = value;
  }
  for (const [name, value] of Object.entries(env)) settings[`env ${name}`] = value;
  return settings;
}

/**
 * The profile a `connect` command asks for, by the same rules as `connectSession`. A command
 * that names none takes the default profile if there is one, so an anonymous session fits it
 * too: a login that happened since does not make the same command fail.
 */
function requestedProfile(
  session: SessionData,
  { server, profile, noProfile, x402 }: RequestedSettings
): string | undefined {
  if (!server.url || noProfile) return undefined;
  if (profile) return profile;
  if (x402 || hasHeader(server.headers, 'Authorization')) return undefined;
  return session.profileName && DEFAULT_AUTH_PROFILE;
}

function compare(
  running: Settings,
  wanted: Settings,
  describe: (running: string | undefined, wanted: string | undefined) => string
): string[] {
  return Object.keys({ ...running, ...wanted })
    .filter((name) => running[name] !== wanted[name])
    .map((name) => `${name}: ${describe(running[name], wanted[name])}`);
}
