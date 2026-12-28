/**
 * FootnotesPlugin — renders footnote definitions from sidecar storage (FootnoteManager)
 * with a CRUD UI for authorised users. Falls back to reading the page body for legacy
 * pages not yet migrated to sidecar storage.
 *
 * Sidecar format: ${SLOW_STORAGE}/footnotes/{pageUuid}.json; a vault page's are in its vault (#1839)
 * Definitions move from a body to the sidecar through Convert to NCM, ingest and
 * import (FootnoteManager.transferFromContent, #1125).
 * Tracking issue: #553 / #557
 *
 * Syntax:
 *   [{FootnotesPlugin}]
 *   [{FootnotesPlugin noheader='true'}]
 *
 * Parameters:
 *   noheader — suppress the "Footnotes" heading (default: false)
 */

import type { SimplePlugin, PluginContext, PluginParams, PluginFormatters } from './types.js';
import { subjectMayDo } from '../utils/subjectMayDo.js';
import type FootnoteManager from '../managers/FootnoteManager.js';
import type { PageFootnote } from '../managers/FootnoteManager.js';
import { ANONYMOUS_SUBJECT } from '../managers/UserManager.js';
import type { ActorContext } from '../context/ActorContext.js';
import type { PageRef } from '../utils/pageNotes.js';
import { safeSourceUrl } from '../utils/footnoteLinks.js';
import { findInterWikiSite, interWikiCaseSensitive } from '../parsers/interWikiLookup.js';
import { FOOTNOTE_DATA_TOPIC } from '../cache/CacheDependencies.js';

interface PageManagerLike {
  // #1422: the real signature takes the caller's context. Typed without it,
  // this read ran as nobody, so a sealed page — which resolves only through
  // its owner's unlocked session — had no footnotes even for its owner.
  // #1622: the deciding read — page-read is decided for the viewer, as on
  // every route, even though the page is the one being rendered.
  readPage(name: string, ctx: unknown): Promise<{ ok: true; value: { content?: string; rawContent?: string } } | { ok: false; refusal: string }>;
}

interface InterWikiSiteConfig {
  url: string;
  enabled?: boolean;
  openInNewWindow?: boolean;
}

interface ConfigManagerLike {
  getProperty<T>(key: string, defaultValue?: T): T;
}

// ── Legacy body-parsing (fallback for unmigrated pages) ──────────────────────

const MD_FOOTNOTE_DEF_RE = /^\[\^([\d\w-]+)\]:\s*(.+)$/mg;
const MD_FOOTNOTE_BULLET_RE = /^\* \[\^(\d+)\] - (.+)$/mg;
const JSPWIKI_FOOTNOTE_RE = /^\* \[#(\d+)\] - (.+)$/mg;

function autoLink(f: PluginFormatters, text: string): string {
  const { escapeHtml } = f;
  return escapeHtml(text).replace(
    /(https?:\/\/[^\s<&]+)/g,
    '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>'
  );
}

function renderWikiLink(f: PluginFormatters, raw: string, interWikiSites: Map<string, InterWikiSiteConfig>, caseSensitive: boolean): string {
  const { escapeHtml } = f;
  const mdLinkRe = /(?<!!)\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g;
  const result = raw.replace(mdLinkRe, (_m: string, display: string, url: string) =>
    `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(display)}</a>`
  );
  const linkRe = /\[([^|]+)\|([^|\]]+)(?:\|[^\]]+)?\]/g;
  return result.replace(linkRe, (_m: string, display: string, target: string) => {
    const colonIdx = target.indexOf(':');
    if (colonIdx > 0) {
      const prefix = target.slice(0, colonIdx);
      const pagePart = target.slice(colonIdx + 1).replace(/\/+$/, '');
      const site = findInterWikiSite(interWikiSites, prefix, caseSensitive);
      if (site?.enabled !== false && site?.url) {
        const resolvedUrl = safeSourceUrl(site.url.replace(/%s/g, encodeURIComponent(pagePart)));
        if (!resolvedUrl) return escapeHtml(display);
        const newWindow = site.openInNewWindow !== false;
        return `<a href="${escapeHtml(resolvedUrl)}"${newWindow ? ' target="_blank" rel="noopener noreferrer"' : ''}>${escapeHtml(display)}</a>`;
      }
    }
    const href = safeSourceUrl(target);
    if (!href) return escapeHtml(display);
    return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(display)}</a>`;
  });
}

async function readLegacyFootnotes(
  f: PluginFormatters,
  pageName: string,
  pageManager: PageManagerLike,
  interWikiSites: Map<string, InterWikiSiteConfig>,
  caseSensitive: boolean,
  viewer: unknown
): Promise<Array<{ id: string; html: string }>> {
  const read = await pageManager.readPage(pageName, viewer ?? ANONYMOUS_SUBJECT);
  if (!read.ok) return [];
  const page = read.value;
  const raw = String(page.rawContent ?? page.content ?? '').replace(/\r\n/g, '\n');
  const footnotes: Array<{ id: string; html: string }> = [];

  MD_FOOTNOTE_DEF_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = MD_FOOTNOTE_DEF_RE.exec(raw)) !== null) {
    footnotes.push({ id: m[1], html: autoLink(f, m[2].trim()) });
  }
  MD_FOOTNOTE_BULLET_RE.lastIndex = 0;
  while ((m = MD_FOOTNOTE_BULLET_RE.exec(raw)) !== null) {
    footnotes.push({ id: m[1], html: renderWikiLink(f, m[2].trim(), interWikiSites, caseSensitive) });
  }
  JSPWIKI_FOOTNOTE_RE.lastIndex = 0;
  while ((m = JSPWIKI_FOOTNOTE_RE.exec(raw)) !== null) {
    if (!footnotes.find(note => note.id === m![1])) {
      footnotes.push({ id: m[1], html: renderWikiLink(f, m[2].trim(), interWikiSites, caseSensitive) });
    }
  }
  footnotes.sort((a, b) => {
    const na = parseInt(a.id, 10), nb = parseInt(b.id, 10);
    if (!isNaN(na) && !isNaN(nb)) return na - nb;
    return a.id.localeCompare(b.id);
  });
  return footnotes;
}

// ── Render helpers ───────────────────────────────────────────────────────────

function renderFootnoteRow(f: PluginFormatters, fn: PageFootnote, canEdit: boolean, canDelete: boolean, pageUuid: string): string {
  const { escapeHtml } = f;
  // #2454: only an http or https address becomes a link; any other stored value shows as text.
  const href = safeSourceUrl(fn.url);
  const urlHtml = href
    ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(fn.display || href)}</a>`
    : escapeHtml(fn.display || fn.url);
  const noteHtml = fn.note ? ` <span class="footnote-note text-muted small">— ${escapeHtml(fn.note)}</span>` : '';
  const actions: string[] = [];
  if (canEdit) {
    actions.push(
      '<button class="btn btn-sm btn-outline-secondary ms-2 footnote-edit-btn" ' +
      `data-id="${escapeHtml(fn.id)}" data-display="${escapeHtml(fn.display)}" ` +
      `data-url="${escapeHtml(fn.url)}" data-note="${escapeHtml(fn.note)}">Edit</button>`
    );
  }
  if (canDelete) {
    actions.push(
      '<button class="btn btn-sm btn-outline-danger ms-1 footnote-delete-btn" ' +
      `data-id="${escapeHtml(fn.id)}" data-uuid="${escapeHtml(pageUuid)}">Delete</button>`
    );
  }
  return (
    `<li id="footnote-${escapeHtml(fn.id)}" class="footnote-item">` +
    `<sup><a href="#footnote-ref-${escapeHtml(fn.id)}">[${escapeHtml(fn.id)}]</a></sup> ` +
    urlHtml + noteHtml +
    (actions.length ? `<span class="footnote-actions">${actions.join('')}</span>` : '') +
    '</li>'
  );
}

/**
 * Render the inner footnote-list HTML for a page given its name and UUID and
 * the caller's identity. Shared between the plugin output and the
 * `GET /api/footnotes/:uuid/html` endpoint added in #590. The name says where
 * the footnotes are: a vault page's are in its vault (#1839). Whether the
 * caller may read the page is decided before this is called.
 *
 * Returns either an `<ol class="footnote-list">…</ol>` or a "no footnotes"
 * paragraph — never wraps in the outer `<section>` or container.
 */
export async function renderFootnoteListHtml(
  f: PluginFormatters,
  footnoteManager: FootnoteManager,
  page: PageRef,
  userContext: { isAuthenticated?: boolean; username?: string; roles?: string[] } | undefined,
  engine?: { getManager: (name: string) => unknown } | null
): Promise<string> {
  const pageUuid = page.uuid;
  const isAuthenticated = userContext?.isAuthenticated === true;
  // #1198: the affordances mirror the routes' own gates — page-edit to edit,
  // admin-system to delete anyone's — asked of policy, not read off a role.
  // #1951: footnotes turned off for the page stay readable here, without
  // controls — the manager refuses every change to them.
  const writable = await footnoteManager.isAllowedOn(page, (userContext ?? ANONYMOUS_SUBJECT) as ActorContext);
  const isEditor = writable && await subjectMayDo(engine, userContext as never, 'page-edit');
  const isAdmin = await subjectMayDo(engine, userContext as never, 'admin-system');

  const footnotes: PageFootnote[] = await footnoteManager.getFootnotes(page, (userContext ?? ANONYMOUS_SUBJECT) as ActorContext);

  if (footnotes.length === 0) {
    return '<p class="no-footnotes"><em>No footnotes on this page.</em></p>';
  }

  const rows: string[] = ['<ol class="footnote-list">'];
  for (const fn of footnotes) {
    // #2041: whose footnote it is, by identity @id (or the username on one not yet converted), is the manager's answer.
    const canDelete = writable && (isAdmin || (isAuthenticated && await footnoteManager.isCreator(fn, userContext as ActorContext)));
    rows.push(renderFootnoteRow(f, fn, isEditor, canDelete, pageUuid));
  }
  rows.push('</ol>');
  return rows.join('\n');
}

// ── Plugin ───────────────────────────────────────────────────────────────────

const FootnotesPlugin: SimplePlugin = {
  name: 'FootnotesPlugin',
  description: 'Lists footnote definitions from sidecar storage with editor CRUD UI',
  author: 'ngdpbase',
  version: '2.0.0',

  async execute(context: PluginContext, params: PluginParams): Promise<string> {
    const { parseBoolParam, escapeHtml } = context.formatters;
    const engine = context.engine;
    if (!engine) return '';
    // #2454: a cached page re-renders when FootnoteManager writes a page's footnote file. Declared before any read.
    context.dependsOn?.(FOOTNOTE_DATA_TOPIC);

    const pageName = context.pageName;
    const pageMetadata = context.pageMetadata as { uuid?: string } | undefined;
    const pageUuid = pageMetadata?.uuid;

    const noheader = parseBoolParam(params?.['noheader'], false);

    const userContext = context.userContext as {
      isAuthenticated?: boolean;
      username?: string;
      roles?: string[];
    } | undefined;
    // #1198: the add form is offered to whoever policy lets add — the route asks page-edit.
    const isEditor = await subjectMayDo(engine, userContext as never, 'page-edit');
    // isAdmin is computed inside renderFootnoteListHtml per row; not needed here.

    const parts: string[] = ['<section class="page-footnotes">'];
    if (!noheader) parts.push('<h2>Footnotes</h2>');

    // ── Try sidecar first ────────────────────────────────────────────────────
    const footnoteManager = engine.getManager('FootnoteManager') as FootnoteManager | undefined;

    if (footnoteManager?.isEnabled() && pageUuid) {
      // #1839: the page's name says where its footnotes are — a vault page's
      // are in its vault, and a locked vault shows none rather than failing the page.
      const page: PageRef = { name: pageName || pageUuid, uuid: pageUuid };
      let listHtml: string;
      try {
        listHtml = await renderFootnoteListHtml(context.formatters, footnoteManager, page, userContext, engine);
      } catch {
        return '';
      }
      // List wrapped in a stable container so #590 can swap its innerHTML
      // after add/edit/delete instead of doing a full page reload.
      // #1733: the page's uuid and name are data on the host for the static /js/footnotes-crud.js;
      // they stay on the host because the swap replaces only its innerHTML.
      parts.push(`<div id="footnote-list-host" data-page-uuid="${escapeHtml(pageUuid)}" data-footnote-page="${escapeHtml(page.name)}">`);
      parts.push(listHtml);
      parts.push('</div>');

      // #1951: no add form where footnotes are turned off for the page.
      if (isEditor && await footnoteManager.isAllowedOn(page, (userContext ?? ANONYMOUS_SUBJECT) as ActorContext, context.pageMetadata as Record<string, unknown> | undefined)) {
        parts.push(`
<form id="footnote-add-form" class="footnote-add-form mt-3">
  <div class="row g-2 align-items-end">
    <div class="col-md-4">
      <label class="form-label form-label-sm">Display text</label>
      <input type="text" name="display" class="form-control form-control-sm" placeholder="Source title" required>
    </div>
    <div class="col-md-5">
      <label class="form-label form-label-sm">URL</label>
      <input type="url" name="url" class="form-control form-control-sm" placeholder="https://…" required>
    </div>
    <div class="col-md-3">
      <label class="form-label form-label-sm">Note <span class="text-muted">(optional)</span></label>
      <input type="text" name="note" class="form-control form-control-sm" placeholder="e.g. accessed 2024-01">
    </div>
  </div>
  <button type="submit" class="btn btn-sm btn-primary mt-2">Add Footnote</button>
</form>`);
        // #590, #1733: add, edit and delete run from a static file, not an inline script.
        parts.push('<script src="/js/footnotes-crud.js"></script>');
      }

      parts.push('</section>');
      return parts.join('\n');
    }

    // ── Legacy fallback: read from page body ─────────────────────────────────
    if (!pageName) {
      parts.push('<p class="no-footnotes"><em>No footnotes on this page.</em></p>');
      parts.push('</section>');
      return parts.join('\n');
    }

    const pageManager = engine.getManager('PageManager') as PageManagerLike | undefined;
    if (!pageManager) {
      parts.push('</section>');
      return parts.join('\n');
    }

    const configManager = engine.getManager('ConfigurationManager') as ConfigManagerLike | undefined;
    const sitesConfig = configManager?.getProperty<Record<string, InterWikiSiteConfig>>(
      'ngdpbase.interwiki.sites', {}
    ) ?? {};
    const interWikiSites = new Map(Object.entries(sitesConfig));
    const caseSensitive = interWikiCaseSensitive(configManager?.getProperty<unknown>('ngdpbase.interwiki.options', {}));

    const footnotes = await readLegacyFootnotes(context.formatters, pageName, pageManager, interWikiSites, caseSensitive, context.userContext);

    if (footnotes.length === 0) {
      parts.push('<p class="no-footnotes"><em>No footnotes on this page.</em></p>');
    } else {
      parts.push('<ol class="footnote-list">');
      for (const fn of footnotes) {
        parts.push(
          `<li id="footnote-${escapeHtml(fn.id)}" class="footnote-item">` +
          `<sup><a href="#footnote-ref-${escapeHtml(fn.id)}">[${escapeHtml(fn.id)}]</a></sup> ` +
          fn.html +
          '</li>'
        );
      }
      parts.push('</ol>');
    }

    parts.push('</section>');
    return parts.join('\n');
  }
};

export default FootnotesPlugin;
