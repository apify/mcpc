/**
 * Timeout override for a single request (the `--timeout` flag).
 *
 * `AsyncLocalStorage` rather than a field on the client: the bridge serves concurrent
 * requests with one McpClient, and a request may take several SDK calls (paging, task
 * polling). A shared field hands one request's timeout to all the others while it runs.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

const requestTimeoutScope = new AsyncLocalStorage<{ timeoutMillis: number | undefined }>();

/** Run `fn` with `timeoutMillis` as the timeout of every SDK call it makes until it settles. */
export async function runWithRequestTimeout<T>(
  timeoutMillis: number,
  fn: () => Promise<T>
): Promise<T> {
  const scope: { timeoutMillis: number | undefined } = { timeoutMillis };
  try {
    return await requestTimeoutScope.run(scope, fn);
  } finally {
    // A stream the request opened outlives it and stays in this scope: drop the override
    scope.timeoutMillis = undefined;
  }
}

/** The override of the request in progress, or undefined when it has none. */
export function getScopedRequestTimeout(): number | undefined {
  return requestTimeoutScope.getStore()?.timeoutMillis;
}
