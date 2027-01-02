/**
 * #1640 — Admin → Policies: the policies in force with their source, and
 * add, edit, disable, enable, remove and reset written to the custom layer
 * through ConfigurationManager.setProperty. Viewing uses the /admin/roles
 * door; a change needs config-manage after the step-up prompt.
 */
import ejs from 'ejs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import WikiRoutes from '../WikiRoutes';
import logger from '../../utils/logger';
import { TEST_PLUGIN_MANAGER } from '../../test-support/plugins';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIEWS = path.join(__dirname, '../../../views');
const K = 'ngdpbase.access.policies';

const admin = { username: 'admin', isAuthenticated: true, roles: ['admin'] };
const ALL = { type: 'page', pattern: '*' };
const SHIPPED = [
  { id: 'admin-full', name: 'Administrators', effect: 'allow', subjects: [{ type: 'role', value: 'admin' }], resources: [ALL], actions: ['page-read', 'page-edit'] },
  { id: 'reader', name: 'Readers', effect: 'allow', subjects: [{ type: 'role', value: 'reader' }], resources: [ALL], actions: ['page-read'] }
];

const createMockReq = (body: Record<string, unknown> = {}, query: Record<string, unknown> = {}) => ({
  params: {}, query, body, session: { csrfToken: 'tok' }, path: '/admin/policies', originalUrl: '/admin/policies',
  protocol: 'http', get: vi.fn().mockReturnValue('localhost:3000'), xhr: false, headers: {}, userContext: admin
});
const createMockRes = () => ({
  status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis(),
  redirect: vi.fn().mockReturnThis(), render: vi.fn().mockReturnThis(), setHeader: vi.fn().mockReturnThis(), set: vi.fn().mockReturnThis()
});

function makeRoutes(granted: string[], held: string[] = granted, custom: unknown[] | null = null) {
  const live = custom ? [...SHIPPED.filter((s) => !custom.some((c) => (c as { id: string }).id === s.id)), ...custom] : SHIPPED;
  const configManager = {
    getProperty: vi.fn((key: string, def: unknown) => (key === K ? live : key === 'ngdpbase.roles.definitions' ? { admin: { name: 'admin' }, reader: { name: 'reader' } } : key === 'ngdpbase.permissions.definitions' ? { 'page-read': {}, 'page-edit': {} } : def)),
    getDefaultProperty: vi.fn((key: string, def: unknown) => (key === K ? SHIPPED : def)),
    getDeclaredProperty: vi.fn((key: string, def: unknown) => (key === K ? SHIPPED : def)),
    getCustomProperty: vi.fn((key: string) => (key === K ? custom : null)),
    setProperty: vi.fn().mockResolvedValue(undefined)
  };
  const problems = vi.fn((_l: unknown): string[] => []);
  const engine = {
    getManager: vi.fn((name: string) => {
      if (name === 'PluginManager') return TEST_PLUGIN_MANAGER;
      if (name === 'ConfigurationManager') return configManager;
      if (name === 'PolicyValidator') return { policyProblems: problems };
      return null;
    })
  };
  const routes = new WikiRoutes(engine);
  vi.spyOn(routes, 'getCommonTemplateData').mockResolvedValue({});
  const fresh = vi.spyOn(routes as unknown as { freshEnough: () => Promise<boolean> }, 'freshEnough').mockResolvedValue(true);
  vi.spyOn(routes as unknown as { createWikiContext: () => unknown }, 'createWikiContext').mockImplementation(() => ({
    userContext: admin,
    hasPermission: (p: string) => Promise.resolve(granted.includes(p)),
    holdsPermission: (p: string) => Promise.resolve(held.includes(p))
  }));
  vi.spyOn(routes as unknown as { renderError: (...a: unknown[]) => unknown }, 'renderError').mockImplementation((_req, res, status) => {
    (res as { status: (s: unknown) => void }).status(status);
    return undefined;
  });
  return { routes, configManager, fresh, problems };
}

const view = (locals: unknown) => ejs.renderFile(path.join(VIEWS, 'admin-policies.ejs'), {
  pageName: '', csrfToken: 'tok', jsonForScript: (v: unknown) => JSON.stringify(v), pageUrl: (n: string) => '/view/' + n, lockedUnless: () => '', ...(locals as object)
});

beforeEach(() => vi.clearAllMocks());

describe('#1640 GET /admin/policies', () => {
  test('lists the policies for a read-only admin, disabled ones marked', async () => {
    const { routes } = makeRoutes(['admin-read'], ['admin-read'], [{ ...SHIPPED[1], enabled: false }]);
    const res = createMockRes();
    await routes.adminPolicies(createMockReq(), res);
    const call = res.render.mock.calls.find((c) => c[0] === 'admin-policies');
    expect(call).toBeDefined();
    expect((call[1] as { canEdit: boolean }).canEdit).toBe(false);
    const doc = new JSDOM(await view(call[1])).window.document;
    expect(doc.querySelectorAll('[data-policy]')).toHaveLength(2);
    expect(doc.querySelector('[data-policy="reader"]')!.textContent).toContain('Disabled');
    expect(doc.querySelector('[data-policy="admin-full"]')!.textContent).toContain('shipped');
  });

  test('who can do X lists the policies naming the permission', async () => {
    const { routes } = makeRoutes(['admin-read']);
    const res = createMockRes();
    await routes.adminPolicies(createMockReq({}, { permission: 'page-edit' }), res);
    const locals = res.render.mock.calls.find((c) => c[0] === 'admin-policies')[1] as { permissionPolicies: Array<{ id: string }> };
    expect(locals.permissionPolicies.map((p) => p.id)).toEqual(['admin-full']);
  });

  test('a caller without admin view access is refused', async () => {
    const { routes } = makeRoutes([]);
    const res = createMockRes();
    await routes.adminPolicies(createMockReq(), res);
    expect(res.render.mock.calls.find((c) => c[0] === 'admin-policies')).toBeUndefined();
    expect(res.status).toHaveBeenCalledWith(403);
  });
});

describe('#1640 POST /admin/policies', () => {
  test('disabling a shipped policy writes a copy with enabled false through setProperty', async () => {
    const { routes, configManager, fresh } = makeRoutes(['config-manage']);
    const res = createMockRes();
    await routes.adminUpdatePolicy(createMockReq({ action: 'disable', id: 'reader' }), res);
    expect(fresh).toHaveBeenCalledWith(expect.anything(), 'config-manage', expect.anything(), expect.anything(), 'page');
    expect(configManager.setProperty).toHaveBeenCalledWith(K, [{ ...SHIPPED[1], enabled: false }], admin);
    expect(res.redirect.mock.calls[0][0]).toContain('success=');
  });

  test('enabling it again clears the key when nothing else is left', async () => {
    const { routes, configManager } = makeRoutes(['config-manage'], ['config-manage'], [{ ...SHIPPED[1], enabled: false }]);
    const res = createMockRes();
    await routes.adminUpdatePolicy(createMockReq({ action: 'enable', id: 'reader' }), res);
    expect(configManager.setProperty).toHaveBeenCalledWith(K, undefined, admin);
  });

  test('add writes a new custom policy', async () => {
    const { routes, configManager } = makeRoutes(['config-manage']);
    const res = createMockRes();
    await routes.adminUpdatePolicy(createMockReq({ action: 'add', id: 'mine', name: 'Mine', effect: 'allow', subjects: 'role:reader', resources: 'page:*', actions: 'page-edit' }), res);
    expect(configManager.setProperty).toHaveBeenCalledWith(K, [{ id: 'mine', name: 'Mine', effect: 'allow', subjects: [{ type: 'role', value: 'reader' }], resources: [ALL], actions: ['page-edit'] }], admin);
  });

  test('a validator problem refuses the write with the reason', async () => {
    const { routes, configManager, problems } = makeRoutes(['config-manage']);
    problems.mockReturnValue(["'mine': action 'page-fly' is not a defined permission"]);
    const res = createMockRes();
    await routes.adminUpdatePolicy(createMockReq({ action: 'add', id: 'mine', effect: 'allow', subjects: 'anyone', resources: 'page:*', actions: 'page-fly' }), res);
    expect(configManager.setProperty).not.toHaveBeenCalled();
    expect(decodeURIComponent(res.redirect.mock.calls[0][0])).toContain("'page-fly'");
  });

  test('removing a shipped policy is refused', async () => {
    const { routes, configManager } = makeRoutes(['config-manage']);
    const res = createMockRes();
    await routes.adminUpdatePolicy(createMockReq({ action: 'remove', id: 'reader' }), res);
    expect(configManager.setProperty).not.toHaveBeenCalled();
    expect(decodeURIComponent(res.redirect.mock.calls[0][0])).toContain('Disable');
  });

  test('an unknown action is refused', async () => {
    const { routes, configManager } = makeRoutes(['config-manage']);
    const res = createMockRes();
    await routes.adminUpdatePolicy(createMockReq({ action: 'explode', id: 'reader' }), res);
    expect(configManager.setProperty).not.toHaveBeenCalled();
    expect(res.redirect.mock.calls[0][0]).toContain('error=');
  });

  test('a caller without config-manage is refused and nothing is written', async () => {
    const { routes, configManager } = makeRoutes(['admin-read']);
    const res = createMockRes();
    await routes.adminUpdatePolicy(createMockReq({ action: 'disable', id: 'reader' }), res);
    expect(configManager.setProperty).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('a stale step-up stops the write', async () => {
    const { routes, configManager, fresh } = makeRoutes(['config-manage']);
    fresh.mockResolvedValue(false);
    const res = createMockRes();
    await routes.adminUpdatePolicy(createMockReq({ action: 'disable', id: 'reader' }), res);
    expect(configManager.setProperty).not.toHaveBeenCalled();
  });

  test('each path logs: applied on success, refused on a refusal', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => logger);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    const { routes } = makeRoutes(['config-manage']);
    await routes.adminUpdatePolicy(createMockReq({ action: 'disable', id: 'reader' }), createMockRes());
    expect(info).toHaveBeenCalledWith('[policy-admin] applied action=disable id=reader actor=admin');
    await routes.adminUpdatePolicy(createMockReq({ action: 'remove', id: 'reader' }), createMockRes());
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[policy-admin] refused action=remove id=reader'));
  });
});

describe('#1640 policies screen layout (ui-design-review at 4da198c)', () => {
  const MANY = Array.from({ length: 12 }, (_, i) => `perm-${i + 1}`);
  const render = async (custom: unknown[] | null = null, query: Record<string, unknown> = {}) => {
    const { routes } = makeRoutes(['admin-read', 'config-manage'], ['admin-read', 'config-manage'], custom);
    const res = createMockRes();
    await routes.adminPolicies(createMockReq({}, query), res);
    const locals = res.render.mock.calls.find((c) => c[0] === 'admin-policies')[1];
    return { locals: locals as Record<string, unknown>, doc: new JSDOM(await view(locals)).window.document };
  };
  const wide = { ...SHIPPED[0], actions: MANY };

  test('the route passes the permission names for the filter list', async () => {
    const { locals } = await render();
    expect(locals.permissionNames).toEqual(['page-edit', 'page-read']);
  });

  test('the filter input suggests permission names and the button is named Filter', async () => {
    const { doc } = await render();
    const options = [...doc.querySelectorAll('datalist#permission-names option')].map((o) => o.getAttribute('value'));
    expect(options).toEqual(['page-edit', 'page-read']);
    const input = doc.querySelector('#who-can-permission')!;
    expect(input.getAttribute('list')).toBe('permission-names');
    expect(input.getAttribute('autocapitalize')).toBe('off');
    expect(input.getAttribute('spellcheck')).toBe('false');
    expect((doc.querySelector('[data-testid="who-can"] input[type="submit"]') as HTMLInputElement).value).toBe('Filter');
  });

  test('a filled Add policy button sits in the title row and links to the form', async () => {
    const { doc } = await render();
    const add = doc.querySelector('.policies-title-row a.btn-primary')!;
    expect(add.textContent!.trim()).toBe('Add policy');
    expect(add.getAttribute('href')).toBe('#policy-editor');
  });

  test('each card has one Edit button; the other actions are in a popover menu', async () => {
    const { doc } = await render([{ ...SHIPPED[1], enabled: false, name: 'Readers changed' }]);
    const card = doc.querySelector('[data-policy="reader"]')!;
    expect(card.querySelectorAll('.card-footer > a.btn, .card-footer > form > a.btn')).toHaveLength(1);
    const menu = card.querySelector('[popover]')!;
    expect(menu).not.toBeNull();
    const labels = [...menu.querySelectorAll('button')].map((b) => b.textContent!.trim());
    expect(labels).toEqual(['Enable', 'Reset to built-in']);
    expect(menu.innerHTML).not.toContain('btn-outline-warning');
  });

  test('Remove and Reset to built-in ask for confirmation in a dialog that names the policy', async () => {
    const { doc } = await render([{ id: 'mine', name: 'Mine', effect: 'allow', subjects: [{ type: 'anyone' }], resources: [ALL], actions: ['page-read'] }, { ...SHIPPED[1], name: 'Readers changed' }]);
    const mine = doc.querySelector('[data-policy="mine"]')!;
    const dialog = mine.querySelector('dialog')!;
    expect(dialog.textContent).toContain('Remove policy mine');
    expect(dialog.querySelector('button[name="action"][value="remove"]')).not.toBeNull();
    expect(mine.querySelector('[popover] button[name="action"][value="remove"]')).toBeNull();
    const reader = doc.querySelector('[data-policy="reader"]')!;
    expect(reader.querySelector('dialog')!.textContent).toContain('Reset policy reader');
    expect(reader.querySelector('dialog button[name="action"][value="reset"]')).not.toBeNull();
  });

  test('Disabled is the first badge and a disabled card keeps normal text colour', async () => {
    const { doc } = await render([{ ...SHIPPED[1], enabled: false }]);
    const card = doc.querySelector('[data-policy="reader"]')!;
    expect(card.querySelector('.badge')!.textContent!.trim()).toBe('Disabled');
    expect(card.querySelector('.card-body')!.className).not.toContain('text-muted');
  });

  test('a long permission list shows the first 8 and the rest behind a details element', async () => {
    const { doc } = await render([wide]);
    const card = doc.querySelector('[data-policy="admin-full"]')!;
    const details = card.querySelector('details')!;
    expect(details.querySelector('summary')!.textContent).toBe('All 12 permissions');
    expect(card.querySelector('[data-testid="permissions-head"]')!.textContent).toBe('perm-1, perm-2, perm-3, perm-4, perm-5, perm-6, perm-7, perm-8');
    expect(details.textContent).toContain('perm-12');
  });

  test('the long info alert is one line with the details behind a disclosure', async () => {
    const { doc } = await render();
    expect(doc.querySelector('.alert-info')).toBeNull();
    expect(doc.querySelector('details.policies-help summary')!.textContent).toContain('How policies work');
    expect(doc.querySelector('details.policies-help a[href="/admin/permissions"]')).not.toBeNull();
    expect(doc.querySelector('details.policies-help a[href="/admin/roles"]')).not.toBeNull();
  });
});
