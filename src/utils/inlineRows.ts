/**
 * The rows a [{List}] or [{DataTable}] author writes between the opening and
 * closing call, and the shared lines of text those plugins print (#3001).
 */
import type { PluginContext } from '../plugins/types.js';

/** A line of body text that is only a Markdown table's `---|:---:` rule. */
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

/** The non-blank lines of a body. */
export function bodyLines(body: string | null | undefined): string[] {
  return (body ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

/** A list row: its line without a leading `-` or `*` bullet. */
export function rowText(line: string): string {
  return line.replace(/^[-*]\s+/, '');
}

/** True for the `|---|---|` line of a pasted Markdown table. */
export function isTableRule(line: string): boolean {
  return TABLE_RULE.test(line);
}

/**
 * Splits a table line on `|`, except inside `[...]`, so a `[text|Page]` link or
 * a `[{Plugin a="x|y"}]` call stays in one cell. One leading and one trailing
 * pipe are edge marks, not empty cells.
 */
export function splitCells(line: string): string[] {
  const cells: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of line) {
    if (ch === '[') depth++;
    else if (ch === ']' && depth > 0) depth--;
    if (ch === '|' && depth === 0) {
      cells.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current);
  const trimmed = cells.map((c) => c.trim());
  if (trimmed.length > 1 && trimmed[0] === '') trimmed.shift();
  if (trimmed.length > 1 && trimmed[trimmed.length - 1] === '') trimmed.pop();
  return trimmed;
}

/**
 * One row or cell as HTML: its text through the page's own renderer, so
 * Markdown, links and plugin calls work, less the paragraph the renderer wraps
 * a single line in. Without a renderer the text is escaped.
 */
export async function renderInline(context: PluginContext, markup: string): Promise<string> {
  if (typeof context.renderBody !== 'function') return context.formatters.escapeHtml(markup);
  const html = (await context.renderBody(markup)).trim();
  const single = /^<p>([^]*)<\/p>$/.exec(html);
  return single && !/<p[\s>]/.test(single[1]) ? (single[1]).trim() : html;
}

/** An error line for the reader. `message` is HTML-safe already. */
export function errorLine(message: string): string {
  return `<p class="error">${message}</p>`;
}

/** The "Nothing to show" line, or the author's own words (escaped). */
export function emptyLine(context: PluginContext, custom: unknown): string {
  const words = typeof custom === 'string' && custom.trim() ? custom.trim() : 'Nothing to show.';
  return `<p class="text-muted fst-italic">${context.formatters.escapeHtml(words)}</p>`;
}

/** A `limit` parameter: a positive whole number, or the default when absent. null when the author's value is not one. */
export function parseLimit(value: unknown, fallback: number): number | null {
  const given = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  if (given === '') return fallback;
  const n = Number(given);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

export const LIMIT_ERROR = 'Invalid "limit" parameter: must be a positive whole number, for example limit=\'20\'.';

/** "Showing 20 of 41" under a capped list. */
export function limitNote(shown: number, total: number): string {
  return shown < total ? `<p class="text-muted small mb-0 mt-1">Showing ${shown} of ${total}</p>` : '';
}
