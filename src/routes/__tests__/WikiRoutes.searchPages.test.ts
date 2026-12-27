/**
 * Unit tests for WikiRoutes.searchPages() — GET /search
 *
 * Slice 3 of EPIC #693 (#696) reduced this to a minimal renderer that
 * translates URL params into asset-picker initial state and renders
 * `browse-attachments.ejs`. All server-side result rendering moved to
 * `/api/assets/search` (the picker JS calls it).
 *
 * Covers URL-param translation including the legacy aliases:
 *   tab=attachments|media|pages|users → types=attachment|media|page|user
 *   attachmentQuery / mediaQuery       → q
 *   mimeType                           → mimeCategory
 */

import WikiRoutes from '../WikiRoutes';
import { createMockWikiContext } from './__fixtures__/createMockWikiContext';
import type { Request } from 'express';

function makeEngine() {
  return {
    getManager: vi.fn().mockReturnValue(null),
    getConfig: vi.fn().mockReturnValue({ get: () => undefined }),
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }
  };
}

function makeReq(overrides = {}) {
  return {
    userContext: { roles: [], username: 'anonymous' },
    query: {},
    ...overrides
  } as unknown as Request;
}

function makeRes() {
  const res = {
    status: vi.fn().mockReturnThis(),
    render: vi.fn().mockReturnThis(),
    send:   vi.fn().mockReturnThis()
  };
  return res;
}

function makeRoutes() {
  const engine = makeEngine();
  const routes = new WikiRoutes(engine);
  routes.createWikiContext = vi.fn((req: Request) =>
    createMockWikiContext({ userContext: (req as { userContext?: unknown }).userContext as never }, { engine })
  );
  // getCommonTemplateData hits a lot of managers; stub it.
  routes.getCommonTemplateData = vi.fn().mockResolvedValue({ user: null });
  return routes;
}

describe('WikiRoutes.searchPages — GET /search (post-#693 swap)', () => {
  it('renders browse-attachments with empty init state when no URL params', async () => {
    const routes = makeRoutes();
    const req = makeReq({ query: {} });
    const res = makeRes();

    await routes.searchPages(req, res);

    expect(res.render).toHaveBeenCalledWith('browse-attachments', expect.objectContaining({
      assetPickerInitQuery: '',
      assetPickerInitSource: '',
      assetPickerInitMime: '',
      assetPickerInitFilters: { category: [], keywords: [], systemKeywords: [], searchIn: [] }
    }));
  });

  it('threads q param into assetPickerInitQuery', async () => {
    const routes = makeRoutes();
    const req = makeReq({ query: { q: 'beach' } });
    const res = makeRes();

    await routes.searchPages(req, res);

    expect(res.render).toHaveBeenCalledWith('browse-attachments', expect.objectContaining({
      assetPickerInitQuery: 'beach'
    }));
  });

  it('falls back to attachmentQuery when q is absent (legacy /search?tab=attachments URLs)', async () => {
    const routes = makeRoutes();
    const req = makeReq({ query: { attachmentQuery: 'cat.jpg' } });
    const res = makeRes();

    await routes.searchPages(req, res);

    expect(res.render).toHaveBeenCalledWith('browse-attachments', expect.objectContaining({
      assetPickerInitQuery: 'cat.jpg'
    }));
  });

  it('falls back to mediaQuery when q and attachmentQuery are absent', async () => {
    const routes = makeRoutes();
    const req = makeReq({ query: { mediaQuery: 'sunset' } });
    const res = makeRes();

    await routes.searchPages(req, res);

    expect(res.render).toHaveBeenCalledWith('browse-attachments', expect.objectContaining({
      assetPickerInitQuery: 'sunset'
    }));
  });

  it.each([
    ['attachments', 'attachment'],
    ['media',       'media'],
    ['pages',       'page'],
    ['page',        'page'],
    ['users',       'user'],
    ['user',        'user']
  ])('translates legacy ?tab=%s to assetPickerInitSource=%s', async (legacyTab, expectedSource) => {
    const routes = makeRoutes();
    const req = makeReq({ query: { tab: legacyTab } });
    const res = makeRes();

    await routes.searchPages(req, res);

    expect(res.render).toHaveBeenCalledWith('browse-attachments', expect.objectContaining({
      assetPickerInitSource: expectedSource
    }));
  });

  it('prefers explicit types= over legacy tab=', async () => {
    const routes = makeRoutes();
    const req = makeReq({ query: { types: 'user', tab: 'attachments' } });
    const res = makeRes();

    await routes.searchPages(req, res);

    expect(res.render).toHaveBeenCalledWith('browse-attachments', expect.objectContaining({
      assetPickerInitSource: 'user'
    }));
  });

  it('translates legacy mimeType to mimeCategory', async () => {
    const routes = makeRoutes();
    const req = makeReq({ query: { mimeType: 'image' } });
    const res = makeRes();

    await routes.searchPages(req, res);

    expect(res.render).toHaveBeenCalledWith('browse-attachments', expect.objectContaining({
      assetPickerInitMime: 'image'
    }));
  });

  it('threads category as array (single value)', async () => {
    const routes = makeRoutes();
    const req = makeReq({ query: { category: 'Documentation' } });
    const res = makeRes();

    await routes.searchPages(req, res);

    expect(res.render).toHaveBeenCalledWith('browse-attachments', expect.objectContaining({
      assetPickerInitFilters: expect.objectContaining({ category: ['Documentation'] })
    }));
  });

  it('threads category as array (multiple values)', async () => {
    const routes = makeRoutes();
    const req = makeReq({ query: { category: ['Documentation', 'Tutorial'] } });
    const res = makeRes();

    await routes.searchPages(req, res);

    expect(res.render).toHaveBeenCalledWith('browse-attachments', expect.objectContaining({
      assetPickerInitFilters: expect.objectContaining({ category: ['Documentation', 'Tutorial'] })
    }));
  });

  it('threads keywords / systemKeywords / searchIn', async () => {
    const routes = makeRoutes();
    const req = makeReq({ query: { keywords: ['kw1', 'kw2'], systemKeywords: 'todo', searchIn: 'title' } });
    const res = makeRes();

    await routes.searchPages(req, res);

    expect(res.render).toHaveBeenCalledWith('browse-attachments', expect.objectContaining({
      assetPickerInitFilters: {
        category: [],
        keywords: ['kw1', 'kw2'],
        systemKeywords: ['todo'],
        searchIn: ['title']
      }
    }));
  });

  it('does not perform the search server-side — search runs via /api/assets/search', async () => {
    const routes = makeRoutes();
    const searchManager = {
      advancedSearchWithContext: vi.fn(),
      search: vi.fn(),
      searchWiki: vi.fn(),
      // #691: reading keyword catalogs to server-inject the picker's
      // Pages filters IS allowed — that is not "performing the search".
      getAllUserKeywords: vi.fn().mockResolvedValue([]),
      getAllSystemKeywords: vi.fn().mockResolvedValue([])
    };
    (routes.engine.getManager as ReturnType<typeof vi.fn>).mockImplementation(
      (name: string) => (name === 'SearchManager' ? searchManager : null)
    );
    const req = makeReq({ query: { q: 'beach' } });
    const res = makeRes();

    await routes.searchPages(req, res);

    // The /search page render must not execute a search (that moved to the
    // client-side /api/assets/search). Catalog reads for the picker are fine.
    expect(searchManager.advancedSearchWithContext).not.toHaveBeenCalled();
    expect(searchManager.search).not.toHaveBeenCalled();
    expect(searchManager.searchWiki).not.toHaveBeenCalled();
  });

  it('#691: server-injects assetPickerCategories from SearchManager.getAllCategories', async () => {
    const routes = makeRoutes();
    const searchManager = {
      getAllUserKeywords:   vi.fn().mockResolvedValue(['kw1']),
      getAllSystemKeywords: vi.fn().mockResolvedValue(['sk1']),
      getAllCategories:     vi.fn().mockResolvedValue(['General', 'Documentation'])
    };
    (routes.engine.getManager as ReturnType<typeof vi.fn>).mockImplementation(
      (name: string) => (name === 'SearchManager' ? searchManager : null)
    );
    const res = makeRes();

    await routes.searchPages(makeReq(), res);

    expect(res.render).toHaveBeenCalledWith('browse-attachments', expect.objectContaining({
      assetPickerCategories:     ['General', 'Documentation'],
      assetPickerUserKeywords:   ['kw1'],
      assetPickerSystemKeywords: ['sk1']
    }));
  });

  it('#691: assetPickerCategories defaults to [] when SearchManager is unavailable (graceful)', async () => {
    const routes = makeRoutes(); // makeEngine getManager → null
    const res = makeRes();

    await routes.searchPages(makeReq(), res);

    expect(res.render).toHaveBeenCalledWith('browse-attachments', expect.objectContaining({
      assetPickerCategories: []
    }));
  });

  it('#1059: 403s when the caller lacks search-page', async () => {
    const engine = makeEngine();
    const routes = new WikiRoutes(engine);
    routes.createWikiContext = vi.fn((req: Request) =>
      createMockWikiContext(
        { userContext: (req as { userContext?: unknown }).userContext as never },
        { engine, mockPolicyDecisionPoint: { permits: vi.fn().mockResolvedValue(false) } }
      )
    );
    routes.getCommonTemplateData = vi.fn().mockResolvedValue({ user: null });
    const res = makeRes();

    await routes.searchPages(makeReq(), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.render).toHaveBeenCalledWith('error', expect.objectContaining({ code: 403 }));
  });

  // #2302: /search renders the search bar over the picker.
  describe('the search bar (#2302)', () => {
    const barOf = (res: ReturnType<typeof makeRes>) =>
      (res.render.mock.calls[0][1] as { assetPickerBar: { menus: Array<{ key: string; options: Array<{ value: string; default?: boolean }> }>; q: string; fulltext: boolean; density: string; signedIn: boolean } }).assetPickerBar;

    it('renders the bar with Source (default Files), Author, Editor, Keyword, Category and sort (default Newest)', async () => {
      const routes = makeRoutes();
      const res = makeRes();
      await routes.searchPages(makeReq(), res);
      const bar = barOf(res);
      expect(bar.menus.map(m => m.key)).toEqual(['source', 'author', 'editor', 'keyword', 'category', 'sort']);
      expect(bar.menus[0].options.find(o => o.default)?.value).toBe('files');
      expect(bar.menus[5].options.find(o => o.default)?.value).toBe('newest');
    });

    it('the Keyword menu lists every keyword, from the keyword catalog', async () => {
      const routes = makeRoutes();
      (routes.engine.getManager as ReturnType<typeof vi.fn>).mockImplementation((name: string) => (name === 'SearchManager'
        ? { getAllUserKeywords: vi.fn().mockResolvedValue(['budget', 'minutes']), getAllSystemKeywords: vi.fn().mockResolvedValue([]), getAllCategories: vi.fn().mockResolvedValue([]) }
        : null));
      const res = makeRes();
      await routes.searchPages(makeReq(), res);
      expect(barOf(res).menus[3].options.map(o => o.value)).toEqual(['budget', 'minutes']);
    });

    it('the density comes from the person\'s preference; a visitor starts Comfortable', async () => {
      const routes = makeRoutes();
      const signedIn = makeRes();
      await routes.searchPages(makeReq({ userContext: { username: 'molly', roles: ['reader'], isAuthenticated: true, authenticated: true, preferences: { 'display.searchDensity': 'compact' } } }), signedIn);
      expect(barOf(signedIn)).toMatchObject({ density: 'compact', signedIn: true });
      const visitor = makeRes();
      await routes.searchPages(makeReq(), visitor);
      expect(barOf(visitor)).toMatchObject({ density: 'comfortable', signedIn: false });
      const odd = makeRes();
      await routes.searchPages(makeReq({ userContext: { username: 'molly', roles: ['reader'], isAuthenticated: true, authenticated: true, preferences: { 'display.searchDensity': 'huge' } } }), odd);
      expect(barOf(odd).density).toBe('comfortable');
    });

    it('legacy aliases still seed the bar: attachmentQuery and mediaQuery as the text, searchIn as Full text', async () => {
      const routes = makeRoutes();
      const a = makeRes();
      await routes.searchPages(makeReq({ query: { attachmentQuery: 'cat.jpg', searchIn: 'all' } }), a);
      expect(barOf(a)).toMatchObject({ q: 'cat.jpg', fulltext: true });
      const b = makeRes();
      await routes.searchPages(makeReq({ query: { mediaQuery: 'sunset', searchIn: ['content'] } }), b);
      expect(barOf(b)).toMatchObject({ q: 'sunset', fulltext: true });
      const c = makeRes();
      await routes.searchPages(makeReq({ query: { q: 'author:jim', searchIn: 'title' } }), c);
      expect(barOf(c)).toMatchObject({ q: 'author:jim', fulltext: false });
    });
  });
});
