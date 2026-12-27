/**
 * #885 — /sitemap.xml route behaviour.
 *
 * The gate and the two Tier-2 guards are the tests that matter. Everything else
 * about this feature is a missed crawl if it breaks; these three are a leak.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';
import WikiRoutes from '../WikiRoutes';

const ALLOW_ANON = [{
  id: 'anonymous-read-only',
  effect: 'allow',
  subjects: [{ type: 'role', value: 'anonymous' }],
  resources: [{ type: 'page', pattern: '*' }],
  actions: ['page-read']
}];

const INDEX = {
  a: { slug: 'alpha', title: 'Alpha', lastModified: '2026-02-10T00:00:00.000Z', location: 'pages' },
  b: { slug: 'secret', title: 'Secret', location: 'private' },
  c: { slug: 'team-only', title: 'Team', location: 'pages', audienceRoles: ['editor'] }
};

function makeRoutes(opts: {
  seo?: boolean;
  policies?: unknown;
  baseUrl?: string;
  pages?: Record<string, unknown>;
  meta?: Record<string, unknown>;
  /** What the PDP says policy reserves to pushed-pages-edit; undefined means no PDP. */
  pushed?: string[];
  /** What the PDP says anonymous may not read, by category (#2996); undefined means the PDP cannot say. */
  denied?: string[];
} = {}) {
  const configManager = {
    getProperty: vi.fn((key: string, def: unknown) => {
      if (key === 'ngdpbase.seo.enabled') return opts.seo ?? true;
      if (key === 'ngdpbase.access.policies') return opts.policies ?? ALLOW_ANON;
      return def;
    }),
    getBaseURL: vi.fn(() => opts.baseUrl ?? 'https://x.test')
  };
  // getPageMetadata is the second, authoritative pass — the index's
  // audienceRoles is stale on pages not re-saved since #754, so frontmatter
  // decides. `meta` here stands in for that frontmatter.
  const pageManager = {
    getCurrentPageProvider: () => ({ pageIndex: { pages: opts.pages ?? INDEX } }),
    getPageMetadata: vi.fn(async (slug: string) =>
      (opts.meta ?? { alpha: {}, secret: {}, 'team-only': { audience: ['editor'] } })[slug] ?? null)
  };
  const routes = Object.create(WikiRoutes.prototype);
  const pdp = opts.pushed === undefined && opts.denied === undefined ? null : {
    categoriesGranting: vi.fn(() => opts.pushed ?? []),
    ...(opts.denied === undefined ? {} : { categoriesDenying: vi.fn(() => opts.denied) })
  };
  routes.engine = {
    getManager: vi.fn((n: string) =>
      n === 'ConfigurationManager' ? configManager : n === 'PageManager' ? pageManager : n === 'PolicyDecisionPoint' ? pdp : null)
  };
  return routes as WikiRoutes;
}

function makeRes() {
  const res = {
    statusCode: 200,
    body: '',
    headers: {} as Record<string, string>,
    setHeader(k: string, v: string) { this.headers[k] = v; return this; },
    status(c: number) { this.statusCode = c; return this; },
    send(b: string) { this.body = b; return this; }
  };
  return res;
}

const req = (page?: string) => ({ params: page === undefined ? {} : { page } });

beforeEach(() => vi.clearAllMocks());

describe('GET /sitemap.xml', () => {
  test('404s when ngdpbase.seo.enabled is off', async () => {
    // A 404 rather than an empty 200: an intranet install should not confirm
    // the feature exists, let alone that it has pages.
    const res = makeRes();
    await makeRoutes({ seo: false }).sitemap(req(), res);
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain('<urlset');
  });

  test('serves a urlset listing only the public page', async () => {
    const res = makeRes();
    await makeRoutes().sitemap(req(), res);

    expect(res.statusCode).toBe(200);
    expect(res.headers['Content-Type']).toBe('application/xml; charset=utf-8');
    expect(res.body).toContain('<loc>https://x.test/view/alpha</loc>');
    expect(res.body).not.toContain('secret');
    expect(res.body).not.toContain('team-only');
  });

  test('#1640 a disabled anonymous-read policy lists nothing; enabled again, it lists the page', async () => {
    const off = makeRes();
    await makeRoutes({ policies: [{ ...ALLOW_ANON[0], enabled: false }] }).sitemap(req(), off);
    expect(off.body).not.toContain('/view/alpha');
    const on = makeRes();
    await makeRoutes({ policies: [{ ...ALLOW_ANON[0], enabled: true }] }).sitemap(req(), on);
    expect(on.body).toContain('/view/alpha');
  });

  describe('#2255 pushed pages stay out, now that no access stamp keeps them out', () => {
    const PAGES = {
      a: { slug: 'alpha', title: 'Alpha', location: 'pages' },
      d: { slug: 'help', title: 'Help', location: 'pages' },
      s: { slug: 'left-menu', title: 'LeftMenu', location: 'pages' }
    };
    const META = {
      alpha: { 'system-category': 'general' },
      help: { 'system-category': 'documentation', access: { edit: ['admin'] } },
      'left-menu': { 'system-category': 'system' }
    };

    test('a page in a category policy reserves to pushed-pages-edit is not listed', async () => {
      const res = makeRes();
      await makeRoutes({ pages: PAGES, meta: META, pushed: ['system', 'documentation', 'addon'] }).sitemap(req(), res);
      expect(res.body).toContain('<loc>https://x.test/view/alpha</loc>');
      expect(res.body).not.toContain('help');
      expect(res.body).not.toContain('left-menu');
    });

    test('the categories are the PDP\'s: a category it does not name is listed', async () => {
      const res = makeRes();
      await makeRoutes({ pages: PAGES, meta: META, pushed: ['system'] }).sitemap(req(), res);
      expect(res.body).toContain('/view/help');
      expect(res.body).not.toContain('left-menu');
    });
  });

  describe('#2996 a category anonymous may not read is left out, and nothing else is', () => {
    const PAGES = {
      a: { slug: 'alpha', title: 'Alpha', location: 'pages' },
      p: { slug: 'Profile: rae', title: 'Profile: rae', location: 'pages' },
      b: { slug: 'beta', title: 'Beta', location: 'pages' }
    };
    const META = {
      alpha: { 'system-category': 'general' },
      'Profile: rae': { 'system-category': 'user-profile' },
      beta: { 'system-category': 'general' }
    };
    const CATEGORY_DENY = {
      id: 'no-anon-profiles',
      effect: 'deny',
      subjects: [{ type: 'role', value: 'anonymous' }],
      resources: [{ type: 'system-category', pattern: 'user-profile' }],
      actions: ['page-read']
    };

    test('the PDP names user-profile: profile pages are dropped, the other public pages stay', async () => {
      const res = makeRes();
      await makeRoutes({ pages: PAGES, meta: META, pushed: [], denied: ['user-profile'] }).sitemap(req(), res);
      expect(res.body).toContain('<loc>https://x.test/view/alpha</loc>');
      expect(res.body).toContain('<loc>https://x.test/view/beta</loc>');
      expect(res.body).not.toContain('Profile');
    });

    test('a category-only deny in the policy list does not blank the sitemap', async () => {
      const res = makeRes();
      await makeRoutes({ pages: PAGES, meta: META, pushed: [], denied: ['user-profile'], policies: [...ALLOW_ANON, CATEGORY_DENY] }).sitemap(req(), res);
      expect(res.body).toContain('<loc>https://x.test/view/alpha</loc>');
      expect(res.body).toContain('<loc>https://x.test/view/beta</loc>');
      expect(res.body).not.toContain('Profile');
    });

    test('with no way to ask the PDP which categories, a category deny still fails closed to an empty sitemap', async () => {
      const res = makeRes();
      await makeRoutes({ pages: PAGES, meta: META, pushed: [], policies: [...ALLOW_ANON, CATEGORY_DENY] }).sitemap(req(), res);
      expect(res.body).toContain('<urlset');
      expect(res.body).not.toContain('<loc>');
    });

    test('a deny that is not by category alone still empties it', async () => {
      const res = makeRes();
      const wide = { ...CATEGORY_DENY, resources: [{ type: 'page', pattern: '*' }] };
      await makeRoutes({ pages: PAGES, meta: META, pushed: [], denied: ['user-profile'], policies: [...ALLOW_ANON, wide] }).sitemap(req(), res);
      expect(res.body).not.toContain('<loc>');
    });

    test('no denied category: every public page is listed, as today', async () => {
      const res = makeRes();
      await makeRoutes({ pages: PAGES, meta: META, pushed: [], denied: [] }).sitemap(req(), res);
      expect(res.body).toContain('/view/Profile%3A%20rae');
    });
  });

  describe('Tier-2 guards — each returns an empty sitemap rather than guessing', () => {
    test('a page-scoped policy pattern yields no URLs', async () => {
      // An instance-wide answer is unsound once any policy targets specific
      // pages, so the feature declines to answer at all.
      const res = makeRes();
      await makeRoutes({
        policies: [{
          ...ALLOW_ANON[0],
          resources: [{ type: 'page', pattern: 'Secret*' }]
        }]
      }).sitemap(req(), res);

      expect(res.statusCode).toBe(200);
      expect(res.body).toContain('<urlset');
      expect(res.body).not.toContain('<loc>');
    });

    test('no anonymous page-read policy yields no URLs', async () => {
      const res = makeRes();
      await makeRoutes({
        policies: [{
          id: 'editors', effect: 'allow',
          subjects: [{ type: 'role', value: 'editor' }],
          resources: [{ type: 'page', pattern: '*' }],
          actions: ['page-read']
        }]
      }).sitemap(req(), res);
      expect(res.body).not.toContain('<loc>');
    });

    test('an explicit anonymous deny beats an allow', async () => {
      const res = makeRes();
      await makeRoutes({
        policies: [
          ALLOW_ANON[0],
          { ...ALLOW_ANON[0], id: 'lockdown', effect: 'deny' }
        ]
      }).sitemap(req(), res);
      expect(res.body).not.toContain('<loc>');
    });

    test('an anyone deny of page-read beats an anonymous allow', async () => {
      const res = makeRes();
      await makeRoutes({
        policies: [
          ALLOW_ANON[0],
          { id: 'no-read', effect: 'deny', subjects: [{ type: 'anyone' }], resources: [{ type: 'page', pattern: '*' }], actions: ['page-read'] }
        ]
      }).sitemap(req(), res);
      expect(res.body).not.toContain('<loc>');
    });

    test('an anyone allow of page-read counts as an anonymous reader', async () => {
      const res = makeRes();
      await makeRoutes({
        policies: [{ ...ALLOW_ANON[0], id: 'open', subjects: [{ type: 'anyone' }] }]
      }).sitemap(req(), res);
      expect(res.body).toContain('<loc>');
    });

    test('an empty or missing policy list yields no URLs', async () => {
      const res = makeRes();
      await makeRoutes({ policies: [] }).sitemap(req(), res);
      expect(res.body).not.toContain('<loc>');
    });
  });

  test('yields no URLs when base-url is not absolute', async () => {
    const res = makeRes();
    await makeRoutes({ baseUrl: 'localhost:3000' }).sitemap(req(), res);
    expect(res.body).not.toContain('<loc>');
  });

  test('fails closed: a page whose metadata will not resolve is omitted', async () => {
    // "We could not tell" must never become "list it" — the index pre-filter
    // is blind to frontmatter, so a lookup miss is not evidence of public.
    const res = makeRes();
    await makeRoutes({ meta: {} }).sitemap(req(), res);
    expect(res.body).not.toContain('<loc>');
  });

  test('frontmatter audience excludes a page the index thinks is public', async () => {
    // The live leak: 345 journal pages had audience in frontmatter and nothing
    // in the index, because audienceRoles is only written on save.
    const res = makeRes();
    await makeRoutes({
      pages: { a: { slug: 'alpha', location: 'pages' } },
      meta: { alpha: { audience: ['jim'] } }
    }).sitemap(req(), res);
    expect(res.body).not.toContain('<loc>');
  });

  test('404s for a numbered file when everything fits in one', async () => {
    const res = makeRes();
    await makeRoutes().sitemap(req('1'), res);
    expect(res.statusCode).toBe(404);
  });

  test('survives a provider with no page index', async () => {
    const res = makeRes();
    const routes = makeRoutes();
    routes.engine.getManager = vi.fn((n: string) =>
      n === 'ConfigurationManager'
        ? { getProperty: () => true, getBaseURL: () => 'https://x.test' }
        : n === 'PageManager' ? { getCurrentPageProvider: () => null } : null) as never;

    await routes.sitemap(req(), res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<urlset');
  });
});

describe('#2285 sitemap under a provider with no pageIndex (default FileSystemProvider)', () => {
  // FileSystemProvider.getAllPageInfo(): in-memory pageCache entries with full
  // frontmatter and no location field. Private-store pages are never cached.
  const FS_INFO = [
    { title: 'Alpha', uuid: 'u1', filePath: '/p/u1.md', metadata: { title: 'Alpha', slug: 'alpha', lastModified: '2026-02-10T00:00:00.000Z' } },
    { title: 'Beta Page', uuid: 'u2', filePath: '/p/u2.md', metadata: { title: 'Beta Page', lastModified: '2026-03-01T00:00:00.000Z' } },
    { title: 'Secret', uuid: 'u3', filePath: '/p/u3.md', metadata: { title: 'Secret', private: true } },
    { title: 'Team Only', uuid: 'u4', filePath: '/p/u4.md', metadata: { title: 'Team Only', audience: ['editor'] } },
    { title: 'Stale Audience', uuid: 'u5', filePath: '/p/u5.md', metadata: { title: 'Stale Audience' } },
    { title: 'LeftMenu', uuid: 'u6', filePath: '/p/u6.md', metadata: { title: 'LeftMenu', 'system-category': 'system' } }
  ];
  const FS_META: Record<string, unknown> = {
    alpha: {},
    'Beta Page': {},
    Secret: { private: true },
    'Team Only': { audience: ['editor'] },
    'Stale Audience': { audience: ['jim'] },
    LeftMenu: { 'system-category': 'system' }
  };

  function fsRoutes(opts: { policies?: unknown; seo?: boolean; meta?: Record<string, unknown> } = {}) {
    const configManager = {
      getProperty: vi.fn((key: string, def: unknown) => {
        if (key === 'ngdpbase.seo.enabled') return opts.seo ?? true;
        if (key === 'ngdpbase.access.policies') return opts.policies ?? ALLOW_ANON;
        return def;
      }),
      getBaseURL: vi.fn(() => 'https://x.test')
    };
    const meta = opts.meta ?? FS_META;
    const pageManager = {
      getCurrentPageProvider: () => ({ getAllPageInfo: vi.fn(async () => FS_INFO) }),
      getPageMetadata: vi.fn(async (slug: string) => meta[slug] ?? meta[decodeURIComponent(slug)] ?? null)
    };
    const routes = Object.create(WikiRoutes.prototype);
    const pdp = { categoriesGranting: vi.fn(() => ['system', 'documentation', 'addon']) };
    routes.engine = {
      getManager: vi.fn((n: string) =>
        n === 'ConfigurationManager' ? configManager : n === 'PageManager' ? pageManager : n === 'PolicyDecisionPoint' ? pdp : null)
    };
    return routes as WikiRoutes;
  }

  test('signed-out GET /sitemap.xml lists the pages anonymous visitors may read', async () => {
    const res = makeRes();
    await fsRoutes().sitemap(req(), res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<loc>https://x.test/view/alpha</loc>');
    expect(res.body).toContain('<lastmod>2026-02-10');
    expect(res.body).toContain('/view/Beta%20Page</loc>');
  });

  test('omits private, audience-restricted (cache and frontmatter) and pushed pages', async () => {
    const res = makeRes();
    await fsRoutes().sitemap(req(), res);
    expect(res.body).not.toContain('Secret');
    expect(res.body).not.toContain('Team');
    expect(res.body).not.toContain('Stale');
    expect(res.body).not.toContain('LeftMenu');
  });

  test('fails closed: a page whose metadata will not resolve is omitted', async () => {
    const res = makeRes();
    await fsRoutes({ meta: {} }).sitemap(req(), res);
    expect(res.body).not.toContain('<loc>');
  });

  test('Tier-2 guards still apply: no anonymous page-read yields no URLs', async () => {
    const res = makeRes();
    await fsRoutes({ policies: [] }).sitemap(req(), res);
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain('<loc>');
  });

  test('Tier-2 guards still apply: a page-scoped policy yields no URLs', async () => {
    const res = makeRes();
    await fsRoutes({
      policies: [{ ...ALLOW_ANON[0], resources: [{ type: 'page', pattern: 'Secret*' }] }]
    }).sitemap(req(), res);
    expect(res.body).not.toContain('<loc>');
  });

  test('still 404s when ngdpbase.seo.enabled is off', async () => {
    const res = makeRes();
    await fsRoutes({ seo: false }).sitemap(req(), res);
    expect(res.statusCode).toBe(404);
  });
});

describe('#2285 VersioningFileProvider keeps its pageIndex behaviour', () => {
  test('lastmod from the page index is preserved', async () => {
    const res = makeRes();
    await makeRoutes().sitemap(req(), res);
    expect(res.body).toContain('<loc>https://x.test/view/alpha</loc>');
    expect(res.body).toContain('<lastmod>2026-02-10');
  });

  test('the page index wins when a provider has both', async () => {
    const res = makeRes();
    const routes = makeRoutes();
    const getAllPageInfo = vi.fn(async () => [{ title: 'Other', uuid: 'o', filePath: '', metadata: { title: 'Other' } }]);
    routes.engine.getManager = vi.fn((n: string) =>
      n === 'ConfigurationManager'
        ? { getProperty: (k: string, d: unknown) => (k === 'ngdpbase.seo.enabled' ? true : k === 'ngdpbase.access.policies' ? ALLOW_ANON : d), getBaseURL: () => 'https://x.test' }
        : n === 'PageManager'
          ? { getCurrentPageProvider: () => ({ pageIndex: { pages: INDEX }, getAllPageInfo }), getPageMetadata: async () => ({}) }
          : null) as never;
    await routes.sitemap(req(), res);
    expect(res.body).toContain('/view/alpha');
    expect(res.body).not.toContain('Other');
    expect(getAllPageInfo).not.toHaveBeenCalled();
  });
});
