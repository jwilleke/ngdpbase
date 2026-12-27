/**
 * The Shared folders screen under /admin (#2126, epic #1775 decision 8):
 * GET /admin/shared-folders lists the folders and who may read and file in
 * each; POST /admin/shared-folders makes one; POST
 * /admin/shared-folders/:folder/access sets who may read and file. Admins
 * only (`admin-system`); an access change also asks `config-manage`, the
 * fresh sign-in every configuration write asks. Every create and access
 * change is recorded. The screen's data is rendered through the real view.
 *
 * A real SharedFolderManager over a per-test mkdtemp folder (removed
 * afterwards, never a data/ tree) and a random server key, and the real
 * PolicyEvaluator's matching; the configuration, ConsentManager, the PDP,
 * AuthManager's step-up answer and the audit sink are stand-ins.
 *
 * Sabotaged once each (then restored):
 * - the admin-system check in adminSharedFolderAccess (skipped): the
 *   non-admin test went red on the access route;
 * - the admin-system check in adminSharedFolders (skipped): the non-admin
 *   test went red on the screen;
 * - the config-manage check in adminSharedFolderAccess (skipped): the stale
 *   sign-in and agent token tests went red (the manager still refused, but
 *   with an error redirect, not the reauth prompt);
 * - `p.subjects` renamed in the view: the render test went red.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';
import WikiRoutes from '../WikiRoutes';
import SharedFolderManager from '../../managers/SharedFolderManager';
import PolicyEvaluator from '../../managers/PolicyEvaluator';
import type { Policy } from '../../types/Policy';
import { SHARED_FOLDERS_KEY_ENV } from '../../utils/sharedFoldersKey';

type Res = {
  render: ReturnType<typeof vi.fn>;
  redirect: ReturnType<typeof vi.fn>;
  status: ReturnType<typeof vi.fn>;
  setHeader: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  json: ReturnType<typeof vi.fn>;
};
const newRes = (): Res => {
  const res = { render: vi.fn(), redirect: vi.fn(), setHeader: vi.fn(), set: vi.fn(), send: vi.fn(), json: vi.fn() } as unknown as Res;
  res.status = vi.fn(() => res);
  return res;
};

const ROLES = { admin: {}, editor: {}, reader: {}, 'vault-owner': {}, anonymous: {} };

const VIEW = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../views/admin-shared-folders.ejs');
/** The view without its header and footer includes, which need the whole page's data. */
const TEMPLATE = fs.readFileSync(VIEW, 'utf8').replace(/<%- include\('(header|footer)'[^%]*%>/g, '');

describe('the Shared folders screen under /admin (#2126)', () => {
  let dir: string;
  let routes: WikiRoutes;
  let folders: SharedFolderManager;
  let audited: Array<Record<string, unknown>>;
  let custom: Record<string, unknown>;
  let setProperty: ReturnType<typeof vi.fn>;
  let renderError: ReturnType<typeof vi.fn>;
  /** The signed-in subject of each request: an admin unless a test says otherwise. */
  let subject: { username: string; roles: string[]; isAuthenticated: boolean; viaToken?: unknown };
  /** Whether the sign-in is fresh: the PDP permits the step-up permission `config-manage`. */
  let fresh: boolean;
  /** The site turned shared folders off (#3066). */
  let off: boolean;
  /** The policies in force, as the PDP lists them. */
  let inForce: Policy[];
  const savedKey = process.env[SHARED_FOLDERS_KEY_ENV];
  const ann = { username: 'ann', roles: ['admin'], isAuthenticated: true };
  const rita = { username: 'rita', roles: ['editor'], isAuthenticated: true };
  const isAdmin = (s: { roles: string[] }): boolean => s.roles.includes('admin');
  /** The PDP's answer: admin-system to an admin; config-manage to one with a fresh sign-in, never to an agent token. */
  const permits = (s: { roles: string[]; viaToken?: unknown }, a: string): boolean =>
    isAdmin(s) && (a === 'admin-system' || (a === 'config-manage' && fresh && !s.viaToken));

  const req = (body: Record<string, unknown> = {}, params: Record<string, string> = {}, query: Record<string, string> = {}) => ({
    method: 'POST',
    originalUrl: '/admin/shared-folders',
    body: { _csrf: 't', ...body },
    params,
    query,
    userContext: subject,
    session: { csrfToken: 't', username: subject.username },
    protocol: 'https',
    headers: {},
    get: () => undefined
  }) as never;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-folders-admin-routes-'));
    process.env[SHARED_FOLDERS_KEY_ENV] = randomBytes(32).toString('base64');
    audited = [];
    custom = {};
    subject = ann;
    fresh = true;
    off = false;
    inForce = [];
    setProperty = vi.fn(async (k: string, v: unknown) => { if (v === undefined) delete custom[k]; else custom[k] = v; });
    const managers: Record<string, unknown> = {
      ConsentManager: { documents: vi.fn(async () => [{ id: 'w', version: '1' }]), pendingFor: vi.fn(async () => []) },
      ConfigurationManager: {
        getProperty: (k: string, d: unknown) => (k === 'ngdpbase.roles.definitions' ? ROLES : k === 'ngdpbase.shared-folders.enabled' && off ? false : d),
        getCustomProperty: (k: string) => custom[k] ?? null,
        setProperty,
        getResolvedDataPath: (k: string, d: string) => (k === 'ngdpbase.shared-folders.storagedir' ? dir : k === 'ngdpbase.page.provider.filesystem.storagedir' ? path.join(dir, 'pages') : d)
      },
      PolicyDecisionPoint: {
        permits: async (s: { roles: string[] }, a: string) => permits(s, a),
        policies: () => inForce
      },
      // AuthManager.askForFreshSignIn's answer: a person goes to the prompt; a delegated credential is refused.
      AuthManager: {
        askForFreshSignIn: vi.fn(async (_r: unknown, u: { viaToken?: unknown }, permission: string) => (u?.viaToken
          ? { permission, delegated: true, error: 'This needs a fresh sign-in by the person; a token cannot give one' }
          : { permission, delegated: false, error: 'A fresh sign-in is needed', reauth: '/auth/reauth?next=%2Fadmin%2Fshared-folders' }))
      },
      AuditManager: { logAuditEvent: vi.fn(async (e: Record<string, unknown>) => { audited.push(e); return 'id'; }), flushAuditQueue: vi.fn(async () => {}) }
    };
    const engine = { getManager: (name: string) => managers[name] ?? null };
    managers.PolicyEvaluator = new PolicyEvaluator(engine);
    folders = new SharedFolderManager(engine);
    await folders.initialize();
    managers.SharedFolderManager = folders;
    const { token, words } = await folders.prepareRecoveryWords(ann);
    await folders.saveRecoveryWords(ann, token, words.join(' '));
    await folders.createFolder(ann, 'finance');
    audited.length = 0;
    routes = new WikiRoutes(engine);
    vi.spyOn(routes, 'createWikiContext').mockImplementation(() => ({
      userContext: subject,
      hasPermission: async (p: string) => permits(subject, p),
      holdsPermission: async (p: string) => isAdmin(subject) && (p === 'admin-system' || p === 'config-manage')
    }) as never);
    vi.spyOn(routes, 'getCommonTemplateData').mockResolvedValue({ csrfToken: 't' });
    renderError = vi.spyOn(routes, 'renderError').mockResolvedValue(undefined);
  });

  afterEach(() => {
    // Only this test's own mkdtemp folder.
    fs.rmSync(dir, { recursive: true, force: true });
    if (savedKey === undefined) delete process.env[SHARED_FOLDERS_KEY_ENV]; else process.env[SHARED_FOLDERS_KEY_ENV] = savedKey;
  });

  describe('a non-admin is refused on every route; nothing is made, written or recorded', () => {
    const routesUnderTest: Array<[string, (r: WikiRoutes, res: Res) => Promise<unknown>]> = [
      ['GET /admin/shared-folders', (r, res) => r.adminSharedFolders(req(), res)],
      ['POST /admin/shared-folders', (r, res) => r.adminSharedFoldersMake(req({ name: 'payroll' }), res)],
      ['POST /admin/shared-folders/:folder/access', (r, res) => r.adminSharedFolderAccess(req({ read: ['editor'], file: 'editor' }, { folder: 'finance' }), res)],
      ['POST /admin/shared-folders/:folder/remove', (r, res) => r.adminSharedFolderRemove(req({}, { folder: 'finance' }), res)],
      ['POST /admin/shared-folders/:folder/encrypt', (r, res) => r.adminSharedFolderEncrypt(req({}, { folder: 'finance' }), res)]
    ];

    test.each(routesUnderTest)('%s, signed in without admin-system: 403', async (_name, call) => {
      subject = rita;
      const res = newRes();
      await call(routes, res);
      expect(renderError).toHaveBeenCalledWith(expect.anything(), res, 403, 'Access Denied', expect.stringContaining('admin-system'));
      expect(res.render).not.toHaveBeenCalled();
      expect(res.redirect).not.toHaveBeenCalled();
      expect(folders.folderNames()).toEqual(['finance']);
      expect(setProperty).not.toHaveBeenCalled();
      expect(audited).toEqual([]);
    });

    test.each(routesUnderTest)('%s, anonymous: sent to sign in', async (_name, call) => {
      subject = { username: 'Anonymous', roles: ['anonymous'], isAuthenticated: false };
      const res = newRes();
      await call(routes, res);
      expect(res.redirect).toHaveBeenCalledWith(expect.stringMatching(/^\/login\?redirect=/));
      expect(res.render).not.toHaveBeenCalled();
      expect(folders.folderNames()).toEqual(['finance']);
      expect(setProperty).not.toHaveBeenCalled();
      expect(audited).toEqual([]);
    });
  });

  test('the screen lists each folder with who may read and file, and the roles to choose from (never anonymous); never cached', async () => {
    await folders.setFolderAccess(ann, 'finance', { read: ['editor'], file: [] });
    const res = newRes();
    await routes.adminSharedFolders(req({}, {}, { success: 'Saved' }), res);
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(res.render).toHaveBeenCalledWith('admin-shared-folders', expect.objectContaining({
      folders: [{ name: 'finance', read: ['editor'], file: [], others: [] }],
      roles: ['admin', 'editor', 'reader', 'vault-owner'],
      wordsConfirmed: true,
      unavailable: null,
      success: 'Saved'
    }));
  });

  test('the view renders what the route gives it: ticks, roles, and the other policies, a policy for everyone named so', async () => {
    await folders.setFolderAccess(ann, 'finance', { read: ['editor'], file: [] });
    inForce = [
      { id: 'shared-folder-admin', name: 'Admins', effect: 'allow', subjects: [{ type: 'role', value: 'admin' }], resources: [{ type: 'shared-folder', pattern: 'shared/*' }], actions: ['shared-folder-read', 'shared-folder-file'] },
      { id: 'open-to-all', name: 'Open', effect: 'allow', resources: [{ type: 'shared-folder', pattern: 'shared/*' }], actions: ['shared-folder-read'] },
      { id: 'lock-all', name: 'Lock', effect: 'deny', subjects: [{ type: 'role', value: 'reader' }], resources: [{ type: 'shared-folder', pattern: 'shared/*' }], actions: ['*'] }
    ];
    const res = newRes();
    await routes.adminSharedFolders(req(), res);
    expect(renderError).not.toHaveBeenCalled();
    const [, data] = res.render.mock.calls[0] as [string, Record<string, unknown>];
    const html = ejs.render(TEMPLATE, { ...data, lockedUnless: () => '' }, { filename: VIEW });
    expect(html).toContain('action="/admin/shared-folders/finance/access"');
    expect(html).toMatch(/name="read" value="editor" aria-label="editor may read \/shared\/finance" checked>/);
    expect(html).toMatch(/name="read" value="reader" aria-label="reader may read \/shared\/finance">/);
    expect(html).not.toContain('value="anonymous"');
    expect(html).toContain('<code>shared-folder-admin</code> (Admins): gives shared-folder-read and shared-folder-file to role:admin');
    expect(html).toContain('<code>open-to-all</code> (Open): gives shared-folder-read to everyone, including anonymous visitors');
    expect(html).toContain('<code>lock-all</code> (Lock): denies shared-folder-read and shared-folder-file to role:reader');
    expect(html).not.toContain('no role');
    expect(html).toContain('name="_csrf" value="t"');
  });

  test('the view marks a policy under the screen\'s id that the screen did not write', async () => {
    inForce = [{ id: 'shared-folder-access-finance-read', name: 'An add-on\'s', effect: 'deny', subjects: [{ type: 'role', value: 'editor' }], resources: [{ type: 'shared-folder', pattern: 'shared/finance' }], actions: ['shared-folder-read'] }];
    const res = newRes();
    await routes.adminSharedFolders(req(), res);
    const [, data] = res.render.mock.calls[0] as [string, Record<string, unknown>];
    const html = ejs.render(TEMPLATE, { ...data, lockedUnless: () => '' }, { filename: VIEW });
    expect(html).toContain('<code>shared-folder-access-finance-read</code> (An add-on&#39;s): denies shared-folder-read to role:editor');
    expect(html).toContain('saving access here is refused until it is renamed or removed');
  });

  test('making a folder records it, and comes back to the screen', async () => {
    const res = newRes();
    await routes.adminSharedFoldersMake(req({ name: ' Payroll ' }), res);
    expect(folders.folderNames()).toEqual(['finance', 'payroll']);
    expect(audited.map((e) => e.eventType)).toContain('shared-folder-create');
    expect(audited.find((e) => e.eventType === 'shared-folder-create')).toMatchObject({ user: 'ann', resource: 'shared/payroll' });
    expect(res.redirect).toHaveBeenCalledWith(expect.stringMatching(/^\/admin\/shared-folders\?success=/));
  });

  test('a folder that cannot be made says why, and nothing is recorded', async () => {
    const res = newRes();
    await routes.adminSharedFoldersMake(req({ name: 'finance' }), res);
    expect(res.redirect).toHaveBeenCalledWith(expect.stringMatching(/^\/admin\/shared-folders\?error=.*already%20exists/));
    expect(audited).toEqual([]);
  });

  test('Admin → Backup\'s form still makes a folder, and goes back to Admin → Backup', async () => {
    const res = newRes();
    await routes.adminSharedFoldersCreate(req({ name: 'payroll' }), res);
    expect(folders.folderNames()).toContain('payroll');
    expect(res.redirect).toHaveBeenCalledWith(expect.stringMatching(/^\/admin\/backup\?success=.*#shared-folders-key$/));
  });

  test('setting access writes the folder\'s policies and records the change, one role or many', async () => {
    const res = newRes();
    await routes.adminSharedFolderAccess(req({ read: ['editor', 'reader'], file: 'editor' }, { folder: 'finance' }), res);
    expect(res.redirect).toHaveBeenCalledWith(expect.stringMatching(/^\/admin\/shared-folders\?success=/));
    expect(await folders.folderAccess(ann as never, 'finance')).toMatchObject({ read: ['editor', 'reader'], file: ['editor'] });
    expect(audited).toHaveLength(1);
    expect(audited[0]).toMatchObject({
      eventType: 'shared-folder-access-change',
      user: 'ann',
      resource: 'shared/finance',
      metadata: expect.objectContaining({ before: { read: [], file: [] }, after: { read: ['editor', 'reader'], file: ['editor'] } })
    });
  });

  test('an access change without a fresh sign-in goes to the prompt, and comes back; nothing written or recorded', async () => {
    fresh = false;
    const res = newRes();
    await routes.adminSharedFolderAccess(req({ read: 'editor' }, { folder: 'finance' }), res);
    expect(res.redirect).toHaveBeenCalledWith('/auth/reauth?next=%2Fadmin%2Fshared-folders');
    expect(renderError).not.toHaveBeenCalled();
    expect(setProperty).not.toHaveBeenCalled();
    expect(audited).toEqual([]);
  });

  test('an agent token holding admin-system and config-manage is refused, with no prompt; nothing written or recorded', async () => {
    subject = { ...ann, viaToken: { id: 'tok', name: 'agent', scopes: ['admin-system', 'config-manage'] } };
    const res = newRes();
    await routes.adminSharedFolderAccess(req({ read: 'editor' }, { folder: 'finance' }), res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.redirect).not.toHaveBeenCalled();
    expect(setProperty).not.toHaveBeenCalled();
    expect(audited).toEqual([]);
  });

  test('no box ticked takes the folder\'s policies away, and is recorded', async () => {
    await folders.setFolderAccess(ann, 'finance', { read: ['editor'], file: ['editor'] });
    audited.length = 0;
    const res = newRes();
    await routes.adminSharedFolderAccess(req({}, { folder: 'finance' }), res);
    expect(await folders.folderAccess(ann as never, 'finance')).toMatchObject({ read: [], file: [] });
    expect(custom).not.toHaveProperty('ngdpbase.access.policies');
    expect(audited).toHaveLength(1);
    expect(audited[0]).toMatchObject({ eventType: 'shared-folder-access-change', metadata: expect.objectContaining({ after: { read: [], file: [] } }) });
  });

  test('a role that is not there, anonymous, or a folder that is not there: refused, said why, nothing written or recorded', async () => {
    for (const [body, folder] of [[{ read: 'ghost' }, 'finance'], [{ read: 'anonymous' }, 'finance'], [{ read: 'editor' }, 'nowhere']] as const) {
      const res = newRes();
      await routes.adminSharedFolderAccess(req(body, { folder }), res);
      expect(res.redirect).toHaveBeenCalledWith(expect.stringMatching(/^\/admin\/shared-folders\?error=/));
    }
    expect(setProperty).not.toHaveBeenCalled();
    expect(audited).toEqual([]);
  });

  describe('removing an empty folder (#3066)', () => {
    test('removes it, records it, and comes back to the screen', async () => {
      const res = newRes();
      await routes.adminSharedFolderRemove(req({}, { folder: 'finance' }), res);
      expect(folders.folderNames()).toEqual([]);
      expect(audited.map((e) => [e.eventType, e.user, e.resource])).toEqual([['shared-folder-remove', 'ann', 'shared/finance']]);
      expect(res.redirect).toHaveBeenCalledWith(expect.stringMatching(/^\/admin\/shared-folders\?success=.*finance/));
    });

    test('takes the screen\'s access policies for the folder away with it, so a new folder of that name starts closed', async () => {
      await folders.setFolderAccess(ann, 'finance', { read: ['editor'], file: ['editor'] });
      audited.length = 0;
      await routes.adminSharedFolderRemove(req({}, { folder: 'finance' }), newRes());
      expect(custom).not.toHaveProperty('ngdpbase.access.policies');
      expect(folders.folderNames()).toEqual([]);
      expect(audited.map((e) => e.eventType)).toContain('shared-folder-remove');
    });

    test('a folder with pages in it is refused, said why, and kept', async () => {
      const place = path.join(dir, 'pages', 'vaults', 'shared-folders', 'finance');
      fs.writeFileSync(path.join(place, 'Budget.md'), 'x');
      const res = newRes();
      await routes.adminSharedFolderRemove(req({}, { folder: 'finance' }), res);
      expect(res.redirect).toHaveBeenCalledWith(expect.stringMatching(/^\/admin\/shared-folders\?error=.*not%20empty/));
      expect(folders.folderNames()).toEqual(['finance']);
      expect(audited).toEqual([]);
    });

    test('without a fresh sign-in it goes to the prompt; nothing is removed or recorded', async () => {
      fresh = false;
      const res = newRes();
      await routes.adminSharedFolderRemove(req({}, { folder: 'finance' }), res);
      expect(res.redirect).toHaveBeenCalledWith('/auth/reauth?next=%2Fadmin%2Fshared-folders');
      expect(folders.folderNames()).toEqual(['finance']);
      expect(audited).toEqual([]);
    });

    test('works with shared folders off', async () => {
      off = true;
      const res = newRes();
      await routes.adminSharedFolderRemove(req({}, { folder: 'finance' }), res);
      expect(folders.folderNames()).toEqual([]);
      expect(res.redirect).toHaveBeenCalledWith(expect.stringMatching(/^\/admin\/shared-folders\?success=/));
    });

    test('the screen has a Remove form for each folder, with its own button', async () => {
      const res = newRes();
      await routes.adminSharedFolders(req(), res);
      const [, data] = res.render.mock.calls[0] as [string, Record<string, unknown>];
      const html = ejs.render(TEMPLATE, { ...data, lockedUnless: () => '' }, { filename: VIEW });
      expect(html).toContain('action="/admin/shared-folders/finance/remove"');
      expect(html).toContain('Remove this folder');
    });
  });

  describe('encrypting the files that are not encrypted (#3100)', () => {
    const place = (): string => path.join(dir, 'pages', 'vaults', 'shared-folders', 'finance');
    const htmlOf = async (): Promise<string> => {
      const res = newRes();
      await routes.adminSharedFolders(req(), res);
      const [, data] = res.render.mock.calls[0] as [string, Record<string, unknown>];
      return ejs.render(TEMPLATE, { ...data, lockedUnless: () => '' }, { filename: VIEW });
    };

    test('a folder holding a file in the clear shows Needs attention with the count and the one button', async () => {
      fs.writeFileSync(path.join(place(), 'Budget.md'), 'in the clear');
      fs.mkdirSync(path.join(place(), 'versions'));
      fs.writeFileSync(path.join(place(), 'versions', 'v1.md'), 'in the clear');
      const html = await htmlOf();
      expect(html).toContain('data-folder-badge="needs-attention"');
      expect(html).toContain('Needs attention');
      expect(html).toContain('2 files are not encrypted');
      expect(html).toContain('action="/admin/shared-folders/finance/encrypt"');
      expect(html).toContain('Encrypt these files');
      expect(html).toMatch(/action="\/admin\/shared-folders\/finance\/encrypt"[^]*name="_csrf"/);
    });

    test('an encrypted folder with nothing in the clear shows Encrypted and no button', async () => {
      const html = await htmlOf();
      expect(html).toContain('data-folder-badge="encrypted"');
      expect(html).not.toContain('Needs attention');
      expect(html).not.toContain('/encrypt"');
    });

    test('a folder with a key whose store.json is missing shows Needs attention and the button, with no files to count', async () => {
      fs.rmSync(path.join(place(), 'store.json'));
      const html = await htmlOf();
      expect(html).toContain('data-folder-badge="needs-attention"');
      expect(html).toContain('action="/admin/shared-folders/finance/encrypt"');
    });

    test('a store.json that cannot be read shows Needs attention and no button, and says what to do in plain words', async () => {
      fs.writeFileSync(path.join(place(), 'store.json'), '{ not json');
      const html = await htmlOf();
      expect(html).toContain('data-folder-badge="needs-attention"');
      expect(html).not.toContain('/encrypt"');
      const note = html.match(/data-folder-attention="([^"]*)"/)?.[1] ?? '';
      expect(note).toMatch(/whoever runs the server/);
    });

    test('the words on the screen never name a key or store.json', async () => {
      fs.writeFileSync(path.join(place(), 'Budget.md'), 'in the clear');
      const html = await htmlOf();
      const attention = html.match(/<div class="[^"]*shared-folder-attention[^]*?<\/form>/)?.[0] ?? '';
      expect(attention).not.toBe('');
      expect(attention).not.toMatch(/store\.json|\bkey\b|dekWrap/i);
    });

    test('the button seals the folder, records it, and comes back to the screen', async () => {
      fs.writeFileSync(path.join(place(), 'Budget.md'), 'in the clear');
      const res = newRes();
      await routes.adminSharedFolderEncrypt(req({}, { folder: 'finance' }), res);
      expect(res.redirect).toHaveBeenCalledWith(expect.stringMatching(/^\/admin\/shared-folders\?success=.*finance/));
      expect(fs.readFileSync(path.join(place(), 'Budget.md')).includes(Buffer.from('in the clear'))).toBe(false);
      expect(audited.map((e) => [e.eventType, e.user, e.resource])).toEqual([['shared-folder-seal', 'ann', 'shared/finance']]);
      expect((await folders.folderEncryption('finance')).state).toBe('encrypted');
    });

    test('a folder that cannot be sealed is refused, said why in plain words, and left as it was', async () => {
      fs.writeFileSync(path.join(place(), 'Budget.md'), 'in the clear');
      fs.writeFileSync(path.join(place(), 'store.json'), '{ not json');
      const res = newRes();
      await routes.adminSharedFolderEncrypt(req({}, { folder: 'finance' }), res);
      expect(res.redirect).toHaveBeenCalledWith(expect.stringMatching(/^\/admin\/shared-folders\?error=/));
      expect(fs.readFileSync(path.join(place(), 'Budget.md'), 'utf8')).toBe('in the clear');
      expect(audited).toEqual([]);
    });
  });

  describe('shared folders turned off (#3066)', () => {
    test('the screen says they are off, offers no way to make a folder, and still lists the folders to remove', async () => {
      off = true;
      const res = newRes();
      await routes.adminSharedFolders(req(), res);
      expect(res.render).toHaveBeenCalledWith('admin-shared-folders', expect.objectContaining({ off: true }));
      const [, data] = res.render.mock.calls[0] as [string, Record<string, unknown>];
      const html = ejs.render(TEMPLATE, { ...data, lockedUnless: () => '' }, { filename: VIEW });
      expect(html).toContain('id="shared-folders-off"');
      expect(html).toMatch(/Shared folders are turned off on this site/);
      expect(html).not.toContain('id="shared-folders-make"');
      expect(html).not.toContain('shared-folders-words-needed');
      expect(html).toContain('action="/admin/shared-folders/finance/remove"');
    });

    test('on, the screen does not say so', async () => {
      const res = newRes();
      await routes.adminSharedFolders(req(), res);
      const [, data] = res.render.mock.calls[0] as [string, Record<string, unknown>];
      expect(data.off).toBe(false);
      const html = ejs.render(TEMPLATE, { ...data, lockedUnless: () => '' }, { filename: VIEW });
      expect(html).not.toContain('shared-folders-off');
    });

    test('a folder cannot be made from either form', async () => {
      off = true;
      for (const make of [routes.adminSharedFoldersMake.bind(routes), routes.adminSharedFoldersCreate.bind(routes)]) {
        const res = newRes();
        await make(req({ name: 'payroll' }), res);
        expect(res.redirect).toHaveBeenCalledWith(expect.stringMatching(/error=.*turned%20off/i));
      }
      expect(folders.folderNames()).toEqual(['finance']);
      expect(audited).toEqual([]);
    });

    test('/shared lists no folder and says they are off; a folder\'s own page is a 404', async () => {
      off = true;
      const res = newRes();
      await routes.sharedFoldersPage(req(), res);
      expect(res.render).toHaveBeenCalledWith('shared-folder', expect.objectContaining({ off: true, folders: [] }));
      const missing = newRes();
      await routes.sharedFolderPage(req({}, { folder: 'finance' }), missing);
      expect(renderError).toHaveBeenCalledWith(expect.anything(), missing, 404, 'Not Found', expect.anything());
    });
  });
});
