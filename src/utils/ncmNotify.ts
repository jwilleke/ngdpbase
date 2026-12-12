/**
 * NCM conversion → /admin/notifications (#728 Phase 2 Slice 5d)
 *
 * Operator decision 2026-05-17: on **non-preview** NCM conversion paths
 * (bulk import, #685 ingestion, MCP) — where no human sees the preview — a
 * summary of the conversion warnings is pushed to the existing
 * `/admin/notifications` centre via `NotificationManager` (the same
 * subsystem `MediaManager` already feeds), so admins get an actionable
 * per-event alert. Distinct from #738 (aggregate metrics/trend).
 *
 * Engine-coupled glue lives here (not in `src/converters/ncm/`, which is
 * kept pure). Best-effort and non-blocking — notification failure must never
 * fail a conversion.
 *
 * @module utils/ncmNotify
 */

interface EngineLike {
  getManager(name: string): unknown;
}

const NOTICES: Record<string, (detail: string, page: string) => string> = {
  'html-dropped': (d, page) =>
    `Some HTML was removed or the whole page body was used (${d}). Menus, headers or footers may have been copied into the page, so check the top and bottom of ${page} and remove anything that is not content.`,
  'img-attached': (d, page) =>
    `An image was copied in as an attachment (${d}). It no longer depends on the original site, so check that it shows correctly on ${page}.`,
  'img-rejected': (d, page) =>
    `An image was not imported (${d}). It will be missing from ${page}, so upload it again by hand if the page needs it.`,
  'link-externalized': (d, page) =>
    `A link now points to an external address (${d}). It may not be the page you meant, so check the link on ${page} and replace it with a wiki link if needed.`,
  'placeholder-inserted': (d, page) =>
    `A placeholder was inserted for content that could not be converted (${d}). Readers will see the placeholder, so replace it on ${page} with the real content.`,
  'converter-note': (d, page) =>
    `The converter changed the content (${d}). The page may read differently from the source, so review ${page} before relying on it.`,
  'source-unsupported': (d, page) =>
    `The source format is not supported yet (${d}). Nothing was converted properly, so convert the file to a supported format and import it again, then check ${page}.`
};

const MAX_DETAIL = 200;

/**
 * Collapse line breaks in text taken from an imported file, so it cannot
 * start extra lines in the notice (the views render newlines as lines).
 * Optionally cap the length.
 */
function oneLine(text: string, max?: number): string {
  const flat = text.replace(/[\r\n\u2028\u2029]+/g, ' ').trim();
  return max && flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function describeWarning(warning: string, page: string): string {
  const i = warning.indexOf(': ');
  const kind = i > 0 ? warning.slice(0, i) : '';
  const detail = oneLine(i > 0 ? warning.slice(i + 2) : warning, MAX_DETAIL);
  const fn = NOTICES[kind];
  return fn ? fn(detail, page) : `${detail}. Check ${page}.`;
}

/**
 * Push an admin notification summarising NCM conversion warnings.
 * No-op when there are no warnings or NotificationManager is unavailable.
 *
 * @param engine   Wiki engine (structural — just needs getManager)
 * @param source   Human label for the path, e.g. "Import jspwiki", "MCP create_page"
 * @param target   The page/file that was converted
 * @param warnings Flattened `"kind: detail"` strings
 */
export function notifyNcmConversion(
  engine: EngineLike,
  source: string,
  target: string,
  warnings: string[]
): void {
  if (!warnings.length) return;
  const nm = engine.getManager('NotificationManager') as
    { notifyAdmins?: (n: unknown) => Promise<string | null> } | null;
  if (!nm?.notifyAdmins) return;

  const link = `/view/${encodeURIComponent(target)}`;
  const head = warnings.slice(0, 5).map(w => describeWarning(w, link)).join('\n');
  const more = warnings.length > 5 ? `\n(+${warnings.length - 5} more)` : '';
  void nm.notifyAdmins({
    level: 'warning',
    title: `NCM conversion: ${source}`,
    message: `${oneLine(target, MAX_DETAIL)}: ${warnings.length} warning(s)\n${head}${more}`
  }).catch(() => { /* best-effort; never fail the conversion */ });
}
