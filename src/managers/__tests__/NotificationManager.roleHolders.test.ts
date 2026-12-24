import { promises as fs } from 'fs';
import path from 'path';
import NotificationManager from '../NotificationManager';
import { roleManagerOver } from './__fixtures__/roleManagerOver';

vi.mock('../../utils/logger', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }
}));

/**
 * #1969: a notice for the holders of a role the site names. The lookup is the
 * real RoleManager over role records, not a stub of `usersHolding`, which asks
 * about a permission and answers `[]` for a role name. A notice with no
 * targetUsers reaches every user, so an empty audience falls back to the
 * administrators, and with none of them nothing is created.
 */
describe('NotificationManager.notifyRoleHolders (#1969)', () => {
  const tempDirs: string[] = [];

  const people: Record<string, { '@id': string; identifier: string }> = {
    'urn:uuid:ann': { '@id': 'urn:uuid:ann', identifier: 'ann' },
    'urn:uuid:eve': { '@id': 'urn:uuid:eve', identifier: 'eve' },
    'urn:uuid:root': { '@id': 'urn:uuid:root', identifier: 'root' }
  };
  const role = (namedPosition: string, ...members: string[]) => ({
    '@id': `r-${namedPosition}`, namedPosition, organization: { '@id': 'o' }, member: members.map((m) => ({ '@id': `urn:uuid:${m}` }))
  });

  const build = async (roles: ReturnType<typeof role>[], admins: string[] | null) => {
    const tempDir = path.join(__dirname, 'temp', `roleholders-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`);
    tempDirs.push(tempDir);
    await fs.mkdir(tempDir, { recursive: true });
    const config = {
      getProperty: vi.fn((_key: string, d: unknown) => d),
      getResolvedDataPath: vi.fn((key: string, d: unknown) => (key === 'ngdpbase.notifications.dir' ? tempDir : d))
    };
    const managers: Record<string, unknown> = {
      ConfigurationManager: config,
      PolicyDecisionPoint: { usersHolding: vi.fn(async (a: string) => (a === 'admin-system' ? admins : [])) },
      IdentityManager: {
        getById: vi.fn(async (_c: unknown, id: string) => people[id] ?? null),
        identityIdOf: vi.fn(async () => null),
        canAnswer: () => false
      }
    };
    const engine = { getManager: (n: string) => managers[n] };
    managers.RoleManager = roleManagerOver(engine, { list: vi.fn(async () => roles as never) });
    const mgr = new NotificationManager(engine);
    await mgr.initialize({});
    return mgr;
  };

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
  });

  const heard = async (mgr: NotificationManager, username: string) =>
    (await mgr.getUserNotifications({ username, roles: [], isAuthenticated: true })).length;

  test('a site that names executive notifies exactly the executives, not the administrators', async () => {
    const mgr = await build([role('executive', 'eve'), role('admin', 'root')], ['root']);
    const id = await mgr.notifyRoleHolders('executive', { title: 'T', message: 'M' });
    expect(id).not.toBeNull();
    expect(await heard(mgr, 'eve')).toBe(1);
    expect(await heard(mgr, 'root')).toBe(0);
    expect(await heard(mgr, 'ann')).toBe(0);
    await mgr.shutdown();
  });

  test('nobody holds the role: the administrators are told, and no one else', async () => {
    const mgr = await build([role('executive'), role('admin', 'root')], ['root']);
    expect(await mgr.notifyRoleHolders('executive', { title: 'T', message: 'M' })).not.toBeNull();
    expect(await heard(mgr, 'root')).toBe(1);
    expect(await heard(mgr, 'ann')).toBe(0);
    await mgr.shutdown();
  });

  test('a role that does not exist falls back the same way', async () => {
    const mgr = await build([role('admin', 'root')], ['root']);
    expect(await mgr.notifyRoleHolders('no-such-role', { title: 'T', message: 'M' })).not.toBeNull();
    expect(await heard(mgr, 'root')).toBe(1);
    expect(await heard(mgr, 'ann')).toBe(0);
    await mgr.shutdown();
  });

  test('no holder and no administrator: nothing is created, since no targets would tell every user', async () => {
    for (const admins of [[], null]) {
      const mgr = await build([role('executive')], admins);
      expect(await mgr.notifyRoleHolders('executive', { title: 'T', message: 'M' })).toBeNull();
      expect(mgr.getAllNotifications(false)).toHaveLength(0);
      expect(await heard(mgr, 'ann')).toBe(0);
      await mgr.shutdown();
    }
  });

  test('an empty or blank role name is not a role: the administrators are told', async () => {
    const mgr = await build([role('admin', 'root')], ['root']);
    expect(await mgr.notifyRoleHolders('  ', { title: 'T', message: 'M' })).not.toBeNull();
    expect(await heard(mgr, 'root')).toBe(1);
    expect(await heard(mgr, 'ann')).toBe(0);
    await mgr.shutdown();
  });
});
