/**
 * #1698 first step — the administrator's side of account recovery, at the door.
 *
 * - The administrator's "New Password" for another person's account is gone:
 *   the update route refuses it, whatever the form sends. Their own is kept.
 * - The three recovery actions need `user-edit` with a fresh sign-in, are
 *   rate-limited per administrator (429 with Retry-After, nothing done), and
 *   answer with plain words; the answer to sending a link never holds the link.
 * - After a recovery link the setup page may REPLACE the password, only in
 *   the session the link signed in, and only once.
 */
import WikiRoutes, { recoveryRateLimiter } from '../WikiRoutes';

const res = () => ({
  status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), redirect: vi.fn().mockReturnThis(),
  send: vi.fn().mockReturnThis(), render: vi.fn().mockReturnThis(), set: vi.fn().mockReturnThis(), type: vi.fn().mockReturnThis()
});

const HOLDS_USER_EDIT = new Set(['admin']);

function routes(overrides: Record<string, unknown> = {}) {
  const pdp = {
    holds: vi.fn((s: { username: string }, a: string) => Promise.resolve(['user-edit', 'user-read'].includes(a) && HOLDS_USER_EDIT.has(s.username) || a === 'account-security' || a === 'profile-manage')),
    permits: vi.fn((s: { username: string }, a: string) => Promise.resolve(['user-edit', 'user-read'].includes(a) && HOLDS_USER_EDIT.has(s.username) || a === 'account-security' || a === 'profile-manage'))
  };
  const userManager = {
    updateUser: vi.fn(() => Promise.resolve({ username: 'alice' })),
    isEmailShared: vi.fn(() => Promise.resolve(false)),
    setFirstPassword: vi.fn(() => Promise.resolve(true)),
    getUser: vi.fn(() => Promise.resolve({ username: 'alice', displayName: 'Alice' })),
    hasPassword: vi.fn(() => Promise.resolve(true))
  };
  const authManager = {
    stampSessionGeneration: vi.fn(() => Promise.resolve()),
    unlockVaults: vi.fn(() => Promise.resolve(undefined)),
    endSessionsFor: vi.fn(() => Promise.resolve()),
    removeCredentialFor: vi.fn(() => Promise.resolve(true)),
    sendRecoveryLink: vi.fn(() => Promise.resolve({ outcome: 'sent', invitation: { id: 'i1', username: 'alice' } })),
    ...overrides
  };
  const managers: Record<string, unknown> = {
    ConfigurationManager: { getProperty: (_k: string, d: unknown) => d },
    PolicyDecisionPoint: pdp,
    UserManager: userManager,
    AuthManager: authManager,
    AuditManager: { logAuditEvent: () => Promise.resolve('a'), flushAuditQueue: () => Promise.resolve() }
  };
  const engine = { getManager: vi.fn((n: string) => managers[n] ?? null) };
  const r = new WikiRoutes(engine) as unknown as Record<string, (q: unknown, s: unknown) => Promise<void>>;
  return { r, userManager, authManager };
}

const req = (username: string, extra: Record<string, unknown> = {}) => ({
  session: { username, isAuthenticated: true, csrfToken: 't', save: (cb: () => void) => cb(), ...((extra.session as object) ?? {}) },
  body: {}, ip: '192.0.2.1', headers: {}, query: {}, params: { username: 'alice' }, method: 'POST', originalUrl: '/x',
  get: () => undefined,
  userContext: { username, roles: ['reader'], isAuthenticated: true, signIn: { fresh: true } },
  ...extra
});

beforeEach(() => recoveryRateLimiter.reset());

describe('the administrator cannot type a password for another person (#1698)', () => {
  test('a password for someone else\'s account is refused and nothing is changed', async () => {
    const { r, userManager } = routes();
    const out = res();
    await r.adminUpdateUser(req('admin', { body: { displayName: 'Alice B', password: 'chosen-by-admin' } }), out);
    expect(out.status).toHaveBeenCalledWith(400);
    expect(JSON.stringify(out.json.mock.calls)).toMatch(/recovery link/i);
    expect(userManager.updateUser).not.toHaveBeenCalled();
  });

  test('the rest of the form still saves for someone else, with no password in it', async () => {
    const { r, userManager } = routes();
    const out = res();
    await r.adminUpdateUser(req('admin', { body: { displayName: 'Alice B' } }), out);
    expect(userManager.updateUser).toHaveBeenCalledWith('alice', { displayName: 'Alice B' }, expect.anything());
    expect(out.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  test('the administrator\'s own password still changes, and keeps their session', async () => {
    const { r, userManager, authManager } = routes();
    const out = res();
    await r.adminUpdateUser(req('admin', { params: { username: 'admin' }, body: { password: 'my-own-new-one' } }), out);
    expect(userManager.updateUser).toHaveBeenCalledWith('admin', expect.objectContaining({ password: 'my-own-new-one' }), expect.anything());
    expect(authManager.stampSessionGeneration).toHaveBeenCalled();
  });
});

describe('the recovery actions (#1698)', () => {
  test('send link: the reason goes to the manager, the answer is plain words and holds no link', async () => {
    const { r, authManager } = routes();
    const out = res();
    await r.adminSendRecoveryLink(req('admin', { body: { reason: 'lost her phone' } }), out);
    expect(authManager.sendRecoveryLink).toHaveBeenCalledWith(expect.objectContaining({ username: 'admin' }), 'alice', 'lost her phone');
    const [target] = out.redirect.mock.calls[0] as [string];
    expect(target).toMatch(/^\/admin\/users\/alice\/edit\?success=/);
    expect(target).not.toMatch(/invitation|token|\?t=/i);
  });

  test('send link: a refusal is shown in the manager\'s words', async () => {
    const { r } = routes({ sendRecoveryLink: vi.fn(() => Promise.resolve({ outcome: 'refused', reason: 'The account has no email address to send a link to.' })) });
    const out = res();
    await r.adminSendRecoveryLink(req('admin', { body: { reason: 'x' } }), out);
    expect(out.redirect).toHaveBeenCalledWith(`/admin/users/alice/edit?error=${encodeURIComponent('The account has no email address to send a link to.')}#recovery`);
  });

  test('someone without user-edit reaches nothing', async () => {
    const { r, authManager } = routes();
    for (const action of ['adminSendRecoveryLink', 'adminEndSessions', 'adminRemoveCredential'] as const) {
      await r[action](req('vera', { body: { reason: 'x' }, params: { username: 'alice', id: 'c1' } }), res());
    }
    expect(authManager.sendRecoveryLink).not.toHaveBeenCalled();
    expect(authManager.endSessionsFor).not.toHaveBeenCalled();
    expect(authManager.removeCredentialFor).not.toHaveBeenCalled();
  });

  test('every action is rate-limited per administrator: the next one is a 429 with Retry-After and does nothing', async () => {
    const { r, authManager } = routes();
    for (let i = 0; i < 20; i++) await r.adminEndSessions(req('admin', { body: { reason: 'x' } }), res());
    expect(authManager.endSessionsFor).toHaveBeenCalledTimes(20);
    const out = res();
    await r.adminSendRecoveryLink(req('admin', { body: { reason: 'x' } }), out);
    expect(out.status).toHaveBeenCalledWith(429);
    expect(out.set).toHaveBeenCalledWith('Retry-After', expect.any(String));
    expect(authManager.sendRecoveryLink).not.toHaveBeenCalled();
  });
});

describe('the setup page after a recovery link (#1698)', () => {
  const setup = { newPassword: 'a-brand-new-password', confirmPassword: 'a-brand-new-password' };

  test('the session the link signed in may replace the password, once', async () => {
    const { r, userManager, authManager } = routes();
    const request = req('alice', { body: setup, session: { recoverySetup: true } });
    await r.accountSetupPassword(request, res());
    expect(userManager.setFirstPassword).toHaveBeenCalledWith('alice', 'a-brand-new-password', expect.anything(), { replace: true });
    expect(authManager.stampSessionGeneration).toHaveBeenCalled();
    expect(request.session.recoverySetup).toBeUndefined();
  });

  test('any other session may not replace a password through the setup page', async () => {
    const { r, userManager } = routes();
    await r.accountSetupPassword(req('alice', { body: setup }), res());
    expect(userManager.setFirstPassword).toHaveBeenCalledWith('alice', 'a-brand-new-password', expect.anything(), { replace: false });
  });

  test('the page says it is a recovery, and shows the vault note', async () => {
    const { r } = routes({ passkeyRelyingParty: () => null, hasCredential: () => false, userMayUseProvider: () => Promise.resolve(false) });
    const out = res();
    vi.spyOn(r as never as { getCommonTemplateData: () => Promise<unknown> }, 'getCommonTemplateData').mockResolvedValue({});
    await r.accountSetupPage(req('alice', { method: 'GET', session: { recoverySetup: true } }), out);
    expect(out.render).toHaveBeenCalledWith('account-setup', expect.objectContaining({ recovery: true }));
  });
});
