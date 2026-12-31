/**
 * #2708 — an emailed sign-in link to an address with no account (auto-provision
 * on): the GET shows the confirmation page without creating the account or
 * consuming the token, and without the false `authentication-failed` entry that
 * `authenticate()` writes for a name with no stored account.
 */
import WikiRoutes from '../WikiRoutes';

const res = () => ({
  status: vi.fn().mockReturnThis(), redirect: vi.fn().mockReturnThis(), render: vi.fn().mockReturnThis(),
  send: vi.fn().mockReturnThis(), cookie: vi.fn().mockReturnThis(), clearCookie: vi.fn().mockReturnThis()
});

function routes(pending: string | null) {
  const authManager = {
    getAccountChoices: vi.fn(() => null),
    pendingNewAccount: vi.fn(() => pending),
    authenticate: vi.fn(() => Promise.resolve({ success: false })),
    provisionIfNew: vi.fn(() => Promise.resolve(true)),
    consumeToken: vi.fn(() => true)
  };
  const audit = { logAuditEvent: vi.fn(() => Promise.resolve('a')) };
  const managers: Record<string, unknown> = {
    AuthManager: authManager,
    UserManager: { getUser: vi.fn() },
    ConfigurationManager: { getProperty: (_k: string, d: unknown) => d },
    AuditManager: audit
  };
  const r = new WikiRoutes({ getManager: (n: string) => managers[n] ?? null }) as unknown as Record<string, (q: unknown, s: unknown) => Promise<void>>;
  (r as unknown as { getCommonTemplateData: () => Promise<Record<string, unknown>> }).getCommonTemplateData = () => Promise.resolve({});
  return { r, authManager, audit };
}

const req = (extra: Record<string, unknown> = {}) => ({
  session: {}, body: {}, query: {}, ip: '1.2.3.4', headers: {}, cookies: {}, get: () => 'ua', ...extra
});

describe('emailed sign-in link to a new address (#2708)', () => {
  test('the GET shows the confirmation page and creates, consumes and audits nothing', async () => {
    const { r, authManager, audit } = routes('newbie');
    const out = res();
    await r.verifyMagicLink(req({ query: { token: 't1' } }), out);
    expect(out.redirect).not.toHaveBeenCalled();
    expect(out.render).toHaveBeenCalledWith('magic-link-confirm', expect.objectContaining({
      token: 't1', username: 'newbie', accounts: null, newAccount: true
    }));
    expect(authManager.provisionIfNew).not.toHaveBeenCalled();
    expect(authManager.consumeToken).not.toHaveBeenCalled();
    expect(authManager.authenticate).not.toHaveBeenCalled();
    expect(audit.logAuditEvent).not.toHaveBeenCalled();
  });

  test('a token that is not a pending new account still goes to authenticate and is refused', async () => {
    const { r, authManager } = routes(null);
    const out = res();
    await r.verifyMagicLink(req({ query: { token: 'dead' } }), out);
    expect(authManager.authenticate).toHaveBeenCalled();
    expect(out.redirect).toHaveBeenCalledWith('/login?error=Link+expired+or+already+used');
  });
});
