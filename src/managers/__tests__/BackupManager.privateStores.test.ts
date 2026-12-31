/**
 * #3403: private stores are streamed into an archive beside the backup
 * document, with no 256 MB cap; older backups that embed privateFiles restore.
 */
vi.unmock('../../providers/FileSystemProvider');
vi.unmock('../../providers/VersioningFileProvider');

import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import BackupManager from '../BackupManager';
import PageManager from '../PageManager';
import VersioningFileProvider from '../../providers/VersioningFileProvider';
import { isEncryptedBackup, fileIsEncrypted } from '../../utils/backupCrypto';
import { readBackupDocument } from '../../utils/backupDocument';
import { listTreeArchive, writeTreeArchive } from '../../utils/treeArchive';
import { sealBytes } from '../../utils/privateStoreCrypto';

const CTX = { username: 'admin', roles: ['admin'], isAuthenticated: true, ipAddress: '203.0.113.7' };
const KEY = 'backup-key-not-a-secret';

describe('streamed private-store backups (#3403)', () => {
  let root: string;
  let savedKey: string | undefined;
  let notifications: Array<{ level: string; title: string; message: string }>;
  const stops: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'ngdpbase-3403-'));
    savedKey = process.env.NGDPBASE_BACKUP_KEY;
    process.env.NGDPBASE_BACKUP_KEY = KEY;
    notifications = [];
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    while (stops.length) await stops.pop()();
    if (savedKey === undefined) delete process.env.NGDPBASE_BACKUP_KEY;
    else process.env.NGDPBASE_BACKUP_KEY = savedKey;
    await fs.remove(root);
  });

  async function site(name: string, sharedBackups?: string) {
    const base = path.join(root, name);
    const p = {
      base,
      pages: path.join(base, 'pages'),
      required: path.join(base, 'required-pages'),
      backups: sharedBackups ?? path.join(base, 'backups'),
      manifest: path.join(base, 'site-restore.json')
    };
    for (const d of [p.pages, p.required, p.backups]) await fs.ensureDir(d);
    const props: Record<string, unknown> = {
      'ngdpbase.page.enabled': true,
      'ngdpbase.page.provider': 'versioningfileprovider',
      'ngdpbase.page.provider.default': 'versioningfileprovider',
      'ngdpbase.page.provider.filesystem.storagedir': p.pages,
      'ngdpbase.page.provider.filesystem.requiredpagesdir': p.required,
      'ngdpbase.page.provider.filesystem.encoding': 'utf-8',
      'ngdpbase.page.provider.versioning.indexfile': path.join(base, 'page-index.json'),
      'ngdpbase.backup.directory': p.backups,
      'ngdpbase.backup.restore-manifest': p.manifest,
      'ngdpbase.backup.max-backups': 10
    };
    const config = {
      getProperty: (key: string, def: unknown) => (key in props ? props[key] : def),
      getResolvedDataPath: (key: string, def: string) => (key in props ? props[key] : path.join(base, path.basename(def))),
      getInstanceDataFolder: () => base,
      getAddonDatabaseDeclarations: () => [],
      setProperty: async () => undefined
    };
    const managers: Record<string, any> = {
      ConfigurationManager: config,
      NotificationManager: {
        notifyAdmins: async (n: { level: string; title: string; message: string }) => {
          notifications.push(n);
          return 'id';
        }
      }
    };
    const engine = {
      getManager: (n: string) => managers[n] ?? null,
      blockConfiguration: () => undefined,
      getRegisteredManagers: () => Object.keys(managers).filter((n) => !['ConfigurationManager', 'NotificationManager'].includes(n))
    };
    const pages = new PageManager(engine);
    managers.PageManager = pages;
    await pages.initialize();
    const backup = new BackupManager(engine);
    managers.BackupManager = backup;
    await backup.initialize();
    let stopped = false;
    const stop = async () => {
      if (stopped) return;
      stopped = true;
      await pages.shutdown();
      await backup.shutdown();
    };
    stops.push(stop);
    return { p, pages, backup, engine, stop };
  }

  function snapshotPrivate(pages: string): Record<string, string> {
    const result: Record<string, string> = {};
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else {
          const rel = path.relative(pages, full).split(path.sep).join('/');
          if (!rel.includes('/attachments/') && !rel.endsWith('/files-index.json') && !rel.includes('.sealing-')) {
            result[rel] = fs.readFileSync(full).toString('base64');
          }
        }
      }
    };
    walk(path.join(pages, 'vaults'));
    return result;
  }

  const sealed = sealBytes(Buffer.alloc(32, 3), Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x01]));

  function contents(): Record<string, Buffer> {
    return {
      'vaults/alice/user-keys.json': Buffer.from(JSON.stringify({ wrapped: 'key' })),
      'vaults/alice/phr/store.json': Buffer.from(JSON.stringify({ encrypt: true, wrappedDek: 'abc' })),
      'vaults/alice/phr/page.md': sealed,
      'vaults/alice/phr/versions/page/1.md': sealed,
      'vaults/alice/phr/deleted/old.md': sealed,
      'vaults/shared-folders/board/store.json': Buffer.from(JSON.stringify({ encrypt: false })),
      'vaults/shared-folders/board/plain.md': Buffer.from('a plain shared page '.repeat(100))
    };
  }

  async function seed(pages: string) {
    for (const [rel, bytes] of Object.entries(contents())) await fs.outputFile(path.join(pages, rel), bytes);
    await fs.outputFile(path.join(pages, 'vaults/alice/phr/attachments/file.bin'), sealed);
    await fs.outputFile(path.join(pages, 'vaults/alice/phr/files-index.json'), sealed);
    await fs.outputFile(path.join(pages, 'vaults/alice/phr.sealing-1/temp.md'), 'unfinished seal');
  }

  async function readDoc(file: string): Promise<any> {
    return readBackupDocument(await fs.readFile(file), process.env.NGDPBASE_BACKUP_KEY ?? '', path.basename(file));
  }

  test.each([true, false])('backs up and restores private stores above a low threshold (backup key: %s)', async (encrypted) => {
    if (!encrypted) delete process.env.NGDPBASE_BACKUP_KEY;
    const source = await site('source');
    await seed(source.p.pages);

    // Lower the old in-memory limit for this test: a standalone snapshot refuses, the streamed backup carries everything.
    const provider = new VersioningFileProvider(source.engine);
    try {
      await provider.initialize();
      (provider as any).standalonePrivateBackupLimit = 100;
      const expected = snapshotPrivate(source.p.pages);
      await expect(provider.backup()).rejects.toThrow(/too large for a standalone snapshot/);
      const file = await source.backup.createBackup(CTX, { filename: '2026-12-31T00-00-00-000Z-ngdpbase-backup.json.gz' });
      const doc = await readDoc(file);
      const data = doc.managers.PageManager.providerBackup;
      expect(data.privateFiles).toBeUndefined();
      expect(data.privateOmitted).toBeUndefined();
      expect(data.privateArchive).toMatchObject({ format: 1, files: Object.keys(expected).length });
      expect(isEncryptedBackup(await fs.readFile(file))).toBe(encrypted);

      const archive = path.join(source.p.backups, data.privateArchive.archive);
      expect(data.privateArchive.archive).toBe('2026-12-31T00-00-00-000Z-ngdpbase-backup.private-stores.tar' + (encrypted ? '.enc' : ''));
      expect(await fileIsEncrypted(archive)).toBe(encrypted);
      if (encrypted) {
        expect((await fs.readFile(archive)).includes(Buffer.from('a plain shared page'))).toBe(false);
      }
      const entries: string[] = [];
      await listTreeArchive(
        archive,
        (e) => {
          entries.push(e.path);
        },
        { backupKey: encrypted ? KEY : undefined }
      );
      // tar may keep an empty excluded folder entry; none of the excluded files may be carried.
      expect(entries.filter((e) => !e.endsWith('/') && (e.includes('attachments') || e.includes('files-index') || e.includes('sealing')))).toEqual([]);
      const stored = await source.backup.findStoredBackup(path.basename(file));
      expect(stored?.parts).toContain('private-stores');

      const fresh = await site('fresh', source.p.backups);
      await fresh.backup.restoreFromFile(CTX, file, { skipSafetyBackup: true });
      await fresh.stop();
      const restarted = await site('fresh', source.p.backups);
      for (const [rel, bytes] of Object.entries(contents())) {
        expect((await fs.readFile(path.join(restarted.p.pages, rel))).equals(bytes), rel).toBe(true);
      }
      expect((await fs.readdir(restarted.p.base)).filter((n) => n.startsWith('.private-restore-'))).toEqual([]);
    } finally {
      await provider.shutdown();
    }
  });

  test('restores an older backup that carries privateFiles in the document', async () => {
    delete process.env.NGDPBASE_BACKUP_KEY;
    const source = await site('source');
    await seed(source.p.pages);
    const file = await source.backup.createBackup(CTX);
    const doc = await readDoc(file);
    const data = doc.managers.PageManager.providerBackup;
    await fs.remove(path.join(source.p.backups, data.privateArchive.archive));
    delete data.privateArchive;
    data.privateFiles = Object.entries(contents()).map(([relativePath, bytes]) => ({
      relativePath,
      base64: bytes.toString('base64'),
      size: bytes.length,
      mtime: new Date().toISOString()
    }));
    await fs.writeFile(file, gzipSync(Buffer.from(JSON.stringify(doc))));
    expect(JSON.parse(gunzipSync(await fs.readFile(file)).toString()).managers.PageManager.providerBackup.privateFiles).toHaveLength(7);

    const fresh = await site('fresh', source.p.backups);
    await fresh.backup.restoreFromFile(CTX, file, { skipSafetyBackup: true });
    await fresh.stop();
    const restarted = await site('fresh', source.p.backups);
    for (const [rel, bytes] of Object.entries(contents())) {
      expect((await fs.readFile(path.join(restarted.p.pages, rel))).equals(bytes), rel).toBe(true);
    }
  });

  test('reports a private-store backup failure to admins and never writes a silently partial backup', async () => {
    const source = await site('source');
    await fs.outputFile(path.join(source.p.pages, 'vaults'), 'not a folder');

    await expect(source.backup.createBackup(CTX, { requireComplete: true })).rejects.toThrow(/private stores could not be backed up/i);

    const file = await source.backup.createBackup(CTX);
    const doc = await readDoc(file);
    expect(doc.managers.PageManager.error).toMatch(/private stores could not be backed up/i);
    expect(doc.managers.PageManager.error).toContain('/admin/backup');
    expect(notifications.some((n) => n.level === 'error' && /private stores could not be backed up/i.test(n.message))).toBe(true);
    expect((await fs.readdir(source.p.backups)).filter((n) => n.includes('private-stores'))).toEqual([]);
  });

  test('refuses a restore when the private-store archive is missing, altered, or holds plaintext for a sealed vault', async () => {
    delete process.env.NGDPBASE_BACKUP_KEY;
    const source = await site('source');
    await seed(source.p.pages);
    const file = await source.backup.createBackup(CTX);
    const doc = await readDoc(file);
    const record = doc.managers.PageManager.providerBackup.privateArchive;
    const archive = path.join(source.p.backups, record.archive);
    const original = await fs.readFile(archive);
    const fresh = await site('fresh', source.p.backups);
    await fs.outputFile(path.join(fresh.p.pages, 'live.md'), 'live page');

    await fs.remove(archive);
    await expect(fresh.backup.restoreFromFile(CTX, file, { skipSafetyBackup: true })).rejects.toThrow(/private-store archive is missing/);
    expect(await fs.pathExists(fresh.p.pages + '.staged')).toBe(false);

    await fs.writeFile(archive, original.subarray(0, 700));
    await expect(fresh.backup.restoreFromFile(CTX, file, { skipSafetyBackup: true })).rejects.toThrow();
    expect(await fs.pathExists(fresh.p.pages + '.staged')).toBe(false);

    // An archive whose plaintext page would land in a sealed vault.
    await fs.remove(archive);
    const evil = path.join(root, 'evil');
    await fs.outputFile(path.join(evil, 'alice/phr/store.json'), JSON.stringify({ encrypt: true }));
    await fs.outputFile(path.join(evil, 'alice/phr/page.md'), 'plaintext');
    const out = await writeTreeArchive(archive, evil);
    record.files = out.files;
    record.bytes = out.bytes;
    await fs.writeFile(file, gzipSync(Buffer.from(JSON.stringify(doc))));
    await expect(fresh.backup.restoreFromFile(CTX, file, { skipSafetyBackup: true })).rejects.toThrow(/unencrypted file inside sealed vault/);

    expect(await fs.pathExists(fresh.p.pages + '.staged')).toBe(false);
    expect(await fs.readFile(path.join(fresh.p.pages, 'live.md'), 'utf8')).toBe('live page');
    expect((await fs.readdir(fresh.p.base)).filter((n) => n.startsWith('.private-restore-'))).toEqual([]);
  });

  test('the direct restore path also reads the private-store archive', async () => {
    const source = await site('source');
    await seed(source.p.pages);
    const file = await source.backup.createBackup(CTX);
    const doc = await readDoc(file);
    const fresh = await site('fresh', source.p.backups);
    const { archiveReader } = await import('../../utils/directoryBackup');
    const provider = new VersioningFileProvider(fresh.engine);
    await provider.initialize();
    try {
      await expect(provider.restore(doc.managers.PageManager.providerBackup)).rejects.toThrow(/separate archive/);
      await provider.restore(doc.managers.PageManager.providerBackup, archiveReader(source.p.backups));
      expect((await fs.readFile(path.join(fresh.p.pages, 'vaults/alice/phr/page.md'))).equals(sealed)).toBe(true);
    } finally {
      await provider.shutdown();
    }
  });
});
