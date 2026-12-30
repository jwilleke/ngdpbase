/**
 * #1494 — Bulk Convert to NCM endpoints for App Health compliance check.
 *
 * - Admin-only (admin-system)
 * - Preview writes nothing and returns per-page fix summaries (localizeImages: false)
 * - Execute converts only the selected pages via convertPageToNcm + completeNcmConversion + savePage (one version per page)
 * - Private pages are previewed/converted only in their owner's session
 */
import WikiRoutes from '../WikiRoutes';
import { doorSaveResult } from './__fixtures__/pageDoor';
import { withRealPageConvert } from './__fixtures__/realPageConvert';

const adminUser = { username: 'admin', isAuthenticated: true, roles: ['admin'] };
const editorUser = { username: 'alice', isAuthenticated: true, roles: ['editor'] };

const makeReq = (body: Record<string, unknown> = {}, user = adminUser) => ({
  params: {}, query: {}, body, ip: '10.0.0.9',
  session: { csrfToken: 't' }, path: '/', originalUrl: '/', protocol: 'http',
  get: vi.fn().mockReturnValue('localhost:3000'),
  userContext: user
});

const makeRes = () => ({
  status: vi.fn().mockReturnThis(),
  json: vi.fn().mockReturnThis(),
  send: vi.fn().mockReturnThis()
});

function makeRoutes(opts: { isAdmin?: boolean; canEdit?: boolean; user?: typeof adminUser } = {}) {
  const isAdmin = opts.isAdmin ?? true;
  const canEdit = opts.canEdit ?? true;
  const user = opts.user ?? (isAdmin ? adminUser : editorUser);

  const pages: Record<string, { content: string; metadata: Record<string, unknown> }> = {
    LegacyA: {
      content: '!!! Heading A\nSee [the docs](https://example.org/a).',
      metadata: { title: 'LegacyA', uuid: 'uuid-a', 'system-category': 'general' }
    },
    LegacyB: {
      content: '** nested bullet B',
      metadata: { title: 'LegacyB', uuid: 'uuid-b', 'system-category': 'general' }
    },
    AdminPrivate: {
      content: '!!! Admin Private',
      metadata: { title: 'AdminPrivate', uuid: 'uuid-pa', 'system-category': 'general', private: true, author: 'admin' }
    },
    BobPrivate: {
      content: '!!! Bob Private',
      metadata: { title: 'BobPrivate', uuid: 'uuid-pb', 'system-category': 'general', private: true, author: 'bob' }
    }
  };

  const savePage = vi.fn(async (name: string, content: string, metadata?: Record<string, unknown>) => doorSaveResult(name, content, metadata));
  const pageManager = withRealPageConvert({
    getPage: vi.fn(async (name: string) => pages[name] ?? null),
    savePage
  });

  const policyInformationPoint = {
    checkPagePermissionWithContext: vi.fn().mockResolvedValue(canEdit)
  };
  const engine = {
    getManager: vi.fn((name: string) => {
      if (name === 'PageManager') return pageManager;
      if (name === 'PolicyInformationPoint') return policyInformationPoint;
      if (name === 'ConfigurationManager') return { getProperty: (_k: string, d: unknown) => d };
      return null;
    })
  };
  const routes = new WikiRoutes(engine) as unknown as Record<string, (q: unknown, r: unknown) => Promise<unknown>>;
  (routes as unknown as { createWikiContext: () => unknown }).createWikiContext =
    () => ({ userContext: user, hasPermission: vi.fn(async (p: string) => p === 'admin-system' && isAdmin) });
  return { routes, pageManager, savePage };
}

describe('#1494 bulk Convert to NCM routes', () => {
  test('non-admin is refused with 403 on preview and execute', async () => {
    const { routes, savePage } = makeRoutes({ isAdmin: false });
    const res1 = makeRes();
    await routes.adminConvertBulkPreview(makeReq({ pages: ['LegacyA'] }, editorUser), res1);
    expect(res1.status).toHaveBeenCalledWith(403);

    const res2 = makeRes();
    await routes.adminConvertBulkExecute(makeReq({ pages: ['LegacyA'] }, editorUser), res2);
    expect(res2.status).toHaveBeenCalledWith(403);
    expect(savePage).not.toHaveBeenCalled();
  });

  test('preview writes nothing, keeps localizeImages off, and reports per-page fixes', async () => {
    const { routes, pageManager, savePage } = makeRoutes({ isAdmin: true });
    const res = makeRes();
    await routes.adminConvertBulkPreview(makeReq({ pages: ['LegacyA', 'LegacyB'] }), res);
    expect(savePage).not.toHaveBeenCalled();
    expect(pageManager.completeNcmConversion).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ pageName: 'LegacyA' }),
      adminUser,
      { dryRun: true, localizeImages: false }
    );
    const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0] as { success: boolean; dryRun: boolean; results: Array<Record<string, unknown>> };
    expect(payload.success).toBe(true);
    expect(payload.dryRun).toBe(true);
    expect(payload.results).toHaveLength(2);
    expect(payload.results[0].status).toBe('would-change');
    expect((payload.results[0].fixes as unknown[]).length).toBeGreaterThan(0);
  });

  test('execute converts only selected pages with one savePage call each and localizeImages: false', async () => {
    const { routes, pageManager, savePage } = makeRoutes({ isAdmin: true });
    const res = makeRes();
    await routes.adminConvertBulkExecute(makeReq({ pages: ['LegacyA'] }), res);
    expect(savePage).toHaveBeenCalledTimes(1);
    expect(savePage.mock.calls[0][0]).toBe('LegacyA');
    expect(savePage.mock.calls[0][3]).toBe(adminUser);
    expect(pageManager.completeNcmConversion).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ pageName: 'LegacyA' }),
      adminUser,
      { dryRun: false, localizeImages: false }
    );
  });

  test('private pages are converted only in their owner session', async () => {
    const { routes, savePage } = makeRoutes({ isAdmin: true, user: adminUser });
    const res = makeRes();
    await routes.adminConvertBulkExecute(makeReq({ pages: ['AdminPrivate', 'BobPrivate'] }, adminUser), res);
    const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0] as { results: Array<{ page: string; status: string }> };
    const byPage = Object.fromEntries(payload.results.map((r) => [r.page, r.status]));
    expect(byPage.AdminPrivate).toBe('converted');
    expect(byPage.BobPrivate).toBe('forbidden');
    expect(savePage).toHaveBeenCalledTimes(1);
    expect(savePage.mock.calls[0][0]).toBe('AdminPrivate');
  });
});
