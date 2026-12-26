/**
 * #2007 slice 1 — POST /profile/delete-account.
 *
 * - `account-delete` is the door: a stale sign-in is sent to confirm it is the
 *   person first, and nothing reaches UserManager; a role without it is refused.
 * - The typed username and the signed-in person's subject go to
 *   `UserManager.deleteOwnAccount`, which decides everything else.
 * - A refusal comes back on the profile page in the manager's own words and
 *   the session stays; success ends the session and lands on the sign-in page.
 * - The app-wide CSRF guard refuses the post without the form's token.
 */
import WikiRoutes from '../WikiRoutes';
import { AccountDeleteRefused } from '../../managers/UserManager';
import AuthManager from '../../managers/AuthManager';
import { csrfMiddleware } from '../../middleware/csrf';

const res = () => ({
  status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), redirect: vi.fn().mockReturnThis(),
  send: vi.fn().mockReturnThis(), render: vi.fn().mockReturnThis(), set: vi.fn().mockReturnThis(), type: vi.fn().mockReturnThis()
});

interface Subj { username: string; roles: string[]; isAuthenticated: boolean; signIn?: { fresh: boolean } }
/** Who holds `account-delete`. It needs a fresh sign-in. */
const HOLDS = new Set(['ann']);

function routes(deleteOwnAccount: (s: Subj, typed: string) => Promise<unknown>) {
  const pdp = {
    holds: vi.fn((s: Subj, a: string) => Promise.resolve(a === 'account-delete' && HOLDS.has(s.username))),
    permits: vi.fn((s: Subj, a: string) => Promise.resolve(a === 'account-delete' && HOLDS.has(s.username) && s.signIn?.fresh === true))
  };
  const userManager = { deleteOwnAccount: vi.fn(deleteOwnAccount) };
  const managers: Record<string, unknown> = {
    ConfigurationManager: { getProperty: (_k: string, d: unknown) => d },
    PolicyDecisionPoint: pdp,
    UserManager: userManager,
    AuditManager: { logAuditEvent: () => Promise.resolve('a'), flushAuditQueue: () => Promise.resolve() }
  };
  const engine = { getManager: vi.fn((n: string) => managers[n] ?? null) };
  // A real AuthManager answers the step-up: the way to the confirm-it-is-you page is its own.
  managers.AuthManager = new AuthManager(engine);
  const r = new WikiRoutes(engine) as unknown as { deleteOwnAccountRoute(q: unknown, s: unknown): Promise<void> };
  return { r, userManager };
}

const req = (username: string, body: Record<string, unknown>, fresh = true) => {
  const session = { username, isAuthenticated: true, csrfToken: 't', destroy: vi.fn((cb: (e?: unknown) => void) => cb()) };
  return {
    session, body, ip: '192.0.2.1', headers: {}, query: {}, params: {}, method: 'POST', originalUrl: '/profile/delete-account',
    get: (h: string) => (h === 'referer' ? 'https://site.example.com/profile' : undefined),
    userContext: { username, roles: ['reader'], isAuthenticated: true, ...(fresh ? { signIn: { fresh: true } } : {}) }
  };
};

describe('#2007 slice 1 — POST /profile/delete-account', () => {
  test('a fresh sign-in and the typed name delete the account, end the session and land on the sign-in page', async () => {
    const { r, userManager } = routes(() => Promise.resolve({ profilePages: { deleted: 1, failed: 0 } }));
    const request = req('ann', { confirmUsername: 'ann' });
    const out = res();
    await r.deleteOwnAccountRoute(request, out);
    expect(userManager.deleteOwnAccount).toHaveBeenCalledWith(expect.objectContaining({ username: 'ann' }), 'ann');
    expect(request.session.destroy).toHaveBeenCalled();
    expect(out.redirect).toHaveBeenCalledWith(`/login?success=${encodeURIComponent('Your account and your profile page were deleted.')}`);
  });

  test('a profile page that could not be deleted is said plainly; the account is still gone', async () => {
    const { r } = routes(() => Promise.resolve({ profilePages: { deleted: 0, failed: 1 } }));
    const out = res();
    await r.deleteOwnAccountRoute(req('ann', { confirmUsername: 'ann' }), out);
    expect(out.redirect).toHaveBeenCalledWith(expect.stringMatching(/^\/login\?success=.*profile%20page%20could%20not%20be%20deleted/));
  });

  test('a stale sign-in is sent to confirm it is the person first, and nothing is deleted', async () => {
    const { r, userManager } = routes(() => Promise.resolve({ profilePages: { deleted: 1, failed: 0 } }));
    const request = req('ann', { confirmUsername: 'ann' }, false);
    const out = res();
    await r.deleteOwnAccountRoute(request, out);
    expect(out.redirect).toHaveBeenCalledWith('/auth/reauth?next=%2Fprofile');
    expect(userManager.deleteOwnAccount).not.toHaveBeenCalled();
    expect(request.session.destroy).not.toHaveBeenCalled();
  });

  test('a role without account-delete is refused at the door', async () => {
    const { r, userManager } = routes(() => Promise.resolve({ profilePages: { deleted: 0, failed: 0 } }));
    const out = res();
    await r.deleteOwnAccountRoute(req('vera', { confirmUsername: 'vera' }), out);
    expect(userManager.deleteOwnAccount).not.toHaveBeenCalled();
    expect(out.redirect).not.toHaveBeenCalledWith(expect.stringMatching(/^\/login/));
  });

  test('a refusal is shown on the profile page in the manager\'s words and the session stays', async () => {
    const { r } = routes(() => Promise.reject(new AccountDeleteRefused('sole-administrator', 'You are the only administrator. Make another account an administrator, then delete this one.')));
    const request = req('ann', { confirmUsername: 'ann' });
    const out = res();
    await r.deleteOwnAccountRoute(request, out);
    expect(out.redirect).toHaveBeenCalledWith(`/profile?error=${encodeURIComponent('You are the only administrator. Make another account an administrator, then delete this one.')}#delete-account`);
    expect(request.session.destroy).not.toHaveBeenCalled();
  });

  test('an unexpected failure is plain words, never the error text, and the session stays', async () => {
    const { r } = routes(() => Promise.reject(new Error('ENOENT: /secret/path')));
    const request = req('ann', { confirmUsername: 'ann' });
    const out = res();
    await r.deleteOwnAccountRoute(request, out);
    const [target] = out.redirect.mock.calls[0] as [string];
    expect(target).toMatch(/^\/profile\?error=.*#delete-account$/);
    expect(decodeURIComponent(target)).not.toContain('/secret/path');
    expect(request.session.destroy).not.toHaveBeenCalled();
  });

  test('a missing or non-text typed name reaches the manager as given, which refuses it', async () => {
    const { r, userManager } = routes(() => Promise.reject(new AccountDeleteRefused('confirmation', 'Type your username exactly to confirm.')));
    await r.deleteOwnAccountRoute(req('ann', {}), res());
    expect(userManager.deleteOwnAccount).toHaveBeenCalledWith(expect.anything(), '');
  });

  test('the CSRF guard refuses the post without the form\'s token', () => {
    const out = res();
    const next = vi.fn();
    csrfMiddleware({ ...req('ann', { confirmUsername: 'ann' }), path: '/profile/delete-account', get: () => undefined }, out, next);
    expect(next).not.toHaveBeenCalled();
    expect(out.status).toHaveBeenCalledWith(403);
  });
});
