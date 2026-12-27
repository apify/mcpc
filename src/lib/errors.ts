/**
 * Custom error classes for mcpc with exit codes
 *
 * Exit codes:
 * - 0: Success
 * - 1: Client error (invalid arguments, command not found)
 * - 2: Server error (tool execution failed, resource not found)
 * - 3: Network error (connection failed, timeout)
 * - 4: Authentication error (invalid credentials, forbidden)
 */

/**
 * Base error class for all mcpc errors
 * Contains an exit code for CLI error handling
 */
export class McpError extends Error {
  public readonly code: number;
  public readonly details?: unknown;

  constructor(message: string, code: number, details?: unknown) {
    super(message);
    this.name = this.constructor.name;
    this.code = code;
    this.details = details;

    // Maintains proper stack trace for where error was thrown (V8 only)
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, this.constructor);
    }
  }

  /**
   * Convert error to JSON format for --json output
   */
  toJSON(): Record<string, unknown> {
    return {
      error: this.name,
      message: this.message,
      code: this.code,
      details: this.details,
    };
  }
}

/**
 * Client error (exit code 1)
 * Used for invalid arguments, unknown commands, validation errors, etc.
 */
export class ClientError extends McpError {
  constructor(message: string, details?: unknown) {
    super(message, 1, details);
  }
}

/**
 * Server error (exit code 2)
 * Used for MCP server errors, tool execution failures, resource not found, etc.
 */
export class ServerError extends McpError {
  constructor(message: string, details?: unknown) {
    super(message, 2, details);
  }
}

/** The `error` member of a JSON-RPC response, as the server sent it */
export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

/**
 * A server error that keeps the JSON-RPC error it stands for (exit code 2)
 *
 * Raised by the `request` command, whose callers want the server's own answer: `rpcError`
 * is printed next to the message (`--json`: as the `rpcError` field).
 */
export class RpcError extends ServerError {
  public readonly rpcError: JsonRpcErrorObject;

  constructor(message: string, rpcError: JsonRpcErrorObject, details?: unknown) {
    super(message, details);
    this.rpcError = rpcError;
  }
}

/**
 * Network error (exit code 3)
 * Used for connection failures, timeouts, DNS errors, etc.
 */
export class NetworkError extends McpError {
  constructor(message: string, details?: unknown) {
    super(message, 3, details);
  }
}

/**
 * Authentication error (exit code 4)
 * Used for invalid credentials, forbidden access, token expiry, etc.
 */
export class AuthError extends McpError {
  constructor(message: string, details?: unknown) {
    super(message, 4, details);
  }
}

/**
 * IPC request timeout (exit code 3)
 *
 * Raised when the CLI gives up waiting for the bridge to answer over the IPC
 * socket. Unlike a socket failure, a timeout does NOT mean the bridge crashed —
 * the bridge (and the MCP server behind it) may still be processing the request.
 * Callers must therefore never treat this as "safe to restart and retry":
 * restarting the bridge would tear down an in-flight request, and re-sending it
 * could execute a non-idempotent tool call twice.
 */
export class IpcTimeoutError extends NetworkError {}

/**
 * Check if an error message indicates an authentication error from the server.
 * Uses word boundaries for numeric codes (401, 403) to avoid false positives
 * from error codes or other numbers that happen to contain these digits.
 */
export function isAuthenticationError(errorMessage: string): boolean {
  return /invalid_token|unauthorized|missing.*token|access.*token|authentication|re-authenticate|\b401\b|\b403\b/i.test(
    errorMessage
  );
}

/**
 * Create an AuthError with helpful login guidance for server auth failures
 *
 * @param target - Server URL or target for login command
 * @param options - Optional session name; when present, the hint also points at `mcpc <session> logs` for debugging.
 */
export function createServerAuthError(
  target: string,
  options?: { sessionName?: string; originalError?: Error }
): AuthError {
  let hint: string;
  if (options?.sessionName) {
    hint =
      `Try restarting the session first (refreshes the token):\n` +
      `  mcpc ${options.sessionName} restart\n\n` +
      `If the error persists, re-authenticate:\n` +
      `  mcpc login ${target}\n` +
      `  mcpc ${options.sessionName} restart\n\n` +
      `For details, run: mcpc ${options.sessionName} logs`;
  } else {
    hint =
      `To authenticate, run:\n` + `  mcpc login ${target}\n\n` + `Then run your command again.`;
  }

  return new AuthError(
    `Authentication required by server.\n\n` + hint,
    options?.originalError ? { originalError: options.originalError } : undefined
  );
}

/**
 * Type guard to check if an error is McpError
 */
export function isMcpError(error: unknown): error is McpError {
  return error instanceof McpError;
}

/**
 * Check if an error is a shutdown-related error that should be ignored
 * This includes:
 * - AbortError (DOMException) - when HTTP connections or SSE streams are closed
 * - "Not connected" errors - when SDK tries to send after connection closed
 * - "Failed to send an error response" - when cleanup races with pending responses
 */
export function isShutdownError(error: unknown): boolean {
  if (!error) return false;

  // Check for DOMException with name 'AbortError'
  if (error instanceof Error) {
    if (error.name === 'AbortError') return true;
    if (error.message.includes('AbortError')) return true;
    if (error.message.includes('aborted')) return true;
    // Check for shutdown-related errors that occur when connection is already closed
    if (error.message.includes('Not connected')) return true;
    if (error.message.includes('Failed to send an error response')) return true;
  }

  // Check for object with name property (DOMException-like)
  if (
    typeof error === 'object' &&
    'name' in error &&
    (error as { name: string }).name === 'AbortError'
  ) {
    return true;
  }

  return false;
}

/**
 * Convert any error to an McpError
 * Unknown errors become ClientError with code 1
 */
export function toMcpError(error: unknown): McpError {
  if (isMcpError(error)) {
    return error;
  }

  if (error instanceof Error) {
    return new ClientError(error.message, { originalError: error.name });
  }

  return new ClientError(String(error));
}

/**
 * Format error for display to user
 */
export function formatHumanError(error: unknown, verbose = false): string {
  const mcpError = toMcpError(error);

  let output = `Error: ${mcpError.message}`;

  if (mcpError instanceof RpcError && mcpError.rpcError.data !== undefined) {
    output += `\n\nError data:\n${JSON.stringify(mcpError.rpcError.data, null, 2)}`;
  }

  if (verbose && mcpError.details) {
    output += `\n\nDetails:\n${JSON.stringify(mcpError.details, null, 2)}`;
  }

  if (verbose && mcpError.stack) {
    output += `\n\nStack trace:\n${mcpError.stack}`;
  }

  return output;
}
