/**
 * #2276 — the write refusals #2272 left out are recorded as `authorization-deny`.
 *
 * `POST /save` records its refusal (WikiRoutes.refusalAudit.test.ts). These are the other
 * doors that refuse a page write: `permitted()` for the footnote routes, GET /capture, GET
 * /edit of a page not made yet (no page name at the door), a refused version restore, and
 * the three user-keyword routes that ask the bare `hasPermission('page-edit')`. Each is
 * driven through the real route; the assertions read what reached the audit writer
 * (`recordPageRefusal`) and what the PDP was asked. Only recording changes: every refusal
 * keeps its answer.
 */
import WikiRoutes from '../WikiRoutes';

type Call = unknown[];

function makeEngine({ permit = false, policyIds = [] as string[], holds = false } = {}) {
  const page = { content: 'old', metadata: { title: 'TestPage', uuid: 'u1', 'system-category': 'general' } };
  const pageManager = {
    getPage: vi.fn().mockResolvedValue(page),
    getPageMetadata: vi.fn().mockResolvedValue(page.metadata),
    pageExists: vi.fn().mockReturnValue(true),
    savePage: vi.fn().mockResolvedValue({ name: 'TestPage' }),
    getCurrentPageProvider: vi.fn().mockReturnValue({ pageIndex: { pages: {} } })
  };
  const recordPageRefusal = vi.fn().mockResolvedValue(undefined);
  const decide = vi.fn().mockResolvedValue({ permit, applicable: !permit, reason: permit ? 'allow' : 'deny', policyIds });
  const managers: Record<string, unknown> = {
    PageManager: pageManager,
    ValidationManager: {
      generateValidMetadata: vi.fn((title: string, meta: object) => ({ title, ...meta })),
      getAvailableCategories: vi.fn().mockReturnValue([]),
      getAvailableRoles: vi.fn().mockReturnValue([])
    },
    PolicyInformationPoint: {
      recordPageRefusal,
      evaluatePagePermission: vi.fn().mockResolvedValue({ allowed: permit, reason: 'policy' }),
      checkPagePermissionWithContext: vi.fn().mockResolvedValue(permit)
    },
    PolicyDecisionPoint: {
      permits: vi.fn().mockResolvedValue(permit),
      holds: vi.fn().mockResolvedValue(holds),
      decide
    },
    ConfigurationManager: {
      getProperty: vi.fn((key: string, def: unknown) => {
        if (key === 'ngdpbase.capture.enabled') return true;
        if (key === 'ngdpbase.system-category') return { general: { enabled: true, label: 'general', storageLocation: { defaultstore: 'pages/' } } };
        return def;
      })
    }
  };
  const engine = { getManager: vi.fn((n: string) => managers[n] ?? null) };
  const routes = new WikiRoutes(engine);
  vi.spyOn(routes as never, 'renderError').mockResolvedValue(undefined);
  return { routes, recordPageRefusal, decide };
}

const READER = { username: 'molly', roles: ['reader'], isAuthenticated: true };
const ANON = { username: 'anonymous', roles: ['anonymous'], isAuthenticated: false };
const req = (userContext: unknown, extra: Record<string, unknown> = {}) => ({
  params: { page: 'NewPage', pageUuid: 'u1', identifier: 'TestPage', version: '2' },
  session: {}, path: '/x', userContext, headers: { accept: 'application/json' }, query: {}, body: {}, get: vi.fn(), ...extra
});
const res = () => ({
  status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis(), type: vi.fn().mockReturnThis(),
  render: vi.fn().mockReturnThis(), redirect: vi.fn().mockReturnThis(), set: vi.fn().mockReturnThis()
});
/** Page name and action as `recordPageRefusal(subject, page, action, reason, policyIds, conditionNotMet)` got them. */
const pageAndAction = (c: Call) => [c[1], c[2]];

describe('a write refused at permitted() with no page name is recorded (#2276)', () => {
  test.each([
    ['addFootnote', 'page-edit'],
    ['updateFootnote', 'page-edit'],
    ['deleteFootnote', 'page-edit'],
    ['captureForm', 'page-create']
  ])('%s, signed in but refused: one deny record for %s, still a 403', async (handler, action) => {
    const { routes, recordPageRefusal } = makeEngine();
    const r = res();
    await (routes as unknown as Record<string, (a: unknown, b: unknown) => Promise<void>>)[handler](req(READER), r);
    expect(recordPageRefusal).toHaveBeenCalledTimes(1);
    expect(pageAndAction(recordPageRefusal.mock.calls[0])).toEqual(['', action]);
    expect(recordPageRefusal.mock.calls[0][3]).toBe('capability_deny');
  });

  test('a refused footnote JSON request is still answered 403 (the answer is unchanged)', async () => {
    const { routes } = makeEngine();
    const r = res();
    await routes.addFootnote(req(READER) as never, r as never);
    expect(r.status).toHaveBeenCalledWith(403);
  });

  test('a refused signed-out footnote request is recorded too, and still a 401', async () => {
    const { routes, recordPageRefusal } = makeEngine();
    const r = res();
    await routes.addFootnote(req(ANON) as never, r as never);
    expect(r.status).toHaveBeenCalledWith(401);
    expect(recordPageRefusal).toHaveBeenCalledTimes(1);
  });

  test('the PDP is asked for the deciding policy without a resource, as hasPermission asks', async () => {
    const { routes, decide, recordPageRefusal } = makeEngine({ policyIds: ['verify-deny-page-writes'] });
    await routes.addFootnote(req(READER) as never, res() as never);
    const asked = decide.mock.calls.map((c) => c[1]);
    expect(asked).toContainEqual({ action: 'page-edit' });
    const call = recordPageRefusal.mock.calls[0];
    expect(call[3]).toBe('verify-deny-page-writes');
    expect(call[4]).toEqual(['verify-deny-page-writes']);
  });

  test('GET /edit of a page not made yet, refused: exactly one deny record, for page-create', async () => {
    const { routes, recordPageRefusal } = makeEngine();
    const pm = (routes as unknown as { engine: { getManager: (n: string) => { getPage: ReturnType<typeof vi.fn> } } }).engine.getManager('PageManager');
    pm.getPage.mockResolvedValue(null);
    await routes.editPage(req(READER) as never, res() as never);
    expect(recordPageRefusal).toHaveBeenCalledTimes(1);
    expect(pageAndAction(recordPageRefusal.mock.calls[0])).toEqual(['', 'page-create']);
  });

  test('a refused version restore is recorded against the page', async () => {
    const { routes, recordPageRefusal } = makeEngine();
    await routes.restorePageVersion(req(READER) as never, res() as never);
    expect(recordPageRefusal).toHaveBeenCalledTimes(1);
    expect(pageAndAction(recordPageRefusal.mock.calls[0])).toEqual(['TestPage', 'page-edit']);
  });

  test('an allowed footnote request records no refusal', async () => {
    const { routes, recordPageRefusal } = makeEngine({ permit: true });
    await routes.addFootnote(req(READER) as never, res() as never);
    expect(recordPageRefusal).not.toHaveBeenCalled();
  });

  test('a step-up refusal (the person holds the permission) records nothing', async () => {
    const { routes, recordPageRefusal } = makeEngine({ holds: true });
    await routes.addFootnote(req(READER) as never, res() as never);
    expect(recordPageRefusal).not.toHaveBeenCalled();
  });

  test('a refused permission that is not a page write records nothing here', async () => {
    const { routes, recordPageRefusal } = makeEngine();
    const r = res();
    const ok = await routes.permitRequest(req(READER) as never, r as never, 'profile-manage' as never, 'json' as never);
    expect(ok).toBe(false);
    expect(recordPageRefusal).not.toHaveBeenCalled();
  });
});

describe('the bare page-edit user-keyword routes record their refusal (#2276)', () => {
  test.each(['userKeywordCreate', 'userKeywordCreateSubmit', 'userKeywordCreatePage'])('%s: one deny record for page-edit, still a refusal', async (handler) => {
    const { routes, recordPageRefusal, decide } = makeEngine({ policyIds: ['verify-deny-page-writes'] });
    const r = res();
    await (routes as unknown as Record<string, (a: unknown, b: unknown) => Promise<void>>)[handler](req(READER, { params: { keywordId: 'k' } }), r);
    expect(recordPageRefusal).toHaveBeenCalledTimes(1);
    const call = recordPageRefusal.mock.calls[0];
    expect(pageAndAction(call)).toEqual(['', 'page-edit']);
    expect(call[3]).toBe('verify-deny-page-writes');
    expect(decide.mock.calls.map((c) => c[1])).toContainEqual({ action: 'page-edit' });
  });

  test('a signed-out request is recorded too (no signed-in person is not a free pass)', async () => {
    const { routes, recordPageRefusal } = makeEngine();
    const r = res();
    await routes.userKeywordCreateSubmit(req(ANON) as never, r as never);
    expect(r.status).toHaveBeenCalledWith(403);
    expect(recordPageRefusal).toHaveBeenCalledTimes(1);
  });

  test('an allowed request records no refusal', async () => {
    const { routes, recordPageRefusal } = makeEngine({ permit: true });
    await routes.userKeywordCreateSubmit(req(READER, { body: {} }) as never, res() as never);
    expect(recordPageRefusal).not.toHaveBeenCalled();
  });
});

describe('the reason is the deciding policy (#2276)', () => {
  test('a refused POST /save names the policy that decided, as delete and rename do', async () => {
    const { routes, recordPageRefusal } = makeEngine({ policyIds: ['verify-deny-page-writes'] });
    const r = res();
    await routes.savePage(
      req(READER, { params: { page: 'TestPage' }, body: { title: 'TestPage', content: '# T', categories: '', userKeywords: '', 'system-category': 'general', 'author-lock-present': '1' } }) as never,
      r as never
    );
    expect(recordPageRefusal).toHaveBeenCalledTimes(1);
    expect(recordPageRefusal.mock.calls[0][3]).toBe('verify-deny-page-writes');
  });

  test('with no policy named the reason stays capability_deny', async () => {
    const { routes, recordPageRefusal } = makeEngine({ policyIds: [] });
    await routes.savePage(
      req(READER, { params: { page: 'TestPage' }, body: { title: 'TestPage', content: '# T', categories: '', userKeywords: '', 'system-category': 'general', 'author-lock-present': '1' } }) as never,
      res() as never
    );
    expect(recordPageRefusal.mock.calls[0][3]).toBe('capability_deny');
  });
});
