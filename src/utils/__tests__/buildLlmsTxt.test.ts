/**
 * #2992: /llms.txt body.
 *
 * Page titles and the site name come from wiki authors and configuration, so
 * the tests that matter are the ones where a title or URL tries to break out of
 * `[title](url)` or start a new line of Markdown.
 */
import { describe, test, expect } from 'vitest';
import { buildLlmsTxt, markdownLinkText, markdownLinkUrl } from '../buildLlmsTxt.js';

const base = { siteName: 'My Wiki', baseUrl: 'https://wiki.example.com' };

describe('buildLlmsTxt', () => {
  test('writes the site name, a short description and the pages as Markdown links', () => {
    const body = buildLlmsTxt({
      ...base,
      pages: [{ title: 'Alpha', url: 'https://wiki.example.com/view/alpha' }]
    });
    expect(body.startsWith('# My Wiki\n\n> ')).toBe(true);
    expect(body).toContain('\n## Pages\n\n- [Alpha](https://wiki.example.com/view/alpha)\n');
    expect(body.endsWith('\n')).toBe(true);
  });

  test('sorts pages by title so the file does not change between requests', () => {
    const body = buildLlmsTxt({
      ...base,
      pages: [
        { title: 'Zulu', url: 'https://wiki.example.com/view/zulu' },
        { title: 'alpha', url: 'https://wiki.example.com/view/alpha' }
      ]
    });
    expect(body.indexOf('[alpha]')).toBeLessThan(body.indexOf('[Zulu]'));
  });

  test('says there are no public pages rather than writing an empty list', () => {
    const body = buildLlmsTxt({ ...base, pages: [] });
    expect(body).toContain('No public pages.');
    expect(body).not.toContain('/view/');
  });

  test('links /sitemap.xml with an absolute URL, without a double slash', () => {
    const body = buildLlmsTxt({ ...base, baseUrl: 'https://wiki.example.com/', pages: [] });
    expect(body).toContain('(https://wiki.example.com/sitemap.xml)');
    expect(body).not.toContain('com//');
  });

  test('links the RSS feed only when a path is given', () => {
    expect(buildLlmsTxt({ ...base, pages: [] })).not.toMatch(/rss/i);
    const body = buildLlmsTxt({ ...base, pages: [], rssPath: '/feed.xml' });
    expect(body).toContain('(https://wiki.example.com/feed.xml)');
  });

  test('leaves the Indexes section out when the base URL is the localhost default or not absolute', () => {
    for (const baseUrl of ['http://localhost:3000', '/relative', '']) {
      const body = buildLlmsTxt({ ...base, baseUrl, pages: [], rssPath: '/rss.xml' });
      expect(body, baseUrl).not.toMatch(/sitemap|rss|Indexes/i);
    }
  });

  test('a title with brackets or newlines stays one link on one line', () => {
    const body = buildLlmsTxt({
      ...base,
      pages: [{ title: 'Evil](https://evil.test)\n## Injected\n[x', url: 'https://wiki.example.com/view/evil' }]
    });
    const pageLines = body.split('\n').filter((l) => l.startsWith('- ['));
    expect(pageLines).toHaveLength(2); // the page, plus the sitemap line
    expect(body).not.toMatch(/^## Injected/m);
    expect(body).toContain('(https://wiki.example.com/view/evil)');
    // the title's own `](` is escaped, so no unescaped link to evil.test exists
    expect(body).not.toMatch(/(^|[^\\])\]\(https:\/\/evil\.test\)/);
  });

  test('a site name with a newline cannot start another heading', () => {
    const body = buildLlmsTxt({ siteName: 'Wiki\n## Injected', baseUrl: 'https://wiki.example.com', pages: [] });
    expect(body.split('\n')[0]).toBe('# Wiki ## Injected');
    expect(body).not.toMatch(/^## Injected/m);
  });
});

describe('markdownLinkText', () => {
  test('escapes brackets and backslashes, folds whitespace and trims', () => {
    expect(markdownLinkText('  a [b]\\c \n\t d  ')).toBe('a \\[b\\]\\\\c d');
  });

  test('falls back to the given text when nothing is left', () => {
    expect(markdownLinkText('  \n ', 'fallback')).toBe('fallback');
    expect(markdownLinkText(undefined, 'fallback')).toBe('fallback');
  });
});

describe('markdownLinkUrl', () => {
  test('percent-encodes parentheses, brackets, angle brackets, quotes and whitespace', () => {
    expect(markdownLinkUrl('https://x.test/view/a (b)\n[c]<d>"e')).toBe('https://x.test/view/a%20%28b%29%0A%5Bc%5D%3Cd%3E%22e');
  });

  test('leaves an already-encoded URL alone', () => {
    expect(markdownLinkUrl('https://x.test/view/Caf%C3%A9')).toBe('https://x.test/view/Caf%C3%A9');
  });
});
