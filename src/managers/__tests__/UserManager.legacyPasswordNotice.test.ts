/**
 * Admin notice for accounts still on a legacy password hash (#1628).
 *
 * `UserManager.accountsWithLegacyPassword` names the accounts whose stored
 * password is still a pre-#1042 hash, and never hands out the hash itself.
 * The admin dashboard shows them and drops the notice once none remain.
 */
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';
import { JSDOM } from 'jsdom';
import UserManager from '../UserManager';
import { hashPassword } from '../../utils/passwordHash';
import WikiRoutes from '../../routes/WikiRoutes';

const LEGACY_SALT = 'amdwiki-salt';
// A pre-#1042 stored value: SHA-256 of 'pw-one' plus the legacy instance salt, computed once
// outside the test so the test itself does not hash a password with SHA-256.
const LEGACY_PW_ONE = 'e4a07f3ba4790218994a8af36f679acb132a70df081de5d4969cfad0ad89eb3b';

interface StoredUser {
  username: string;
  displayName?: string;
  password?: string;
  isActive: boolean;
  isExternal?: boolean;
}

function makeStore(users: Record<string, StoredUser>) {
  const managers: Record<string, unknown> = {
    ConfigurationManager: {
      getProperty: vi.fn((k: string, d: unknown) => (k === 'ngdpbase.user.security.passwordsalt' ? LEGACY_SALT : d))
    }
  };
  const engine = { getManager: vi.fn((name: string) => managers[name] ?? null) };
  const manager = new UserManager(engine) as unknown as { provider: unknown } & Pick<UserManager, 'accountsWithLegacyPassword' | 'upgradePasswordHash'>;
  manager.provider = {
    getUser: vi.fn((name: string) => Promise.resolve(users[name] ? { ...users[name] } : null)),
    updateUser: vi.fn((name: string, updated: StoredUser) => {
      users[name] = { ...updated };
      return Promise.resolve(users[name]);
    }),
    getAllUsers: vi.fn(() => Promise.resolve(new Map(Object.entries(users))))
  };
  managers.UserManager = manager;
  return { manager, users };
}

beforeEach(() => vi.clearAllMocks());

describe('UserManager.accountsWithLegacyPassword (#1628)', () => {
  test('names only the accounts whose stored password is a legacy hash', async () => {
    const { manager } = makeStore({
      olduser: { username: 'olduser', displayName: 'Old User', password: LEGACY_PW_ONE, isActive: true },
      newuser: { username: 'newuser', displayName: 'New User', password: await hashPassword('pw-two'), isActive: true },
      sso: { username: 'sso', displayName: 'SSO User', password: '', isActive: true, isExternal: true },
      invited: { username: 'invited', isActive: true }
    });

    expect(await manager.accountsWithLegacyPassword()).toEqual([{ username: 'olduser', displayName: 'Old User' }]);
  });

  test('never returns the stored hash', async () => {
    const hash = LEGACY_PW_ONE;
    const { manager } = makeStore({
      olduser: { username: 'olduser', password: hash, isActive: true }
    });

    const found = await manager.accountsWithLegacyPassword();
    expect(found).toHaveLength(1);
    expect(JSON.stringify(found)).not.toContain(hash);
    expect(Object.keys(found[0]).sort()).toEqual(['displayName', 'username']);
  });

  test('clears once the legacy account signs in and its hash is upgraded', async () => {
    const { manager, users } = makeStore({
      olduser: { username: 'olduser', displayName: 'Old User', password: LEGACY_PW_ONE, isActive: true }
    });

    expect(await manager.accountsWithLegacyPassword()).toHaveLength(1);
    // What PasswordAuthProvider does after a successful sign-in with a legacy hash (#1042).
    // Signing in here instead would send the test password through the legacy SHA-256 check,
    // which CodeQL reports as an insecure password hash.
    await manager.upgradePasswordHash('olduser', await hashPassword('pw-one'), true);
    expect(users.olduser.password?.startsWith('scrypt$')).toBe(true);
    expect(await manager.accountsWithLegacyPassword()).toEqual([]);
  });

  test('is empty when the provider is not initialized', async () => {
    const engine = { getManager: vi.fn(() => null) };
    const manager = new UserManager(engine);
    expect(await manager.accountsWithLegacyPassword()).toEqual([]);
  });
});

const VIEWS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../views');
const admin = { username: 'admin', isAuthenticated: true, roles: ['admin'] };

async function dashboard(legacy: Array<{ username: string; displayName: string }>): Promise<Document> {
  const engine = {
    maintenance: { has: () => false, reasons: () => [] },
    getManager: vi.fn((name: string) => {
      if (name === 'UserManager') return {
        getUsers: async () => [],
        hasPermission: async () => true,
        accountsWithLegacyPassword: async () => legacy
      };
      if (name === 'ConfigurationManager') return { getProperty: vi.fn((_k: string, def: unknown) => def), getResolvedDataPath: vi.fn(() => os.tmpdir()) };
      if (name === 'PageManager') return { getAllPages: async () => [] };
      return null;
    })
  };
  const routes = new WikiRoutes(engine) as unknown as Record<string, unknown> & { adminDashboard(req: unknown, res: unknown): Promise<void> };
  routes.createWikiContext = () => ({ userContext: admin, hasPermission: async () => true });
  routes.hasAdminViewAccess = async () => true;
  routes.getCommonTemplateData = async () => ({});
  const res = {
    status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis(),
    render: vi.fn().mockReturnThis(), redirect: vi.fn().mockReturnThis(), setHeader: vi.fn().mockReturnThis()
  };
  await routes.adminDashboard({ session: { csrfToken: 't' }, userContext: admin, query: {}, path: '/admin', originalUrl: '/admin', get: () => 'localhost' }, res);
  const data = res.render.mock.calls[0][1] as Record<string, unknown>;
  const html = await ejs.renderFile(path.join(VIEWS, 'admin-dashboard.ejs'), {
    pageName: '', title: 'Admin', csrfToken: 't', lockedUnless: () => '', currentUser: { displayName: 'Admin', username: 'admin' }, capabilities: {},
    jsonForScript: (v: unknown) => JSON.stringify(v), pageUrl: (n: string) => `/view/${n}`,
    ...data,
    can: () => true
  });
  return new JSDOM(html).window.document;
}

describe('the legacy password notice on /admin (#1628)', () => {
  test('says how many accounts still use an old password format and lists them', async () => {
    const doc = await dashboard([
      { username: 'olduser', displayName: 'Old User' },
      { username: 'older', displayName: 'Older User' }
    ]);
    const notice = doc.querySelector('#legacy-password-notice');
    expect(notice).not.toBeNull();
    expect(notice!.textContent).toContain('2 accounts still use an old password format');
    const links = [...notice!.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(links).toContain('/admin/users/olduser/edit');
    expect(links).toContain('/admin/users/older/edit');
    expect(notice!.querySelector('[onclick], [onchange]')).toBeNull();
  });

  test('uses the singular for one account', async () => {
    const doc = await dashboard([{ username: 'olduser', displayName: 'Old User' }]);
    expect(doc.querySelector('#legacy-password-notice')!.textContent).toContain('1 account still uses an old password format');
  });

  test('is not shown when no account has a legacy hash', async () => {
    const doc = await dashboard([]);
    expect(doc.querySelector('#legacy-password-notice')).toBeNull();
  });
});
