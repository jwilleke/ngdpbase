import { promises as fs } from 'fs';
import path from 'path';
import NotificationManager from '../NotificationManager';

vi.mock('../../utils/logger', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }
}));

/**
 * #3140 (slice 4 of #2007): when a person deletes their account, the
 * notifications addressed to them go. One shared with others only loses them
 * as a recipient; one for every user is never theirs to remove.
 */
describe('NotificationManager.removeAccount (#3140)', () => {
  const tempDirs: string[] = [];
  const ids: Record<string, string> = { ann: 'urn:uuid:ann-1', bob: 'urn:uuid:bob-1' };

  const build = async () => {
    const tempDir = path.join(__dirname, 'temp', `removeaccount-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`);
    tempDirs.push(tempDir);
    await fs.mkdir(tempDir, { recursive: true });
    const managers: Record<string, unknown> = {
      ConfigurationManager: {
        getProperty: vi.fn((_k: string, d: unknown) => d),
        getResolvedDataPath: vi.fn((key: string, d: unknown) => (key === 'ngdpbase.notifications.dir' ? tempDir : d))
      },
      IdentityManager: { identityIdOf: vi.fn(async (_c: unknown, n: string) => ids[n] ?? null), canAnswer: () => false }
    };
    const mgr = new NotificationManager({ getManager: (n: string) => managers[n] });
    await mgr.initialize({});
    return { mgr, tempDir };
  };

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
  });

  test('deletes what only they were sent, trims what others share, keeps what is for everyone', async () => {
    const { mgr, tempDir } = await build();
    await mgr.createNotification({ type: 'user', title: 'only ann', message: 'm', targetUsers: ['ann'] });
    await mgr.createNotification({ type: 'user', title: 'ann and bob', message: 'm', targetUsers: ['ann', 'bob'] });
    await mgr.createNotification({ type: 'system', title: 'everyone', message: 'm', targetUsers: [] });
    await mgr.createNotification({ type: 'user', title: 'only bob', message: 'm', targetUsers: ['bob'] });

    const counts = await mgr.removeAccount('ann', ids.ann);

    expect(counts).toEqual({ removed: 1, trimmed: 1 });
    const left = mgr.getAllNotifications(true);
    expect(left.map((n) => n.title).sort()).toEqual(['ann and bob', 'everyone', 'only bob']);
    expect(left.find((n) => n.title === 'ann and bob')?.targetUsers).toEqual([ids.bob]);
    const saved = JSON.parse(await fs.readFile(path.join(tempDir, (await fs.readdir(tempDir))[0]), 'utf8'));
    expect(Object.keys(saved.notifications)).toHaveLength(3);
  });

  test('forgets their dismissals, and matches a recipient kept by username', async () => {
    const { mgr } = await build();
    const id = await mgr.createNotification({ type: 'system', title: 'everyone', message: 'm', targetUsers: [] });
    await mgr.dismissNotification(id, { username: 'ann', roles: [], isAuthenticated: true });
    await mgr.dismissNotification(id, { username: 'bob', roles: [], isAuthenticated: true });
    await mgr.createNotification({ type: 'user', title: 'by name', message: 'm', targetUsers: ['ghost'] });
    (mgr.getAllNotifications(true).find((n) => n.title === 'by name')!.targetUsers as string[]).push('ann');

    const counts = await mgr.removeAccount('ann', ids.ann);

    expect(counts).toEqual({ removed: 0, trimmed: 2 });
    expect(mgr.getAllNotifications(true).find((n) => n.title === 'everyone')?.dismissedBy).toEqual([ids.bob]);
  });

  test('with nothing addressed to them it removes nothing', async () => {
    const { mgr } = await build();
    await mgr.createNotification({ type: 'user', title: 'only bob', message: 'm', targetUsers: ['bob'] });
    expect(await mgr.removeAccount('ann', ids.ann)).toEqual({ removed: 0, trimmed: 0 });
  });
});
