/**
 * #3169 second step: Admin → Configuration re-runs the setup decisions. A
 * change needs config-manage after the step-up prompt, is written through
 * ConfigurationManager.setProperty (so it is audited), and an answer left
 * blank means "leave as it is".
 */
import ejs from 'ejs';
import express from 'express';
import path from 'path';
import request from 'supertest';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import WikiRoutes from '../WikiRoutes';
import { csrfMiddleware } from '../../middleware/csrf';
import { describeRerun } from '../../services/InstallService.js';
import { TEST_PLUGIN_MANAGER } from '../../test-support/plugins';

const VIEWS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../views');
const PW = 'ngdpbase.user.security.password-min-length';
const REG = 'ngdpbase.application.registration';
const CAT = 'ngdpbase.system-category';

const admin = { username: 'admin', isAuthenticated: true, roles: ['admin'] };

const CATEGORIES = {
  general: { storageLocation: { privatestore: 'pages/vaults/{user}/default/' }, encrypt: false },
  system: { storageLocation: { defaultstore: 'pages/' } },
  journal: { storageLocation: { privatestore: 'journal/vaults/{user}/' }, encrypt: true }
};
const IN_FORCE: Record<string, unknown> = { [PW]: 6, [REG]: true, [CAT]: CATEGORIES };

const createMockReq = (body: Record<string, unknown> = {}, session: Record<string, unknown> = {}) => ({
  params: {}, query: {}, body, session: { csrfToken: 'tok', ...session }, path: '/admin/configuration',
  originalUrl: '/admin/configuration', protocol: 'http', get: vi.fn().mockReturnValue('localhost:3000'),
  xhr: false, headers: {}, userContext: admin
});

const createMockRes = () => ({
  status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis(),
  redirect: vi.fn().mockReturnThis(), render: vi.fn().mockReturnThis(), setHeader: vi.fn().mockReturnThis(), set: vi.fn().mockReturnThis()
});

/**
 * `granted` is what the policy permits now; `held` is what the person holds at all.
 * `realGuard` keeps the real freshEnough, so a session that does not hold the permission
 * reaches the handler's own refusal.
 */
function makeRoutes(granted: string[], opts: { held?: string[]; realGuard?: boolean } = {}) {
  const held = opts.held ?? granted;
  const configManager = {
    getProperty: vi.fn((key: string, def: unknown) => (key in IN_FORCE ? IN_FORCE[key] : def)),
    getCustomProperty: vi.fn(() => null),
    getDefaultProperties: () => ({ ...IN_FORCE }),
    getCustomProperties: () => ({}),
    getAllProperties: () => ({ ...IN_FORCE }),
    setProperty: vi.fn().mockResolvedValue(undefined),
    reload: vi.fn().mockResolvedValue(undefined)
  };
  const engine = {
    getManager: vi.fn((name: string) => {
      if (name === 'PluginManager') return TEST_PLUGIN_MANAGER;
      if (name === 'PolicyDecisionPoint') return { permits: vi.fn((_u: unknown, p: string) => Promise.resolve(granted.includes(p))) };
      if (name === 'ConfigurationManager') return configManager;
      return null;
    })
  };
  const routes = new WikiRoutes(engine);
  vi.spyOn(routes, 'getCommonTemplateData').mockResolvedValue({});
  if (!opts.realGuard) {
    vi.spyOn(routes as unknown as { freshEnough: () => Promise<boolean> }, 'freshEnough').mockResolvedValue(true);
  }
  vi.spyOn(routes as unknown as { createWikiContext: () => unknown }, 'createWikiContext').mockImplementation(() => ({
    userContext: admin,
    hasPermission: (p: string) => Promise.resolve(granted.includes(p)),
    holdsPermission: (p: string) => Promise.resolve(held.includes(p))
  }));
  return { routes, configManager };
}

const post = (routes: WikiRoutes, req: ReturnType<typeof createMockReq>, res = createMockRes()) =>
  (routes as unknown as { adminRerunDecisions: (a: unknown, b: unknown) => Promise<unknown> }).adminRerunDecisions(req, res).then(() => res);

const location = (res: ReturnType<typeof createMockRes>): string => decodeURIComponent(String(res.redirect.mock.calls[0][0]));

beforeEach(() => vi.clearAllMocks());

describe('POST /admin/configuration/decisions: who may (#3169)', () => {
  test('a fresh session without config-manage is refused with 403 and writes nothing', async () => {
    const { routes, configManager } = makeRoutes(['admin-read'], { held: ['admin-read'], realGuard: true });
    const res = await post(routes, createMockReq({ decision: { passwordMinLength: '12' } }));
    expect(res.status).toHaveBeenCalledWith(403);
    expect(configManager.setProperty).not.toHaveBeenCalled();
    expect(configManager.reload).not.toHaveBeenCalled();
  });

  test('a stale session gets the step-up prompt and writes nothing', async () => {
    const { routes, configManager } = makeRoutes([], { held: ['config-manage'], realGuard: true });
    const res = await post(routes, createMockReq({ decision: { passwordMinLength: '12' } }));
    expect(res.status).toHaveBeenCalledWith(403);
    expect(configManager.setProperty).not.toHaveBeenCalled();
  });

  test('freshEnough alone does not refuse: the explicit config-manage check does', async () => {
    const { routes, configManager } = makeRoutes(['admin-read']);
    const res = await post(routes, createMockReq({ decision: { passwordMinLength: '12' } }));
    expect(res.status).toHaveBeenCalledWith(403);
    expect(configManager.setProperty).not.toHaveBeenCalled();
  });
});

describe('POST /admin/configuration/decisions: what it writes (#3169)', () => {
  test('one setProperty per changed key, as the signed-in admin, then a redirect (no page rendered)', async () => {
    const { routes, configManager } = makeRoutes(['config-manage']);
    const res = await post(routes, createMockReq({ decision: { passwordMinLength: '12', selfRegistration: 'off' } }));
    expect(configManager.setProperty).toHaveBeenCalledTimes(2);
    expect(configManager.setProperty).toHaveBeenCalledWith(PW, 12, admin);
    expect(configManager.setProperty).toHaveBeenCalledWith(REG, false, admin);
    expect(res.render).not.toHaveBeenCalled();
    expect(location(res)).toMatch(/^\/admin\/configuration\?success=.*#setup-decisions$/);
  });

  test('a blank or missing answer leaves the setting as it is, not back at its default', async () => {
    const { routes, configManager } = makeRoutes(['config-manage']);
    configManager.getProperty.mockImplementation((key: string, def: unknown) => (key === PW ? 12 : key in IN_FORCE ? IN_FORCE[key] : def));
    const res = await post(routes, createMockReq({ decision: { passwordMinLength: '', encrypt: { general: '' } } }));
    expect(configManager.setProperty).not.toHaveBeenCalled();
    expect(location(res)).toContain('Nothing changed');
    const none = await post(routes, createMockReq({}));
    expect(configManager.setProperty).not.toHaveBeenCalled();
    expect(location(none)).toContain('Nothing changed');
  });

  test('an answer equal to the current value once resolved writes no key and no audit entry', async () => {
    const { routes, configManager } = makeRoutes(['config-manage']);
    configManager.getProperty.mockImplementation((key: string, def: unknown) => (key === PW ? 8 : key in IN_FORCE ? IN_FORCE[key] : def));
    await post(routes, createMockReq({ decision: { passwordMinLength: ' 8 ', selfRegistration: 'ON' } }));
    expect(configManager.setProperty).not.toHaveBeenCalled();
  });

  test('encryption changes write the category overlay, then the configuration is reloaded', async () => {
    const { routes, configManager } = makeRoutes(['config-manage']);
    await post(routes, createMockReq({ decision: { encrypt: { general: 'on', journal: 'on' } } }));
    expect(configManager.setProperty).toHaveBeenCalledTimes(1);
    expect(configManager.setProperty).toHaveBeenCalledWith(CAT, { general: { encrypt: true } }, admin);
    // setProperty keeps only the overlay in memory; a reload puts the shipped categories back under it.
    expect(configManager.reload).toHaveBeenCalledTimes(1);
  });

  test('an unknown decision id is refused and nothing is written', async () => {
    const { routes, configManager } = makeRoutes(['config-manage']);
    const res = await post(routes, createMockReq({ decision: { passwordMinLength: '12', nonsense: 'x' } }));
    expect(configManager.setProperty).not.toHaveBeenCalled();
    expect(location(res)).toContain('Unknown setup decision: nonsense');
  });

  test('one answer that fails resolve refuses the whole POST and keeps the submitted values for the screen', async () => {
    const { routes, configManager } = makeRoutes(['config-manage']);
    const req = createMockReq({ decision: { passwordMinLength: '12', selfRegistration: 'maybe' } });
    const res = await post(routes, req);
    expect(configManager.setProperty).not.toHaveBeenCalled();
    expect(location(res)).toMatch(/error=.*Self-registration/);
    expect(req.session).toMatchObject({ setupDecisionAnswers: { passwordMinLength: '12', selfRegistration: 'maybe' } });
  });
});

describe('POST /admin/configuration/decisions: CSRF (#3169)', () => {
  function appWith(routes: WikiRoutes) {
    const app = express();
    app.use(express.urlencoded({ extended: true }));
    app.use((req, _res, next) => {
      (req as unknown as { session: unknown }).session = { csrfToken: 'tok', save: (cb: () => void) => cb() };
      next();
    });
    app.use(csrfMiddleware);
    routes.registerRoutes(app);
    return app;
  }

  test('a POST without the token is refused before the handler, and writes nothing', async () => {
    const { routes, configManager } = makeRoutes(['config-manage']);
    const res = await request(appWith(routes)).post('/admin/configuration/decisions').type('form').send('decision[passwordMinLength]=12');
    expect(res.status).toBe(403);
    expect(configManager.setProperty).not.toHaveBeenCalled();
  });

  test('with the token, the nested decision[<id>] fields reach the handler', async () => {
    const { routes, configManager } = makeRoutes(['config-manage']);
    const res = await request(appWith(routes)).post('/admin/configuration/decisions').type('form').send('_csrf=tok&decision[passwordMinLength]=12');
    expect(res.status).toBe(302);
    expect(configManager.setProperty).toHaveBeenCalledWith(PW, 12, expect.anything());
  });
});

describe('GET /admin/configuration: the re-run section (#3169)', () => {
  async function get(session: Record<string, unknown> = {}, granted = ['admin-read', 'config-manage']) {
    const { routes } = makeRoutes(granted);
    const req = createMockReq({}, session);
    const res = createMockRes();
    await routes.adminConfiguration(req, res);
    return { view: res.render.mock.calls[0][1] as Record<string, unknown>, req };
  }

  test('hands the view the decisions with what is in force, and whether a backup key is set (never its value)', async () => {
    process.env.NGDPBASE_BACKUP_KEY = 'a-secret-backup-key-value';
    try {
      const { view } = await get();
      expect((view.setupDecisions as Array<{ id: string }>).map((s) => s.id)).toEqual(['passwordMinLength', 'selfRegistration', 'encrypt']);
      expect(view.backupKeySet).toBe(true);
      expect(JSON.stringify(view)).not.toContain('a-secret-backup-key-value');
    } finally {
      delete process.env.NGDPBASE_BACKUP_KEY;
    }
  });

  test('a read-only admin does not get the decisions', async () => {
    expect((await get({}, ['admin-read'])).view.setupDecisions).toBeNull();
  });

  test('after a refused submit the submitted values come back once', async () => {
    const { view, req } = await get({ setupDecisionAnswers: { passwordMinLength: '12', selfRegistration: 'maybe' } });
    expect(view.setupAnswers).toEqual({ passwordMinLength: '12', selfRegistration: 'maybe' });
    expect(req.session).not.toHaveProperty('setupDecisionAnswers');
    expect((await get()).view.setupAnswers).toEqual({});
  });
});

describe('the re-run section view (#3169)', () => {
  const steps = () => describeRerun({
    getProperty: (key: string, def?: unknown) => (key in IN_FORCE ? IN_FORCE[key] : def),
    getCustomProperty: () => null
  });
  const render = async (extra: Record<string, unknown> = {}) =>
    new JSDOM(await ejs.renderFile(path.join(VIEWS, '_setup-decisions.ejs'), {
      steps: steps(), answers: {}, csrfToken: 'tok', lockedUnless: () => '', backupKeySet: false, ...extra
    })).window.document;

  test('posts to the re-run route with the CSRF token, one input per decision', async () => {
    const doc = await render();
    const form = doc.querySelector('form[action="/admin/configuration/decisions"]');
    expect(form?.getAttribute('method')?.toLowerCase()).toBe('post');
    expect((form?.querySelector('[name="_csrf"]') as HTMLInputElement).value).toBe('tok');
    for (const id of ['passwordMinLength', 'selfRegistration']) {
      expect(doc.querySelectorAll(`[name="decision[${id}]"]`)).toHaveLength(1);
    }
    expect(doc.querySelector('[name="decision[encrypt][general]"]')).not.toBeNull();
    expect(doc.querySelector('[name="decision[encrypt][journal]"]')).not.toBeNull();
    expect(doc.querySelector('[name="decision[adminSecondFactor]"]')).toBeNull();
  });

  test('every input starts on "leave as it is", so an untouched form changes nothing', async () => {
    const doc = await render();
    const form = doc.querySelector('form[action="/admin/configuration/decisions"]') as HTMLFormElement;
    const answers = [...new (doc.defaultView as unknown as { FormData: typeof FormData }).FormData(form).entries()].filter(([k]) => String(k).startsWith('decision['));
    expect(answers).toHaveLength(4);
    expect(answers.filter(([, v]) => v !== '')).toEqual([]);
    expect(doc.body.textContent).toContain('Leave as it is');
  });

  test('submitted answers are pre-selected', async () => {
    const doc = await render({ answers: { passwordMinLength: '12', selfRegistration: 'off', encrypt: { general: 'on' } } });
    expect((doc.querySelector('[name="decision[passwordMinLength]"]') as HTMLInputElement).value).toBe('12');
    expect((doc.querySelector('[name="decision[selfRegistration]"]') as HTMLSelectElement).value).toBe('off');
    expect((doc.querySelector('[name="decision[encrypt][general]"]') as HTMLSelectElement).value).toBe('on');
    expect((doc.querySelector('[name="decision[encrypt][journal]"]') as HTMLSelectElement).value).toBe('');
  });

  test('a submitted answer is escaped, never markup', async () => {
    const doc = await render({ answers: { passwordMinLength: '"><img src=x onerror=alert(1)>' } });
    expect(doc.querySelector('img[src="x"]')).toBeNull();
  });

  test('backup encryption is reported, with no input', async () => {
    expect((await render({ backupKeySet: false })).body.textContent).toContain('NGDPBASE_BACKUP_KEY is not set');
    const doc = await render({ backupKeySet: true });
    expect(doc.body.textContent).toContain('NGDPBASE_BACKUP_KEY is set');
    expect(doc.querySelector('[name*="backup" i]')).toBeNull();
  });
});
