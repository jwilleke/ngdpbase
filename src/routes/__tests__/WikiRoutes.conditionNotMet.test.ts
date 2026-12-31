/**
 * #2288 — a refusal because a condition was not met names that allow.
 *
 * The real PolicyEvaluator, PolicyDecisionPoint and PolicyInformationPoint on
 * the shipped configuration, with an allow of `page-edit` on `general` for
 * `editor` that needs `subject:aal` 2. A password-only editor's POST /save is
 * refused and the `authorization-deny` record names that allow in
 * `metadata.conditionNotMet`, with no attribute value. The Decision and the
 * page list carry the same ids.
 */
import fs from 'fs';
import path from 'path';
import WikiRoutes from '../WikiRoutes';
import PolicyInformationPoint from '../../security/PolicyInformationPoint';
import PolicyDecisionPoint from '../../security/PolicyDecisionPoint';
import PolicyEvaluator from '../../managers/PolicyEvaluator';
import { markSubject } from '../../context/coreMint';
import RoleManager from '../../managers/RoleManager';

const core = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../config/app-default-config.json'), 'utf8')) as Record<string, unknown>;

const AAL2_ID = 'editor-general-edit-aal2';
const ANON_AAL2_ID = 'anonymous-general-edit-aal2';
const policies = [
  { id: AAL2_ID, effect: 'allow', subjects: [{ type: 'role', value: 'editor' }], resources: [{ type: 'system-category', pattern: 'general' }], actions: ['page-edit'], condition: { 'integer-greater-than-or-equal': [{ attributeid: 'subject:aal', datatype: 'integer' }, { value: 2, datatype: 'integer' }] } },
  { id: ANON_AAL2_ID, effect: 'allow', subjects: [{ type: 'role', value: 'anonymous' }], resources: [{ type: 'system-category', pattern: 'general' }], actions: ['page-edit'], condition: { 'integer-greater-than-or-equal': [{ attributeid: 'subject:aal', datatype: 'integer' }, { value: 2, datatype: 'integer' }] } },
  { id: 'editor-general-read', effect: 'allow', subjects: [{ type: 'role', value: 'editor' }], resources: [{ type: 'system-category', pattern: 'general' }], actions: ['page-read'] }
];
const meta = { title: 'TestPage', uuid: 'u1', lastModified: '', 'system-category': 'general', author: 'system' };
const signedIn = (aal: number) => (markSubject({ username: 'ed', roles: ['editor'], isAuthenticated: true, signIn: { provider: 'password', factors: [], at: '2026-01-01T00:00:00Z', aal } }));

let records: Array<Record<string, unknown>> = [];
let pdp: PolicyDecisionPoint;
let pip: PolicyInformationPoint;
let routes: WikiRoutes;
let managers: Record<string, unknown>;
let pageManager: { savePage: ReturnType<typeof vi.fn> };

beforeEach(async () => {
  records = [];
  const config: Record<string, unknown> = { ...core, 'ngdpbase.access.policies': policies, 'ngdpbase.system.principal': 'system' };
  pageManager = {
    savePage: vi.fn().mockResolvedValue({ name: 'TestPage' }),
    getPage: vi.fn().mockResolvedValue({ content: 'old', metadata: meta }),
    getPageMetadata: vi.fn().mockResolvedValue(meta),
    pageExists: vi.fn().mockReturnValue(true),
    checkPrivatePageAccess: vi.fn().mockResolvedValue(null),
    getCurrentPageProvider: vi.fn().mockReturnValue({ pageIndex: { pages: {} } })
  } as never;
  managers = {
    ConfigurationManager: { getProperty: (key: string, def: unknown) => (key in config ? config[key] : def) },
    ValidationManager: { getDefaultSystemCategory: () => 'general', generateValidMetadata: vi.fn((title: string, m: object) => ({ title, ...m })), getAvailableCategories: vi.fn().mockReturnValue([]), getAvailableRoles: vi.fn().mockReturnValue([]) },
    AuditManager: { logAuditEvent: (e: Record<string, unknown>) => { records.push(e); return Promise.resolve('evt'); } },
    // The PIP reads the roles an account holds from the role store; the stub answers for the editor.
    UserManager: { getUser: (name: string) => Promise.resolve(name === 'ed' ? { username: 'ed', isActive: true } : undefined) },
    RoleManager: { resolveUserRoles: async (_ctx: unknown, name: string) => (name === 'ed' ? ['editor'] : []) },
    PageManager: pageManager
  };
  const engine = { getManager: (name: string) => managers[name] ?? null } as never;
  const evaluator = new PolicyEvaluator(engine);
  pdp = new PolicyDecisionPoint(engine);
  managers.PolicyEvaluator = evaluator;
  managers.PolicyDecisionPoint = pdp;
  await evaluator.initialize();
  pip = new PolicyInformationPoint(engine);
  await pip.initialize();
  managers.PolicyInformationPoint = pip;
  routes = new WikiRoutes(engine);
  vi.spyOn(routes as never, 'getCommonTemplateData').mockResolvedValue({});
  vi.spyOn(routes as never, 'renderError').mockResolvedValue(undefined);
});

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const save = (userContext: unknown, headers: Record<string, string> = {}) => {
  const req = {
    params: { page: 'TestPage' }, session: {}, path: '/save/TestPage', userContext, headers, query: {}, get: vi.fn(),
    body: { title: 'TestPage', content: '# Test', categories: '', userKeywords: '', 'system-category': 'general', 'author-lock-present': '1' }
  };
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis(), render: vi.fn().mockReturnThis(), redirect: vi.fn().mockReturnThis() };
  return { req, res };
};
const denials = () => records.filter((r) => r.eventType === 'authorization-deny');

describe('the Decision (#2288)', () => {
  const ask = (subject: unknown) => pdp.decide(subject, { action: 'page-edit', resource: { type: 'page', id: 'TestPage' }, pageMetadata: meta });

  test('a password-only editor is refused with the unmet allow named, and it is not a deciding policy', async () => {
    const d = await ask(signedIn(1));
    expect(d).toMatchObject({ permit: false, policyIds: [], conditionNotMet: [AAL2_ID] });
  });

  test('an AAL2 editor is permitted and the Decision names no unmet allow', async () => {
    const d = await ask(signedIn(2));
    expect(d).toMatchObject({ permit: true, policyIds: [AAL2_ID] });
    expect(d).not.toHaveProperty('conditionNotMet');
  });

  test('a signed-out visitor is refused with the allow for the anonymous role named (the level is unknown)', async () => {
    expect((await ask(markSubject({ username: 'Anonymous', roles: ['anonymous'], isAuthenticated: false }))).conditionNotMet).toEqual([ANON_AAL2_ID]);
  });
});

describe('the single path: POST /save by a password-only editor (#2288)', () => {
  test('writes one authorization-deny whose metadata names the unmet allow, and no attribute value', async () => {
    const { req, res } = save(signedIn(1));
    await routes.savePage(req, res);
    await settle();
    expect(pageManager.savePage).not.toHaveBeenCalled();
    expect((routes as never as { renderError: ReturnType<typeof vi.fn> }).renderError).toHaveBeenCalledWith(req, res, 403, 'Access Denied', expect.any(String));
    expect(denials()).toHaveLength(1);
    const record = denials()[0];
    expect(record).toMatchObject({ action: 'page-edit', resource: 'TestPage', result: 'deny', user: 'ed' });
    expect(record.metadata).toEqual({ conditionNotMet: [AAL2_ID] });
    expect(JSON.stringify(record.metadata)).not.toMatch(/subject:aal|greater-or-equal|"aal"/);
  });

  test('an AAL2 editor saves and no denial is recorded', async () => {
    const { req, res } = save(signedIn(2));
    await routes.savePage(req, res);
    await settle();
    expect(pageManager.savePage).toHaveBeenCalled();
    expect(denials()).toHaveLength(0);
  });

  test('the page door (PIP) records the same field when it refuses an edit', async () => {
    const wikiContext = { pageName: 'TestPage', content: 'x', context: 'edit', userContext: signedIn(1), pageMetadata: meta } as never;
    expect(await pip.checkPagePermissionWithContext(wikiContext, 'edit')).toBe(false);
    await settle();
    expect(denials()).toHaveLength(1);
    expect(denials()[0].metadata).toMatchObject({ conditionNotMet: [AAL2_ID] });
  });
});

describe('the list path (#2288)', () => {
  test('the compiled evaluator carries the unmet allow for the page the list leaves out, and the list agrees with the door', async () => {
    const candidates = [{ title: 'TestPage', metadata: meta }];
    expect(await pip.filterAccessiblePages(signedIn(1), 'edit', candidates)).toEqual([]);
    expect(await pip.filterAccessiblePages(signedIn(2), 'edit', candidates)).toEqual(['TestPage']);
    const evaluator = (pip as unknown as { policyEvaluator: PolicyEvaluator }).policyEvaluator;
    const decide = evaluator.compile(signedIn(1), 'page-edit');
    const listed = await decide('TestPage', { 'system-category': 'general' }, (n) => (n === 'subject:aal' ? 1 : undefined));
    expect(listed).toMatchObject({ hasDecision: false, conditionNotMet: [AAL2_ID] });
  });
});

describe('a signed-out form POST on a page whose policy needs subject:aal (#2289)', () => {
  const anonymous = markSubject({ username: 'Anonymous', roles: ['anonymous'], isAuthenticated: false });

  test('is redirected to sign-in and still recorded as a refusal, not shown a bare 403', async () => {
    const { req, res } = save(anonymous);
    await routes.savePage(req, res);
    await settle();
    expect(res.redirect).toHaveBeenCalledWith('/login?redirect=' + encodeURIComponent('/edit/TestPage'));
    expect((routes as never as { renderError: ReturnType<typeof vi.fn> }).renderError).not.toHaveBeenCalled();
    expect(pageManager.savePage).not.toHaveBeenCalled();
    expect(denials()).toHaveLength(1);
  });

  test('JSON is a 401', async () => {
    const { req, res } = save(anonymous, { accept: 'application/json' });
    await routes.savePage(req, res);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.redirect).not.toHaveBeenCalled();
  });
});

// #3497: a registered editor role grants nothing before sign-in, whether the PDP reads
// the carried roles or asks the PIP. The real RoleManager case shows the refusal is not
// an artefact of the stub.
describe.each(['stub', 'real'] as const)('a signed-out visitor whose account is an editor (%s role store, #3497)', (store) => {
  const staleSignIn = { provider: 'password', factors: [], at: '2026-01-01T00:00:00Z', aal: 2 };
  const edit = { action: 'page-edit', resource: { type: 'page', id: 'TestPage' }, pageMetadata: meta };

  beforeEach(() => {
    if (store === 'real') {
      managers.IdentityManager = {
        getByUserIdentifier: async (_ctx: unknown, name: string) => (name === 'ed' ? { '@id': 'urn:person:ed' } : null)
      };
      const real = new RoleManager({ getManager: (name: string) => managers[name] ?? null });
      Object.assign(real, {
        provider: {
          listByMember: async (id: string) => (id === 'urn:person:ed' ? [{ namedPosition: 'editor' }] : [])
        }
      });
      managers.RoleManager = real;
    }
  });

  test.each([
    { name: 'carries the editor role', roles: ['editor'] },
    { name: 'has the editor role only in the store', roles: [] as string[] }
  ])('is refused on POST /save when the visitor $name', async ({ roles }) => {
    const signedOut = () => markSubject({ username: 'ed', roles, isAuthenticated: false, signIn: staleSignIn });

    // The store really does answer with editor, and that role permits a signed-in editor.
    expect(await pip.resolveSubjectNow('ed')).toMatchObject({ username: 'ed', roles: ['editor'], isAuthenticated: true });
    expect(await pdp.decide(signedIn(2), edit)).toMatchObject({ permit: true, policyIds: [AAL2_ID] });

    expect(await pdp.decide(signedOut(), edit)).toMatchObject({ permit: false, policyIds: [] });
    expect(await pip.rolesFor(signedOut())).toEqual({ roles: ['anonymous'], stepUpRoles: ['anonymous'] });

    const json = save(signedOut(), { accept: 'application/json' });
    await routes.savePage(json.req, json.res);
    expect(json.res.status).toHaveBeenCalledWith(401);
    expect(json.res.json).toHaveBeenCalledWith({ success: false, error: 'Authentication required' });
    expect(json.res.redirect).not.toHaveBeenCalled();

    const form = save(signedOut());
    await routes.savePage(form.req, form.res);
    await settle();
    expect(form.res.redirect).toHaveBeenCalledWith('/login?redirect=' + encodeURIComponent('/edit/TestPage'));
    expect((routes as never as { renderError: ReturnType<typeof vi.fn> }).renderError).not.toHaveBeenCalled();

    expect(pageManager.savePage).not.toHaveBeenCalled();
    expect(denials()).toHaveLength(2);
    for (const denial of denials()) {
      expect(denial).toMatchObject({ action: 'page-edit', resource: 'TestPage', result: 'deny', user: 'ed' });
    }

    const allowed = save(signedIn(2), { accept: 'application/json' });
    await routes.savePage(allowed.req, allowed.res);
    expect(pageManager.savePage).toHaveBeenCalledTimes(1);
  });
});
