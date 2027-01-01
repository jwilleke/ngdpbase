/**
 * Unit tests for WikiRoutes.assetSearch() — GET /api/assets/search
 *
 * Covers:
 *   - Auth: 403 for unauthenticated / insufficient role
 *   - 503 when AssetService is not registered
 *   - Query param forwarding (q, types, year, pageSize, offset)
 *   - pageSize cap at 200
 *   - Success response shape (spreads AssetSearchPage fields)
 *   - 500 on unexpected error
 */

import WikiRoutes from '../WikiRoutes';
import FileManager from '../../managers/FileManager';
import { ContactRefusedError } from '../../utils/contactAccess';
import { createMockWikiContext } from './__fixtures__/createMockWikiContext';
import logger from '../../utils/logger';
import type { Request } from 'express';

function makeAssetPage(results = [], total = null, hasMore = false) {
  return {
    results,
    total: total !== null ? total : results.length,
    hasMore
  };
}

function makeAssetService(page = makeAssetPage()) {
  return { search: vi.fn().mockResolvedValue(page) };
}

function makeEngine(assetService) {
  return {
    getManager: vi.fn((name) => {
      if (name === 'AssetService') return assetService;
      return null;
    })
  };
}

function makeReq(overrides = {}) {
  return {
    userContext: { roles: ['editor'] },
    query: {},
    ...overrides
  } as unknown as Request;
}

function makeRes() {
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis()
  };
  return res;
}

// WikiRoutes.createWikiContext is called in assetSearch — stub it
// #1198: the asset surface asks policy for `asset-upload`, not for a role
// name. This stand-in policy grants it to the roles the shipped catalog does
// (admin, editor, contributor) so the tests assert what policy says.
const ASSET_ROLES = new Set(['admin', 'editor', 'contributor']);
function policyFor(userContext: { roles?: string[] } | null | undefined) {
  return {
    // Only the asset surface is under test here; every other permission stays
    // as permissive as the fixture's old default so the page and user branches
    // behave as before.
    permits: (_u: string, action: string) => {
      if (action === 'asset-upload') return (userContext?.roles ?? []).some((r) => ASSET_ROLES.has(r));
      // #1198 / #694 / #2018: search-user is granted to vault-owner, the role
      // every account is given — any signed-in account holds it, anonymous does not.
      if (action === 'search-user') {
        const name = userContext?.username;
        return Boolean(userContext?.authenticated && name && name !== 'anonymous' && name !== 'asserted');
      }
      return true;
    }
  };
}

// #625: stub forwards userContext from the request so the gate sees it
function makeRoutes(assetService) {
  const engine = makeEngine(assetService);
  const routes = new WikiRoutes(engine);
  // #638 — shared mock fixture
  routes.createWikiContext = vi.fn((req: Request) => {
    const userContext = (req as { userContext?: { roles?: string[] } | null }).userContext;
    return createMockWikiContext({ userContext: userContext as never }, { engine, mockPolicyDecisionPoint: policyFor(userContext) });
  });
  return routes;
}

describe('WikiRoutes.assetSearch — GET /api/assets/search', () => {
  describe('authentication / authorisation', () => {
    // #742: the editor gate now applies to explicit asset types only — the
    // no-types "all sources" path is anon-safe (pages). These two tests pin
    // the asset-surface gate via an explicit type.
    it('returns 403 when userContext is missing', async () => {
      const routes = makeRoutes(makeAssetService());
      const req = makeReq({ userContext: null, query: { types: 'attachment' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
    });

    it('returns 403 when user has no relevant role', async () => {
      const routes = makeRoutes(makeAssetService());
      const req = makeReq({ userContext: { roles: ['viewer'] }, query: { types: 'attachment' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
    });

    it.each(['admin', 'editor', 'contributor'])(
      'allows role: %s',
      async (role) => {
        const service = makeAssetService();
        const routes = makeRoutes(service);
        const req = makeReq({ userContext: { roles: [role] }, query: {} });
        const res = makeRes();

        await routes.assetSearch(req, res);

        expect(res.status).not.toHaveBeenCalledWith(403);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
      }
    );
  });

  describe('service unavailable', () => {
    it('returns 503 when AssetService is not registered', async () => {
      const engine = { getManager: vi.fn().mockReturnValue(null) };
      const routes = new WikiRoutes(engine);
      // #638 — shared mock fixture
      routes.createWikiContext = vi.fn((req: Request) => {
        const userContext = (req as { userContext?: { roles?: string[] } | null }).userContext;
        return createMockWikiContext({ userContext: userContext as never }, { engine, mockPolicyDecisionPoint: policyFor(userContext) });
      });
      // #742: 503-on-missing-AssetService is an asset-surface invariant; the
      // no-types path no longer needs AssetService (pages/users still work).
      const req = makeReq({ query: { types: 'attachment' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(res.status).toHaveBeenCalledWith(503);
    });
  });

  describe('query param forwarding', () => {
    it('passes q, types array, year, pageSize, and offset to AssetService.search()', async () => {
      const service = makeAssetService();
      const routes = makeRoutes(service);
      const req = makeReq({
        query: { q: 'beach', types: 'attachment,media', year: '2023', pageSize: '20', offset: '40' }
      });
      const res = makeRes();

      await routes.assetSearch(req, res);

      // Legacy `attachment` / `media` resolve to provider ids at the route
      // boundary, so bookmarks and the old `tab=` param keep working while the
      // service sees real ids.
      // #1460: the requester rides along, mandatory and positional.
      expect(service.search).toHaveBeenCalledWith(expect.objectContaining({
        query: 'beach',
        types: ['local', 'media-library'],
        year: 2023,
        pageSize: 20,
        offset: 40
      }), expect.objectContaining({ roles: expect.any(Array) }));
    });

    it('omits types when not provided (pass undefined)', async () => {
      const service = makeAssetService();
      const routes = makeRoutes(service);
      const req = makeReq({ query: { q: 'test' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      const call = service.search.mock.calls[0][0];
      expect(call.types).toBeUndefined();
    });

    it('ignores unknown type values in types param', async () => {
      const service = makeAssetService();
      const routes = makeRoutes(service);
      const req = makeReq({ query: { types: 'media,garbage,attachment' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      const call = service.search.mock.calls[0][0];
      // Aliases resolve in submitted order, garbage is dropped. This engine
      // mock has no AssetManager, so validation falls back to the two built-in
      // provider ids — the filter must keep working when the registry is
      // unreachable.
      expect(call.types).toEqual(['media-library', 'local']);
    });

    it('caps pageSize at 200', async () => {
      const service = makeAssetService();
      const routes = makeRoutes(service);
      const req = makeReq({ query: { pageSize: '9999' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      const call = service.search.mock.calls[0][0];
      expect(call.pageSize).toBe(200);
    });

    it('defaults pageSize to 48 when not provided', async () => {
      const service = makeAssetService();
      const routes = makeRoutes(service);
      // #742: forwarded-pageSize is an asset-branch invariant; the all-sources
      // path oversamples AssetService and slices the merged response instead.
      const req = makeReq({ query: { types: 'attachment' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      const call = service.search.mock.calls[0][0];
      expect(call.pageSize).toBe(48);
    });

    it('defaults offset to 0 when not provided', async () => {
      const service = makeAssetService();
      const routes = makeRoutes(service);
      const req = makeReq({ query: {} });
      const res = makeRes();

      await routes.assetSearch(req, res);

      const call = service.search.mock.calls[0][0];
      expect(call.offset).toBe(0);
    });
  });

  describe('success response', () => {
    it('spreads AssetSearchPage fields into { success: true, results, total, hasMore }', async () => {
      const fakeResults = [
        { assetType: 'attachment', id: 'a1', filename: 'photo.jpg', insertSnippet: "[{Image src='photo.jpg'}]" }
      ];
      const service = makeAssetService(makeAssetPage(fakeResults, 42, true));
      const routes = makeRoutes(service);
      // #742: the raw AssetPage spread is the explicit-asset-type contract;
      // the all-sources path re-computes total/hasMore over the merged set.
      const req = makeReq({ query: { types: 'attachment' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(res.json).toHaveBeenCalledWith({
        success: true,
        results: fakeResults,
        total: 42,
        hasMore: true
      });
    });
  });

  describe('error handling', () => {
    it('returns 500 when AssetService.search() throws', async () => {
      const service = { search: vi.fn().mockRejectedValue(new Error('unexpected')) };
      const routes = makeRoutes(service);
      const req = makeReq({ query: {} });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
    });
  });

  // ---------------------------------------------------------------------------
  // #693 slice 2 — Pages backend parity (#695)
  // ---------------------------------------------------------------------------
  describe('types=page branch', () => {
    function makePageManager(allPages: string[] = ['Page A', 'Page B', 'Page C']) {
      return { getAllPages: vi.fn().mockResolvedValue(allPages) };
    }

    // #716/#731: real provider shape — `snippet` (excerpt) + nested
    // metadata.{systemCategory,userKeywords(comma string),lastModified}.
    function makeSearchManager(hits: Array<{ name: string; title?: string; snippet?: string; metadata?: { systemCategory?: string; userKeywords?: string; lastModified?: string } }> = []) {
      return { advancedSearchWithContext: vi.fn().mockResolvedValue(hits) };
    }

    function makeRoutesWithPages(assetService, pageManager, searchManager?) {
      const engine = {
        getManager: vi.fn((name: string) => {
          if (name === 'AssetService') return assetService;
          if (name === 'PageManager') return pageManager;
          if (name === 'SearchManager') return searchManager;
          return null;
        })
      };
      const routes = new WikiRoutes(engine);
      routes.createWikiContext = vi.fn((req: Request) => {
        const userContext = (req as { userContext?: { roles?: string[] } | null }).userContext;
        return createMockWikiContext({ userContext: userContext as never }, { engine, mockPolicyDecisionPoint: policyFor(userContext) });
      });
      return routes;
    }

    it('returns 503 when PageManager is unavailable', async () => {
      const routes = makeRoutesWithPages(makeAssetService(), null);
      const req = makeReq({ query: { types: 'page' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(res.status).toHaveBeenCalledWith(503);
    });

    it('#731 Slice 3: no query/filters still returns pages via the ACL-safe index path (getAllPages NOT used)', async () => {
      const pageManager = makePageManager(['unused']);
      const search = makeSearchManager([{ name: 'Welcome' }, { name: 'About' }, { name: 'Contact' }]);
      const routes = makeRoutesWithPages(makeAssetService(), pageManager, search);
      const req = makeReq({ query: { types: 'page' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(search.advancedSearchWithContext).toHaveBeenCalled();
      expect(pageManager.getAllPages).not.toHaveBeenCalled();
      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.total).toBe(3);
      expect(payload.results[0]).toEqual(expect.objectContaining({
        id: 'Welcome',
        providerId: 'page',
        url: '/view/Welcome'
      }));
    });

    it('#3308: a hit for a file links to /view/files/{uuid}, a page hit keeps its page link', async () => {
      const ID = '5d3a7c1e-2b4f-4c6a-8e9d-0a1b2c3d4e5f';
      const search = { advancedSearchWithContext: vi.fn().mockResolvedValue([
        { name: `files/${ID}`, title: 'Harbour.png', kind: 'file' },
        { name: 'vaults/molly/photos/Diary.png', title: 'Diary.png', kind: 'file', uuid: ID },
        { name: 'Some Page', title: 'Some Page' }
      ]) };
      const routes = makeRoutesWithPages(makeAssetService(), makePageManager(), search);
      const res = makeRes();

      await routes.assetSearch(makeReq({ query: { types: 'page' } }), res);

      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.results.map((r: { url: string }) => r.url)).toEqual([
        `/view/files/${ID}`,
        `/view/files/${ID}`,
        '/view/Some%20Page'
      ]);
    });

    it('uses /view/ (not /wiki/) for the page URL', async () => {
      const search = makeSearchManager([{ name: 'Some Page' }]);
      const routes = makeRoutesWithPages(makeAssetService(), makePageManager(), search);
      const req = makeReq({ query: { types: 'page' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.results[0].url).toBe('/view/Some%20Page');
      expect(payload.results[0].url).not.toContain('/wiki/');
    });

    it('routes through SearchManager.advancedSearchWithContext when query is set', async () => {
      const search = makeSearchManager([{ name: 'Beach Day', title: 'Beach Day' }]);
      const routes = makeRoutesWithPages(makeAssetService(), makePageManager(), search);
      const req = makeReq({ query: { types: 'page', q: 'beach' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(search.advancedSearchWithContext).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ query: 'beach', categories: [], userKeywords: [], systemKeywords: [], searchIn: ['title'] })
      );
    });

    it('threads category param (single value) to advancedSearchWithContext', async () => {
      const search = makeSearchManager();
      const routes = makeRoutesWithPages(makeAssetService(), makePageManager(), search);
      const req = makeReq({ query: { types: 'page', category: 'Documentation' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(search.advancedSearchWithContext).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ categories: ['Documentation'] })
      );
    });

    it('threads category param (multiple values) to advancedSearchWithContext', async () => {
      const search = makeSearchManager();
      const routes = makeRoutesWithPages(makeAssetService(), makePageManager(), search);
      const req = makeReq({ query: { types: 'page', category: ['Documentation', 'Tutorial'] } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(search.advancedSearchWithContext).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ categories: ['Documentation', 'Tutorial'] })
      );
    });

    it('threads keywords as userKeywords to advancedSearchWithContext', async () => {
      const search = makeSearchManager();
      const routes = makeRoutesWithPages(makeAssetService(), makePageManager(), search);
      const req = makeReq({ query: { types: 'page', keywords: ['foo', 'bar'] } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(search.advancedSearchWithContext).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ userKeywords: ['foo', 'bar'] })
      );
    });

    it('threads systemKeywords to advancedSearchWithContext', async () => {
      const search = makeSearchManager();
      const routes = makeRoutesWithPages(makeAssetService(), makePageManager(), search);
      const req = makeReq({ query: { types: 'page', systemKeywords: 'todo' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(search.advancedSearchWithContext).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ systemKeywords: ['todo'] })
      );
    });

    it('defaults searchIn to ["title"] for page search when not provided (#739)', async () => {
      const search = makeSearchManager();
      const routes = makeRoutesWithPages(makeAssetService(), makePageManager(), search);
      const req = makeReq({ query: { types: 'page', q: 'x' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(search.advancedSearchWithContext).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ searchIn: ['title'] })
      );
    });

    it('honours explicit searchIn=all (full-text opt-in) for page search (#739)', async () => {
      const search = makeSearchManager();
      const routes = makeRoutesWithPages(makeAssetService(), makePageManager(), search);
      const req = makeReq({ query: { types: 'page', q: 'x', searchIn: 'all' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(search.advancedSearchWithContext).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ searchIn: ['all'] })
      );
    });

    // #745: Pages last-modified date filter. since/until/date → the
    // SearchCriteria.dateRange that MiniSearchProvider/ES already honour.
    it('threads since= as dateRange.from to advancedSearchWithContext (#745)', async () => {
      const search = makeSearchManager();
      const routes = makeRoutesWithPages(makeAssetService(), makePageManager(), search);
      const req = makeReq({ query: { types: 'page', since: '2026-01-15' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(search.advancedSearchWithContext).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ dateRange: { from: '2026-01-15' } })
      );
    });

    it('threads until= as dateRange.to to advancedSearchWithContext (#745)', async () => {
      const search = makeSearchManager();
      const routes = makeRoutesWithPages(makeAssetService(), makePageManager(), search);
      const req = makeReq({ query: { types: 'page', until: '2026-03-31' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(search.advancedSearchWithContext).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ dateRange: { to: '2026-03-31' } })
      );
    });

    it('threads since + until as a closed dateRange (#745)', async () => {
      const search = makeSearchManager();
      const routes = makeRoutesWithPages(makeAssetService(), makePageManager(), search);
      const req = makeReq({ query: { types: 'page', since: '2026-01-01', until: '2026-01-31' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(search.advancedSearchWithContext).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ dateRange: { from: '2026-01-01', to: '2026-01-31' } })
      );
    });

    it('date= seeds both bounds (whole-day) (#745)', async () => {
      const search = makeSearchManager();
      const routes = makeRoutesWithPages(makeAssetService(), makePageManager(), search);
      const req = makeReq({ query: { types: 'page', date: '2026-05-07' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(search.advancedSearchWithContext).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ dateRange: { from: '2026-05-07', to: '2026-05-07' } })
      );
    });

    it('rejects a non-YYYY-MM-DD date with 400 and does NOT search (#745)', async () => {
      const search = makeSearchManager();
      const routes = makeRoutesWithPages(makeAssetService(), makePageManager(), search);
      const req = makeReq({ query: { types: 'page', since: '15-01-2026' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
      expect(search.advancedSearchWithContext).not.toHaveBeenCalled();
    });

    it('omits dateRange entirely when no date param is given (#745 no-op guard)', async () => {
      const search = makeSearchManager();
      const routes = makeRoutesWithPages(makeAssetService(), makePageManager(), search);
      const req = makeReq({ query: { types: 'page', q: 'beach' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(search.advancedSearchWithContext).toHaveBeenCalledWith(
        expect.anything(),
        expect.not.objectContaining({ dateRange: expect.anything() })
      );
    });

    it('threads explicit searchIn value', async () => {
      const search = makeSearchManager();
      const routes = makeRoutesWithPages(makeAssetService(), makePageManager(), search);
      const req = makeReq({ query: { types: 'page', q: 'x', searchIn: 'title' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(search.advancedSearchWithContext).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ searchIn: ['title'] })
      );
    });

    it('returns 503 when SearchManager is unavailable and filters require it', async () => {
      const routes = makeRoutesWithPages(makeAssetService(), makePageManager(), null);
      const req = makeReq({ query: { types: 'page', q: 'beach' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(res.status).toHaveBeenCalledWith(503);
    });

    it('maps the provider shape (snippet + metadata.{userKeywords,systemCategory}) into the AssetRecord (#716/#731)', async () => {
      const search = makeSearchManager([
        {
          name: 'Beach',
          title: 'A Day at the Beach',
          snippet: 'sand and waves',
          metadata: { systemCategory: 'general', userKeywords: 'ocean,summer', lastModified: '2026-01-01' }
        }
      ]);
      const routes = makeRoutesWithPages(makeAssetService(), makePageManager(), search);
      const req = makeReq({ query: { types: 'page', q: 'beach' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.results[0]).toEqual(expect.objectContaining({
        id: 'Beach',
        name: 'A Day at the Beach',
        description: 'sand and waves',                 // from provider `snippet`
        keywords: ['ocean', 'summer'],                 // split from metadata.userKeywords comma string
        url: '/view/Beach',
        metadata: expect.objectContaining({ systemCategory: 'general', lastModified: '2026-01-01' })
      }));
    });

    it('respects offset and pageSize on the search-result slice', async () => {
      const hits = Array.from({ length: 60 }, (_, i) => ({ name: `Page${i}` }));
      const search = makeSearchManager(hits);
      const routes = makeRoutesWithPages(makeAssetService(), makePageManager(), search);
      const req = makeReq({ query: { types: 'page', q: 'x', offset: '10', pageSize: '5' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.total).toBe(60);
      expect(payload.results).toHaveLength(5);
      expect(payload.results[0].id).toBe('Page10');
      expect(payload.results[4].id).toBe('Page14');
      expect(payload.hasMore).toBe(true);
    });

    it('does NOT route through AssetService.search when types=page', async () => {
      const service = makeAssetService();
      const routes = makeRoutesWithPages(service, makePageManager());
      const req = makeReq({ query: { types: 'page' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(service.search).not.toHaveBeenCalled();
    });

    // #696 slice 3: anonymous viewers can search pages (per-page ACL handled
    // by SearchManager via wikiContext). Restores the open /search behaviour
    // after that URL started rendering the asset-picker UI.
    it('allows anonymous viewer for types=page (no editor role required)', async () => {
      const search = makeSearchManager([{ name: 'Welcome' }]);
      const routes = makeRoutesWithPages(makeAssetService(), makePageManager(), search);
      const req = makeReq({ userContext: null, query: { types: 'page' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(res.status).not.toHaveBeenCalledWith(403);
      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.success).toBe(true);
      expect(payload.results[0].id).toBe('Welcome');
    });

    it('still requires editor role for types=attachment (anon → 403)', async () => {
      const routes = makeRoutesWithPages(makeAssetService(), makePageManager());
      const req = makeReq({ userContext: null, query: { types: 'attachment' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
    });

    // -----------------------------------------------------------------------
    // #699 — capped flag when SearchManager saturates maxResults
    // -----------------------------------------------------------------------
    it('sets capped:true when hits.length >= fetchLimit (#699)', async () => {
      // fetchLimit defaults to max(200, offset+pageSize). With offset=0,
      // pageSize=48 the limit is 200. Saturating it should flag capped.
      const search = makeSearchManager(Array.from({ length: 200 }, (_, i) => ({ name: `Page${i}` })));
      const routes = makeRoutesWithPages(makeAssetService(), makePageManager(), search);
      const req = makeReq({ query: { types: 'page', q: 'foo' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.capped).toBe(true);
    });

    it('sets capped:false when hits.length < fetchLimit (#699)', async () => {
      const search = makeSearchManager([{ name: 'Beach Day' }]);
      const routes = makeRoutesWithPages(makeAssetService(), makePageManager(), search);
      const req = makeReq({ query: { types: 'page', q: 'beach' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.capped).toBe(false);
    });

    // -----------------------------------------------------------------------
    // #700 — sort=caption / sort=date wired through the pages branch
    // -----------------------------------------------------------------------
    it('sort=caption&order=asc orders page names A→Z (#700)', async () => {
      const search = makeSearchManager([{ name: 'Charlie' }, { name: 'Alpha' }, { name: 'Bravo' }]);
      const routes = makeRoutesWithPages(makeAssetService(), makePageManager(), search);
      const req = makeReq({ query: { types: 'page', sort: 'caption', order: 'asc' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.results.map((r: { id: string }) => r.id)).toEqual(['Alpha', 'Bravo', 'Charlie']);
    });

    it('sort=caption&order=desc orders page names Z→A (#700)', async () => {
      const search = makeSearchManager([{ name: 'Alpha' }, { name: 'Charlie' }, { name: 'Bravo' }]);
      const routes = makeRoutesWithPages(makeAssetService(), makePageManager(), search);
      const req = makeReq({ query: { types: 'page', sort: 'caption', order: 'desc' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.results.map((r: { id: string }) => r.id)).toEqual(['Charlie', 'Bravo', 'Alpha']);
    });

    it('sort=date routes through SearchManager (cheap path skipped) (#700)', async () => {
      // sort=date needs metadata.lastModified, so even with no query/filters
      // the handler must go through SearchManager to get it.
      const search = makeSearchManager([
        { name: 'Old',    metadata: { lastModified: '2024-01-01' } },
        { name: 'Newest', metadata: { lastModified: '2026-05-01' } },
        { name: 'Middle', metadata: { lastModified: '2025-06-01' } }
      ]);
      const pageManager = makePageManager();
      const routes = makeRoutesWithPages(makeAssetService(), pageManager, search);
      const req = makeReq({ query: { types: 'page', sort: 'date', order: 'desc' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(search.advancedSearchWithContext).toHaveBeenCalled();
      expect(pageManager.getAllPages).not.toHaveBeenCalled();
      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.results.map((r: { id: string }) => r.id)).toEqual(['Newest', 'Middle', 'Old']);
    });

    it('#731 Slice 3: no sort param preserves the index path iteration order (getAllPages NOT used) (#700)', async () => {
      // No sort → the route does not reorder; results keep the order the
      // SearchManager/index returned them in. getAllPages is never consulted.
      const pageManager = makePageManager(['unused']);
      const search = makeSearchManager([{ name: 'Zebra' }, { name: 'Alpha' }, { name: 'Mango' }]);
      const routes = makeRoutesWithPages(makeAssetService(), pageManager, search);
      const req = makeReq({ query: { types: 'page' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(pageManager.getAllPages).not.toHaveBeenCalled();
      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.results.map((r: { id: string }) => r.id)).toEqual(['Zebra', 'Alpha', 'Mango']);
    });
  });

  // ---------------------------------------------------------------------------
  // #693 slice 1 — Users source type (#694)
  // ---------------------------------------------------------------------------
  describe('types=user branch', () => {
    function makeUserManager(users: Array<{
      username: string;
      displayName?: string;
      email?: string;
      profilePage?: string;
      avatar?: string;
    }> = []) {
      return { searchUsers: vi.fn().mockResolvedValue(users) };
    }

    function makeRoutesWithUsers(assetService, userManager, mockPolicyDecisionPoint?) {
      const engine = {
        getManager: vi.fn((name: string) => {
          if (name === 'AssetService') return assetService;
          if (name === 'UserManager') return userManager;
          return null;
        })
      };
      const routes = new WikiRoutes(engine);
      routes.createWikiContext = vi.fn((req: Request) =>
        createMockWikiContext(
          { userContext: (req as { userContext?: unknown }).userContext as never },
          { engine, mockPolicyDecisionPoint }
        )
      );
      return routes;
    }

    // Operator decision on #694: any authenticated user can search users via
    // the picker surface. Since #1198 that is a GRANT — `search-user`, held by
    // every account through vault-owner (#2018) — asked of policy, not read off the session flag.
    // The fixture below is the default for tests that expect results back.
    const authedUser = { authenticated: true, username: 'molly', roles: ['reader'] };
    function makeAuthedReq(overrides = {}) {
      return makeReq({ userContext: authedUser, ...overrides });
    }

    it('returns 503 when UserManager is unavailable', async () => {
      const routes = makeRoutesWithUsers(makeAssetService(), null);
      const req = makeReq({ query: { types: 'user', q: 'alice' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
    });

    it('returns empty results for anonymous viewer (no userContext)', async () => {
      const userManager = makeUserManager([{ username: 'alice' }]);
      const routes = makeRoutesWithUsers(makeAssetService(), userManager);
      const req = makeReq({ userContext: null, query: { types: 'user', q: 'alice' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(res.json).toHaveBeenCalledWith({ success: true, results: [], total: 0, hasMore: false, capped: false });
      expect(userManager.searchUsers).not.toHaveBeenCalled();
    });

    it('returns empty results for anonymous viewer (username="anonymous")', async () => {
      const userManager = makeUserManager([{ username: 'alice' }]);
      const routes = makeRoutesWithUsers(makeAssetService(), userManager);
      const req = makeReq({
        userContext: { authenticated: false, username: 'anonymous', roles: [] },
        query: { types: 'user', q: 'alice' }
      });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(res.json).toHaveBeenCalledWith({ success: true, results: [], total: 0, hasMore: false, capped: false });
      expect(userManager.searchUsers).not.toHaveBeenCalled();
    });

    it('returns results for a signed-in reader (the molly case — search-user held by every account)', async () => {
      // Operator's smoke-test scenario: molly is a regular reader-role user.
      // Since #1198 she holds `search-user` as every account does (vault-owner, #2018)
      // rather than being let through on the session flag; same result.
      const userManager = makeUserManager([{ username: 'jim', displayName: 'Jim' }]);
      const routes = makeRoutesWithUsers(makeAssetService(), userManager);
      const req = makeAuthedReq({ query: { types: 'user', q: 'jim' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(userManager.searchUsers).toHaveBeenCalledWith('jim', expect.objectContaining({ activeOnly: true }), expect.objectContaining({ username: expect.any(String) }));
      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.success).toBe(true);
      expect(payload.total).toBe(1);
      expect(payload.results[0].id).toBe('jim');
    });

    it('a vault-owner-only user gets people, searched under their own context (#2018)', async () => {
      // As shipped every user holds search-user through vault-owner; the
      // decision itself is searchUsers' (IdentityManager.contacts.test, shipped policies).
      const owner = { authenticated: true, username: 'olive', roles: ['vault-owner'] };
      const userManager = makeUserManager([{ username: 'jim', displayName: 'Jim' }]);
      const routes = makeRoutesWithUsers(makeAssetService(), userManager);
      const res = makeRes();

      await routes.assetSearch(makeReq({ userContext: owner, query: { types: 'user', q: 'jim' } }), res);

      expect(userManager.searchUsers).toHaveBeenCalledWith('jim', expect.objectContaining({ activeOnly: true }), expect.objectContaining({ username: 'olive', roles: ['vault-owner'] }));
      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.results.map((r: { id: string }) => r.id)).toEqual(['jim']);
    });

    it('a context the door refuses search-user gets the empty answer, not an error (#2018)', async () => {
      const userManager = { searchUsers: vi.fn().mockRejectedValue(new ContactRefusedError('search-user', { permit: false, applicable: true, reason: 'no_policy' })) };
      const routes = makeRoutesWithUsers(makeAssetService(), userManager);
      const res = makeRes();

      await routes.assetSearch(makeAuthedReq({ query: { types: 'user', q: 'jim' } }), res);

      expect(res.status).not.toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({ success: true, results: [], total: 0, hasMore: false, capped: false });
    });

    it('converts a User record into the expected AssetRecord shape', async () => {
      const userManager = makeUserManager([
        { username: 'alice', displayName: 'Alice Wonderland', email: 'a@example.com', profilePage: 'Alice Wonderland', avatar: '/uploads/alice.png' }
      ]);
      const routes = makeRoutesWithUsers(makeAssetService(), userManager);
      const req = makeAuthedReq({ query: { types: 'user', q: 'alice' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        success: true,
        total: 1,
        results: [expect.objectContaining({
          id: 'alice',
          providerId: 'user',
          filename: 'alice',
          name: 'Alice Wonderland',
          encodingFormat: 'application/user',
          url: '/view/Alice%20Wonderland',
          thumbnailUrl: '/uploads/alice.png',
          insertSnippet: '[Alice Wonderland]',
          metadata: { username: 'alice' }
        })]
      }));
    });

    it('falls back through profilePage → displayName → username for the page-link URL', async () => {
      const userManager = makeUserManager([
        { username: 'bob' }     // no profilePage, no displayName
      ]);
      const routes = makeRoutesWithUsers(makeAssetService(), userManager);
      const req = makeAuthedReq({ query: { types: 'user' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.results[0].url).toBe('/view/bob');
      expect(payload.results[0].insertSnippet).toBe('[bob]');
      expect(payload.results[0].name).toBe('bob');
    });

    it('forwards activeOnly=true to UserManager.searchUsers (skips deactivated users)', async () => {
      const userManager = makeUserManager([]);
      const routes = makeRoutesWithUsers(makeAssetService(), userManager);
      const req = makeAuthedReq({ query: { types: 'user', q: 'foo' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(userManager.searchUsers).toHaveBeenCalledWith('foo', expect.objectContaining({ activeOnly: true }), expect.objectContaining({ username: expect.any(String) }));
    });

    it('respects offset and pageSize when slicing oversampled fetch', async () => {
      const allUsers = Array.from({ length: 60 }, (_, i) => ({ username: `u${i}`, displayName: `User ${i}` }));
      const userManager = makeUserManager(allUsers);
      const routes = makeRoutesWithUsers(makeAssetService(), userManager);
      const req = makeAuthedReq({ query: { types: 'user', offset: '10', pageSize: '5' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.total).toBe(60);
      expect(payload.results).toHaveLength(5);
      expect(payload.results[0].id).toBe('u10');
      expect(payload.results[4].id).toBe('u14');
      expect(payload.hasMore).toBe(true);
    });

    it('does NOT route through AssetService.search when types=user', async () => {
      const service = makeAssetService();
      const userManager = makeUserManager([]);
      const routes = makeRoutesWithUsers(service, userManager);
      const req = makeAuthedReq({ query: { types: 'user' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(service.search).not.toHaveBeenCalled();
    });

    // -----------------------------------------------------------------------
    // #699 — capped flag when UserManager.searchUsers saturates its limit
    // -----------------------------------------------------------------------
    it('sets capped:true when fetched.length >= fetchLimit (#699)', async () => {
      // fetchLimit defaults to max(200, offset+pageSize). With offset=0,
      // pageSize=48 the limit is 200. Saturating it should flag capped.
      const allUsers = Array.from({ length: 200 }, (_, i) => ({ username: `u${i}` }));
      const userManager = makeUserManager(allUsers);
      const routes = makeRoutesWithUsers(makeAssetService(), userManager);
      const req = makeAuthedReq({ query: { types: 'user' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.capped).toBe(true);
    });

    it('sets capped:false when fetched.length < fetchLimit (#699)', async () => {
      const userManager = makeUserManager(Array.from({ length: 5 }, (_, i) => ({ username: `u${i}` })));
      const routes = makeRoutesWithUsers(makeAssetService(), userManager);
      const req = makeAuthedReq({ query: { types: 'user' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.capped).toBe(false);
    });

    // -----------------------------------------------------------------------
    // #700 — sort=caption / sort=date wired through the user branch
    // -----------------------------------------------------------------------
    it('sort=caption&order=asc orders by displayName A→Z (#700)', async () => {
      const userManager = makeUserManager([
        { username: 'c', displayName: 'Charlie' },
        { username: 'a', displayName: 'Alice' },
        { username: 'b', displayName: 'Bob' }
      ]);
      const routes = makeRoutesWithUsers(makeAssetService(), userManager);
      const req = makeAuthedReq({ query: { types: 'user', sort: 'caption', order: 'asc' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.results.map((r: { id: string }) => r.id)).toEqual(['a', 'b', 'c']);
    });

    it('sort=caption&order=desc orders by displayName Z→A (#700)', async () => {
      const userManager = makeUserManager([
        { username: 'a', displayName: 'Alice' },
        { username: 'c', displayName: 'Charlie' },
        { username: 'b', displayName: 'Bob' }
      ]);
      const routes = makeRoutesWithUsers(makeAssetService(), userManager);
      const req = makeAuthedReq({ query: { types: 'user', sort: 'caption', order: 'desc' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.results.map((r: { id: string }) => r.id)).toEqual(['c', 'b', 'a']);
    });

    it('sort=date&order=desc orders by createdAt newest-first (#700)', async () => {
      const userManager = makeUserManager([
        { username: 'old',    displayName: 'Old',    createdAt: '2024-01-01' },
        { username: 'newest', displayName: 'Newest', createdAt: '2026-05-01' },
        { username: 'middle', displayName: 'Middle', createdAt: '2025-06-01' }
      ] as never);
      const routes = makeRoutesWithUsers(makeAssetService(), userManager);
      const req = makeAuthedReq({ query: { types: 'user', sort: 'date', order: 'desc' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.results.map((r: { id: string }) => r.id)).toEqual(['newest', 'middle', 'old']);
    });

    it('no sort param preserves UserManager iteration order (#700)', async () => {
      // Back-compat: callers that don't pass sort should keep getting results
      // in whatever order searchUsers returned them.
      const userManager = makeUserManager([
        { username: 'z' },
        { username: 'a' },
        { username: 'm' }
      ]);
      const routes = makeRoutesWithUsers(makeAssetService(), userManager);
      const req = makeAuthedReq({ query: { types: 'user' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.results.map((r: { id: string }) => r.id)).toEqual(['z', 'a', 'm']);
    });
  });

  // ---------------------------------------------------------------------------
  // #742 — "All sources" (types absent or `all`) aggregates pages + users +
  // (editor-only) attachments/media instead of 403'ing non-editors and
  // returning attachments/media only.
  // ---------------------------------------------------------------------------
  describe('all-sources branch (#742)', () => {
    function makeSearchManager(hits: Array<{ name: string; title?: string; snippet?: string; metadata?: { systemCategory?: string; userKeywords?: string; lastModified?: string } }> = []) {
      return { advancedSearchWithContext: vi.fn().mockResolvedValue(hits) };
    }
    function makeUserManager(users: Array<{ username: string; displayName?: string; profilePage?: string; avatar?: string; createdAt?: string }> = []) {
      return { searchUsers: vi.fn().mockResolvedValue(users) };
    }
    function makeRoutesAll(opts: { assetService?: unknown; searchManager?: unknown; userManager?: unknown }) {
      const engine = {
        getManager: vi.fn((name: string) => {
          if (name === 'AssetService') return opts.assetService ?? null;
          if (name === 'SearchManager') return opts.searchManager ?? null;
          if (name === 'UserManager') return opts.userManager ?? null;
          return null;
        })
      };
      const routes = new WikiRoutes(engine);
      routes.createWikiContext = vi.fn((req: Request) => {
        const userContext = (req as { userContext?: { roles?: string[] } | null }).userContext;
        return createMockWikiContext({ userContext: userContext as never }, { engine, mockPolicyDecisionPoint: policyFor(userContext) });
      });
      return routes;
    }
    const reader = { authenticated: true, username: 'molly', roles: ['reader'] };
    const editor = { authenticated: true, username: 'ed', roles: ['editor'] };

    it('anonymous viewer is NOT 403 and gets page hits (the core #742 regression)', async () => {
      const search = makeSearchManager([{ name: 'Welcome' }, { name: 'About' }]);
      const asset = makeAssetService(makeAssetPage([{ id: 'a1', providerId: 'local' }] as never));
      const userMgr = makeUserManager([{ username: 'alice' }]);
      const routes = makeRoutesAll({ assetService: asset, searchManager: search, userManager: userMgr });
      const req = makeReq({ userContext: null, query: {} });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(res.status).not.toHaveBeenCalledWith(403);
      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.success).toBe(true);
      const ids = payload.results.map((r: { id: string; providerId: string }) => `${r.providerId}:${r.id}`);
      expect(ids).toEqual(['page:Welcome', 'page:About']);
      // anon → no users, no editor asset surface
      expect(userMgr.searchUsers).not.toHaveBeenCalled();
      expect(asset.search).not.toHaveBeenCalled();
    });

    it('types=all behaves identically to types omitted', async () => {
      const search = makeSearchManager([{ name: 'P1' }]);
      const routes = makeRoutesAll({ assetService: makeAssetService(), searchManager: search });
      const req = makeReq({ userContext: null, query: { types: 'all' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(res.status).not.toHaveBeenCalledWith(403);
      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.results.map((r: { id: string }) => r.id)).toEqual(['P1']);
    });

    it('authenticated non-editor gets pages + users but NOT attachments/media', async () => {
      const search = makeSearchManager([{ name: 'Welcome' }]);
      const asset = makeAssetService(makeAssetPage([{ id: 'a1', providerId: 'local' }] as never));
      const userMgr = makeUserManager([{ username: 'alice', displayName: 'Alice' }]);
      const routes = makeRoutesAll({ assetService: asset, searchManager: search, userManager: userMgr });
      const req = makeReq({ userContext: reader, query: {} });
      const res = makeRes();

      await routes.assetSearch(req, res);

      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      const ids = payload.results.map((r: { id: string; providerId: string }) => `${r.providerId}:${r.id}`);
      expect(ids).toEqual(['page:Welcome', 'user:alice']);
      expect(userMgr.searchUsers).toHaveBeenCalledWith('', expect.objectContaining({ activeOnly: true }), expect.objectContaining({ username: expect.any(String) }));
      expect(asset.search).not.toHaveBeenCalled();
    });

    it('editor gets pages + users + attachments/media merged', async () => {
      const search = makeSearchManager([{ name: 'Welcome' }]);
      const asset = makeAssetService(makeAssetPage([{ id: 'a1', providerId: 'local', name: 'photo.jpg' }] as never));
      const userMgr = makeUserManager([{ username: 'alice' }]);
      const routes = makeRoutesAll({ assetService: asset, searchManager: search, userManager: userMgr });
      const req = makeReq({ userContext: editor, query: {} });
      const res = makeRes();

      await routes.assetSearch(req, res);

      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      const ids = payload.results.map((r: { id: string; providerId: string }) => `${r.providerId}:${r.id}`);
      expect(ids).toEqual(['page:Welcome', 'user:alice', 'local:a1']);
      // #1460: the requester rides along, mandatory and positional.
      expect(asset.search).toHaveBeenCalledWith(expect.objectContaining({ types: undefined, offset: 0 }), expect.anything());
    });

    it('degrades gracefully when SearchManager is unavailable (no 503)', async () => {
      const routes = makeRoutesAll({ assetService: makeAssetService(), searchManager: null, userManager: makeUserManager([]) });
      const req = makeReq({ userContext: null, query: {} });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(res.status).not.toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, results: [], total: 0 }));
    });

    it('de-dupes by providerId+id', async () => {
      const search = makeSearchManager([{ name: 'Dup' }, { name: 'Dup' }, { name: 'Unique' }]);
      const routes = makeRoutesAll({ assetService: makeAssetService(), searchManager: search });
      const req = makeReq({ userContext: null, query: {} });
      const res = makeRes();

      await routes.assetSearch(req, res);

      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.results.map((r: { id: string }) => r.id)).toEqual(['Dup', 'Unique']);
      expect(payload.total).toBe(2);
    });

    it('paginates the merged set with offset + pageSize', async () => {
      const hits = Array.from({ length: 30 }, (_, i) => ({ name: `P${i}` }));
      const search = makeSearchManager(hits);
      const routes = makeRoutesAll({ assetService: makeAssetService(), searchManager: search });
      const req = makeReq({ userContext: null, query: { offset: '10', pageSize: '5' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.total).toBe(30);
      expect(payload.results).toHaveLength(5);
      expect(payload.results[0].id).toBe('P10');
      expect(payload.results[4].id).toBe('P14');
      expect(payload.hasMore).toBe(true);
    });

    it('flags capped when a source saturates fetchLimit', async () => {
      const search = makeSearchManager(Array.from({ length: 200 }, (_, i) => ({ name: `P${i}` })));
      const routes = makeRoutesAll({ assetService: makeAssetService(), searchManager: search });
      const req = makeReq({ userContext: null, query: {} });
      const res = makeRes();

      await routes.assetSearch(req, res);

      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.capped).toBe(true);
    });

    it('sort=caption&order=asc orders the merged set A→Z across sources', async () => {
      const search = makeSearchManager([{ name: 'Mango' }, { name: 'Apple' }]);
      const userMgr = makeUserManager([{ username: 'zoe', displayName: 'Zoe' }]);
      const routes = makeRoutesAll({ assetService: makeAssetService(), searchManager: search, userManager: userMgr });
      const req = makeReq({ userContext: reader, query: { sort: 'caption', order: 'asc' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.results.map((r: { name: string }) => r.name)).toEqual(['Apple', 'Mango', 'Zoe']);
    });

    // #720: a file-format facet is Files-only — in all-sources it must be
    // forwarded to the asset sub-search AND suppress pages/users (format is
    // meaningless for them). Fixes the search-work.md report.
    it('mimeCategory in all-sources forwards to assets and skips pages/users', async () => {
      const search = makeSearchManager([{ name: 'Welcome' }, { name: 'About' }]);
      const asset = makeAssetService(makeAssetPage([{ id: 'v1', providerId: 'media-library', name: 'clip.mp4' }] as never));
      const userMgr = makeUserManager([{ username: 'alice' }]);
      const routes = makeRoutesAll({ assetService: asset, searchManager: search, userManager: userMgr });
      const req = makeReq({ userContext: editor, query: { mimeCategory: 'video' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      // pages + users suppressed because a file-format facet is active
      expect(search.advancedSearchWithContext).not.toHaveBeenCalled();
      expect(userMgr.searchUsers).not.toHaveBeenCalled();
      // mimeCategory forwarded to the asset sub-search
      expect(asset.search).toHaveBeenCalledWith(expect.objectContaining({ mimeCategory: 'video' }), expect.anything());
      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.results.map((r: { providerId: string; id: string }) => `${r.providerId}:${r.id}`)).toEqual(['media-library:v1']);
    });

    it('no mimeCategory in all-sources still includes pages (regression guard)', async () => {
      const search = makeSearchManager([{ name: 'Welcome' }]);
      const routes = makeRoutesAll({ assetService: makeAssetService(), searchManager: search });
      const req = makeReq({ userContext: null, query: {} });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(search.advancedSearchWithContext).toHaveBeenCalled();
      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.results.map((r: { id: string }) => r.id)).toEqual(['Welcome']);
    });

    it('rejects an unknown mimeCategory (treated as no filter — pages still included)', async () => {
      const search = makeSearchManager([{ name: 'Welcome' }]);
      const routes = makeRoutesAll({ assetService: makeAssetService(), searchManager: search });
      const req = makeReq({ userContext: null, query: { mimeCategory: 'garbage' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      // 'garbage' is not in the allowlist → mimeCategory undefined → not file-only
      expect(search.advancedSearchWithContext).toHaveBeenCalled();
      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.results.map((r: { id: string }) => r.id)).toEqual(['Welcome']);
    });
  });

  // #720: video / audio are accepted mimeCategory values and forwarded to
  // AssetService on the single-type asset branch (was image/document/other).
  describe('mimeCategory video/audio (#720)', () => {
    it.each(['video', 'audio', 'image', 'document', 'other'])(
      'forwards mimeCategory=%s to AssetService.search',
      async (cat) => {
        const service = makeAssetService();
        const routes = makeRoutes(service);
        const req = makeReq({ query: { types: 'attachment', mimeCategory: cat } });
        const res = makeRes();

        await routes.assetSearch(req, res);

        expect(service.search).toHaveBeenCalledWith(expect.objectContaining({ mimeCategory: cat }), expect.anything());
      }
    );

    it('drops an unknown mimeCategory (passes undefined)', async () => {
      const service = makeAssetService();
      const routes = makeRoutes(service);
      const req = makeReq({ query: { types: 'attachment', mimeCategory: 'garbage' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(service.search.mock.calls[0][0].mimeCategory).toBeUndefined();
    });
  });

  // #745: media Year facet — forwarded to AssetService (parsed to a number);
  // in all-sources it suppresses pages/users like the #720 format facet.
  describe('media year filter (#745)', () => {
    function makeSearchManager(hits: Array<{ name: string }> = []) {
      return { advancedSearchWithContext: vi.fn().mockResolvedValue(hits) };
    }
    function makeUserManager(users: Array<{ username: string }> = []) {
      return { searchUsers: vi.fn().mockResolvedValue(users) };
    }
    function makeRoutesAll(opts: { assetService?: unknown; searchManager?: unknown; userManager?: unknown }) {
      const engine = {
        getManager: vi.fn((name: string) => {
          if (name === 'AssetService') return opts.assetService ?? null;
          if (name === 'SearchManager') return opts.searchManager ?? null;
          if (name === 'UserManager') return opts.userManager ?? null;
          return null;
        })
      };
      const routes = new WikiRoutes(engine);
      routes.createWikiContext = vi.fn((req: Request) => {
        const userContext = (req as { userContext?: { roles?: string[] } | null }).userContext;
        return createMockWikiContext({ userContext: userContext as never }, { engine, mockPolicyDecisionPoint: policyFor(userContext) });
      });
      return routes;
    }
    const editor = { authenticated: true, username: 'ed', roles: ['editor'] };

    it('year in all-sources forwards to assets and skips pages/users', async () => {
      const search = makeSearchManager([{ name: 'Welcome' }]);
      const asset = makeAssetService(makeAssetPage([{ id: 'm1', providerId: 'media-library' }] as never));
      const userMgr = makeUserManager([{ username: 'alice' }]);
      const routes = makeRoutesAll({ assetService: asset, searchManager: search, userManager: userMgr });
      const req = makeReq({ userContext: editor, query: { year: '2024' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(search.advancedSearchWithContext).not.toHaveBeenCalled();
      expect(userMgr.searchUsers).not.toHaveBeenCalled();
      expect(asset.search).toHaveBeenCalledWith(expect.objectContaining({ year: 2024 }), expect.anything());
      const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(payload.results.map((r: { providerId: string; id: string }) => `${r.providerId}:${r.id}`)).toEqual(['media-library:m1']);
    });

    it('no year in all-sources still includes pages (regression guard)', async () => {
      const search = makeSearchManager([{ name: 'Welcome' }]);
      const routes = makeRoutesAll({ assetService: makeAssetService(), searchManager: search });
      const req = makeReq({ userContext: null, query: {} });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(search.advancedSearchWithContext).toHaveBeenCalled();
    });

    it('single-type asset branch forwards year as a number', async () => {
      const service = makeAssetService();
      const routes = makeRoutes(service);
      const req = makeReq({ query: { types: 'media', year: '2023' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(service.search).toHaveBeenCalledWith(expect.objectContaining({ year: 2023 }), expect.anything());
    });

    it('invalid year is dropped (passes undefined)', async () => {
      const service = makeAssetService();
      const routes = makeRoutes(service);
      const req = makeReq({ query: { types: 'media', year: 'abc' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(service.search.mock.calls[0][0].year).toBeUndefined();
    });
  });

  describe('#1059: search-page permission gate', () => {
    function makeDeniedRoutes(assetService) {
      const engine = makeEngine(assetService);
      const routes = new WikiRoutes(engine);
      routes.createWikiContext = vi.fn((req: Request) =>
        createMockWikiContext(
          { userContext: (req as { userContext?: unknown }).userContext as never },
          { engine, mockPolicyDecisionPoint: { permits: vi.fn().mockResolvedValue(false) } }
        )
      );
      return routes;
    }

    it('types=page 403s when the caller lacks search-page', async () => {
      const routes = makeDeniedRoutes(makeAssetService());
      const req = makeReq({ query: { types: 'page' } });
      const res = makeRes();

      await routes.assetSearch(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({ success: false, error: 'Access denied' });
    });
  });

  describe('#2534: the Delete button on a local file row', () => {
    interface Row { id: string; providerId: string; filename: string; mentions: string[]; [k: string]: unknown }
    const local = (id: string, mentions: string[] = []): Row => ({ id, providerId: 'local', filename: `${id}.pdf`, mentions });

    function makeDeleteRoutes(rows: Row[], opts: {
      mayDelete?: (ctx: unknown, id: string) => Promise<boolean>;
      visible?: (names: readonly string[]) => string[];
    } = {}) {
      const service = makeAssetService(makeAssetPage(rows as never));
      const mayDeleteAttachment = vi.fn(opts.mayDelete ?? (() => Promise.resolve(true)));
      const filterPagesFor = vi.fn((_ctx: unknown, names: readonly string[]) => Promise.resolve(opts.visible ? opts.visible(names) : [...names]));
      const engine = {
        getManager: vi.fn((name: string) => {
          if (name === 'AssetService') return service;
          if (name === 'AttachmentManager') return { mayDeleteAttachment };
          if (name === 'PageManager') return { filterPagesFor };
          return null;
        })
      };
      const routes = new WikiRoutes(engine);
      routes.createWikiContext = vi.fn((req: Request) => {
        const userContext = (req as { userContext?: { roles?: string[] } | null }).userContext;
        return createMockWikiContext({ userContext: userContext as never }, { engine: engine as never, mockPolicyDecisionPoint: policyFor(userContext) });
      });
      return { routes, mayDeleteAttachment, filterPagesFor };
    }

    const run = async (routes: WikiRoutes, query: Record<string, string>, userContext: Record<string, unknown> = { roles: ['editor'], username: 'jim', authenticated: true }) => {
      const res = makeRes();
      await routes.assetSearch(makeReq({ userContext, query }), res);
      return (res.json.mock.calls[0][0] as { success: boolean; results: Row[] });
    };

    it('#2558: marks each local row canEdit from the manager\'s own answer, asked with the request\'s context, beside canDelete', async () => {
      const mayEdit = vi.fn((_c: unknown, id: string) => Promise.resolve(id === 'att-1'));
      const rows = [local('att-1'), local('att-2')];
      const service = makeAssetService(makeAssetPage(rows as never));
      const engine = {
        getManager: vi.fn((name: string) => {
          if (name === 'AssetService') return service;
          if (name === 'AttachmentManager') return { mayDeleteAttachment: () => Promise.resolve(true), mayEditAttachment: mayEdit };
          if (name === 'PageManager') return { filterPagesFor: (_c: unknown, names: readonly string[]) => Promise.resolve([...names]) };
          return null;
        })
      };
      const routes = new WikiRoutes(engine);
      const userContext = { roles: ['editor'], username: 'jim', authenticated: true };
      routes.createWikiContext = vi.fn((req: Request) => createMockWikiContext({ userContext: (req as { userContext?: never }).userContext }, { engine: engine as never, mockPolicyDecisionPoint: policyFor(userContext) }));
      const body = await run(routes, { types: 'attachment' }, userContext);
      expect(body.results.map((r) => [r.id, r.canEdit, r.canDelete])).toEqual([['att-1', true, true], ['att-2', false, true]]);
      expect(mayEdit.mock.calls.map((c) => [c[0], c[1]])).toEqual([[userContext, 'att-1'], [userContext, 'att-2']]);
    });

    it('#2558: a canEdit check that fails marks the row not editable and the search still succeeds; another source gets no mark', async () => {
      const rows = [local('att-1'), { id: 'm-1', providerId: 'media-library', filename: 'a.jpg', mentions: [] }];
      const service = makeAssetService(makeAssetPage(rows as never));
      const engine = {
        getManager: vi.fn((name: string) => {
          if (name === 'AssetService') return service;
          if (name === 'AttachmentManager') return { mayDeleteAttachment: () => Promise.resolve(false), mayEditAttachment: () => Promise.reject(new Error('boom')) };
          return null;
        })
      };
      const routes = new WikiRoutes(engine);
      const userContext = { roles: ['editor'], username: 'jim', authenticated: true };
      routes.createWikiContext = vi.fn((req: Request) => createMockWikiContext({ userContext: (req as { userContext?: never }).userContext }, { engine: engine as never, mockPolicyDecisionPoint: policyFor(userContext) }));
      const body = await run(routes, { types: 'attachment' }, userContext);
      expect(body.success).toBe(true);
      expect(body.results[0].canEdit).toBe(false);
      expect(body.results[1].canEdit).toBeUndefined();
    });

    it('marks a local row deletable when the door says the viewer may delete it', async () => {
      const { routes } = makeDeleteRoutes([local('att-1')]);
      const body = await run(routes, { types: 'attachment' });
      expect(body.results[0]).toMatchObject({ id: 'att-1', canDelete: true });
    });

    it('marks it not deletable when the door says no, and adds no page list', async () => {
      const { routes } = makeDeleteRoutes([local('att-1', ['Home'])], { mayDelete: () => Promise.resolve(false) });
      const body = await run(routes, { types: 'attachment' });
      expect(body.results[0].canDelete).toBe(false);
      expect(body.results[0].usedBy).toBeUndefined();
    });

    it('the all-sources search marks them too', async () => {
      const { routes } = makeDeleteRoutes([local('att-1')]);
      const body = await run(routes, {});
      expect(body.results.find((r) => r.id === 'att-1')).toMatchObject({ canDelete: true });
    });

    it('asks the door with the request\'s own context, row by row', async () => {
      const { routes, mayDeleteAttachment } = makeDeleteRoutes([local('att-1'), local('att-2')]);
      const userContext = { roles: ['editor'], username: 'jim', authenticated: true };
      await run(routes, { types: 'attachment' }, userContext);
      expect(mayDeleteAttachment.mock.calls.map((c) => [c[0], c[1]])).toEqual([[userContext, 'att-1'], [userContext, 'att-2']]);
    });

    it('a row from another source is not marked', async () => {
      const { routes, mayDeleteAttachment } = makeDeleteRoutes([{ id: 'm-1', providerId: 'media-library', filename: 'a.jpg', mentions: [] }]);
      const body = await run(routes, { types: 'attachment' });
      expect(body.results[0].canDelete).toBeUndefined();
      expect(mayDeleteAttachment).not.toHaveBeenCalled();
    });

    it('a door that fails marks the row not deletable and the search still succeeds', async () => {
      const { routes } = makeDeleteRoutes([local('att-1')], { mayDelete: () => Promise.reject(new Error('boom')) });
      const body = await run(routes, { types: 'attachment' });
      expect(body.success).toBe(true);
      expect(body.results[0].canDelete).toBe(false);
    });

    it('names the pages that use the file, to the viewer who may see them', async () => {
      const { routes, filterPagesFor } = makeDeleteRoutes([local('att-1', ['Home', 'Garden'])]);
      const body = await run(routes, { types: 'attachment' });
      expect(body.results[0].usedBy).toEqual({ pages: ['Home', 'Garden'], more: 0, hidden: 0 });
      expect(filterPagesFor).toHaveBeenCalledWith(expect.objectContaining({ username: 'jim' }), ['Home', 'Garden'], 'view');
    });

    it('a page the viewer cannot read is counted, never named', async () => {
      const { routes } = makeDeleteRoutes([local('att-1', ['Home', 'Secret Plans', 'Garden'])], {
        visible: (names) => names.filter((n) => n !== 'Secret Plans')
      });
      const body = await run(routes, { types: 'attachment' });
      expect(body.results[0].usedBy).toEqual({ pages: ['Home', 'Garden'], more: 0, hidden: 1 });
      expect(JSON.stringify(body.results[0].usedBy)).not.toContain('Secret');
    });

    it('names at most 10 pages and counts the rest', async () => {
      const names = Array.from({ length: 13 }, (_v, i) => `Page ${i + 1}`);
      const { routes } = makeDeleteRoutes([local('att-1', names)]);
      const body = await run(routes, { types: 'attachment' });
      const usedBy = body.results[0].usedBy as { pages: string[]; more: number; hidden: number };
      expect(usedBy.pages).toEqual(names.slice(0, 10));
      expect(usedBy.more).toBe(3);
    });

    it('a file no page uses has an empty list', async () => {
      const { routes } = makeDeleteRoutes([local('att-1', [])]);
      const body = await run(routes, { types: 'attachment' });
      expect(body.results[0].usedBy).toEqual({ pages: [], more: 0, hidden: 0 });
    });

    it('a page check that fails names nothing and counts every page as hidden', async () => {
      const { routes } = makeDeleteRoutes([local('att-1', ['Home', 'Garden'])]);
      (routes as unknown as { engine: { getManager: (n: string) => unknown } }).engine.getManager = vi.fn((name: string) => {
        if (name === 'AssetService') return makeAssetService(makeAssetPage([local('att-1', ['Home', 'Garden'])] as never));
        if (name === 'AttachmentManager') return { mayDeleteAttachment: () => Promise.resolve(true) };
        if (name === 'PageManager') return { filterPagesFor: () => Promise.reject(new Error('down')) };
        return null;
      });
      const body = await run(routes, { types: 'attachment' });
      expect(body.results[0].usedBy).toEqual({ pages: [], more: 0, hidden: 2 });
    });
  });

  // #1857: the local-file half of "All sources" is FileManager.search's; the
  // media library and add-on providers stay on AssetService.
  describe('all-sources branch: files through FileManager.search (#1857)', () => {
    const editor = { authenticated: true, isAuthenticated: true, username: 'ed', roles: ['editor'] };
    const reader = { authenticated: true, isAuthenticated: true, username: 'molly', roles: ['reader'] };
    const localRow = { id: 'f1', providerId: 'local', filename: 'minutes.pdf', encodingFormat: 'application/pdf', thumbnailUrl: undefined, metadata: {}, insertSnippet: "[{ATTACH src='minutes.pdf'}]", keywords: [], mentions: [] };
    const folderRow = { ...localRow, id: 'f2', filename: 'board.txt', encodingFormat: 'text/plain' };
    const photoRow = { id: 'm1', providerId: 'media-library', filename: 'beach.jpg', encodingFormat: 'image/jpeg', metadata: { year: 2024 }, keywords: [], mentions: [] };

    function setup(userContext: Record<string, unknown> | null, opts: { files?: boolean } = {}) {
      const asset = makeAssetService(makeAssetPage([localRow, photoRow] as never));
      const search = { advancedSearchWithContext: vi.fn().mockResolvedValue([{ name: 'Welcome' }]) };
      const users = { searchUsers: vi.fn().mockResolvedValue([{ username: 'alice' }]) };
      const fileManager = { search: vi.fn().mockResolvedValue([{ file: { id: 'f2' }, asset: folderRow }]) };
      const engine = {
        getManager: vi.fn((name: string) => {
          if (name === 'AssetService') return asset;
          if (name === 'SearchManager') return search;
          if (name === 'UserManager') return users;
          if (name === 'FileManager') return opts.files === false ? null : fileManager;
          return null;
        })
      };
      const routes = new WikiRoutes(engine);
      routes.createWikiContext = vi.fn((req: Request) => {
        const uc = (req as { userContext?: { roles?: string[] } | null }).userContext;
        return createMockWikiContext({ userContext: uc as never }, { engine, mockPolicyDecisionPoint: policyFor(uc) });
      });
      return { routes, asset, search, users, fileManager, userContext };
    }
    const run = async (s: ReturnType<typeof setup>, query: Record<string, string>) => {
      const res = makeRes();
      await s.routes.assetSearch(makeReq({ userContext: s.userContext, query }), res);
      return { res, body: res.json.mock.calls[0]?.[0] as { success: boolean; error?: string; results: Array<{ providerId: string; id: string }> } };
    };
    const keys = (b: { results: Array<{ providerId: string; id: string }> }) => b.results.map((r) => `${r.providerId}:${r.id}`);

    it('the local rows come from FileManager, the media library stays, and the row shape is the asset row', async () => {
      const s = setup(editor);
      const { body } = await run(s, { q: 'board' });
      expect(keys(body)).toEqual(['page:Welcome', 'user:alice', 'media-library:m1', 'local:f2']);
      expect(body.results.find((r) => r.id === 'f2')).toMatchObject({ insertSnippet: "[{ATTACH src='minutes.pdf'}]" });
      expect(s.fileManager.search).toHaveBeenCalledWith(expect.objectContaining({ username: 'ed' }), expect.objectContaining({ text: 'board' }));
    });

    // #3120: asset-read, not asset-upload, lets a reader see the files FileManager gives them;
    // the media library and add-on providers stay behind asset-upload.
    it('a reader with asset-read and no asset-upload gets FileManager\'s file rows and no media-library row', async () => {
      const s = setup(reader);
      const { body } = await run(s, {});
      expect(keys(body)).toEqual(['page:Welcome', 'user:alice', 'local:f2']);
      expect(s.fileManager.search).toHaveBeenCalledWith(expect.objectContaining({ username: 'molly' }), expect.anything());
      expect(s.asset.search).not.toHaveBeenCalled();
    });

    // #3306: a file is listed once, by the file search; a file document takes no page's place in the page limit.
    it('asks the page search for pages only, so each file comes once from the file search', async () => {
      const s = setup(editor);
      await run(s, { q: 'board' });
      expect(s.search.advancedSearchWithContext).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: 'page' }));
    });

    it('drops a page hit named files/{uuid} when the file search returned that uuid, a file indexed before its marker', async () => {
      const uuid = '5d3a7c1e-2b4f-4c6a-8e9d-0a1b2c3d4e5f';
      const s = setup(editor);
      s.search.advancedSearchWithContext.mockResolvedValue([{ name: 'Welcome' }, { name: `files/${uuid}` }]);
      s.fileManager.search.mockResolvedValue([{ file: { id: uuid }, asset: { ...folderRow, id: uuid } }]);
      const { body } = await run(s, { q: 'board' });
      expect(keys(body)).toEqual(['page:Welcome', 'user:alice', 'media-library:m1', `local:${uuid}`]);
    });

    it('type=page searches pages only: no users, no files, no media', async () => {
      const s = setup(editor);
      const { body } = await run(s, { type: 'page' });
      expect(keys(body)).toEqual(['page:Welcome']);
      expect(s.users.searchUsers).not.toHaveBeenCalled();
      expect(s.fileManager.search).not.toHaveBeenCalled();
      expect(s.asset.search).not.toHaveBeenCalled();
    });

    it.each(['file', 'application/pdf', 'image'])('type=%s drops pages and users and passes the type on', async (type) => {
      const s = setup(editor);
      const { body } = await run(s, { type });
      expect(s.search.advancedSearchWithContext).not.toHaveBeenCalled();
      expect(s.users.searchUsers).not.toHaveBeenCalled();
      expect(s.fileManager.search).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type }));
      // The media library row stays only when its media type fits.
      expect(keys(body).includes('media-library:m1')).toBe(type === 'file' || type === 'image');
    });

    // #2302: category filters pages and files alike; it is no longer file-only.
    it.each([
      ['owner', { owner: 'molly' }],
      ['since', { since: '2026-01-01' }],
      ['until', { until: '2026-12-31' }]
    ])('a file-only filter (%s) drops pages, users and the media library, and is passed on', async (_name, extra) => {
      const s = setup(editor);
      const { body } = await run(s, extra);
      expect(s.search.advancedSearchWithContext).not.toHaveBeenCalled();
      expect(s.users.searchUsers).not.toHaveBeenCalled();
      expect(keys(body)).toEqual(['local:f2']);
      expect(s.fileManager.search).toHaveBeenCalledWith(expect.anything(), expect.objectContaining(extra));
    });

    it('a date that is not a date is refused with the format to use, and nothing is searched', async () => {
      const s = setup(editor);
      const { res, body } = await run(s, { since: 'last tuesday' });
      expect(res.status).toHaveBeenCalledWith(400);
      expect(body.error).toMatch(/since.*YYYY-MM-DD/);
      expect(s.fileManager.search).not.toHaveBeenCalled();
    });

    it('without a FileManager the local rows from AssetService stay as before', async () => {
      const s = setup(editor, { files: false });
      const { body } = await run(s, {});
      expect(keys(body)).toEqual(['page:Welcome', 'user:alice', 'local:f1', 'media-library:m1']);
    });
  });

  // #3120: every reader sees the files they may read in "All sources", as
  // FileManager.search answers for them: the public place, their own vaults
  // and the shared folders they may read. A real FileManager over a stand-in
  // AttachmentManager that answers per reader, as the real one does.
  describe('all-sources branch: file hits for a reader with asset-read (#3120)', () => {
    const molly = { authenticated: true, isAuthenticated: true, username: 'molly', roles: ['reader'] };
    const bob = { authenticated: true, isAuthenticated: true, username: 'bob', roles: ['reader'] };
    const asset = (id: string, filename: string, author: string) => ({
      id, providerId: 'local', filename, encodingFormat: 'application/pdf', keywords: [], mentions: [],
      url: `/attachments/${id}`, author, metadata: {}
    });
    const publicFile = asset('pub1', 'notice.pdf', 'jim');
    const mollyVaultFile = asset('mv1', 'molly-lab.pdf', 'molly');
    const bobVaultFile = asset('bv1', 'bob-lab.pdf', 'bob');
    const folderFile = asset('sf1', 'board-minutes.pdf', 'jim');
    const vaults: Record<string, Array<{ owner: string; vault: string; files: unknown[] }>> = {
      molly: [{ owner: 'molly', vault: 'default', files: [mollyVaultFile] }],
      bob: [{ owner: 'bob', vault: 'default', files: [bobVaultFile] }]
    };
    const folders: Record<string, Array<{ folder: string; files: unknown[] }>> = {
      molly: [{ folder: 'executive', files: [folderFile] }]
    };

    function setupReal(userContext: Record<string, unknown>, opts: { assetRead?: boolean } = {}) {
      const assetRead = opts.assetRead ?? true;
      const mediaRow = { id: 'm1', providerId: 'media-library', filename: 'beach.jpg', encodingFormat: 'image/jpeg', metadata: {}, keywords: [], mentions: [] };
      const addonRow = { id: 'x1', providerId: 'some-addon', filename: 'addon.pdf', encodingFormat: 'application/pdf', metadata: {}, keywords: [], mentions: [] };
      const assetService = makeAssetService(makeAssetPage([mediaRow, addonRow] as never));
      const permits = (ctx: { username?: string } | null | undefined, action: string): boolean => {
        if (action === 'asset-upload') return false;
        if (action === 'asset-read') return assetRead;
        if (action === 'search-user') return Boolean(ctx?.username);
        return true;
      };
      // A query narrows what the store hands back, as the real store's metadata match does.
      type Query = { query?: string };
      const match = <T extends { filename: string }>(files: T[], q: Query = {}) => files.filter((f) => !q.query || f.filename.includes(q.query));
      const attachments = {
        sharedPoolAssetRecords: vi.fn(async (q?: Query) => match([publicFile], q)),
        readableVaultAssetRecords: vi.fn(async (ctx: { username?: string }, q?: Query) =>
          (vaults[ctx?.username ?? ''] ?? []).map((v) => ({ ...v, files: match(v.files as typeof publicFile[], q) }))),
        readableFolderAssetRecords: vi.fn(async (ctx: { username?: string }, q?: Query) =>
          (folders[ctx?.username ?? ''] ?? []).map((f) => ({ ...f, files: match(f.files as typeof publicFile[], q) })))
      };
      const managers: Record<string, unknown> = {
        AssetService: assetService,
        AttachmentManager: attachments,
        PolicyDecisionPoint: { permits: async (ctx: { username?: string }, action: string) => permits(ctx, action) }
      };
      const engine = { getManager: vi.fn((name: string) => managers[name] ?? null) };
      managers.FileManager = new FileManager(engine);
      const routes = new WikiRoutes(engine);
      routes.createWikiContext = vi.fn((req: Request) => {
        const uc = (req as { userContext?: { username?: string } | null }).userContext;
        return createMockWikiContext({ userContext: uc as never }, { engine, mockPolicyDecisionPoint: { permits: (_u: string, action: string) => permits(uc, action) } });
      });
      return { routes, assetService, userContext };
    }
    const runReal = async (s: ReturnType<typeof setupReal>, query: Record<string, string> = {}) => {
      const res = makeRes();
      await s.routes.assetSearch(makeReq({ userContext: s.userContext, query }), res);
      const body = res.json.mock.calls[0]?.[0] as { success: boolean; results: Array<{ providerId: string; id: string }> };
      return body.results.filter((r) => r.providerId !== 'page' && r.providerId !== 'user').map((r) => `${r.providerId}:${r.id}`).sort();
    };

    it('a reader with asset-read and no asset-upload finds a public file', async () => {
      expect(await runReal(setupReal(molly), { q: 'notice' })).toEqual(['local:pub1']);
    });

    it('a reader finds a file in their own vault, and never one in another person\'s vault', async () => {
      expect(await runReal(setupReal(molly), { q: 'lab' })).toEqual(['local:mv1']);
      expect(await runReal(setupReal(bob), { q: 'lab' })).toEqual(['local:bv1']);
    });

    it('a reader finds a file in a shared folder they may read; a reader not in the folder does not', async () => {
      expect(await runReal(setupReal(molly), { q: 'minutes' })).toEqual(['local:sf1']);
      expect(await runReal(setupReal(bob), { q: 'minutes' })).toEqual([]);
    });

    it('a reader with asset-read and no asset-upload gets no media-library or add-on hits', async () => {
      const s = setupReal(molly);
      const found = await runReal(s);
      expect(found).toEqual(['local:mv1', 'local:pub1', 'local:sf1']);
      expect(s.assetService.search).not.toHaveBeenCalled();
    });

    it('a signed-out visitor gets no file hits, though asset-read is granted to them: /files is for signed-in readers', async () => {
      const anonymous = { authenticated: false, isAuthenticated: false, username: 'Anonymous', roles: ['anonymous'] };
      expect(await runReal(setupReal(anonymous), { q: 'notice' })).toEqual([]);
    });

    it('a reader without asset-read gets no file hits', async () => {
      expect(await runReal(setupReal(molly, { assetRead: false }))).toEqual([]);
    });
  });

  // #2302: the search bar. Author and Editor are typed and listed as display
  // names; the server turns a name into the accounts it names. Every source
  // keeps its own read rule: these stand-ins answer per reader, as the real
  // SearchManager (#1962) and FileManager (#3120) do, so a facet can only be
  // built from what this reader may open.
  describe('the search bar (#2302)', () => {
    const displayNames: Record<string, string> = { jim: 'Jim Willeke', sam: 'Sam Smith', molly: 'Molly Reader' };
    type Page = { name: string; title?: string; readers?: string[]; metadata: Record<string, string> };
    const PAGES: Page[] = [
      { name: 'Budget', metadata: { author: 'urn:uuid:jim', editor: 'urn:uuid:molly', systemCategory: 'general', userKeywords: 'budget', lastModified: '2026-03-01' } },
      { name: 'Minutes', metadata: { author: 'jim', editor: 'urn:uuid:jim', systemCategory: 'documentation', lastModified: '2026-02-01' } },
      { name: 'Secret', readers: ['boss'], metadata: { author: 'urn:uuid:sam', editor: 'urn:uuid:sam', systemCategory: 'restricted', lastModified: '2026-04-01' } },
      { name: 'Orphaned', metadata: { author: 'orphan:gone', editor: 'urn:uuid:nobody', systemCategory: 'general', lastModified: '2026-01-01' } }
    ];
    type File = { id: string; owner: string; systemCategory: string; keywords: string[]; readers?: string[] };
    const FILES: File[] = [
      { id: 'f1', owner: 'jim', systemCategory: 'general', keywords: ['budget'] },
      { id: 'v1', owner: 'sam', systemCategory: 'phr', keywords: [], readers: ['sam'] }
    ];
    const molly = { authenticated: true, isAuthenticated: true, username: 'molly', roles: ['reader'] };
    const refs = (who: unknown): string[] => (Array.isArray(who) ? who : [who]).flatMap((u: string) => [u, `urn:uuid:${u}`]);

    function world() {
      const pageCalls: Array<Record<string, unknown>> = [];
      const search = {
        advancedSearchWithContext: vi.fn(async (ctx: { userContext?: { username?: string } }, opts: Record<string, unknown>) => {
          pageCalls.push(opts);
          const me = ctx.userContext?.username ?? '';
          const cats = (opts.categories as string[] | undefined) ?? [];
          const kws = (opts.userKeywords as string[] | undefined) ?? [];
          return PAGES
            .filter((p) => !p.readers || p.readers.includes(me))
            .filter((p) => !opts.author || refs(opts.author).includes(p.metadata.author))
            .filter((p) => !opts.editor || refs(opts.editor).includes(p.metadata.editor))
            .filter((p) => cats.length === 0 || cats.includes(p.metadata.systemCategory))
            .filter((p) => kws.length === 0 || kws.some((k) => (p.metadata.userKeywords ?? '').split(',').includes(k)))
            .slice(0, (opts.maxResults as number) ?? 200)
            .map((p) => ({ name: p.name, title: p.title ?? p.name, snippet: '', metadata: p.metadata }));
        })
      };
      const fileManager = {
        search: vi.fn(async (ctx: { username?: string }, filter: { owner?: string[]; category?: string; keywords?: string[] }) => FILES
          .filter((f) => !f.readers || f.readers.includes(ctx?.username ?? ''))
          .filter((f) => !filter.owner || filter.owner.includes(f.owner))
          .filter((f) => !filter.category || f.systemCategory === filter.category)
          .filter((f) => !filter.keywords || filter.keywords.some((k) => f.keywords.includes(k)))
          .map((f) => ({
            file: { id: f.id, owner: f.owner, systemCategory: f.systemCategory, keywords: f.keywords },
            asset: { id: f.id, providerId: 'local', filename: `${f.id}.pdf`, encodingFormat: 'application/pdf', keywords: f.keywords, mentions: [], metadata: {} }
          })))
      };
      const users = {
        usernamesNamed: vi.fn(async (name: string) => Object.entries(displayNames)
          .filter(([u, d]) => u === name.toLowerCase() || d.toLowerCase() === name.toLowerCase()).map(([u]) => u)),
        getUser: vi.fn(async (u: string) => (displayNames[u] ? { username: u, displayName: displayNames[u] } : undefined)),
        searchUsers: vi.fn(async () => [{ username: 'alice' }])
      };
      const identities = {
        usernameOf: vi.fn(async (_ctx: unknown, stored: string) =>
          (stored.startsWith('orphan:') ? null : stored.startsWith('urn:uuid:') ? stored.slice('urn:uuid:'.length) : stored))
      };
      const assetService = makeAssetService(makeAssetPage([{ id: 'm1', providerId: 'media-library', encodingFormat: 'image/jpeg', metadata: {} }] as never));
      const managers: Record<string, unknown> = {
        SearchManager: search, FileManager: fileManager, UserManager: users, IdentityManager: identities, AssetService: assetService, PageManager: {}
      };
      const engine = { getManager: vi.fn((name: string) => managers[name] ?? null) };
      const routes = new WikiRoutes(engine);
      routes.createWikiContext = vi.fn((req: Request) => {
        const uc = (req as { userContext?: { roles?: string[] } | null }).userContext;
        return createMockWikiContext({ userContext: uc as never }, { engine, mockPolicyDecisionPoint: policyFor(uc) });
      });
      return { routes, search, fileManager, users, assetService, pageCalls };
    }
    type Body = {
      success: boolean; total: number; results: Array<{ providerId: string; id: string }>;
      facets?: { authors: Array<{ value: string; label: string }>; editors: Array<{ value: string; label: string }>; categories: Array<{ value: string; label: string }> };
    };
    const ask = async (w: ReturnType<typeof world>, query: Record<string, string>, userContext: unknown = molly) => {
      const res = makeRes();
      await w.routes.assetSearch(makeReq({ userContext, query }), res);
      return { res, body: res.json.mock.calls[0]?.[0] as Body };
    };
    const ids = (b: Body) => b.results.map((r) => `${r.providerId}:${r.id}`);
    const labels = (list: Array<{ label: string }> | undefined) => (list ?? []).map((x) => x.label);

    afterEach(() => vi.restoreAllMocks());

    it('author and editor reach advancedSearchWithContext as the usernames the typed name names, on Pages and on All', async () => {
      for (const types of ['page', 'all']) {
        const w = world();
        await ask(w, { types, author: 'Jim Willeke', editor: 'molly reader' });
        expect(w.pageCalls[0]).toMatchObject({ author: ['jim'], editor: ['molly'] });
      }
    });

    it('a name that names no account is passed on as typed, and finds nothing', async () => {
      const w = world();
      const { body } = await ask(w, { types: 'page', author: 'Nobody Here' });
      expect(w.pageCalls[0]).toMatchObject({ author: ['Nobody Here'] });
      expect(body.total).toBe(0);
    });

    it('Author becomes owner for files', async () => {
      const w = world();
      const { body } = await ask(w, { types: 'all', type: 'file', author: 'Jim Willeke' });
      expect(w.fileManager.search).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ owner: ['jim'] }));
      expect(ids(body)).toEqual(['local:f1']);
    });

    it('Editor leaves out files, people and the media library: files keep no last editor', async () => {
      const w = world();
      const { body } = await ask(w, { types: 'all', editor: 'Jim Willeke' }, { ...molly, roles: ['editor'] });
      expect(w.users.searchUsers).not.toHaveBeenCalled();
      expect(w.assetService.search).not.toHaveBeenCalled();
      expect(ids(body)).toEqual(['page:Minutes']);
    });

    it('on All, searchIn and the category, keyword, author and editor filters reach the page half', async () => {
      const w = world();
      await ask(w, { types: 'all', q: 'budget', searchIn: 'all', category: 'general', keywords: 'budget', author: 'Jim Willeke', editor: 'Molly Reader' });
      expect(w.pageCalls[0]).toMatchObject({
        query: 'budget', searchIn: ['all'], categories: ['general'], userKeywords: ['budget'], author: ['jim'], editor: ['molly']
      });
    });

    it('on All, category, keyword and author narrow pages and files alike; people and the media library drop out', async () => {
      const w = world();
      const { body } = await ask(w, { types: 'all', category: 'general', keywords: 'budget', author: 'Jim Willeke' }, { ...molly, roles: ['editor'] });
      expect(w.fileManager.search).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ category: 'general', keywords: ['budget'], owner: ['jim'] }));
      expect(w.users.searchUsers).not.toHaveBeenCalled();
      expect(w.assetService.search).not.toHaveBeenCalled();
      expect(ids(body).sort()).toEqual(['local:f1', 'page:Budget']);
    });

    it('facets come only from rows the reader may open: a page or vault file they may not open never adds its author', async () => {
      const w = world();
      const { body } = await ask(w, { types: 'all' });
      expect(labels(body.facets?.authors)).not.toContain('Sam Smith');
      expect(labels(body.facets?.editors)).not.toContain('Sam Smith');
      expect(labels(body.facets?.categories)).not.toContain('restricted');
      expect(labels(body.facets?.categories)).not.toContain('phr');
      const typed = await ask(world(), { types: 'all', author: 'Sam Smith' });
      expect(typed.body.total).toBe(0);
      // The owner of the vault file reads it, and so sees themself.
      const sam = await ask(world(), { types: 'all', type: 'file' }, { ...molly, username: 'sam' });
      expect(labels(sam.body.facets?.authors)).toEqual(['Jim Willeke', 'Sam Smith']);
    });

    it('facets carry display names, never usernames or identity ids, and leave out a name with no account', async () => {
      const w = world();
      const { body } = await ask(w, { types: 'page' });
      expect(body.facets?.authors).toEqual([{ value: 'Jim Willeke', label: 'Jim Willeke' }]);
      expect(body.facets?.editors).toEqual([{ value: 'Jim Willeke', label: 'Jim Willeke' }, { value: 'Molly Reader', label: 'Molly Reader' }]);
      expect(body.facets?.categories).toEqual([{ value: 'documentation', label: 'documentation' }, { value: 'general', label: 'general' }]);
      expect(JSON.stringify(body.facets)).not.toMatch(/urn:uuid|orphan|"jim"|"molly"/);
    });

    it('an active filter does not shrink its own menu: facets come from the readable set without the menu filters', async () => {
      for (const types of ['page', 'all']) {
        const w = world();
        const { body } = await ask(w, { types, author: 'Jim Willeke', category: 'documentation' });
        expect(body.total).toBe(1);
        expect(labels(body.facets?.categories)).toEqual(['documentation', 'general']);
        expect(labels(body.facets?.editors)).toEqual(['Jim Willeke', 'Molly Reader']);
      }
    });

    it('facets read past the 200-row result window, up to ngdpbase.search.bar.facet-rows', async () => {
      const w = world();
      await ask(w, { types: 'page', author: 'Jim Willeke' });
      expect(w.pageCalls.map((c) => c.maxResults)).toEqual([200, 1000]);
    });

    it('logs search.bar.query with the names of the filters set and never their values', async () => {
      const info = vi.spyOn(logger, 'info');
      const w = world();
      await ask(w, { types: 'all', type: 'file', q: 'budget', author: 'Jim Willeke', keywords: 'budget', searchIn: 'all', sort: 'date', order: 'desc' });
      const call = info.mock.calls.find((c) => c[0] === 'search.bar.query');
      expect(call?.[1]).toEqual({ source: 'files', filters: ['text', 'author', 'keyword'], fulltext: true, sort: 'newest', total: 1, capped: false });
      expect(JSON.stringify(call)).not.toContain('Jim Willeke');
      await ask(world(), { types: 'page', sort: 'caption', order: 'desc' });
      expect(info.mock.calls.filter((c) => c[0] === 'search.bar.query').at(-1)?.[1]).toMatchObject({ source: 'pages', filters: [], fulltext: false, sort: 'name-desc' });
    });

    it('logs search.bar.query_failed with the source and a reason when the search fails', async () => {
      const error = vi.spyOn(logger, 'error');
      const w = world();
      w.search.advancedSearchWithContext.mockRejectedValueOnce(new Error('index gone'));
      const { res } = await ask(w, { types: 'page', author: 'Jim Willeke' });
      expect(res.status).toHaveBeenCalledWith(500);
      expect(error).toHaveBeenCalledWith('search.bar.query_failed', { source: 'pages', reason: 'error' });
      const bad = await ask(world(), { types: 'all', since: 'last tuesday' });
      expect(bad.res.status).toHaveBeenCalledWith(400);
      expect(error).toHaveBeenCalledWith('search.bar.query_failed', { source: 'all', reason: 'bad_date' });
    });
  });
});
