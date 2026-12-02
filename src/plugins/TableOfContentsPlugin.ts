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

const MAX_HEADINGS = 1000;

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

function extractHeadings(raw: string, max: number): Heading[] {
  const headings: Heading[] = [];
  const seen = new Map<string, number>();
  const add = (level: number, source: string): void => {
    // Headings past the cap are dropped, and need no parsing.
    if (headings.length >= MAX_HEADINGS) return;
    const text = headingText(source);
    const base = headingSlug(text);
    if (!base) return;
    // markdown-it-anchor suffixes a repeated slug with -1, -2, ...
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    if (level <= max) headings.push({ level, text, slug: count === 0 ? base : `${base}-${count}` });
  };
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = line.match(/^(#{1,6})[ \t]/);
    if (m) {
      // Closing hashes are stripped with plain string ops; a regex around them backtracks.
      let text = line.slice(m[0].length).trim();
      const open = text.length;
      let end = open;
      while (end > 0 && text[end - 1] === '#') end--;
      if (end < open && (end === 0 || /\s/.test(text[end - 1]))) text = text.slice(0, end).trimEnd();
      if (text) {
        add(m[1].length, text);
        continue;
      }
    }
    // Setext: a paragraph line over === (level 1) or --- (level 2).
    const underline = lines[i + 1]?.match(/^ {0,3}(=+|-+)\s*$/);
    const prev = lines[i - 1];
    if (underline && /^ {0,3}\S/.test(line) && !/^ {0,3}([-*+]\s|>|#|\d+[.)]\s)/.test(line) && (prev === undefined || prev.trim() === '')) {
      add(underline[1][0] === '=' ? 1 : 2, line.trim());
      i++;
    }
  }
  return headings;
}

function renderList(headings: Heading[], escapeHtml: (s: string) => string): string {
  let base = 6;
  for (const h of headings) if (h.level < base) base = h.level;
  const parts: string[] = [];
  let depth = 0;
  // True when the last item emitted is still open and needs a closing </li>.
  let open = false;
  for (const h of headings) {
    const target = Math.min(h.level - base + 1, depth + 1);
    while (depth < target) {
      parts.push('<ul>');
      depth++;
      open = false;
    }
    while (depth > target) {
      parts.push('</li></ul>');
      depth--;
      open = true;
    }
    if (open) parts.push('</li>');
    parts.push(`<li><a href="#${escapeHtml(h.slug)}">${escapeHtml(h.text)}</a>`);
    open = true;
  }
  while (depth > 0) {
    parts.push('</li></ul>');
    depth--;
  }
  return parts.join('');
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
    let read: Awaited<ReturnType<PageManagerLike['readPage']>>;
    try {
      read = await pageManager.readPage(context.pageName, viewer);
    } catch (err) {
      context.engine?.logger?.error?.('[TableOfContentsPlugin] readPage failed:', err);
      return '';
    }
    if (!read.ok) return '';

    const parsedMax = parseInt(String(params.max ?? '6'), 10);
    const max = Number.isNaN(parsedMax) ? 6 : Math.min(6, Math.max(1, parsedMax));
    const headings = extractHeadings(String(read.value.rawContent ?? read.value.content ?? ''), max);
    if (headings.length === 0) return '';

    const title = params.title ? `<div class="toc-title"><strong>${escapeHtml(String(params.title))}</strong></div>` : '';
    return `<div class="toc">${title}${renderList(headings, escapeHtml)}</div>`;
  }
};

export default TableOfContentsPlugin;
