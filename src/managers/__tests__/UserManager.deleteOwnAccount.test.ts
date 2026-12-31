/**
 * #2007 slice 1 — a person deletes their own account.
 *
 * The door is `UserManager.deleteOwnAccount`. It checks who is asking and that
 * the person meant it, then runs the same removal as an administrator's
 * `deleteUser`, plus the person's own profile page. Everything that can refuse
 * refuses before any role is removed or any record is written.
 *
 * Decisions: Jim, 2026-12-22 (profile page deleted on self-delete, refuse only
 * while the sole administrator); @guswillecke, 2026-12-26 (step-up, delegated
 * credentials always refused, the sole-administrator check runs first, every
 * step works for the person themselves once their roles are gone).
 */
import UserManager, { AccountDeleteRefused } from '../UserManager';
import type { PermissionSubject } from '../UserManager';

const ann = (extra: Record<string, unknown> = {}): PermissionSubject =>
  ({ username: 'ann', isAuthenticated: true, roles: ['reader'], ipAddress: '192.0.2.7', ...extra });

interface Setup {
  accounts?: Array<Record<string, unknown>>;
  admins?: string[];
  fresh?: boolean;
  profileFails?: boolean;
  notificationsFail?: boolean;
  vaultsFail?: boolean;
}

function makeManager(setup: Setup = {}) {
  const order: string[] = [];
  const events: Array<Record<string, unknown>> = [];
  const store = new Map<string, Record<string, unknown>>(
    (setup.accounts ?? [{ username: 'ann' }]).map((a) => [a.username as string, { displayName: a.username, isActive: true, ...a }])
  );
  const admins = new Set(setup.admins ?? []);
  const provider = {
    getUser: vi.fn((n: string) => Promise.resolve(store.get(n) ? { ...store.get(n) } : undefined)),
    getAllUsers: vi.fn(() => Promise.resolve(store)),
    userExists: vi.fn((n: string) => Promise.resolve(store.has(n))),
    deleteUser: vi.fn((n: string) => { order.push('account-deleted'); store.delete(n); return Promise.resolve(); })
  };
  const roleManager = {
    resolveUserRoles: vi.fn(() => Promise.resolve([...admins].includes('ann') ? ['admin'] : ['reader'])),
    hasRole: vi.fn((_c: unknown, u: string, r: string) => Promise.resolve(r === 'admin' && admins.has(u))),
    holdersOf: vi.fn((_c: unknown, r: string) => Promise.resolve(r === 'admin' ? [...admins] : [])),
    removeAllMemberships: vi.fn(() => { order.push('memberships-removed'); admins.delete('ann'); return Promise.resolve(() => Promise.resolve()); })
  };
  const auth = { closeAccess: vi.fn((_u: string, _m: string, _c: unknown) => { order.push('access-closed'); return Promise.resolve(); }) };
  const pages: Record<string, ReturnType<typeof vi.fn>> = {
    deleteUserProfilePages: vi.fn((_ctx: unknown, _u: string) => {
      order.push('profile-deleted');
      return setup.profileFails
        ? Promise.resolve({ deleted: [], failed: [{ title: 'Profile: ann', uuid: 'u', error: 'boom' }] })
        : Promise.resolve({ deleted: [{ title: 'Profile: ann', uuid: 'u' }], failed: [] });
    })
  };
  const notifications = {
    removeAccount: vi.fn((_u: string, _id: string | null) => {
      order.push('notifications-removed');
      return setup.notificationsFail ? Promise.reject(new Error('disk')) : Promise.resolve({ removed: 2, trimmed: 1 });
    })
  };
  const identities = {
    identityIdOf: vi.fn(() => Promise.resolve('urn:uuid:ann-1')),
    getByIdentifier: vi.fn(() => Promise.resolve({ '@id': 'urn:uuid:ann-1' })),
    delete: vi.fn(() => { order.push('person-deleted'); return Promise.resolve(true); })
  };
  pages.removeUserVaults = vi.fn((_ctx: unknown, _u: string) => {
    order.push('vaults-removed');
    return setup.vaultsFail ? Promise.reject(new Error('disk')) : Promise.resolve({ vaults: 2, failed: 0 });
  });
  const pdp = { permits: vi.fn(() => Promise.resolve(setup.fresh !== false)) };
  const audit = {
    logAuditEvent: vi.fn((e: Record<string, unknown>) => { order.push('audit'); events.push(e); return Promise.resolve('id'); }),
    flushAuditQueue: vi.fn(() => Promise.resolve())
  };
  const managers: Record<string, unknown> = {
    ConfigurationManager: { getProperty: vi.fn((_k: string, d: unknown) => d) },
    RoleManager: roleManager,
    AuthManager: auth,
    PageManager: pages,
    NotificationManager: notifications,
    IdentityManager: identities,
    PolicyDecisionPoint: pdp,
    AuditManager: audit
  };
  const manager = new UserManager({ getManager: (n: string) => managers[n] ?? null });
  (manager as unknown as { provider: unknown }).provider = provider;
  return { manager, order, events, store, provider, roleManager, auth, pages, notifications, identities, pdp };
}

const untouched = (t: ReturnType<typeof makeManager>) => {
  expect(t.roleManager.removeAllMemberships).not.toHaveBeenCalled();
  expect(t.provider.deleteUser).not.toHaveBeenCalled();
  expect(t.events).toEqual([]);
  expect(t.auth.closeAccess).not.toHaveBeenCalled();
  expect(t.pages.deleteUserProfilePages).not.toHaveBeenCalled();
  expect(t.store.has('ann')).toBe(true);
};

describe('UserManager.deleteOwnAccount (#2007)', () => {
  test('removes the account, closes its access as the person themselves and deletes their profile page, in order', async () => {
    const t = makeManager();
    const result = await t.manager.deleteOwnAccount(ann(), 'ann');

    expect(result).toMatchObject({ profilePages: { deleted: 1, failed: 0 } });
    expect(t.store.has('ann')).toBe(false);
    // Roles first, the record of it before the account goes, the person record last.
    expect(t.order).toEqual(['memberships-removed', 'audit', 'account-deleted', 'access-closed', 'profile-deleted', 'notifications-removed', 'vaults-removed', 'person-deleted']);
    expect(t.events[0]).toMatchObject({ eventType: 'user-delete', user: 'ann', resource: 'ann', metadata: expect.objectContaining({ username: 'ann', self: true }) });
    // closeAccess runs with the person's own context, whose roles are already gone.
    expect(t.auth.closeAccess).toHaveBeenCalledWith('ann', 'delete', expect.objectContaining({ username: 'ann' }));
    // The profile page goes through a system job that names the person, never their own context.
    const [job, who] = t.pages.deleteUserProfilePages.mock.calls[0];
    expect(who).toBe('ann');
    expect(job).toEqual(expect.objectContaining({ origin: 'boot', reason: expect.stringContaining('ann') }));
  });

  test('refuses without a fresh sign-in (the step-up permission is account-delete)', async () => {
    const t = makeManager({ fresh: false });
    await expect(t.manager.deleteOwnAccount(ann(), 'ann')).rejects.toMatchObject({ name: 'AccountDeleteRefused', code: 'sign-in-not-fresh' });
    expect(t.pdp.permits).toHaveBeenCalledWith(expect.objectContaining({ username: 'ann' }), 'account-delete');
    untouched(t);
  });

  test.each([
    ['an agent token', { viaToken: { id: 't1', name: 'bot', scopes: ['account-delete'] } }],
    ['a share link', { viaShare: { id: 's1' } }],
    ['a proxy grant', { viaProxy: { grantId: 'g1', actor: 'bob' } }]
  ])('never from %s, even when step-up is off and policy permits', async (_what, via) => {
    const t = makeManager({ fresh: true });
    await expect(t.manager.deleteOwnAccount(ann(via), 'ann')).rejects.toMatchObject({ code: 'delegated' });
    untouched(t);
  });

  test('refuses a visitor who is not signed in', async () => {
    const t = makeManager();
    await expect(t.manager.deleteOwnAccount(ann({ isAuthenticated: false }), 'ann')).rejects.toMatchObject({ code: 'not-signed-in' });
    untouched(t);
  });

  test.each([['wrong name', 'bob'], ['empty', ''], ['different case', 'ANN'], ['not a string', 42 as unknown as string]])(
    'refuses when the typed name is not the username (%s)',
    async (_what, typed) => {
      const t = makeManager({ accounts: [{ username: 'ann' }, { username: 'bob' }] });
      await expect(t.manager.deleteOwnAccount(ann(), typed)).rejects.toMatchObject({ code: 'confirmation' });
      untouched(t);
    }
  );

  test('refuses a system account', async () => {
    const t = makeManager({ accounts: [{ username: 'ann', isSystem: true }] });
    await expect(t.manager.deleteOwnAccount(ann(), 'ann')).rejects.toMatchObject({ code: 'system' });
    untouched(t);
  });

  test('refuses while the person is the only administrator and others use the site, before any role or record is touched', async () => {
    const t = makeManager({ accounts: [{ username: 'ann' }, { username: 'bob' }], admins: ['ann'] });
    const failure = await t.manager.deleteOwnAccount(ann(), 'ann').catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(AccountDeleteRefused);
    expect(failure).toMatchObject({ code: 'sole-administrator' });
    // It says what has to be handed over, in plain words.
    expect((failure as Error).message).toMatch(/only administrator/i);
    expect((failure as Error).message).toMatch(/another account/i);
    untouched(t);
  });

  test('an administrator may delete when another active account is an administrator', async () => {
    const t = makeManager({ accounts: [{ username: 'ann' }, { username: 'bob' }], admins: ['ann', 'bob'] });
    await expect(t.manager.deleteOwnAccount(ann(), 'ann')).resolves.toBeDefined();
    expect(t.store.has('ann')).toBe(false);
  });

  test('a disabled or system administrator is no hand-over', async () => {
    const t = makeManager({
      accounts: [{ username: 'ann' }, { username: 'bob', isActive: false }, { username: 'root', isSystem: true }],
      admins: ['ann', 'bob', 'root']
    });
    await expect(t.manager.deleteOwnAccount(ann(), 'ann')).rejects.toMatchObject({ code: 'sole-administrator' });
    untouched(t);
  });

  test('an administrator alone on the site may delete: nobody else relies on it', async () => {
    const t = makeManager({ accounts: [{ username: 'ann' }, { username: 'root', isSystem: true }], admins: ['ann'] });
    await expect(t.manager.deleteOwnAccount(ann(), 'ann')).resolves.toBeDefined();
  });

  test('a profile page that cannot be deleted does not undo the account delete, and the person is told', async () => {
    const t = makeManager({ profileFails: true });
    const result = await t.manager.deleteOwnAccount(ann(), 'ann');
    expect(result).toMatchObject({ profilePages: { deleted: 0, failed: 1 } });
    expect(t.store.has('ann')).toBe(false);
  });

  test('removes their notifications by identity @id and their vaults, through a system job (#3140)', async () => {
    const t = makeManager();
    const result = await t.manager.deleteOwnAccount(ann(), 'ann');

    expect(result).toMatchObject({ notifications: { removed: 2, trimmed: 1 }, vaults: { vaults: 2, failed: 0 } });
    expect(t.notifications.removeAccount).toHaveBeenCalledWith('ann', 'urn:uuid:ann-1');
    const [job, who] = t.pages.removeUserVaults.mock.calls[0];
    expect(who).toBe('ann');
    expect(job).toEqual(expect.objectContaining({ origin: 'boot', reason: expect.stringContaining('ann') }));
  });

  test('a notification or vault removal that fails does not undo the delete, and is reported', async () => {
    const t = makeManager({ notificationsFail: true, vaultsFail: true });
    const result = await t.manager.deleteOwnAccount(ann(), 'ann');
    expect(t.store.has('ann')).toBe(false);
    expect(result).toMatchObject({ notifications: { removed: 0, trimmed: 0, failed: true }, vaults: { vaults: 0, failed: 1 } });
    expect(t.order).toContain('person-deleted');
  });

  test('an administrator deleting someone else keeps their notifications and vaults (#3140)', async () => {
    const t = makeManager();
    await t.manager.deleteUser('ann', { username: 'admin', isAuthenticated: true, roles: ['admin'] });
    expect(t.notifications.removeAccount).not.toHaveBeenCalled();
    expect(t.pages.removeUserVaults).not.toHaveBeenCalled();
  });

  test('an administrator deleting someone else keeps the profile page and is unchanged (Jim, 2026-12-22)', async () => {
    const t = makeManager({ accounts: [{ username: 'ann' }] });
    await t.manager.deleteUser('ann', { username: 'admin', isAuthenticated: true, roles: ['admin'] });
    expect(t.pages.deleteUserProfilePages).not.toHaveBeenCalled();
    expect(t.events[0]).toMatchObject({ eventType: 'user-delete', user: 'admin' });
    expect((t.events[0].metadata as Record<string, unknown>).self).toBeUndefined();
  });
});
