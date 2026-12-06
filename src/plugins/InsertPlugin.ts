/**
 * InsertPlugin — embed a wiki page (or one section of it) into another page (#665).
 *
 * Usage:
 *   [{Insert page='Pagename'}]                          full page
 *   [{Insert pagesection='Pagename#Introduction'}]      section by heading text
 *   [{Insert pagesection='Pagename?section=3'}]         section by 0-based index
 *   [{Insert pagesection='Pagename?section=1', caption='My Heading'}]
 *                                                       override the imported
 *                                                       section heading text
 *   [{Insert pagesection='Pagename?section=1', caption='none'}]
 *                                                       drop the imported
 *                                                       heading entirely
 *   [{Insert page='Pagename', denied='none'}]
 *                                                       show nothing, not even a
 *                                                       note, when the viewer may
 *                                                       not read the page
 *   [{Insert page='Pagename', show='signedout'}]
 *                                                       insert only for a signed-out
 *                                                       viewer; any signed-in viewer,
 *                                                       Admin included, gets nothing
 *
 * `caption` (#741): with no `caption` param the inserted slice keeps the
 * source page's own heading (back-compat). `caption='Text'` replaces that
 * leading heading's text (same level); `caption=` one of none|off|false|no|''
 * removes the leading heading so only the body transcludes.
 *
 * Behaviour:
 *   - Viewer's ACL gates the read: private, audience and policy, decided by the
 *     same door every page read uses. A refused read renders a "[Insert: page not
 *     visible]" placeholder.
 *   - `denied='none'` (#2550) shows nothing at all instead of that placeholder, so a
 *     viewer who may not read the page sees no text, no note and no page name.
 *   - `show='signedout'` (#2574) inserts only for a viewer who is not signed in. A
 *     page `audience` cannot do this, as an Admin passes every audience. Everyone
 *     else gets nothing and no note. Any other `show` value, or one garbled by the
 *     next parameter, shows nobody anything.
 *   - No recursion. Any `[{Insert ...}]` syntax inside an inserted page is stripped
 *     before render, so nested Insert calls do not evaluate. Other plugins (Image,
 *     MediaPlugin, etc.) inside the inserted content DO render.
 *   - A small attribution link is appended below the inserted block so readers and
 *     editors know the content is transcluded from another page. Edits happen on
 *     the source page only — the inserted block is a render-time read.
 *   - 0-based section index matches the editor's `?section=N` URL convention; the
 *     same `SectionUtils.extractSection()` helper backs both.
 */

import type { SimplePlugin, PluginContext, PluginParams, PluginFormatters } from './types.js';
import { extractSection } from '../utils/SectionUtils.js';
import { ANONYMOUS_SUBJECT } from '../managers/UserManager.js';

interface PageMetadataLike {
  private?: boolean;
  author?: string;
  creator?: string;
  [key: string]: unknown;
}

interface WikiPageLike {
  content?: string;
  metadata?: PageMetadataLike;
  [key: string]: unknown;
}

interface PageManagerLike {
  // #1422: the real signature takes the caller's context. Typed without it,
  // this read ran as nobody — so a sealed page, which resolves only through
  // its owner's unlocked session, was invisible to [{InsertPage}] even for
  // the owner looking at it.
  // #1622: the deciding read — page-read is decided on the viewer before the
  // page is read, by the same door every route uses.
  readPage?: (name: string, ctx: unknown) => Promise<{ ok: true; value: WikiPageLike } | { ok: false; refusal: string }>;
}

interface RenderingManagerLike {
  renderMarkdown?: (content: string, pageName: string, userContext: unknown, requestInfo?: unknown, enclosing?: unknown) => Promise<string>;
}

interface UserContext {
  username?: string;
  roles?: string[];
  isAuthenticated?: boolean;
  [key: string]: unknown;
}

interface ExtendedPluginContext extends PluginContext {
  userContext?: UserContext;
  currentUser?: UserContext;
}

/**
 * Parse the target string into pageName + optional section locator.
 * Examples:
 *   "Page"               → { pageName: "Page" }
 *   "Page?section=3"     → { pageName: "Page", sectionIndex: 3 }
 *   "Page#Intro"         → { pageName: "Page", sectionHeading: "Intro" }
 */
function parseTarget(target: string): { pageName: string; sectionIndex?: number; sectionHeading?: string } {
  const trimmed = target.trim();
  if (!trimmed) return { pageName: '' };

  // `?section=N` form takes precedence over `#heading` if both somehow appear,
  // since the section-edit URL is the unambiguous form.
  const qIdx = trimmed.indexOf('?section=');
  if (qIdx !== -1) {
    const pageName = trimmed.slice(0, qIdx);
    const n = parseInt(trimmed.slice(qIdx + '?section='.length), 10);
    return isNaN(n) || n < 0
      ? { pageName }
      : { pageName, sectionIndex: n };
  }

  const hIdx = trimmed.indexOf('#');
  if (hIdx !== -1) {
    return {
      pageName: trimmed.slice(0, hIdx),
      sectionHeading: trimmed.slice(hIdx + 1)
    };
  }

  return { pageName: trimmed };
}

/**
 * Walk markdown headings and return the 0-based index whose text matches the
 * given heading (case-insensitive, whitespace-normalised). Returns null if
 * no match.
 */
function findSectionIndexByHeading(markdown: string, headingText: string): number | null {
  const target = headingText.trim().toLowerCase();
  if (!target) return null;
  const lines = markdown.split('\n');
  let sectionIdx = -1;
  for (const line of lines) {
    const m = line.match(/^#{1,6}\s+(.+?)\s*$/);
    if (m) {
      sectionIdx++;
      if (m[1].trim().toLowerCase() === target) return sectionIdx;
    }
  }
  return null;
}

/**
 * #741: apply a caption override/suppression to an extracted slice.
 * - suppress token (none|off|false|no|empty) → drop the leading ATX heading
 * - any other text → replace the leading heading's text (keeping its level);
 *   if the slice has no leading heading, prepend it as an `##` heading
 *
 * #748: two compounding causes made the caption render as a SECOND
 * heading on top of the source's own title:
 *   1. CRLF source content — `split('\n')` left a trailing `\r` on each
 *      line, and `/^(#{1,6})\s+.*$/` cannot match it (`.` won't cross
 *      `\r`; `$` won't match before `\r`). The leading heading went
 *      undetected → caption prepended as a new heading.
 *   2. The heading is the first NON-BLANK line, not rigidly `lines[0]`
 *      (full-page bodies / extractSection slices can start with blanks).
 * Fix: normalise CRLF→LF, then operate on the first non-blank line. Only
 * the first heading is ever touched; following headings are kept.
 */
function applyCaption(sectionMarkdown: string, caption: string): string {
  const trimmed = caption.trim();
  const suppress = trimmed === '' || /^(none|off|false|no)$/i.test(trimmed);
  const lines = sectionMarkdown.replace(/\r\n?/g, '\n').split('\n');

  // First non-blank line — the candidate leading heading.
  let hIdx = 0;
  while (hIdx < lines.length && (lines[hIdx] ?? '').trim() === '') hIdx++;
  const headingLine = hIdx < lines.length ? lines[hIdx] : undefined;
  const m = headingLine !== undefined ? headingLine.match(/^(#{1,6})\s+.*$/) : null;

  if (m) {
    if (suppress) {
      // Drop the heading and a single trailing blank; leading blanks (if
      // any) are stripped by the final replace so nothing is left dangling.
      lines.splice(hIdx, 1);
      if (lines[hIdx] !== undefined && (lines[hIdx] ?? '').trim() === '') {
        lines.splice(hIdx, 1);
      }
      return lines.join('\n').replace(/^\n+/, '');
    }
    // Replace the leading heading's TEXT, keeping its level. Following
    // headings (sub-sections of the inserted page) are untouched.
    lines[hIdx] = `${m[1]} ${trimmed}`;
    return lines.join('\n').replace(/^\n+/, '');
  }
  // No heading at/near the top → prepend the caption as one (or, for the
  // suppress token, leave the body untouched).
  return suppress ? sectionMarkdown : `## ${trimmed}\n\n${sectionMarkdown}`;
}

// #2550: the same tokens `caption` uses to mean "nothing" (#741).
const SUPPRESS_TOKEN = /^(none|off|false|no)?$/i;

// #2574: only a viewer the session layer marked unauthenticated is signed out;
// a context that does not say, or a role-less account, counts as signed in.
const SIGNED_OUT_TOKEN = /^signedout$/i;

const NO_RECURSION_PATTERN = /\[\{Insert(?:\s+[^}]*)?\}\]/g;

function renderPlaceholder(f: PluginFormatters, pageName: string, reason: string): string {
  const { escapeHtml } = f;
  return [
    '<div class="alert alert-info insert-plugin-placeholder" role="status">',
    `  <i class="fas fa-info-circle"></i> ${escapeHtml(reason)}`,
    pageName ? ` <code>${escapeHtml(pageName)}</code>` : '',
    '</div>'
  ].join('');
}

function renderAttribution(f: PluginFormatters, pageName: string, sectionLabel?: string): string {
  const { escapeHtml } = f;
  const href = '/view/' + encodeURIComponent(pageName);
  const label = sectionLabel
    ? `from <a href="${href}">${escapeHtml(pageName)}</a> (section: ${escapeHtml(sectionLabel)})`
    : `from <a href="${href}">${escapeHtml(pageName)}</a>`;
  return `<div class="insert-plugin-attribution small text-muted mt-1">&#x21AA; ${label}</div>`;
}

const InsertPlugin: SimplePlugin = {
  name: 'InsertPlugin',
  description: 'Embed another wiki page (or one section of it) into the current page',
  author: 'ngdpbase',
  version: '1.0.0',

  async execute(context: PluginContext, params: PluginParams): Promise<string> {
    const { escapeHtml } = context.formatters;
    const ctx = context as ExtendedPluginContext;

    // #2574: decided on the viewer before anything about the page is read, so
    // nothing is rendered, noted or named for a viewer who is not meant to see it.
    const showSwallowed = Object.values(params).some((value) => typeof value === 'string' && /\bshow\s*=/i.test(value));
    if (params.show !== undefined || showSwallowed) {
      const signedOut = (ctx.userContext ?? ctx.currentUser ?? ANONYMOUS_SUBJECT).isAuthenticated === false;
      const wanted = typeof params.show === 'string' && SIGNED_OUT_TOKEN.test(params.show.trim());
      if (showSwallowed || !wanted || !signedOut) return '';
    }

    const pageParam = typeof params.page === 'string' ? params.page : '';
    const pagesectionParam = typeof params.pagesection === 'string' ? params.pagesection : '';
    const target = pagesectionParam || pageParam;

    // #752: misplaced-quote guard. If the closing quote is in the wrong
    // place — e.g. `pagesection='X?section=0, caption='Y'` — the shared
    // param regex swallows `caption=` INTO this value and the real
    // `caption` param is silently lost. A page/section target never
    // legitimately contains `caption=` (only `?section=`/`#Heading`), so
    // this is unambiguously a malformed Insert. Surface it instead of
    // quietly inserting the wrong thing (the #748 reporter hit this).
    // The same holds for `denied=` (#2550): swallowed into the page value it
    // would turn a refusal into a note naming the page.
    // A `denied=` swallowed into the value is reported without the page name,
    // which would otherwise tell the viewer the page exists.
    if (/\b(?:caption|denied)\s*=/i.test(target)) {
      return renderPlaceholder(
        context.formatters,
        /\bdenied\s*=/i.test(target) ? '' : target,
        'Insert: malformed parameters — check the quotes (use [{Insert page=\'X\' caption=\'Y\'}], a single quoted value per parameter)'
      );
    }

    // #2550: before the page is read, a note that names it tells a viewer the
    // page exists, so with `denied` set every refusal up to the read is silent.
    // The shared parser reads `denied=false` as a boolean, and an empty value
    // (`denied=''`) reaches here as the two quote characters.
    // The shared pattern cannot match an empty quoted value, so a `denied` that
    // is set but holds a quote or `=` was garbled by the next parameter, and a
    // `denied=` inside another parameter's value was swallowed by it. Either
    // way the author meant to set `denied`, so show nothing.
    const deniedText = typeof params.denied === 'string' ? params.denied.trim().replace(/^(['"])\1$/, '') : undefined;
    const showNothing = params.denied === false
      || (deniedText !== undefined && (SUPPRESS_TOKEN.test(deniedText) || /['"=]/.test(deniedText)))
      || Object.values(params).some((value) => typeof value === 'string' && /\bdenied\s*=/i.test(value));
    const refuse = (reason: string): string => (showNothing ? '' : renderPlaceholder(context.formatters, pageName, reason));

    const { pageName, sectionIndex, sectionHeading } = parseTarget(target);

    if (!pageName) return '';

    const pageManager = ctx.engine?.getManager('PageManager') as PageManagerLike | undefined;
    if (!pageManager?.readPage) {
      return refuse('Insert: PageManager unavailable');
    }

    // The viewer this parse is running for — forwarded, never rebuilt. No
    // viewer reads as anonymous, never as nobody-in-particular.
    const viewer = ctx.userContext ?? ctx.currentUser ?? ANONYMOUS_SUBJECT;
    let read: Awaited<ReturnType<NonNullable<PageManagerLike['readPage']>>>;
    try {
      read = await pageManager.readPage(pageName, viewer);
    } catch (err) {
      ctx.engine?.logger?.error?.('[InsertPlugin] readPage failed:', err);
      return refuse('Insert: page lookup failed');
    }

    // #1198 / rule 10, #1622: the door decides whether the viewer may read the
    // inserted page — private, audience, access lists and policy alike.
    if (!read.ok) {
      return refuse(read.refusal === 'denied' ? 'Insert: page not visible' : 'Insert: page not found');
    }
    const page = read.value;
    const metadata = page.metadata ?? {};


    // Extract requested content (full page, section-by-index, or section-by-heading).
    let content = typeof page.content === 'string' ? page.content : '';
    let sectionLabel: string | undefined;

    if (typeof sectionIndex === 'number') {
      const extracted = extractSection(content, sectionIndex);
      if (extracted === null) {
        return renderPlaceholder(context.formatters, pageName, `Insert: section ${sectionIndex} not found in`);
      }
      content = extracted;
      sectionLabel = `#${sectionIndex}`;
    } else if (sectionHeading) {
      const idx = findSectionIndexByHeading(content, sectionHeading);
      if (idx === null) {
        return renderPlaceholder(context.formatters, pageName, `Insert: section "${sectionHeading}" not found in`);
      }
      const extracted = extractSection(content, idx);
      content = extracted ?? '';
      sectionLabel = sectionHeading;
    }

    const isFullPage = typeof sectionIndex !== 'number' && !sectionHeading;

    // #741: caption override / suppression of the imported heading.
    const captionParam = typeof params.caption === 'string' ? params.caption : undefined;
    if (captionParam !== undefined) {
      content = applyCaption(content, captionParam);
    } else if (isFullPage) {
      // Whole-page insert with no caption: prepend an `## <source title>`
      // heading so the inserted block is identifiably the source page (per
      // operator spec on the #741 follow-up). Section inserts keep their
      // own heading instead. Plain text — the markdown renderer escapes it.
      //
      // #748: but only when the source body does NOT already lead with its
      // own heading. The standard page template starts with `# [{$pagename}]`
      // (and Insert renders under the SOURCE page name, so it resolves to the
      // source title) — blindly prepending here produced the title TWICE.
      // An existing leading heading already identifies the source; leave it.
      const firstLine = content.split('\n', 1)[0] ?? '';
      if (!/^#{1,6}\s+\S/.test(firstLine)) {
        const sourceTitle = (typeof metadata.title === 'string' && metadata.title.trim())
          ? metadata.title.trim()
          : pageName;
        content = `## ${sourceTitle}\n\n${content}`;
      }
    }

    // No-recursion guard — strip nested Insert syntax before render so plugins
    // inside the inserted page can still evaluate (other than Insert itself).
    content = content.replace(NO_RECURSION_PATTERN, '<!-- Insert (skipped: no recursion) -->');

    // Render the (possibly section-sliced, Insert-stripped) markdown to HTML.
    // Render under the SOURCE page's name (not the host's) so identity
    // variables ($pagename, $title) and pagename-relative context resolve
    // against the page the content actually came from. The inserted heading
    // then reads exactly as it does on the source page — previously a
    // transcluded `# [{$title}]` heading resolved to the HOST page (#741
    // follow-up bug: e.g. "MEW-Medical Summary" instead of the source
    // section's own title).
    const renderingManager = ctx.engine?.getManager('RenderingManager') as RenderingManagerLike | undefined;
    let renderedHtml: string;
    if (renderingManager?.renderMarkdown) {
      try {
        // #2579: the inserted page's parse reports a volatile render to this one.
        renderedHtml = await renderingManager.renderMarkdown(
          content,
          pageName,
          ctx.userContext ?? ctx.currentUser ?? null,
          null,
          (ctx.wikiContext as { cacheDependencies?: unknown } | undefined)?.cacheDependencies
        );
      } catch (err) {
        ctx.engine?.logger?.error?.('[InsertPlugin] renderMarkdown failed:', err);
        return renderPlaceholder(context.formatters, pageName, 'Insert: render failed');
      }
    } else {
      // No RenderingManager — fall back to escaped raw content so the page
      // still renders cleanly without HTML injection.
      renderedHtml = '<pre>' + escapeHtml(content) + '</pre>';
    }

    return [
      '<div class="insert-plugin">',
      renderedHtml,
      renderAttribution(context.formatters, pageName, sectionLabel),
      '</div>'
    ].join('\n');
  },

  initialize(_engine: unknown): void {
    // no-op
  }
};

export default InsertPlugin;
