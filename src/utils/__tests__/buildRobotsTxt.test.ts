/**
 * #2991 — /robots.txt body.
 *
 * The off state and the prefix rules are the tests that matter. An install
 * with `ngdpbase.seo.enabled` off must tell crawlers to stay out, and a
 * Disallow prefix must never reach a public page or the attachments that
 * carry page images.
 */
import { describe, test, expect } from 'vitest';
import {
  buildRobotsTxt,
  isPublicBaseUrl,
  normalizeContentSignal,
  ROBOTS_DISALLOW_PATHS
} from '../buildRobotsTxt.js';

const lines = (body: string): string[] => body.split('\n').filter((l) => l !== '');

/** Robots.txt prefix matching: a rule matches a path that starts with it. */
const blocked = (path: string): boolean => ROBOTS_DISALLOW_PATHS.some((rule) => path.startsWith(rule));

describe('buildRobotsTxt, ngdpbase.seo.enabled off', () => {
  test('is exactly "Disallow: /" for every crawler', () => {
    expect(buildRobotsTxt({ seoEnabled: false })).toBe('User-agent: *\nDisallow: /\n');
  });

  test('ignores a base URL and a content signal', () => {
    const body = buildRobotsTxt({ seoEnabled: false, baseUrl: 'https://wiki.example.com', contentSignal: 'search=yes' });
    expect(body).toBe('User-agent: *\nDisallow: /\n');
  });
});

describe('buildRobotsTxt, ngdpbase.seo.enabled on', () => {
  test('disallows the private and action routes, and not the site root', () => {
    const body = buildRobotsTxt({ seoEnabled: true });
    const rules = lines(body);
    expect(rules[0]).toBe('User-agent: *');
    expect(rules).not.toContain('Disallow: /');
    for (const path of ['/admin', '/api/', '/auth/', '/edit/', '/history/', '/diff/', '/delete/', '/login', '/logout', '/share/']) {
      expect(rules).toContain(`Disallow: ${path}`);
    }
  });

  test('leaves /attachments allowed so page images can be indexed', () => {
    const body = buildRobotsTxt({ seoEnabled: true });
    expect(body).not.toMatch(/Disallow: \/attachments/);
    expect(blocked('/attachments/abc123')).toBe(false);
  });

  test('leaves /profile to #2994: no Profile or /profile rule', () => {
    const body = buildRobotsTxt({ seoEnabled: true });
    expect(body).not.toMatch(/profile/i);
  });

  test('a prefix rule does not reach a public page that starts with the same letters', () => {
    // Pages are served at /view/<name>, so nothing a wiki author names a page can collide.
    for (const path of ['/view/Edit', '/view/Editing-Tips', '/view/History-of-Rome', '/view/Admin', '/view/Login-Help', '/view/Api-Notes', '/view/Share-Your-Story', '/sitemap.xml', '/', '/search']) {
      expect(blocked(path), path).toBe(false);
    }
    for (const path of ['/edit/Welcome', '/history/Welcome', '/admin/users', '/api/page/1', '/auth/oauth/google', '/login/second-factor', '/share/abc']) {
      expect(blocked(path), path).toBe(true);
    }
  });

  test('page-name routes end in a slash, so /edit-style prefixes cannot swallow siblings', () => {
    for (const rule of ROBOTS_DISALLOW_PATHS) {
      if (['/admin', '/login', '/logout'].includes(rule)) continue;
      expect(rule.endsWith('/'), rule).toBe(true);
    }
  });

  test('adds Sitemap only with a public base URL, without a trailing slash', () => {
    expect(buildRobotsTxt({ seoEnabled: true, baseUrl: 'https://wiki.example.com/' })).toContain('\nSitemap: https://wiki.example.com/sitemap.xml\n');
    expect(buildRobotsTxt({ seoEnabled: true, baseUrl: 'http://localhost:3000' })).not.toMatch(/Sitemap:/);
    expect(buildRobotsTxt({ seoEnabled: true, baseUrl: '/relative' })).not.toMatch(/Sitemap:/);
    expect(buildRobotsTxt({ seoEnabled: true, baseUrl: '' })).not.toMatch(/Sitemap:/);
    expect(buildRobotsTxt({ seoEnabled: true })).not.toMatch(/Sitemap:/);
  });

  test('writes Content-Signal only when configured', () => {
    expect(buildRobotsTxt({ seoEnabled: true })).not.toMatch(/Content-Signal/);
    expect(buildRobotsTxt({ seoEnabled: true, contentSignal: '' })).not.toMatch(/Content-Signal/);
    const body = buildRobotsTxt({ seoEnabled: true, contentSignal: 'search=yes, ai-train=no' });
    expect(lines(body)).toContain('Content-Signal: search=yes, ai-train=no');
    // inside the User-agent group, before the first Disallow
    expect(body.indexOf('Content-Signal')).toBeLessThan(body.indexOf('Disallow'));
  });

  test('ends with a newline', () => {
    expect(buildRobotsTxt({ seoEnabled: true, baseUrl: 'https://wiki.example.com' }).endsWith('\n')).toBe(true);
  });
});

describe('normalizeContentSignal', () => {
  test('accepts name=yes|no pairs and trims', () => {
    expect(normalizeContentSignal(' search=yes,ai-train=no ')).toBe('search=yes,ai-train=no');
  });

  test('drops anything else, so a config value cannot inject another rule line', () => {
    expect(normalizeContentSignal('search=yes\nDisallow: /')).toBeUndefined();
    expect(normalizeContentSignal('search=maybe')).toBeUndefined();
    expect(normalizeContentSignal('')).toBeUndefined();
    expect(normalizeContentSignal(undefined)).toBeUndefined();
    expect(normalizeContentSignal(42)).toBeUndefined();
  });
});

describe('isPublicBaseUrl', () => {
  test('accepts an absolute http(s) URL with a non-loopback host', () => {
    expect(isPublicBaseUrl('https://wiki.example.com')).toBe(true);
    expect(isPublicBaseUrl('http://wiki.example.com:8080/')).toBe(true);
  });

  test('rejects empty, relative, non-http and loopback values', () => {
    for (const v of ['', '   ', '/wiki', 'wiki.example.com', 'ftp://wiki.example.com', 'http://localhost:3000', 'http://127.0.0.1', 'http://[::1]:3000', 'http://0.0.0.0', undefined, null, 5]) {
      expect(isPublicBaseUrl(v as string), String(v)).toBe(false);
    }
  });
});
