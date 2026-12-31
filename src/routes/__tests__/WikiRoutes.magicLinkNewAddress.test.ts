/**
 * #2708 — an emailed sign-in link to an address with no account (magic-link
 * auto-provision on): the page a browser opens first shows the confirmation
 * page, creates nothing, consumes nothing and leaves no failed-sign-in audit
 * record. The account is made on the POST. A real AuthManager and
 * MagicLinkAuthProvider behind the real routes; UserManager, the mail and the
 * audit log are stand-ins.
 */
vi.unmock('../../providers/FileCredentialsProvider');

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WikiRoutes from '../WikiRoutes';
import AuthManager from '../../managers/AuthManager';
import { TEST_PLUGIN_MANAGER } from '../../test-support/plugins';
import { CREDENTIALS_KEY_ENV } from '../../providers/BaseCredentialsProvider';

const res = () => ({
  status: vi.fn().mockReturnThis(), redirect: vi.fn().mockReturnThis(), render: vi.fn().mockReturnThis(),
  send: vi.fn().mockReturnThis(), cookie: vi.fn().mockReturnThis(), clearCookie: vi.fn().mockReturnThis()
});

const req = (extra: Record<string, unknown> = {}) => ({
  session: { save: vi.fn((cb: (e?: unknown) => void) => cb()) }, body: {}, query: {}, ip: '1.2.3.4', headers: {}, cookies: {},
  get: () => 'ua', ...extra
});

describe('emailed sign-in link to an address with no account (#2708)', () => {
  const savedKey = process.env[CREDENTIALS_KEY_ENV];
  let dir: string;
  let sent: Array<{ to: string; text: string }>;
  let accounts: Map<string, { username: string; email: string }>;
  let audited: Array<{ result: string; reason: string }>;

  const setup = async () => {
    const config: Record<string, unknown> = {
      'ngdpbase.auth.factors': [{ authproviderid: 'magic-link' }],
      'ngdpbase.auth.magic-link.enabled': true,
      'ngdpbase.auth.magic-link.auto-provision': true
    };
    const managers: Record<string, unknown> = {
      ConfigurationManager: {
        getProperty: (k: string, d: unknown) => (k in config ? config[k] : d),
        getCustomProperty: () => undefined,
        getResolvedDataPath: (k: string, d: string) => (k === 'ngdpbase.auth.credentials.file' ? path.join(dir, 'users', 'credentials.json') : d),
        isBaseUrlExplicit: () => true,
        getBaseURL: () => 'https://wiki.example.com',
        getApplicationName: () => 'Willeke Family'
      },
      PolicyDecisionPoint: { permits: () => Promise.resolve(false) },
      UserManager: {
        getUser: (u: string) => Promise.resolve(accounts.get(u)),
        getUsersByEmail: (e: string) => Promise.resolve([...accounts.values()].filter((a) => a.email === e)),
        createUser: vi.fn((u: { username: string; email: string }) => { accounts.set(u.username, { username: u.username, email: u.email }); return Promise.resolve({ username: u.username }); })
      },
      EmailManager: { isEnabled: () => true, send: (m: { to: string; text: string }) => { sent.push(m); return Promise.resolve(); }, getProviderName: () => 'test' },
      PluginManager: TEST_PLUGIN_MANAGER,
      AuditManager: {
        logAuthentication: (_c: unknown, result: string, reason: string) => { audited.push({ result, reason }); return Promise.resolve({ id: 'evt' }); },
        logAuditEvent: () => Promise.resolve('evt')
      }
    };
    const engine = { getManager: (n: string) => managers[n] ?? null };
    const authManager = new AuthManager(engine);
    await authManager.initialize();
    managers.AuthManager = authManager;
    const completeSignIn = vi.spyOn(authManager, 'completeSignIn').mockResolvedValue({});
    const r = new WikiRoutes(engine) as unknown as Record<string, (q: unknown, s: unknown) => Promise<void>>;
    (r as unknown as { getCommonTemplateData: () => Promise<Record<string, unknown>> }).getCommonTemplateData = () => Promise.resolve({});
    await authManager.initiate('magic-link', { email: 'newcomer@example.test', redirect: '/wanted' });
    const token = /token=([0-9a-f]+)/.exec(sent[0].text)[1];
    return { r, token, completeSignIn, createUser: (managers.UserManager as { createUser: ReturnType<typeof vi.fn> }).createUser };
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-2708-'));
    process.env[CREDENTIALS_KEY_ENV] = 'test-credentials-key-not-a-secret';
    sent = [];
    accounts = new Map();
    audited = [];
  });

  afterEach(() => {
    vi.useRealTimers();
    if (savedKey === undefined) delete process.env[CREDENTIALS_KEY_ENV]; else process.env[CREDENTIALS_KEY_ENV] = savedKey;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the first page shows the confirmation and makes no account', async () => {
    const { r, token, createUser } = await setup();
    const out = res();
    await r.verifyMagicLink(req({ query: { token } }), out);
    expect(out.redirect).not.toHaveBeenCalled();
    expect(out.render).toHaveBeenCalledWith('magic-link-confirm', expect.objectContaining({ token, accounts: null, newAccount: true }));
    expect(createUser).not.toHaveBeenCalled();
  });

  test('the first page leaves no failed-sign-in audit record', async () => {
    const { r, token } = await setup();
    await r.verifyMagicLink(req({ query: { token } }), res());
    expect(audited.filter((a) => a.result === 'failure')).toEqual([]);
  });

  test('opening the page again still works, because the first open consumed nothing', async () => {
    const { r, token } = await setup();
    await r.verifyMagicLink(req({ query: { token } }), res());
    const out = res();
    await r.verifyMagicLink(req({ query: { token } }), out);
    expect(out.render).toHaveBeenCalledWith('magic-link-confirm', expect.objectContaining({ newAccount: true }));
  });

  test('posting the page makes the account and signs it in', async () => {
    const { r, token, completeSignIn, createUser } = await setup();
    await r.verifyMagicLink(req({ query: { token } }), res());
    const out = res();
    await r.completeMagicLink(req({ body: { token } }), out);
    expect(createUser).toHaveBeenCalledTimes(1);
    expect(accounts.get('newcomer')).toMatchObject({ email: 'newcomer@example.test' });
    expect(completeSignIn).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ username: 'newcomer' }), expect.anything());
    expect(out.redirect).toHaveBeenCalledWith('/wanted');
  });

  test('an expired link still goes to the error', async () => {
    vi.useFakeTimers();
    const { r, token } = await setup();
    vi.setSystemTime(Date.now() + 16 * 60_000);
    const out = res();
    await r.verifyMagicLink(req({ query: { token } }), out);
    expect(out.render).not.toHaveBeenCalled();
    expect(out.redirect).toHaveBeenCalledWith('/login?error=Link+expired+or+already+used');
  });

  test('a link nobody sent goes to the error', async () => {
    const { r } = await setup();
    const out = res();
    await r.verifyMagicLink(req({ query: { token: 'f'.repeat(64) } }), out);
    expect(out.render).not.toHaveBeenCalled();
    expect(out.redirect).toHaveBeenCalledWith('/login?error=Link+expired+or+already+used');
  });
});
