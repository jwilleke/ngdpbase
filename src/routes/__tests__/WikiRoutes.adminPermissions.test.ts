/**
 * #1639 — Admin → Permissions: every permission with its audit and step-up
 * settings. Viewing uses the /admin/roles door; a change needs config-manage
 * after the step-up prompt, is written to the custom layer through
 * ConfigurationManager.setProperty, and is refused when the boot check would
 * refuse it.
 */
import ejs from 'ejs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import WikiRoutes from '../WikiRoutes';
import { TEST_PLUGIN_MANAGER } from '../../test-support/plugins';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIEWS = path.join(__dirname, '../../../views');
const P = 'ngdpbase.permissions.definitions';

const admin = { username: 'admin', isAuthenticated: true, roles: ['admin'] };

const SHIPPED: Record<string, unknown> = {
  'page-read': { description: 'View pages', label: 'View pages', audit: { 'on-failure': 'continue', enabled: false } },
  'page-edit': { description: 'Edit pages', label: 'Edit pages', audit: { 'on-failure': 'continue' } },
  'config-manage': { description: 'Change settings', label: 'Change settings', 'step-up': true }
};
const POLICIES = [
  { id: 'admin-full', name: 'Administrators', effect: 'allow', subjects: [{ type: 'role', value: 'admin' }], actions: ['page-read', 'page-edit', 'config-manage'] }
];

const createMockReq = (userContext: unknown, body: Record<string, unknown> = {}) => ({
  params: {}, query: {}, body, session: { csrfToken: 'tok' }, path: '/admin/permissions', originalUrl: '/admin/permissions',
  protocol: 'http', get: vi.fn().mockReturnValue('localhost:3000'), xhr: false, headers: {}, userContext
});

const createMockRes = () => ({
  status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis(),
  redirect: vi.fn().mockReturnThis(), render: vi.fn().mockReturnThis(), setHeader: vi.fn().mockReturnThis(), set: vi.fn().mockReturnThis()
});

function makeRoutes(granted: string[], held: string[] = granted, custom: Record<string, unknown> = {}) {
  const configManager = {
    getProperty: vi.fn((key: string, def: unknown) => (key === P ? SHIPPED : key === 'ngdpbase.audit.events' ? {} : def)),
    getDefaultProperty: vi.fn((key: string, def: unknown) => (key === P ? SHIPPED : def)),
    getDeclaredProperty: vi.fn((key: string, def: unknown) => (key === P ? SHIPPED : def)),
    getCustomProperty: vi.fn((key: string) => custom[key] ?? null),
    setProperty: vi.fn().mockResolvedValue(undefined)
  };
  const engine = {
    getManager: vi.fn((name: string) => {
      if (name === 'PluginManager') return TEST_PLUGIN_MANAGER;
      if (name === 'PolicyDecisionPoint') {
        return {
          permits: vi.fn((_u: unknown, p: string) => Promise.resolve(granted.includes(p))),
          policies: vi.fn(() => POLICIES)
        };
      }
      if (name === 'ConfigurationManager') return configManager;
      return null;
    })
  };
  const routes = new WikiRoutes(engine);
  vi.spyOn(routes, 'getCommonTemplateData').mockResolvedValue({});
  vi.spyOn(routes as unknown as { freshEnough: () => Promise<boolean> }, 'freshEnough').mockResolvedValue(true);
  vi.spyOn(routes as unknown as { createWikiContext: () => unknown }, 'createWikiContext').mockImplementation(() => ({
    userContext: admin,
    hasPermission: (p: string) => Promise.resolve(granted.includes(p)),
    holdsPermission: (p: string) => Promise.resolve(held.includes(p))
  }));
  vi.spyOn(routes as unknown as { renderError: (...a: unknown[]) => unknown }, 'renderError').mockImplementation((_req, res, status) => {
    (res as { status: (s: unknown) => void }).status(status);
    return undefined;
  });
  return { routes, configManager };
}

beforeEach(() => vi.clearAllMocks());

describe('#1639 GET /admin/permissions', () => {
  test('lists the permissions for a read-only admin', async () => {
    const { routes } = makeRoutes(['admin-read']);
    const res = createMockRes();
    await routes.adminPermissions(createMockReq(admin), res);
    const call = res.render.mock.calls.find((c) => c[0] === 'admin-permissions');
    expect(call).toBeDefined();
    const locals = call[1] as { permissions: Array<{ name: string }>; canEdit: boolean };
    expect(locals.permissions.map((p) => p.name)).toEqual(['config-manage', 'page-edit', 'page-read']);
    expect(locals.canEdit).toBe(false);

    const html = await ejs.renderFile(path.join(VIEWS, 'admin-permissions.ejs'), {
      pageName: '', csrfToken: 'tok', jsonForScript: (v: unknown) => JSON.stringify(v), pageUrl: (n: string) => '/view/' + n, lockedUnless: () => '', ...call[1]
    });
    const doc = new JSDOM(html).window.document;
    expect(doc.querySelectorAll('[data-permission]')).toHaveLength(3);
    expect(doc.querySelector('[data-permission="page-edit"]')!.textContent!.replace(/\s+/g, ' ')).toContain('Allowed to admin');
    expect(doc.querySelector('[data-permission="page-read"] select[name="auditEnabled"]')!.hasAttribute('disabled')).toBe(true);
  });

  test('a caller without admin view access is refused', async () => {
    const { routes } = makeRoutes([]);
    const res = createMockRes();
    await routes.adminPermissions(createMockReq(admin), res);
    expect(res.render.mock.calls.find((c) => c[0] === 'admin-permissions')).toBeUndefined();
    expect(res.status).toHaveBeenCalledWith(403);
  });
});

describe('#1639 POST /admin/permissions', () => {
  test('switching audit on writes the custom layer through setProperty', async () => {
    const { routes, configManager } = makeRoutes(['config-manage']);
    const res = createMockRes();
    await routes.adminUpdatePermission(createMockReq(admin, { permission: 'page-read', auditEnabled: 'true', onFailure: 'continue', stepUp: 'false' }), res);
    expect(configManager.setProperty).toHaveBeenCalledWith(P, { 'page-read': { audit: { enabled: true } } }, admin);
    expect(res.redirect.mock.calls[0][0]).toContain('success=');
  });

  test('a caller without config-manage is refused and nothing is written', async () => {
    const { routes, configManager } = makeRoutes(['admin-read']);
    const res = createMockRes();
    await routes.adminUpdatePermission(createMockReq(admin, { permission: 'page-read', auditEnabled: 'true' }), res);
    expect(configManager.setProperty).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('a stale sign-in gets the step-up prompt and nothing is written', async () => {
    const { routes, configManager } = makeRoutes(['config-manage']);
    vi.spyOn(routes as unknown as { freshEnough: () => Promise<boolean> }, 'freshEnough').mockResolvedValue(false);
    const res = createMockRes();
    await routes.adminUpdatePermission(createMockReq(admin, { permission: 'page-read', auditEnabled: 'true' }), res);
    expect(configManager.setProperty).not.toHaveBeenCalled();
  });

  test('a refused change writes nothing and shows the reason', async () => {
    const { routes, configManager } = makeRoutes(['config-manage']);
    const res = createMockRes();
    await routes.adminUpdatePermission(createMockReq(admin, { permission: 'page-edit', onFailure: 'critical' }), res);
    expect(configManager.setProperty).not.toHaveBeenCalled();
    expect(decodeURIComponent(res.redirect.mock.calls[0][0])).toContain('refuse or continue');
  });

  test('switching on an event nothing emits is refused with the boot check reason', async () => {
    const { routes, configManager } = makeRoutes(['config-manage']);
    const res = createMockRes();
    await routes.adminUpdatePermission(createMockReq(admin, { permission: 'config-manage', auditEnabled: 'true' }), res);
    expect(configManager.setProperty).not.toHaveBeenCalled();
    expect(decodeURIComponent(res.redirect.mock.calls[0][0])).toContain('nothing in this build emits it');
  });

  test('an unchanged row writes nothing', async () => {
    const { routes, configManager } = makeRoutes(['config-manage']);
    const res = createMockRes();
    await routes.adminUpdatePermission(createMockReq(admin, { permission: 'page-edit', auditEnabled: 'true', onFailure: 'continue', stepUp: 'false' }), res);
    expect(configManager.setProperty).not.toHaveBeenCalled();
    expect(decodeURIComponent(res.redirect.mock.calls[0][0])).toContain('No change');
  });
});
