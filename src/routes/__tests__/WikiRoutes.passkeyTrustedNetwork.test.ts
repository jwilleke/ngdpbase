/**
 * #2780 — the two passkey-enrolment routes skip the step-up only when
 * AuthManager gives a trusted-network grant; without one they ask for a fresh
 * sign-in as before.
 */
import WikiRoutes from '../WikiRoutes';

const res = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), redirect: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis(), render: vi.fn().mockReturnThis(), set: vi.fn().mockReturnThis(), setHeader: vi.fn().mockReturnThis() });
const GRANT = { network: '192.168.11.0/24', address: '192.168.11.2' };

function routes(grant: unknown) {
  const authManager = {
    stepUpNeeded: vi.fn(() => true),
    passkeyRegistrationOptions: vi.fn().mockResolvedValue({ challenge: 'r1' }),
    passkeyRegister: vi.fn().mockResolvedValue({ id: 'cred-1', credentialId: 'x' }),
    trustedNetworkEnrolment: vi.fn(() => grant),
    recordTrustedNetworkEnrolment: vi.fn().mockResolvedValue(undefined),
    askForFreshSignIn: vi.fn().mockResolvedValue({ reauth: '/auth/reauth?next=%2Fprofile' }),
    requiredAalFor: vi.fn(() => 2)
  };
  const managers: Record<string, unknown> = {
    AuthManager: authManager,
    // policy grants account-security; only freshness refuses (permits false, holds true)
    PolicyDecisionPoint: { permits: vi.fn(() => Promise.resolve(false)), holds: vi.fn(() => Promise.resolve(true)) },
    AuditManager: { logAuditEvent: vi.fn().mockResolvedValue('a') },
    ConfigurationManager: { getProperty: (_k: string, d: unknown) => d, getResolvedDataPath: () => '/nonexistent/ngdpbase-3340/pages' },
    UserManager: { getUser: vi.fn().mockResolvedValue({ username: 'jim' }) }
  };
  const engine = { getManager: vi.fn((n: string) => managers[n] ?? null) };
  const r = new WikiRoutes(engine) as unknown as Record<string, (q: unknown, s: unknown) => Promise<void>>;
  return { r, authManager };
}

const req = (extra: Record<string, unknown> = {}) => ({
  session: { username: 'jim', isAuthenticated: true, save: vi.fn((cb: () => void) => cb()) }, body: { response: { id: 'x' }, label: 'Phone' }, ip: '192.168.11.2', headers: {}, query: {}, params: {},
  method: 'GET', originalUrl: '/auth/passkey/register/options', get: () => 'ua',
  userContext: { username: 'jim', roles: ['vault-owner'], stepUpRoles: ['admin'], isAuthenticated: true },
  ...extra
});

describe('passkey enrolment routes on a trusted network (#2780)', () => {
  test('options: a grant skips the step-up, hands the grant on and audits its use', async () => {
    const { r, authManager } = routes(GRANT);
    const out = res();
    await r.passkeyRegisterOptions(req(), out);
    expect(out.json).toHaveBeenCalledWith({ challenge: 'r1' });
    expect(authManager.passkeyRegistrationOptions).toHaveBeenCalledWith(expect.anything(), 'jim', expect.any(String), GRANT, undefined);
    expect(authManager.recordTrustedNetworkEnrolment).toHaveBeenCalledWith(expect.anything(), GRANT, 'options');
    expect(authManager.askForFreshSignIn).not.toHaveBeenCalled();
  });

  test('options: a plain editor, not an admin, gets the same leave (Jim, 2026-12-16)', async () => {
    const { r, authManager } = routes(GRANT);
    const out = res();
    const editor = { username: 'molly', roles: ['vault-owner', 'editor'], isAuthenticated: true };
    await r.passkeyRegisterOptions(req({ userContext: editor, session: { username: 'molly', isAuthenticated: true, save: vi.fn((cb: () => void) => cb()) } }), out);
    expect(authManager.trustedNetworkEnrolment).toHaveBeenCalledWith(expect.anything(), editor);
    expect(authManager.passkeyRegistrationOptions).toHaveBeenCalledWith(expect.anything(), 'molly', expect.any(String), GRANT, undefined);
    expect(authManager.recordTrustedNetworkEnrolment).toHaveBeenCalledWith(expect.anything(), GRANT, 'options');
    expect(authManager.askForFreshSignIn).not.toHaveBeenCalled();
  });

  test('options: no grant keeps today\'s step-up and enrols nothing', async () => {
    const { r, authManager } = routes(null);
    const out = res();
    await r.passkeyRegisterOptions(req(), out);
    expect(authManager.askForFreshSignIn).toHaveBeenCalled();
    expect(authManager.passkeyRegistrationOptions).not.toHaveBeenCalled();
    expect(authManager.recordTrustedNetworkEnrolment).not.toHaveBeenCalled();
  });

  test('verify: a grant stores the passkey, and no grant asks for a fresh sign-in', async () => {
    const withGrant = routes(GRANT);
    const s = { username: 'jim', isAuthenticated: true, passkeyChallenge: { value: 'r1', purpose: 'register', expires: Date.now() + 60_000 }, save: vi.fn((cb: () => void) => cb()) };
    const out = res();
    await withGrant.r.passkeyRegisterVerify(req({ session: s, method: 'POST' }), out);
    expect(out.json).toHaveBeenCalledWith({ ok: true, id: 'cred-1', state: 'added' });
    expect(withGrant.authManager.passkeyRegister).toHaveBeenCalledWith(expect.anything(), 'jim', { id: 'x' }, 'r1', 'Phone', GRANT);
    expect(withGrant.authManager.recordTrustedNetworkEnrolment).toHaveBeenCalledWith(expect.anything(), GRANT, 'verify');

    const without = routes(null);
    await without.r.passkeyRegisterVerify(req({ method: 'POST' }), res());
    expect(without.authManager.passkeyRegister).not.toHaveBeenCalled();
    expect(without.authManager.askForFreshSignIn).toHaveBeenCalled();
  });
});
