/**
 * `Mcp-Param-*` headers: over Streamable HTTP, a request repeats in a header every argument
 * whose schema carries the `x-mcp-header` annotation, and the server rejects it otherwise.
 * The SDK does this for the requests of its own helpers but does not export the function,
 * so requests that mcpc builds itself use this one.
 *
 * Spec: https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http#custom-headers-from-tool-parameters
 */

/**
 * The headers for `args`, given their JSON Schema. Expects a schema the SDK has accepted
 * (its `list()` leaves out invalid annotations), so annotations are only looked for where
 * they are allowed: under a chain of `properties`.
 */
export function buildParamHeaders(schema: unknown, args: unknown): Record<string, string> {
  const headers: Record<string, string> = {};
  const visit = (node: unknown, value: unknown): void => {
    if (!isObject(node) || value === undefined || value === null) return;
    const header = node['x-mcp-header'];
    if (typeof header === 'string' && ['string', 'number', 'boolean'].includes(typeof value)) {
      headers[`Mcp-Param-${header}`] = encodeHeaderValue(String(value));
    }
    if (isObject(node.properties) && isObject(value)) {
      for (const [key, child] of Object.entries(node.properties)) {
        if (Object.hasOwn(value, key)) visit(child, value[key]);
      }
    }
  };
  visit(schema, args);
  return headers;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Text that a header cannot carry unchanged is sent as `=?base64?...?=`. */
function encodeHeaderValue(value: string): string {
  const isPlain =
    /^[\t\x20-\x7e]+$/.test(value) && value === value.trim() && !/^=\?base64\?.*\?=$/.test(value);
  return isPlain ? value : `=?base64?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}
