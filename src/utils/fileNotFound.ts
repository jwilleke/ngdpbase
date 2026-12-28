/**
 * The one marker for a file that cannot be found (#1854): a bracket link,
 * `[{Image}]` and `[{ATTACH}]` all show it, never a broken image or a Create
 * page link. A file the reader may not read gets the same marker, so it says
 * nothing about whether the file exists.
 */
export const FILE_NOT_FOUND_CLASS = 'error file-not-found';

/** The marker's words for the name the page wrote. */
export function fileNotFoundText(name: string): string {
  return `File not found: ${name}. Use the name of an uploaded file.`;
}

/**
 * The marker as HTML, its words escaped by the caller's own escape: a
 * plugin's `context.formatters.escapeHtml`, the link parser's `escapeHtml`.
 */
export function fileNotFoundHtml(name: string, escapeHtml: (text: string) => string): string {
  return `<span class="${FILE_NOT_FOUND_CLASS}">${escapeHtml(fileNotFoundText(name))}</span>`;
}
