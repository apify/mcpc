/**
 * Durations typed by the user, such as `--timeout 5m`, `--max-age 1h` or `logs --since 30s`.
 * The CLI options read them through `parseDurationOption()` in `src/cli/parser.ts`.
 *
 * Dependency-free: the CLI argument parser imports it on every invocation.
 */

const DURATION_RE = /^(\d+(?:\.\d+)?)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|day|days|w|wk|wks)?$/i;

/** Seconds in a unit, by its first letter */
const UNIT_SECS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86_400, w: 604_800 };

/**
 * Parse a duration into seconds, to the nearest millisecond: a plain number is seconds
 * ("90", "1.5"), and a unit may follow it ("30s", "5m", "1.5h", "1d", "1w"). Returns null for
 * anything else. The result can be zero, or too large for a timer or a date.
 */
export function parseDurationSecs(input: string): number | null {
  const match = DURATION_RE.exec(input.trim());
  if (!match) return null;
  const unitSecs = UNIT_SECS[(match[2] ?? 's').charAt(0).toLowerCase()] ?? 1;
  return Math.round(Number(match[1]) * unitSecs * 1000) / 1000;
}

/** Shortest shorthand for a duration in seconds: 600 is "10m", 90 is "90s". */
export function formatDurationSecs(secs: number): string {
  if (secs > 0 && secs % 3600 === 0) return `${secs / 3600}h`;
  if (secs > 0 && secs % 60 === 0) return `${secs / 60}m`;
  return `${secs}s`;
}
