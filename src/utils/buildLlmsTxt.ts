/**
 * buildLlmsTxt: the body of GET /llms.txt (#2992).
 *
 * Pure functions. The route chooses which pages an anonymous visitor may be
 * told about (the same selection as /sitemap.xml) and reads the configuration;
 * this turns the result into the llms.txt Markdown index. Page titles and the
 * site name are author- and operator-supplied, so every one is escaped before
 * it goes into `[title](url)` or a heading.
 */
import { isPublicBaseUrl } from './buildRobotsTxt.js';

export interface LlmsTxtPage {
  title: string;
  /** Absolute URL of the page. */
  url: string;
}

export interface LlmsTxtInput {
  siteName: string;
  /** Absolute public base URL, as `ngdpbase.application.base-url`. */
  baseUrl: string;
  pages: LlmsTxtPage[];
  /** Path of the site RSS feed (for example `/rss.xml`) when it is served; omitted otherwise. */
  rssPath?: string;
}

/** Text for the `[...]` part of a link: one line, brackets and backslashes escaped. */
export function markdownLinkText(value: unknown, fallback = ''): string {
  const text = (typeof value === 'string' ? value : '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\\[\]]/g, (c) => `\\${c}`);
  return text || fallback;
}

/** URL for the `(...)` part of a link: characters that end or split a link are percent-encoded. */
export function markdownLinkUrl(value: string): string {
  return value.replace(/[\s()[\]<>"]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
}

/** Text for a heading or blockquote line: one line, no leading Markdown block markers. */
function singleLine(value: unknown, fallback: string): string {
  const text = (typeof value === 'string' ? value : '').replace(/\s+/g, ' ').trim();
  return text || fallback;
}

const link = (title: string, url: string, note?: string): string =>
  `- [${title}](${markdownLinkUrl(url)})${note ? `: ${note}` : ''}`;

export function buildLlmsTxt(input: LlmsTxtInput): string {
  const base = input.baseUrl.replace(/\/+$/, '');
  const name = singleLine(input.siteName, 'Wiki');

  const lines: string[] = [`# ${name}`, '', `> Public pages of ${name}, listed for AI assistants and search tools.`, ''];

  lines.push('## Pages', '');
  if (input.pages.length === 0) {
    lines.push('No public pages.');
  } else {
    const sorted = [...input.pages].sort((a, b) => a.title.localeCompare(b.title, 'en', { sensitivity: 'base' }) || a.url.localeCompare(b.url));
    for (const page of sorted) lines.push(link(markdownLinkText(page.title, 'Untitled'), page.url));
  }

  // Same rule as robots.txt's Sitemap line: a link to the localhost default helps no crawler.
  if (isPublicBaseUrl(base)) {
    lines.push('', '## Indexes', '', link('Sitemap', `${base}/sitemap.xml`, 'every public page, as XML'));
    if (input.rssPath) lines.push(link('RSS feed', `${base}${input.rssPath}`, 'the newest public pages'));
  }

  return `${lines.join('\n')}\n`;
}
