/**
 * #2995 — RSS 2.0 document and route-path helpers.
 */
import { describe, test, expect } from 'vitest';
import { buildRssXml, toRfc822Date, rssRoutePath } from '../buildRssFeed';

describe('toRfc822Date', () => {
  test('formats an ISO timestamp as RFC 822 in GMT', () => {
    expect(toRfc822Date('2026-02-10T00:00:00.000Z')).toBe('Tue, 10 Feb 2026 00:00:00 GMT');
  });

  test.each([undefined, '', 'not a date', 42])('drops %s rather than emit a bad date', (v) => {
    expect(toRfc822Date(v)).toBeUndefined();
  });
});

describe('buildRssXml', () => {
  const base = { title: 'T', link: 'https://x.test', description: 'D' };

  test('wraps items in an RSS 2.0 channel with title, link and description', () => {
    const xml = buildRssXml({
      ...base,
      items: [{ title: 'Alpha', link: 'https://x.test/view/alpha', lastmod: '2026-02-10T00:00:00.000Z' }]
    });
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(xml).toContain('<rss version="2.0">');
    expect(xml).toContain('<title>T</title>');
    expect(xml).toContain('<description>D</description>');
    expect(xml).toContain('<item>');
    expect(xml).toContain('<title>Alpha</title>');
    expect(xml).toContain('<link>https://x.test/view/alpha</link>');
    expect(xml).toContain('<pubDate>Tue, 10 Feb 2026 00:00:00 GMT</pubDate>');
  });

  test('escapes markup in titles and links', () => {
    const xml = buildRssXml({
      title: 'A & <B>', link: 'https://x.test', description: '"q"',
      items: [{ title: '</title><script>', link: 'https://x.test/view/a?b=1&c=2' }]
    });
    expect(xml).not.toContain('<script>');
    expect(xml).toContain('A &amp; &lt;B&gt;');
    expect(xml).toContain('b=1&amp;c=2');
  });

  test('an item without a usable date has no pubDate', () => {
    const xml = buildRssXml({ ...base, items: [{ title: 'A', link: 'https://x.test/view/a', lastmod: 'junk' }] });
    expect(xml).toContain('<item>');
    expect(xml).not.toContain('<pubDate>');
  });

  test('no items is still a valid channel', () => {
    const xml = buildRssXml({ ...base, items: [] });
    expect(xml).toContain('<channel>');
    expect(xml).not.toContain('<item>');
  });
});

describe('rssRoutePath', () => {
  test('serves the configured file name at the site root', () => {
    expect(rssRoutePath('feed.xml')).toBe('/feed.xml');
    expect(rssRoutePath('/feed.xml')).toBe('/feed.xml');
  });

  test.each(['', undefined, 42, '../x', 'a/b.xml', 'a b', '/', '..'])('falls back to /rss.xml for %s', (v) => {
    expect(rssRoutePath(v)).toBe('/rss.xml');
  });
});
