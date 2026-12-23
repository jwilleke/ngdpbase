/**
 * #2992: GET /llms.txt.
 *
 * The page list comes from the same selection as /sitemap.xml and the RSS
 * feed, so the leak cases from those tests are repeated here: each guard must
 * hold for this route too.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';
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
  policies?: unknown;
  baseUrl?: string;
  pages?: Record<string, unknown>;
  meta?: Record<string, unknown>;
  pushed?: string[];
  provider?: unknown;
  appName?: string;
} = {}) {
  const configManager = {
    getProperty: vi.fn((key: string, def: unknown) => {
      if (key === 'ngdpbase.seo.enabled') return opts.seo ?? true;
      if (key === 'ngdpbase.access.policies') return opts.policies ?? ALLOW_ANON;
      if (key === 'ngdpbase.application-name') return opts.appName ?? 'My Wiki';
      return def;
    }),
    getRSSConfig: vi.fn(() => ({
      generate: opts.rss ?? true,
      fileName: 'rss.xml',
      interval: 3600,
      channelTitle: 'feed title',
      channelDescription: 'feed description'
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
  await routes.llmsTxt({ params: {}, userContext: undefined }, res);
  return res;
};

beforeEach(() => vi.clearAllMocks());

describe('GET /llms.txt', () => {
  test('serves Markdown with the site name, the public page and absolute links', async () => {
    const res = await get(makeRoutes().routes);
    expect(res.statusCode).toBe(200);
    expect(res.headers['Content-Type']).toBe('text/markdown; charset=utf-8');
    expect(res.body.startsWith('# My Wiki\n')).toBe(true);
    expect(res.body).toContain('- [Alpha](https://x.test/view/alpha)');
    expect(res.body).toContain('(https://x.test/sitemap.xml)');
    expect(res.body).toContain('(https://x.test/rss.xml)');
  });

  // #2285: the default FileSystemProvider has no pageIndex, only getAllPageInfo().
  test('lists public pages through getAllPageInfo() when the provider has no pageIndex', async () => {
    const info = [
      { title: 'Alpha', uuid: 'u1', filePath: '/p/u1.md', metadata: { title: 'Alpha', slug: 'alpha' } },
      { title: 'Secret', uuid: 'u2', filePath: '/p/u2.md', metadata: { title: 'Secret', slug: 'secret', private: true } }
    ];
    const { routes } = makeRoutes({
      provider: { getAllPageInfo: vi.fn(async () => info) },
      meta: { alpha: {}, secret: { private: true } }
    });
    const res = await get(routes);
    expect(res.body).toContain('- [Alpha](https://x.test/view/alpha)');
    expect(res.body).not.toContain('secret');
  });

  test('404s when ngdpbase.seo.enabled is off', async () => {
    const res = await get(makeRoutes({ seo: false }).routes);
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain('# ');
  });

  test('leaves the RSS line out when ngdpbase.rss.generate is off', async () => {
    const res = await get(makeRoutes({ rss: false }).routes);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('(https://x.test/sitemap.xml)');
    expect(res.body).not.toMatch(/rss/i);
  });

  test('uses the page title, not the slug, and escapes brackets in it', async () => {
    const pages = { a: { slug: 'alpha', title: 'A [draft]\nnote', location: 'pages' } };
    const res = await get(makeRoutes({ pages, meta: { alpha: {} } }).routes);
    expect(res.body).toContain('- [A \\[draft\\] note](https://x.test/view/alpha)');
  });

  test('percent-encodes a slug with parentheses so the link cannot end early', async () => {
    const pages = { a: { slug: 'Foo (bar)', title: 'Foo (bar)', location: 'pages' } };
    const res = await get(makeRoutes({ pages, meta: { 'Foo (bar)': {} } }).routes);
    expect(res.body).toContain('(https://x.test/view/Foo%20%28bar%29)');
  });

  describe('never lists a page an anonymous visitor may not know about', () => {
    test('private and audience-restricted pages stay out', async () => {
      const res = await get(makeRoutes().routes);
      expect(res.body).not.toContain('secret');
      expect(res.body).not.toContain('team-only');
      expect(res.body).not.toContain('Team');
    });

    test('frontmatter audience excludes a page the index thinks is public', async () => {
      const res = await get(makeRoutes({
        pages: { a: { slug: 'alpha', title: 'Alpha', location: 'pages' } },
        meta: { alpha: { audience: ['jim'] } }
      }).routes);
      expect(res.body).not.toContain('Alpha');
      expect(res.body).toContain('No public pages.');
    });

    test('pushed-page categories stay out; others are listed', async () => {
      const pages = {
        a: { slug: 'alpha', title: 'Alpha', location: 'pages' },
        h: { slug: 'help', title: 'Help', location: 'pages' }
      };
      const meta = { alpha: { 'system-category': 'general' }, help: { 'system-category': 'documentation' } };
      const res = await get(makeRoutes({ pages, meta, pushed: ['system', 'documentation', 'addon'] }).routes);
      expect(res.body).toContain('/view/alpha');
      expect(res.body).not.toContain('/view/help');
    });

    test('fails closed: a page whose metadata will not resolve is omitted', async () => {
      const res = await get(makeRoutes({ meta: {} }).routes);
      expect(res.body).not.toContain('/view/');
    });

    test('fails closed: a metadata lookup that throws is omitted', async () => {
      const { routes, pageManager } = makeRoutes();
      pageManager.getPageMetadata.mockRejectedValue(new Error('disk'));
      const res = await get(routes);
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain('/view/');
    });

    test.each([
      ['a page-scoped policy', [{ ...ALLOW_ANON[0], resources: [{ type: 'page', pattern: 'Secret*' }] }]],
      ['no anonymous page-read policy', [{ id: 'e', effect: 'allow', subjects: [{ type: 'role', value: 'editor' }], resources: [{ type: 'page', pattern: '*' }], actions: ['page-read'] }]],
      ['an explicit anonymous deny', [ALLOW_ANON[0], { ...ALLOW_ANON[0], id: 'lockdown', effect: 'deny' }]],
      ['an empty policy list', []]
    ])('lists nothing under %s', async (_name, policies) => {
      const res = await get(makeRoutes({ policies }).routes);
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain('/view/');
    });

    test('lists nothing when base-url is not absolute', async () => {
      const res = await get(makeRoutes({ baseUrl: 'localhost:3000' }).routes);
      expect(res.body).not.toContain('/view/');
    });
  });

  test('answers 500, not a partial file, when the configuration cannot be read', async () => {
    const { routes, configManager } = makeRoutes();
    configManager.getProperty.mockImplementation(() => { throw new Error('config unavailable'); });
    const res = await get(routes);
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('/view/');
  });

  // #2993: the CSRF middleware used to touch req.session on every request, so an
  // anonymous hit set connect.sid. It no longer does; this pins that for /llms.txt (#2997).
  describe('cookies', () => {
    function makeApp() {
      const { routes } = makeRoutes();
      const app = express();
      // Production serves over https, so the cookie is secure; the requests say so through the
      // proxy header. The control route proves this stack does send a cookie once a session starts,
      // so the assertion below cannot pass because a secure cookie could not be sent.
      app.set('trust proxy', 1);
      app.use(session({
        secret: 'test-secret-2992',
        resave: false,
        saveUninitialized: false,
        name: 'connect.sid',
        proxy: true,
        cookie: { secure: true, httpOnly: true, sameSite: 'lax' }
      }));
      app.use(csrfMiddleware);
      app.get('/llms.txt', (req, res) => routes.llmsTxt(req, res));
      app.get('/control-session', (req, res) => {
        req.session.touched = true;
        res.send('ok');
      });
      return app;
    }

    test('sets no Set-Cookie header on an anonymous request', async () => {
      const res = await request(makeApp()).get('/llms.txt').set('X-Forwarded-Proto', 'https');
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/^text\/markdown; charset=utf-8/);
      expect(res.headers['set-cookie']).toBeUndefined();
    });

    test('control: this stack does send a session cookie once a route starts a session', async () => {
      const res = await request(makeApp()).get('/control-session').set('X-Forwarded-Proto', 'https');
      expect(res.headers['set-cookie']?.[0]).toMatch(/^connect\.sid=.*Secure/);
    });
  });
});
