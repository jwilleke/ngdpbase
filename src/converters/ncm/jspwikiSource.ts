/**
 * When Convert to NCM, ingest and MCP run the JSPWiki source steps (#3167).
 * Only a declared source does; the content itself is never used to guess.
 */

/** Frontmatter field recording that the JSPWiki source steps have run on the page. */
export const JSPWIKI_CONVERTED = 'jspwikiConverted';

/** #3168: from here a JSPWiki file import ran the source steps, before it recorded {@link JSPWIKI_CONVERTED}. */
const IMPORT_CONVERTED_SINCE = Date.parse('2026-12-27T02:45:54Z');

export interface PageConvertOptions {
  /** The caller's declared format for this content. Absent: no declaration. */
  format?: 'jspwiki' | 'markdown';
  /** Convert to NCM of a stored page: without a declared format, read the page's frontmatter. */
  useStoredSource?: boolean;
}

/** A stored page imported from JSPWiki that the source steps have not run on. */
export function jspwikiSourcePending(data: Record<string, unknown>): boolean {
  if (data.importedFrom !== 'jspwiki') return false;
  const done = data[JSPWIKI_CONVERTED];
  if (done === true || done === 'true') return false;
  const at = data.importedAt;
  const time = at instanceof Date ? at.getTime() : typeof at === 'string' ? Date.parse(at) : NaN;
  return !(time >= IMPORT_CONVERTED_SINCE);
}

/** The error for a format the caller may not send, or null. An absent format is allowed. */
export function sourceFormatError(format: unknown, allowMarkdown = false): string | null {
  if (format === undefined || format === 'jspwiki' || (allowMarkdown && format === 'markdown')) return null;
  return allowMarkdown ? "format must be 'jspwiki' or 'markdown'" : "format must be 'jspwiki' when it is given";
}
