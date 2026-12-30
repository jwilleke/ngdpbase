/**
 * AppHealthPlugin — deterministic app-health audit (#730)
 *
 * Pure graph/text audits over data the platform already has — no LLM, no new
 * index. Composes the same sources existing plugins use:
 *   - PageManager.getAllPages()                  (existing page set)
 *   - context.linkGraph                          (target → referrers; same as UndefinedPagesPlugin)
 *   - PageManager.getRecentChanges({principals}) (index-backed lastModified, #635/#1116)
 *
 * Checks:
 *   - orphans  : existing pages with no inbound page-link
 *   - broken   : linked-to page titles that don't exist (red-links / missing-entity)
 *   - stale    : existing pages not modified within `staleDays`
 *   - files    : orphan files, the files the viewer may read that no page they may open links (#3319)
 *
 * Syntax:
 *   [{AppHealthPlugin}]
 *   [{AppHealthPlugin checks='orphans,broken'}]
 *   [{AppHealthPlugin staleDays='180' max='100'}]
 *   [{AppHealthPlugin format='count'}]
 *   [{AppHealthPlugin exclude='^(Main|LeftMenu)$'}]
 *
 * Parameters:
 *   checks    - csv subset of orphans,broken,stale,files (default: all four)
 *   staleDays - age threshold in days for the stale check (default: 365; 0 disables)
 *   max       - per-section cap (default: 50; 0 = unlimited)
 *   include   - regex; only report page and file names matching it
 *   exclude   - regex; drop page and file names matching it
 *   format    - 'sections' (default) | 'count' (one-line summary)
 */

import type { SimplePlugin, PluginContext, PluginParams, PluginFormatters } from './types.js';
import { CLOCK_TOPIC } from '../cache/CacheDependencies.js';
import { subjectMayDo } from '../utils/subjectMayDo.js';
import type { PageComplianceResult } from '../utils/pageCompliance.js';

interface AppHealthParams extends PluginParams {
  checks?:    string;
  staleDays?: string | number;
  max?:       string | number;
  include?:   string;
  exclude?:   string;
  format?:    string;
}

interface RecentChange {
  title: string;
  lastModified: string;
}

interface PageManager {
  getAllPages(): Promise<string[]>;
  getRecentChanges?(ctx: unknown, options?: { principals?: string[]; limit?: number }): Promise<RecentChange[]>;
  checkPageCompliance?(ctx: unknown): Promise<PageComplianceResult[] | null>;
}

type LinkGraph = Record<string, string[]>;

/** An orphan file as AttachmentManager.orphanFilesFor lists it (#3319). */
interface OrphanFile {
  id: string;
  name: string;
  url: string;
  canDelete: boolean;
}

interface AttachmentLister {
  orphanFilesFor?(ctx: unknown): Promise<OrphanFile[]>;
}

const ALL_CHECKS = ['orphans', 'broken', 'stale', 'files', 'compliance'] as const;
type Check = (typeof ALL_CHECKS)[number];

function makeFilter(
  f: PluginFormatters,
  include: string | undefined,
  exclude: string | undefined
): { ok: (s: string) => boolean; error?: string } {
  const { escapeHtml } = f;
  let inc: RegExp | null = null;
  let exc: RegExp | null = null;
  try {
    if (include) inc = new RegExp(String(include));
  } catch {
    return { ok: () => true, error: `Invalid include pattern: ${escapeHtml(String(include))}` };
  }
  try {
    if (exclude) exc = new RegExp(String(exclude));
  } catch {
    return { ok: () => true, error: `Invalid exclude pattern: ${escapeHtml(String(exclude))}` };
  }
  return {
    ok: (s: string) => (!inc || inc.test(s)) && (!exc || !exc.test(s))
  };
}

function section(f: PluginFormatters, title: string, pages: string[], hrefBase: string, max: number): string {
  const { escapeHtml, formatAsList, formatAsCount } = f;
  const total = pages.length;
  let html = `<div class="app-health-section"><h4>${escapeHtml(title)} (${formatAsCount(total)})</h4>`;
  if (total === 0) {
    html += '<p class="text-muted">None.</p></div>';
    return html;
  }
  const shown = max > 0 ? pages.slice(0, max) : pages;
  // #1306: the list is the shared one. This built its own <ul> of anchors,
  // which is the same list every plugin author ends up writing because the
  // vocabulary was only ever imported for escapeHtml.
  html += formatAsList(
    shown.map((p) => ({ href: `${hrefBase}/${encodeURIComponent(p)}`, text: p })),
    { listClass: 'app-health-list' }
  );
  if (shown.length < total) {
    html += `<p class="text-muted">… and ${formatAsCount(total - shown.length)} more</p>`;
  }
  html += '</div>';
  return html;
}

/**
 * The "Orphan files" section (#3319). A file name links to the file and is marked "File" so it is
 * never read as a page. A Delete button is there only where the manager said the viewer may delete;
 * it carries data attributes and no handler, and `public/js/orphan-files.js` asks the link warning
 * (#3318) before the normal file delete. Nothing is deleted by listing.
 */
function filesSection(f: PluginFormatters, files: OrphanFile[], max: number): string {
  const { escapeHtml, formatAsCount } = f;
  const total = files.length;
  let html = `<div class="app-health-section app-health-files"><h4>Orphan files (${formatAsCount(total)})</h4>`;
  if (total === 0) return `${html}<p class="text-muted">None.</p></div>`;
  const shown = max > 0 ? files.slice(0, max) : files;
  html += '<ul class="app-health-list app-health-file-list" data-orphan-files>';
  for (const file of shown) {
    html += '<li class="app-health-file">'
      + '<span class="app-health-kind">File</span> '
      + `<a href="${escapeHtml(file.url)}">${escapeHtml(file.name)}</a>`;
    if (file.canDelete) {
      html += ` <button type="button" class="btn btn-sm btn-outline-danger orphan-file-delete" data-orphan-file-id="${escapeHtml(file.id)}" data-orphan-file-name="${escapeHtml(file.name)}">Delete</button>`;
    }
    html += '</li>';
  }
  html += '</ul>';
  if (shown.length < total) html += `<p class="text-muted">… and ${formatAsCount(total - shown.length)} more</p>`;
  return `${html}</div>`;
}

/**
 * The "Page file compliance" section (#1494). Admin-only (`admin-system`).
 * Lists pages breaking page-file rules with per-row checkboxes, Select all,
 * Convert to NCM, and a native `<dialog>` for preview + apply (#3309).
 * Carries data attributes and zero inline handlers (CSP, #1704); wired by
 * `public/js/app-health-compliance.js`. Listing never writes.
 */
function complianceSection(f: PluginFormatters, items: PageComplianceResult[], max: number): string {
  const { escapeHtml, formatAsCount } = f;
  const total = items.length;
  let html = `<div class="app-health-section app-health-compliance" data-app-health-compliance><h4>Page file compliance (${formatAsCount(total)})</h4>`;
  if (total === 0) return `${html}<p class="text-muted">None.</p></div>`;
  const shown = max > 0 ? items.slice(0, max) : items;
  const hasConvertible = shown.some((item) => item.convertible);
  html += '<div class="app-health-compliance-toolbar">'
    + `<label class="app-health-select-all"><input type="checkbox" class="app-health-checkbox" data-compliance-select-all${hasConvertible ? '' : ' disabled'}> Select all</label>`
    + ' <button type="button" class="btn btn-sm btn-primary app-health-convert-btn" data-compliance-convert disabled>Convert to NCM</button>'
    + '</div>';
  html += '<ul class="app-health-list app-health-compliance-list">';
  for (const item of shown) {
    const issueSummary = item.issues.map((i) => i.issue).join('; ');
    html += '<li class="app-health-compliance-item">';
    if (item.convertible) {
      html += `<label class="app-health-compliance-check"><input type="checkbox" class="app-health-checkbox" data-compliance-page="${escapeHtml(item.pageName)}"> <a href="/view/${encodeURIComponent(item.pageName)}">${escapeHtml(item.pageName)}</a></label>`;
    } else {
      html += `<label class="app-health-compliance-check"><input type="checkbox" class="app-health-checkbox" disabled title="Cannot convert automatically"> <span class="app-health-compliance-file">${escapeHtml(item.fileName)}</span></label>`;
    }
    if (item.isPrivate) {
      html += ' <span class="app-health-kind">Private</span>';
    }
    html += ` <span class="app-health-compliance-issues">${escapeHtml(issueSummary)}</span></li>`;
  }
  html += '</ul>';
  if (shown.length < total) html += `<p class="text-muted">… and ${formatAsCount(total - shown.length)} more</p>`;
  html += '<dialog class="app-health-compliance-dialog" data-compliance-dialog aria-labelledby="app-health-compliance-dialog-title">'
    + '<div class="app-health-dialog-header">'
    + '<h5 id="app-health-compliance-dialog-title">Preview: Convert to NCM</h5>'
    + '<button type="button" class="app-health-dialog-close" data-compliance-cancel aria-label="Close">&times;</button>'
    + '</div>'
    + '<div class="app-health-dialog-body" data-compliance-preview-body></div>'
    + '<div class="app-health-dialog-footer">'
    + '<button type="button" class="btn btn-outline-secondary app-health-dialog-btn" data-compliance-cancel>Cancel</button>'
    + '<button type="button" class="btn btn-primary app-health-dialog-btn" data-compliance-apply>Apply</button>'
    + '</div>'
    + '</dialog>';
  return `${html}</div>`;
}

const AppHealthPlugin: SimplePlugin = {
  name: 'AppHealthPlugin',
  description: 'Deterministic app-health audit: orphan pages, orphan files, broken links, stale pages',
  author: 'ngdpbase',
  version: '1.0.0',

  async execute(context: PluginContext, params: PluginParams): Promise<string> {
    const { parseMaxParam, escapeHtml, formatAsCount } = context.formatters;
    // #1751: changes with the time, not on a write: re-rendered at most once a minute.
    context.dependsOn?.(CLOCK_TOPIC);
    const opts = (params ?? {}) as AppHealthParams;
    try {
      const pageManager = context.engine?.getManager?.('PageManager') as PageManager | undefined;
      if (!pageManager) {
        return '<p class="error">PageManager not available</p>';
      }

      const selected: Check[] = opts.checks
        ? String(opts.checks)
          .split(',')
          .map((c) => c.trim().toLowerCase())
          .filter((c): c is Check => (ALL_CHECKS as readonly string[]).includes(c))
        : [...ALL_CHECKS];
      if (selected.length === 0) {
        return '<p class="error">No valid checks selected (use: orphans,broken,stale,files,compliance)</p>';
      }

      const filter = makeFilter(context.formatters, opts.include, opts.exclude);
      if (filter.error) return `<p class="error">${filter.error}</p>`;

      const max = parseMaxParam(opts.max, 50);

      const allPages = await pageManager.getAllPages();
      const pageSet = new Set(allPages.map((p) => p.toLowerCase()));
      const linkGraph = (context.linkGraph ?? {}) as LinkGraph;

      const results: Record<Check, string[]> = { orphans: [], broken: [], stale: [], files: [], compliance: [] };

      if (selected.includes('broken')) {
        // Linked-to titles that don't exist (red-links / missing-entity).
        results.broken = Object.keys(linkGraph).filter(
          (k) => !pageSet.has(k.toLowerCase()) && filter.ok(k)
        );
      }

      // #1116: both title-listing checks are narrowed to the VIEWER's
      // principals. The plugin renders inside any page its viewer can reach,
      // so an unnarrowed list here shows private page titles to whoever
      // loaded the page — the stale check did exactly that via
      // `includeAll: true`, and the orphans check via raw getAllPages().
      // No role bypasses the filter (#1456); an admin sees what any reader
      // with the same audiences sees, plus their own private pages.
      const userContext = (context as { userContext?: { username?: string; roles?: string[] } }).userContext;
      const principals = [
        ...(userContext?.roles ?? []),
        ...(userContext?.username ? [userContext.username] : [])
      ];
      const canNarrow = typeof pageManager.getRecentChanges === 'function';
      if (canNarrow && !userContext) throw new Error('AppHealthPlugin: no requester to list for');
      const visibleChanges = canNarrow && (selected.includes('orphans') || selected.includes('stale'))
        ? await pageManager.getRecentChanges!(userContext, { principals, limit: Number.MAX_SAFE_INTEGER })
        : [];

      if (selected.includes('orphans')) {
        // A page is orphaned if nothing links to it: not present as a
        // link-graph key with at least one referrer. Only pages the viewer
        // may see are listed; without a narrowing-capable provider the check
        // reports nothing rather than everything (#1116: an unnarrowable
        // list refuses, it does not return all rows).
        const linkedTo = new Set(
          Object.keys(linkGraph)
            .filter((k) => (linkGraph[k]?.length ?? 0) > 0)
            .map((k) => k.toLowerCase())
        );
        const visibleTitles = new Set(visibleChanges.map((c) => c.title.toLowerCase()));
        results.orphans = allPages.filter(
          (p) => visibleTitles.has(p.toLowerCase()) && !linkedTo.has(p.toLowerCase()) && filter.ok(p)
        );
      }

      // #3319: files nothing links to, as this viewer may see them. A manager that is not there leaves the
      // section out; a lookup that fails is shown as a failure, never as an empty list.
      let orphanFiles: OrphanFile[] = [];
      let filesError = false;
      const attachments = context.engine?.getManager?.('AttachmentManager') as AttachmentLister | null | undefined;
      const filesAvailable = selected.includes('files') && typeof attachments?.orphanFilesFor === 'function';
      if (filesAvailable) {
        try {
          orphanFiles = (await attachments.orphanFilesFor!(userContext)).filter((file) => filter.ok(file.name));
        } catch {
          filesError = true;
        }
      }

      // #1494: page-file compliance check — admin-only (admin-system). Non-admins
      // see neither the check nor the Convert to NCM action.
      let complianceItems: PageComplianceResult[] = [];
      let complianceError = false;
      let complianceAvailable = false;
      if (selected.includes('compliance') && typeof pageManager.checkPageCompliance === 'function' && userContext) {
        const isAdmin = await subjectMayDo(context.engine, userContext as never, 'admin-system');
        if (isAdmin) {
          try {
            const found = await pageManager.checkPageCompliance(userContext);
            if (found !== null) {
              complianceAvailable = true;
              complianceItems = found.filter((item) => filter.ok(item.pageName) || filter.ok(item.fileName));
            }
          } catch {
            complianceAvailable = true;
            complianceError = true;
          }
        }
      }

      let staleSkipped = false;
      const staleDays = parseMaxParam(opts.staleDays, 365);
      if (selected.includes('stale')) {
        if (staleDays <= 0 || !canNarrow) {
          staleSkipped = true;
        } else {
          const cutoff = Date.now() - staleDays * 86_400_000;
          // getRecentChanges defaults to limit=50 and sorts newest-first; the
          // explicit large limit above is required or the stale check only
          // ever sees the 50 freshest pages (→ structurally always ~0 stale).
          results.stale = visibleChanges
            .filter((c) => {
              const t = new Date(c.lastModified).getTime();
              return Number.isFinite(t) && t < cutoff && filter.ok(c.title);
            })
            .map((c) => c.title);
        }
      }

      if (String(opts.format ?? 'sections').toLowerCase() === 'count') {
        const parts: string[] = [];
        if (selected.includes('orphans')) parts.push(`Orphans: ${formatAsCount(results.orphans.length)}`);
        if (filesAvailable) parts.push(filesError ? 'Orphan files: n/a' : `Orphan files: ${formatAsCount(orphanFiles.length)}`);
        if (selected.includes('broken')) parts.push(`Broken links: ${formatAsCount(results.broken.length)}`);
        if (selected.includes('stale')) {
          parts.push(staleSkipped ? 'Stale: n/a' : `Stale: ${formatAsCount(results.stale.length)}`);
        }
        if (complianceAvailable) {
          parts.push(complianceError ? 'Compliance: n/a' : `Compliance: ${formatAsCount(complianceItems.length)}`);
        }
        return `<p class="app-health-count">${escapeHtml(parts.join(' · '))}</p>`;
      }

      let html = '<div class="app-health-plugin">';
      if (selected.includes('orphans')) {
        html += section(context.formatters, 'Orphan pages', results.orphans, '/view', max);
      }
      if (filesAvailable) {
        html += filesError
          ? '<div class="app-health-section app-health-files"><h4>Orphan files</h4>'
            + '<p class="error">Could not list orphan files. Nothing was changed. Reload the page to try again.</p></div>'
          : filesSection(context.formatters, orphanFiles, max);
      }
      if (selected.includes('broken')) {
        // Broken targets render as create-links (red-link convention, matches
        // UndefinedPagesPlugin).
        html += section(context.formatters, 'Broken / undefined links', results.broken, '/edit', max);
      }
      if (selected.includes('stale')) {
        if (staleSkipped) {
          html +=
            '<div class="app-health-section"><h4>Stale pages</h4>' +
            `<p class="text-muted">Skipped (staleDays=${escapeHtml(staleDays)} or recent-changes unavailable).</p></div>`;
        } else {
          html += section(
            context.formatters,
            `Stale pages (no edit in ${staleDays}d)`,
            results.stale,
            '/view',
            max
          );
        }
      }
      if (complianceAvailable) {
        html += complianceError
          ? '<div class="app-health-section app-health-compliance"><h4>Page file compliance</h4>'
            + '<p class="error">Could not check page file compliance. Nothing was changed. Reload the page to try again.</p></div>'
          : complianceSection(context.formatters, complianceItems, max);
      }
      html += '</div>';
      return html;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return `<p class="error">AppHealthPlugin error: ${escapeHtml(msg)}</p>`;
    }
  }
};

export default AppHealthPlugin;
