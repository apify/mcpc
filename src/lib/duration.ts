/**
 * Durations typed by the user, such as `--timeout 5m`, `--max-age 1h` or `logs --since 30s`.
 *
 * Dependency-free: the CLI argument parser imports it on every invocation.
 */

/**
 * Parse a duration shorthand like "30s", "5m", "2h", "1d", "1w" into milliseconds.
 * Returns null for unparseable input, including a number without a unit.
 */
export function parseDurationMillis(input: string): number | null {
  const m = /^(\d+)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|day|days|w|wk|wks)$/i.exec(input.trim());
  if (!m || !m[1] || !m[2]) return null;
  const n = parseInt(m[1], 10);
  const unit = m[2].toLowerCase();
  const SEC_MILLIS = 1000;
  const MIN_MILLIS = 60 * SEC_MILLIS;
  const HOUR_MILLIS = 60 * MIN_MILLIS;
  const DAY_MILLIS = 24 * HOUR_MILLIS;
  const WEEK_MILLIS = 7 * DAY_MILLIS;
  if (unit.startsWith('s')) return n * SEC_MILLIS;
  if (unit.startsWith('mi') || unit === 'm') return n * MIN_MILLIS;
  if (unit.startsWith('h')) return n * HOUR_MILLIS;
  if (unit.startsWith('d')) return n * DAY_MILLIS;
  if (unit.startsWith('w')) return n * WEEK_MILLIS;
  return null;
}

/**
 * Parse a duration option into seconds: a plain number is seconds ("90", "1.5"), and the
 * shorthand of {@link parseDurationMillis} works too ("5m", "1h"). Returns null for
 * anything else.
 */
export function parseDurationSecs(input: string): number | null {
  const trimmed = input.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  const millis = parseDurationMillis(trimmed);
  return millis === null ? null : millis / 1000;
}

/** Shortest shorthand for a duration in seconds: 600 is "10m", 90 is "90s". */
export function formatDurationSecs(secs: number): string {
  if (secs > 0 && secs % 3600 === 0) return `${secs / 3600}h`;
  if (secs > 0 && secs % 60 === 0) return `${secs / 60}m`;
  return `${secs}s`;
}
