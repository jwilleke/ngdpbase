/**
 * buildRssFeed — RSS 2.0 for the site feed (#2995).
 *
 * Pure functions. Which pages belong is decided by the route, through the
 * same guards as the sitemap; this turns the survivors into XML.
 */
import { escapeXml } from './buildSitemap.js';

export interface RssItem {
  title: string;
  /** Absolute URL; also used as the item's permalink guid. */
  link: string;
  /** Any timestamp `Date` parses; dropped from the item when it does not. */
  lastmod?: string;
}

/** RFC 822 date (GMT) for `<pubDate>`, or undefined for anything unparseable. */
export function toRfc822Date(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d.toUTCString();
}

export function buildRssXml(feed: {
  title: string;
  link: string;
  description: string;
  items: RssItem[];
}): string {
  const items = feed.items.map((i) => {
    const pubDate = toRfc822Date(i.lastmod);
    return '    <item>\n'
      + `      <title>${escapeXml(i.title)}</title>\n`
      + `      <link>${escapeXml(i.link)}</link>\n`
      + `      <guid isPermaLink="true">${escapeXml(i.link)}</guid>\n`
      + (pubDate ? `      <pubDate>${pubDate}</pubDate>\n` : '')
      + '    </item>';
  }).join('\n');

  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<rss version="2.0">\n'
    + '  <channel>\n'
    + `    <title>${escapeXml(feed.title)}</title>\n`
    + `    <link>${escapeXml(feed.link)}</link>\n`
    + `    <description>${escapeXml(feed.description)}</description>\n`
    + (items ? items + '\n' : '')
    + '  </channel>\n'
    + '</rss>\n';
}

/**
 * The URL path for `ngdpbase.rss.file-name`: one plain file name at the site
 * root. Anything else (a path, dots only, a non-string) falls back to the
 * default rather than register a route an operator typo could aim elsewhere.
 */
export function rssRoutePath(fileName: unknown): string {
  const name = typeof fileName === 'string' ? fileName.trim().replace(/^\/+/, '') : '';
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) ? `/${name}` : '/rss.xml';
}
