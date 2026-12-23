/**
 * #2995 — the site RSS feed.
 *
 * The leak cases matter most: the feed uses the sitemap's page-selection
 * guards, and each must hold here too. Everything else is a missed read.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import session from 'express-session';
import request from 'supertest';
import WikiRoutes from '../WikiRoutes';
import { csrfMiddleware } from '../../middleware/csrf';

const ALLOW_ANON = [{
  id: 'anonymous-read-only',
  effect: 'allow',
  subjects: [{ type: 'role', value: 'anonymous' }],
  resources: [{ type: 'page', pattern: '*' }],
  actions: ['page-read']
}];

const INDEX = {
  a: { slug: 'alpha', title: 'Alpha', lastModified: '2026-02-10T00:00:00.000Z', location: 'pages' },
  b: { slug: 'secret', title: 'Secret', lastModified: '2026-03-01T00:00:00.000Z', location: 'private' },
  c: { slug: 'team-only', title: 'Team', lastModified: '2026-03-02T00:00:00.000Z', location: 'pages', audienceRoles: ['editor'] }
};

function makeRoutes(opts: {
  seo?: boolean;
  rss?: boolean;
  interval?: number;
  policies?: unknown;
  baseUrl?: string;
  pages?: Record<string, unknown>;
  meta?: Record<string, unknown>;
  pushed?: string[];
  provider?: unknown;
} = {}) {
  const configManager = {
    getProperty: vi.fn((key: string, def: unknown) => {
      if (key === 'ngdpbase.seo.enabled') return opts.seo ?? true;
      if (key === 'ngdpbase.access.policies') return opts.policies ?? ALLOW_ANON;
      return def;
    }),
    getRSSConfig: vi.fn(() => ({
      generate: opts.rss ?? true,
      fileName: 'rss.xml',
      interval: opts.interval ?? 3600,
      channelTitle: 'My & Site',
      channelDescription: 'Site updates'
    })),
    getBaseURL: vi.fn(() => opts.baseUrl ?? 'https://x.test')
  };
  const pageManager = {
    getCurrentPageProvider: () => opts.provider ?? ({ pageIndex: { pages: opts.pages ?? INDEX } }),
    getPageMetadata: vi.fn(async (slug: string) =>
      (opts.meta ?? { alpha: {}, secret: {}, 'team-only': { audience: ['editor'] } })[slug] ?? null)
  };
  const pdp = opts.pushed === undefined ? null : { categoriesGranting: vi.fn(() => opts.pushed) };
  const routes = Object.create(WikiRoutes.prototype);
  routes.engine = {
    getManager: vi.fn((n: string) =>
      n === 'ConfigurationManager' ? configManager : n === 'PageManager' ? pageManager : n === 'PolicyDecisionPoint' ? pdp : null)
  };
  return { routes: routes as WikiRoutes, pageManager, configManager };
}

function makeRes() {
  return {
    statusCode: 200,
    body: '',
    headers: {} as Record<string, string>,
    setHeader(k: string, v: string) { this.headers[k] = v; return this; },
    status(c: number) { this.statusCode = c; return this; },
    send(b: string) { this.body = b; return this; }
  };
}

const get = async (routes: WikiRoutes) => {
  const res = makeRes();
  await routes.rssFeed({ params: {}, userContext: undefined }, res);
  return res;
};

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.useRealTimers());

describe('GET /rss.xml', () => {
  test('serves RSS 2.0 listing the public page, with SEO and RSS on', async () => {
    const res = await get(makeRoutes().routes);
    expect(res.statusCode).toBe(200);
    expect(res.headers['Content-Type']).toBe('application/rss+xml; charset=utf-8');
    expect(res.body).toContain('<rss version="2.0">');
    expect(res.body).toContain('<title>My &amp; Site</title>');
    expect(res.body).toContain('<description>Site updates</description>');
    expect(res.body).toContain('<link>https://x.test/view/alpha</link>');
    expect(res.body).toContain('<pubDate>Tue, 10 Feb 2026 00:00:00 GMT</pubDate>');
  });

  // #2285: the default FileSystemProvider has no pageIndex, only getAllPageInfo().
  test('lists public pages through getAllPageInfo() when the provider has no pageIndex', async () => {
    const info = [
      { title: 'Alpha', uuid: 'u1', filePath: '/p/u1.md', metadata: { title: 'Alpha', slug: 'alpha', lastModified: '2026-02-10T00:00:00.000Z' } },
      { title: 'Secret', uuid: 'u2', filePath: '/p/u2.md', metadata: { title: 'Secret', slug: 'secret', private: true } }
    ];
    const { routes } = makeRoutes({
      provider: { getAllPageInfo: vi.fn(async () => info) },
      meta: { alpha: {}, secret: { private: true } }
    });
    const res = await get(routes);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<link>https://x.test/view/alpha</link>');
    expect(res.body).toContain('<title>Alpha</title>');
    expect(res.body).not.toContain('secret');
  });

  test('404s when ngdpbase.seo.enabled is off', async () => {
    const res = await get(makeRoutes({ seo: false }).routes);
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain('<rss');
  });

  test('404s when ngdpbase.rss.generate is off', async () => {
    const res = await get(makeRoutes({ rss: false }).routes);
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain('<rss');
  });

  test('lists the 20 newest pages, newest first, and no more', async () => {
    const pages: Record<string, unknown> = {};
    const meta: Record<string, unknown> = {};
    for (let i = 1; i <= 25; i++) {
      const slug = `p${String(i).padStart(2, '0')}`;
      pages[slug] = { slug, title: slug, location: 'pages', lastModified: `2026-01-${String(i).padStart(2, '0')}T00:00:00.000Z` };
      meta[slug] = {};
    }
    const { routes, pageManager } = makeRoutes({ pages, meta });
    const res = await get(routes);
    const links = [...res.body.matchAll(/<item>[\s\S]*?<link>(.*?)<\/link>/g)].map((m) => m[1]);
    expect(links).toHaveLength(20);
    expect(links[0]).toBe('https://x.test/view/p25');
    expect(links[19]).toBe('https://x.test/view/p06');
    // Only the newest are read, not the whole corpus.
    expect(pageManager.getPageMetadata.mock.calls.length).toBe(20);
  });

  test('items carry title, link and date but no body text', async () => {
    const res = await get(makeRoutes().routes);
    const item = res.body.match(/<item>[\s\S]*?<\/item>/)?.[0] ?? '';
    expect(item).toContain('<title>Alpha</title>');
    expect(item).not.toContain('<description>');
    expect(item).not.toContain('content:encoded');
  });

  describe('never lists a page an anonymous visitor may not know about', () => {
    test('private and audience-restricted pages stay out', async () => {
      const res = await get(makeRoutes().routes);
      expect(res.body).not.toContain('secret');
      expect(res.body).not.toContain('team-only');
    });

    test('frontmatter audience excludes a page the index thinks is public', async () => {
      const res = await get(makeRoutes({
        pages: { a: { slug: 'alpha', location: 'pages' } },
        meta: { alpha: { audience: ['jim'] } }
      }).routes);
      expect(res.body).not.toContain('<item>');
    });

    test('pushed-page categories stay out; others are listed', async () => {
      const pages = {
        a: { slug: 'alpha', title: 'Alpha', location: 'pages', lastModified: '2026-01-01T00:00:00.000Z' },
        h: { slug: 'help', title: 'Help', location: 'pages', lastModified: '2026-01-02T00:00:00.000Z' }
      };
      const meta = { alpha: { 'system-category': 'general' }, help: { 'system-category': 'documentation' } };
      const res = await get(makeRoutes({ pages, meta, pushed: ['system', 'documentation', 'addon'] }).routes);
      expect(res.body).toContain('/view/alpha');
      expect(res.body).not.toContain('/view/help');
    });

    test('fails closed: a page whose metadata will not resolve is omitted', async () => {
      const res = await get(makeRoutes({ meta: {} }).routes);
      expect(res.body).not.toContain('<item>');
    });

    test('fails closed: a metadata lookup that throws is omitted', async () => {
      const { routes, pageManager } = makeRoutes();
      pageManager.getPageMetadata.mockRejectedValue(new Error('disk'));
      const res = await get(routes);
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain('<item>');
    });

    test.each([
      ['a page-scoped policy', [{ ...ALLOW_ANON[0], resources: [{ type: 'page', pattern: 'Secret*' }] }]],
      ['no anonymous page-read policy', [{ id: 'e', effect: 'allow', subjects: [{ type: 'role', value: 'editor' }], resources: [{ type: 'page', pattern: '*' }], actions: ['page-read'] }]],
      ['an explicit anonymous deny', [ALLOW_ANON[0], { ...ALLOW_ANON[0], id: 'lockdown', effect: 'deny' }]],
      ['an empty policy list', []]
    ])('lists nothing under %s', async (_name, policies) => {
      const res = await get(makeRoutes({ policies }).routes);
      expect(res.body).not.toContain('<item>');
    });

    test('lists nothing when base-url is not absolute', async () => {
      const res = await get(makeRoutes({ baseUrl: 'localhost:3000' }).routes);
      expect(res.body).not.toContain('<item>');
    });
  });

  describe('cache per ngdpbase.rss.interval', () => {
    test('a second request inside the interval does not re-read pages', async () => {
      vi.useFakeTimers();
      const { routes, pageManager } = makeRoutes({ interval: 60 });
      await get(routes);
      const reads = pageManager.getPageMetadata.mock.calls.length;
      vi.advanceTimersByTime(59_000);
      const again = await get(routes);
      expect(again.statusCode).toBe(200);
      expect(pageManager.getPageMetadata.mock.calls.length).toBe(reads);
    });

    test('a request after the interval rebuilds', async () => {
      vi.useFakeTimers();
      const { routes, pageManager } = makeRoutes({ interval: 60 });
      await get(routes);
      const reads = pageManager.getPageMetadata.mock.calls.length;
      vi.advanceTimersByTime(61_000);
      await get(routes);
      expect(pageManager.getPageMetadata.mock.calls.length).toBeGreaterThan(reads);
    });

    test('an interval of 0 never caches', async () => {
      const { routes, pageManager } = makeRoutes({ interval: 0 });
      await get(routes);
      const reads = pageManager.getPageMetadata.mock.calls.length;
      await get(routes);
      expect(pageManager.getPageMetadata.mock.calls.length).toBeGreaterThan(reads);
    });

    test('turning SEO off after a cached build still 404s', async () => {
      const { routes, configManager } = makeRoutes({ interval: 3600 });
      await get(routes);
      configManager.getProperty.mockImplementation((key: string, def: unknown) =>
        key === 'ngdpbase.seo.enabled' ? false : def);
      expect((await get(routes)).statusCode).toBe(404);
    });
  });

  // #2993: the CSRF middleware touches req.session on every request, so an
  // anonymous hit sets connect.sid. That is a separate fix. This test states
  // the wanted behaviour and is expected to fail until #2993 lands; when it
  // does, vitest reports the pass and `test.fails` must be dropped.
  test.fails('sets no cookie on an anonymous request (known failure, #2993)', async () => {
    const { routes } = makeRoutes();
    const app = express();
    // Production serves over https, so the cookie is secure; the request below
    // says so through the proxy header.
    app.set('trust proxy', 1);
    app.use(session({
      secret: 'test',
      resave: false,
      saveUninitialized: false,
      name: 'connect.sid',
      proxy: true,
      cookie: { secure: true, httpOnly: true, sameSite: 'lax' }
    }));
    app.use(csrfMiddleware);
    app.get('/rss.xml', (req, res) => routes.rssFeed(req, res));

    const res = await request(app).get('/rss.xml').set('X-Forwarded-Proto', 'https');
    expect(res.status).toBe(200);
    expect(res.headers['set-cookie']).toBeUndefined();
  });
});
