/**
 * #1997 — a good backup marks earlier backup-failure notifications resolved.
 *
 * A failure ("Backups are not working", "A backup is incomplete") followed by a
 * good backup leaves no unresolved backup-failure notice; the notice itself is
 * kept, naming the backup that resolved it. A failure after that success raises
 * a new notice, other notifications are untouched, and a failure while
 * resolving never turns the good backup into a failed one.
 *
 * Real BackupManager, FileBackupProvider and NotificationManager on files in a
 * mkdtemp directory; each test removes only that directory.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import BackupManager, { BACKUPS_NOT_WORKING_TITLE } from '../BackupManager';
import NotificationManager from '../NotificationManager';
import { BACKUP_KEY_ENV, backupKeyFingerprint } from '../../utils/backupKey';

const CTX = { username: 'admin', roles: ['admin'], isAuthenticated: true, ipAddress: '203.0.113.7' };
const INCOMPLETE_TITLE = 'A backup is incomplete';

describe('a good backup resolves earlier backup-failure notifications (#1997)', () => {
  let dir: string;
  let props: Record<string, unknown>;
  let bm: BackupManager;
  let nm: NotificationManager;
  let extraManagers: Record<string, unknown>;
  const savedKey = process.env[BACKUP_KEY_ENV];

  const backups = () => path.join(dir, 'backups');

  async function start(): Promise<void> {
    const managers: Record<string, unknown> = {
      ConfigurationManager: {
        getProperty: (k: string, d: unknown) => (k in props ? props[k] : d),
        getResolvedDataPath: (k: string, d: string) => {
          if (k === 'ngdpbase.backup.directory') return backups();
          if (k === 'ngdpbase.notifications.dir') return path.join(dir, 'fast', 'notifications');
          if (k === 'ngdpbase.backup.health-file') return path.join(dir, 'fast', 'backup-health.json');
          return path.join(dir, 'fast', path.basename(d));
        },
        getInstanceDataFolder: () => path.join(dir, 'fast'),
        setProperty: async (k: string, v: unknown) => { props[k] = v; }
      },
      PolicyDecisionPoint: { usersHolding: async (a: string) => (a === 'admin-system' ? ['admin'] : []) },
      BackgroundJobManager: {
        registerJob: () => undefined,
        registerMaintenance: () => undefined,
        scheduledJobView: async () => null
      }
    };
    const engine = {
      getManager: (n: string) => (n === 'NotificationManager' ? nm : managers[n] ?? extraManagers[n] ?? null),
      getRegisteredManagers: () => [...Object.keys(managers).filter((n) => n !== 'ConfigurationManager' && n !== 'BackgroundJobManager'), ...Object.keys(extraManagers)]
    };
    nm = new NotificationManager(engine);
    await nm.initialize({});
    bm = new BackupManager(engine);
    managers.BackupManager = bm;
    await bm.initialize();
  }

  const all = () => nm.getAllNotifications(true);
  const active = () => nm.getAllNotifications(false);
  const titled = (list: ReturnType<typeof all>, title: string) => list.filter((n) => n.title === title);
  const failWrites = () => {
    const provider = (bm as unknown as { provider: { writeBackup: (n: string, d: Buffer) => Promise<string> } }).provider;
    const original = provider.writeBackup.bind(provider);
    provider.writeBackup = async () => { throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }); };
    return () => { provider.writeBackup = original; };
  };

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-1997-'));
    const key = randomBytes(24).toString('base64');
    process.env[BACKUP_KEY_ENV] = key;
    props = { 'ngdpbase.backup.max-backups': 10, 'ngdpbase.backup.key-saved-fingerprint': backupKeyFingerprint(key) };
    extraManagers = {};
    await start();
  });

  afterEach(async () => {
    await nm?.shutdown();
    if (savedKey === undefined) delete process.env[BACKUP_KEY_ENV]; else process.env[BACKUP_KEY_ENV] = savedKey;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a failed backup followed by a good one: the "Backups are not working" notice is resolved, kept, and names the backup', async () => {
    const restore = failWrites();
    await expect(bm.createBackup(CTX)).rejects.toThrow(/no space left/);
    restore();
    expect(titled(active(), BACKUPS_NOT_WORKING_TITLE).length).toBeGreaterThan(0);

    const made = await bm.createBackup(CTX, { filename: 'good-after-failure-ngdpbase-backup.json.gz' });
    expect(made).toBeTruthy();

    expect(titled(active(), BACKUPS_NOT_WORKING_TITLE)).toHaveLength(0);
    const kept = titled(all(), BACKUPS_NOT_WORKING_TITLE);
    // The start-up "no backup yet" notice and the failure notice, both kept.
    expect(kept).toHaveLength(2);
    for (const n of kept) expect(n.resolvedBy).toMatch(/^the backup good-after-failure-ngdpbase-backup\.json\.gz/);
    const kept1 = kept.find((n) => /A backup failed/.test(n.message))!;
    expect(kept1).toBeDefined();
    expect(kept1.resolvedAt).toBeInstanceOf(Date);
    expect(kept1.message).toMatch(/A backup failed: the backup destination is out of space/);
    expect(kept1.message).toMatch(/Resolved by the backup good-after-failure-ngdpbase-backup\.json\.gz/);
  });

  test('an incomplete backup followed by a good one: "A backup is incomplete" is resolved and kept', async () => {
    await bm.createBackup(CTX);
    extraManagers = { UserManager: { backup: async () => { throw new Error('the user store could not be read'); } } };
    await bm.createBackup(CTX, { filename: 'incomplete-one-ngdpbase-backup.json.gz' });
    extraManagers = {};
    expect(titled(active(), INCOMPLETE_TITLE)).toHaveLength(1);

    await bm.createBackup(CTX, { filename: 'whole-again-ngdpbase-backup.json.gz' });
    expect(titled(active(), INCOMPLETE_TITLE)).toHaveLength(0);
    const kept = titled(all(), INCOMPLETE_TITLE);
    expect(kept).toHaveLength(1);
    expect(kept[0].resolvedBy).toMatch(/^the backup whole-again-ngdpbase-backup\.json\.gz/);
  });

  test('resolved notices stay resolved, and kept, across a restart', async () => {
    const restore = failWrites();
    await expect(bm.createBackup(CTX)).rejects.toThrow(/no space left/);
    restore();
    await bm.createBackup(CTX, { filename: 'good-five-ngdpbase-backup.json.gz' });
    await nm.shutdown();
    await start();
    expect(titled(active(), BACKUPS_NOT_WORKING_TITLE)).toHaveLength(0);
    const kept = titled(all(), BACKUPS_NOT_WORKING_TITLE);
    expect(kept.length).toBeGreaterThan(0);
    for (const n of kept) expect(n.resolvedAt).toBeInstanceOf(Date);
  });

  test('a failure after the success raises a brand-new unresolved notice', async () => {
    const restore = failWrites();
    await expect(bm.createBackup(CTX)).rejects.toThrow(/no space left/);
    restore();
    await bm.createBackup(CTX, { filename: 'good-one-ngdpbase-backup.json.gz' });
    expect(titled(active(), BACKUPS_NOT_WORKING_TITLE)).toHaveLength(0);

    failWrites();
    await expect(bm.createBackup(CTX)).rejects.toThrow(/no space left/);
    const open = titled(active(), BACKUPS_NOT_WORKING_TITLE);
    expect(open).toHaveLength(1);
    expect(open[0].resolvedAt ?? null).toBeNull();
    // The start-up notice, the first failure, and the new one.
    expect(titled(all(), BACKUPS_NOT_WORKING_TITLE)).toHaveLength(3);
    expect(open[0].message).not.toMatch(/Resolved by/);
  });

  test('a folder fault said once is said again after a good backup resolved it', async () => {
    const plain = 'The drive is not connected';
    await nm.notifyAdmins({ level: 'error', title: BACKUPS_NOT_WORKING_TITLE, message: plain });
    await bm.createBackup(CTX, { filename: 'good-two-ngdpbase-backup.json.gz' });
    expect(titled(active(), BACKUPS_NOT_WORKING_TITLE)).toHaveLength(0);
    // alreadyNotified must not count the resolved one as already said.
    const again = (bm as unknown as { alreadyNotified(t: string, m?: string): boolean }).alreadyNotified(BACKUPS_NOT_WORKING_TITLE, plain);
    expect(again).toBe(false);
  });

  test('unrelated notifications are untouched', async () => {
    await nm.notifyAdmins({ level: 'warning', title: 'Backups are not encrypted', message: 'set the key' });
    await nm.notifyAdmins({ level: 'info', title: 'Backups are not working today?', message: 'a different title' });
    const restore = failWrites();
    await expect(bm.createBackup(CTX)).rejects.toThrow(/no space left/);
    restore();
    await bm.createBackup(CTX, { filename: 'good-three-ngdpbase-backup.json.gz' });
    for (const title of ['Backups are not encrypted', 'Backups are not working today?']) {
      const [n] = titled(all(), title);
      expect(n.resolvedAt ?? null).toBeNull();
      expect(titled(active(), title)).toHaveLength(1);
    }
  });

  test('an incomplete backup does not resolve earlier failure notices', async () => {
    const restore = failWrites();
    await expect(bm.createBackup(CTX)).rejects.toThrow(/no space left/);
    restore();
    extraManagers = { UserManager: { backup: async () => { throw new Error('the user store could not be read'); } } };
    await bm.createBackup(CTX, { filename: 'still-incomplete-ngdpbase-backup.json.gz' });
    expect(titled(active(), BACKUPS_NOT_WORKING_TITLE).length).toBeGreaterThan(0);
  });

  test('resolving failing never turns a good backup into a failure', async () => {
    const restore = failWrites();
    await expect(bm.createBackup(CTX)).rejects.toThrow(/no space left/);
    restore();
    (nm as unknown as { resolveByTitles: () => Promise<number> }).resolveByTitles = async () => { throw new Error('notifications file is read-only'); };
    await expect(bm.createBackup(CTX, { filename: 'good-four-ngdpbase-backup.json.gz' })).resolves.toBeTruthy();
    expect((await bm.getBackupHealth()).fault).toBeNull();
  });
});
