/**
 * Which JSON-RPC requests `mcpc @session request` refuses to send, and why.
 *
 * The command is a low-level escape hatch for methods mcpc has no command for (vendor and
 * draft extensions) and for looking at a server's unprocessed answer. It must not become a
 * way around the safeguards of the dedicated commands, or break the connection every other
 * command of the session shares. So it refuses:
 *
 * - core methods that make the server act or change state and have a command of their own:
 *   the command records tasks and subscriptions, handles x402 payments, and is what a
 *   permission rule such as "deny tools-call" names;
 * - messages that belong to the bridge (handshake, listen stream) or are never answered.
 *
 * Unknown methods are allowed: reaching them is the point of the command. The list is
 * deliberately on the strict side, since relaxing it later breaks nobody.
 *
 * Dependency-free, like `protocol.ts`: the CLI checks here before contacting the bridge,
 * and the core client repeats the check as a backstop for direct IPC callers.
 */

/** Refused methods (lowercase) and what to do instead; `@session` is filled in by the caller. */
const REFUSED_METHODS: Readonly<Record<string, string>> = {
  'tools/call': 'Use "mcpc @session tools-call" instead',
  'tasks/cancel': 'Use "mcpc @session tasks-cancel" instead',
  'resources/subscribe': 'Use "mcpc @session resources-subscribe" instead',
  'resources/unsubscribe': 'Use "mcpc @session resources-unsubscribe" instead',
  'events/stream': 'Use "mcpc @session events-stream" instead',
  'events/subscribe': 'Use "mcpc @session events-subscribe" instead',
  'events/unsubscribe': 'Use "mcpc @session events-unsubscribe" instead',
  'logging/setlevel': 'Use "mcpc @session logging-set-level" instead',
  'tasks/update': 'Use "mcpc @session tasks-result" to answer what the task asks for',
  initialize:
    'The session has already completed the handshake. Use "mcpc @session restart" to repeat it',
  'subscriptions/listen':
    'The session manages its own listen stream. Use "mcpc @session resources-subscribe" to follow a resource',
};

/** A method is sent as an HTTP header too (`Mcp-Method`), so only printable ASCII without spaces. */
const METHOD_PATTERN = /^[\x21-\x7e]+$/;

/**
 * Why `method` cannot be sent with the `request` command, or `undefined` when it can.
 *
 * Methods are compared case-insensitively, so a server with lenient routing cannot be used
 * to get around the list. The text never echoes a caller-supplied name: the bridge scans
 * error messages for words such as "unauthorized" to detect a rejected login. No trailing
 * period, like the messages in `protocol.ts`.
 */
export function refusedRequestReason(method: string, sessionName?: string): string | undefined {
  if (!METHOD_PATTERN.test(method)) {
    return 'Invalid method name: expected a JSON-RPC method such as tools/list';
  }
  const normalized = method.toLowerCase();
  if (normalized.startsWith('notifications/')) {
    return 'Cannot send notifications/* messages: they are notifications, which a server never answers';
  }
  if (!Object.hasOwn(REFUSED_METHODS, normalized)) return undefined;
  const hint = (REFUSED_METHODS[normalized] as string).replaceAll(
    '@session',
    sessionName ?? '@session'
  );
  return `Cannot send ${normalized === 'logging/setlevel' ? 'logging/setLevel' : normalized} as a raw request. ${hint}`;
}
