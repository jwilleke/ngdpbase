/**
 * TableOfContentsPlugin — JSPWiki-compatible [{TableOfContents}] plugin (#2627).
 *
 * Builds a nested list of links to the headings of the page being rendered.
 *
 * Syntax:
 *   [{TableOfContents}]
 *   [{TableOfContents max='2' title='Contents'}]
 *
 * Parameters:
 *   max   — deepest heading level to list, 1-6 (default: 6)
 *   title — heading shown above the list (default: none)
 */

import MarkdownIt from 'markdown-it';
import type { SimplePlugin, PluginContext, PluginParams } from './types.js';
import { ANONYMOUS_SUBJECT } from '../managers/UserManager.js';
import { headingSlug } from '../utils/SectionUtils.js';

interface PageManagerLike {
  // The deciding read, as the viewer: a page they may not read has no contents.
  readPage(name: string, ctx: unknown): Promise<{ ok: true; value: { content?: string; rawContent?: string } } | { ok: false; refusal: string }>;
}

interface Heading {
  level: number;
  text: string;
  slug: string;
}

const inlineParser = new MarkdownIt({ html: true, breaks: true, linkify: true, typographer: false });

// The text markdown-it-anchor slugs: text and code runs of the parsed heading.
function headingText(source: string): string {
  const inline = inlineParser.parseInline(source, {})[0];
  return (inline?.children ?? [])
    .filter(t => t.type === 'text' || t.type === 'code_inline')
    .map(t => t.content)
    .join('')
    .trim();
}

function extractHeadings(raw: string): Heading[] {
  const headings: Heading[] = [];
  const seen = new Map<string, number>();
  let inFence = false;
  for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (!m) continue;
    const text = headingText(m[2]);
    const base = headingSlug(text);
    if (!base) continue;
    // markdown-it-anchor suffixes a repeated slug with -1, -2, ...
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    headings.push({ level: m[1].length, text, slug: count === 0 ? base : `${base}-${count}` });
  }
  return headings;
}

function renderList(headings: Heading[], escapeHtml: (s: string) => string): string {
  const base = Math.min(...headings.map(h => h.level));
  let html = '';
  let depth = 0;
  for (const h of headings) {
    const target = h.level - base + 1;
    while (depth < target) {
      html += '<ul>';
      depth++;
    }
    while (depth > target) {
      html += '</li></ul>';
      depth--;
    }
    if (html.endsWith('</a>') || html.endsWith('</ul>')) html += '</li>';
    html += `<li><a href="#${escapeHtml(h.slug)}">${escapeHtml(h.text)}</a>`;
  }
  while (depth > 0) {
    html += '</li></ul>';
    depth--;
  }
  return html;
}

const TableOfContentsPlugin: SimplePlugin = {
  name: 'TableOfContents',
  description: 'JSPWiki-compatible table of contents built from the page headings',
  author: 'ngdpbase',
  version: '1.0.0',

  async execute(context: PluginContext, params: PluginParams): Promise<string> {
    const { escapeHtml } = context.formatters;
    const pageManager = context.engine?.getManager('PageManager') as PageManagerLike | null | undefined;
    if (!pageManager) return '';

    const viewer = (context as { userContext?: unknown }).userContext ?? ANONYMOUS_SUBJECT;
    const read = await pageManager.readPage(context.pageName, viewer);
    if (!read.ok) return '';

    const parsedMax = parseInt(String(params.max ?? '6'), 10);
    const max = Number.isNaN(parsedMax) ? 6 : Math.min(6, Math.max(1, parsedMax));
    const headings = extractHeadings(String(read.value.rawContent ?? read.value.content ?? ''))
      .filter(h => h.level <= max);
    if (headings.length === 0) return '';

    const title = params.title ? `<div class="toc-title"><strong>${escapeHtml(String(params.title))}</strong></div>` : '';
    return `<div class="toc">${title}${renderList(headings, escapeHtml)}</div>`;
  }
};

export default TableOfContentsPlugin;
