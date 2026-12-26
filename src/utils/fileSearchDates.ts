/**
 * The `since` and `until` bounds of a file search (#1857): one parse for the
 * route that checks them and for FileManager.search that applies them.
 *
 * A bound is a date (`2026-06-30`) or a full ISO 8601 time. A date alone is
 * the start of that UTC day as `since` and the end of it as `until`, so
 * `until=2026-06-30` includes everything made on the 30th.
 */

/** A bound as a time in ms: a date alone is the start or end of that UTC day; null when absent or not a date. */
export function fileSearchBound(value: string | undefined, edge: 'start' | 'end'): number | null {
  if (!value) return null;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const ms = Date.parse(dateOnly ? `${value}T${edge === 'start' ? '00:00:00.000' : '23:59:59.999'}Z` : value);
  return Number.isNaN(ms) ? null : ms;
}
