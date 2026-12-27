/**
 * #1698 — the account-side steps of administrator recovery: ending an
 * account's sessions without touching its password, marking an email that
 * someone else changed (the start of the cooling-off), and letting the
 * person, signed in by a recovery link, replace the password they lost.
 * Real UserManager over an in-memory provider; roles, policy and audit are
 * stand-ins.
 */
import UserManager from '../UserManager';
import type { ActorContext } from '../../context/ActorContext';
import { jobContextFromSystem } from '../../context/JobContext';

const ADMIN = { username: 'admin', isAuthenticated: true, roles: ['admin'] } as ActorContext;
const ALICE = { username: 'alice', isAuthenticated: true, roles: ['reader'] } as ActorContext;

function makeManager(opts: { selfEmail?: boolean } = {}) {
  const store = new Map<string, Record<string, unknown>>([
    ['alice', { username: 'alice', email: 'alice@example.com', displayName: 'Alice', password: 'scrypt$old', isActive: true, sessionGeneration: 2 }]
  ]);
  const provider = {
    getUser: (n: string) => Promise.resolve(store.get(n)),
    getAllUsers: () => Promise.resolve(store),
    updateUser: (n: string, u: Record<string, unknown>) => { store.set(n, u); return Promise.resolve(); },
    userExists: (n: string) => Promise.resolve(store.has(n))
  };
  const managers: Record<string, unknown> = {
    ConfigurationManager: { getProperty: (_k: string, d: unknown) => d },
    RoleManager: {
      applyRoleDiff: () => Promise.resolve(),
      resolveUserRoles: () => Promise.resolve([]),
      hasRole: () => Promise.resolve(false)
    },
    PolicyDecisionPoint: { permits: (_s: unknown, action: string) => Promise.resolve(action === 'user-edit' || action === 'account-security' || (opts.selfEmail === true && action === 'profile-manage')) },
    PolicyInformationPoint: { isSystemPrincipal: () => false }
  };
  const manager = new UserManager({ getManager: (n: string) => managers[n] ?? null });
  (manager as unknown as { provider: unknown }).provider = provider;
  return { manager, store };
}

describe('UserManager.endSessions (#1698)', () => {
  test('raises the session generation and leaves the password alone', async () => {
    const { manager, store } = makeManager();
    expect(await manager.endSessions('alice')).toBe(true);
    expect(store.get('alice')).toMatchObject({ sessionGeneration: 3, password: 'scrypt$old' });
    expect(store.get('alice').passwordChangedAt).toBeUndefined();
  });

  test('false for an account that does not exist', async () => {
    const { manager } = makeManager();
    expect(await manager.endSessions('nobody')).toBe(false);
  });
});

describe('an email changed by someone else is marked (#1698)', () => {
  test('an administrator changing it stamps emailChangedByAdminAt', async () => {
    const { manager, store } = makeManager();
    await manager.updateUser('alice', { email: 'other@example.net' }, ADMIN);
    expect(Date.parse(String(store.get('alice').emailChangedByAdminAt))).toBeGreaterThan(Date.now() - 5000);
  });

  test('a person\'s own confirmed change, saved by the system for the link, does not stamp it', async () => {
    const { manager, store } = makeManager();
    const confirmed = jobContextFromSystem('system', 'confirm the new email of account alice by the link sent to it (#2073)');
    await manager.updateUser('alice', { email: 'other@example.net' }, confirmed);
    expect(store.get('alice').email).toBe('other@example.net');
    expect(store.get('alice').emailChangedByAdminAt).toBeUndefined();
  });

  test('a person changing their own email does not stamp it, whatever the letter case of the name', async () => {
    const { manager, store } = makeManager({ selfEmail: true });
    await manager.updateUser('alice', { email: 'other@example.net' }, { ...ALICE, username: 'Alice' } as ActorContext);
    expect(store.get('alice').email).toBe('other@example.net');
    expect(store.get('alice').emailChangedByAdminAt).toBeUndefined();
  });

  test('a change of something else leaves it unset', async () => {
    const { manager, store } = makeManager();
    await manager.updateUser('alice', { displayName: 'Alice B' }, ADMIN);
    expect(store.get('alice').emailChangedByAdminAt).toBeUndefined();
  });

  test('a request body cannot set or clear it', async () => {
    const { manager, store } = makeManager();
    await manager.updateUser('alice', { displayName: 'Alice B', emailChangedByAdminAt: '2020-01-01T00:00:00Z' }, ADMIN);
    expect(store.get('alice').emailChangedByAdminAt).toBeUndefined();
    await manager.updateUser('alice', { email: 'other@example.net' }, ADMIN);
    const stamped = store.get('alice').emailChangedByAdminAt;
    await manager.updateUser('alice', { emailChangedByAdminAt: '' }, ADMIN);
    expect(store.get('alice').emailChangedByAdminAt).toBe(stamped);
  });
});

describe('setFirstPassword with replace (#1698)', () => {
  test('refused for an account that has a password unless replace is asked for', async () => {
    const { manager, store } = makeManager();
    expect(await manager.setFirstPassword('alice', 'a-new-password-1', ALICE)).toBe(false);
    expect(store.get('alice').password).toBe('scrypt$old');
    expect(await manager.setFirstPassword('alice', 'a-new-password-1', ALICE, { replace: true })).toBe(true);
    expect(store.get('alice').password).not.toBe('scrypt$old');
    // The change ends the account's other sessions, as any password change does.
    expect(store.get('alice').sessionGeneration).toBe(3);
  });

  test('replace does not let anyone but the person do it', async () => {
    const { manager, store } = makeManager();
    expect(await manager.setFirstPassword('alice', 'a-new-password-1', ADMIN, { replace: true })).toBe(false);
    expect(store.get('alice').password).toBe('scrypt$old');
  });
});
