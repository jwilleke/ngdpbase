/**
 * #3403: private stores are streamed into an archive beside the backup
 * document, with no 256 MB cap; older backups that embed privateFiles restore.
 */
vi.unmock('../../providers/FileSystemProvider');
vi.unmock('../../providers/VersioningFileProvider');

import { spawnSync } from 'node:child_process';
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

  type TarItem = { name: string; type?: string; data?: string; link?: string };

  /** A plain ustar archive, written as given so a test can hold entries the backup writer never writes. */
  function tarOf(items: TarItem[]): { bytes: Buffer; files: number; size: number } {
    const blocks: Buffer[] = [];
    let files = 0;
    let size = 0;
    for (const item of items) {
      const data = Buffer.from(item.data ?? '');
      const h = Buffer.alloc(512);
      h.write(item.name, 0, 100, 'utf8');
      h.write('0000644\0', 100, 8, 'ascii');
      h.write('0000000\0', 108, 8, 'ascii');
      h.write('0000000\0', 116, 8, 'ascii');
      h.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
      h.write('00000000000\0', 136, 12, 'ascii');
      h.fill(0x20, 148, 156);
      const type = item.type ?? '0';
      h.write(type, 156, 1, 'ascii');
      if (item.link) h.write(item.link, 157, 100, 'utf8');
      h.write('ustar\0', 257, 6, 'ascii');
      h.write('00', 263, 2, 'ascii');
      const sum = h.reduce((total, byte) => total + byte, 0);
      h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
      blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
      if (type === '0') {
        files++;
        size += data.length;
      }
    }
    blocks.push(Buffer.alloc(1024));
    return { bytes: Buffer.concat(blocks), files, size };
  }

  /** Every file, folder and link under dir, so a change anywhere is seen. */
  function snapshotTree(dir: string): Record<string, string> {
    const result: Record<string, string> = {};
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name);
        const rel = path.relative(dir, full);
        if (e.isSymbolicLink()) result[rel] = 'link:' + fs.readlinkSync(full);
        else if (e.isDirectory()) {
          result[rel] = 'dir';
          walk(full);
        } else result[rel] = fs.readFileSync(full).toString('base64');
      }
    };
    walk(dir);
    return result;
  }

  const goodItem: TarItem = { name: 'shared-folders/board/plain.md', data: 'restored page' };
  const refused: Array<{ name: string; item?: TarItem; filesDelta?: number; bytesDelta?: number; error: RegExp }> = [
    { name: 'an absolute path', item: { name: '/absolute.md', data: 'x' }, error: /unsafe path/ },
    { name: 'a parent-directory path', item: { name: '../outside.md', data: 'x' }, error: /unsafe path/ },
    { name: 'a parent-directory path inside a store', item: { name: 'shared-folders/board/../../../../outside.md', data: 'x' }, error: /unsafe path/ },
    { name: 'a symbolic link', item: { name: 'shared-folders/board/link', type: '2', link: 'plain.md' }, error: /not a file or folder/ },
    { name: 'a hard link', item: { name: 'shared-folders/board/hard', type: '1', link: 'shared-folders/board/plain.md' }, error: /not a file or folder/ },
    { name: 'a device entry', item: { name: 'shared-folders/board/device', type: '3' }, error: /not a file or folder/ },
    { name: 'a duplicate path', item: { ...goodItem, data: 'another page' }, error: /same path twice/ },
    { name: 'a file outside a private store', item: { name: 'loose.md', data: 'x' }, error: /outside a private store/ },
    { name: 'a file in a folder that is not a store', item: { name: 'alice/Not.A.Store/page.md', data: 'x' }, error: /outside a private store/ },
    { name: 'a file count that differs from the backup', filesDelta: 1, error: /incomplete or does not match/ },
    { name: 'a byte count that differs from the backup', bytesDelta: 1, error: /incomplete or does not match/ }
  ];

  it.each(refused)('refuses a private-store archive with $name and leaves live pages unchanged', async ({ item, filesDelta, bytesDelta, error }) => {
    delete process.env.NGDPBASE_BACKUP_KEY;
    const source = await site('source');
    await seed(source.p.pages);
    const file = await source.backup.createBackup(CTX);
    const doc = await readDoc(file);
    const data = doc.managers.PageManager.providerBackup;
    const record = data.privateArchive;
    const archive = path.join(source.p.backups, record.archive);
    const built = tarOf(item ? [goodItem, item] : [goodItem]);
    await fs.writeFile(archive, built.bytes);
    record.files = built.files + (filesDelta ?? 0);
    record.bytes = built.size + (bytesDelta ?? 0);
    await fs.writeFile(file, gzipSync(Buffer.from(JSON.stringify(doc))));

    const fresh = await site('fresh', source.p.backups);
    await fs.outputFile(path.join(fresh.p.pages, 'live.md'), 'live page');
    await fs.outputFile(path.join(fresh.p.pages, 'vaults/shared-folders/board/plain.md'), 'existing private page');
    const before = snapshotTree(fresh.p.pages);
    const scratch = async (): Promise<string[]> => (await fs.readdir(fresh.p.base)).filter((n) => n.startsWith('.private-restore-'));

    await expect(fresh.backup.restoreFromFile(CTX, file, { skipSafetyBackup: true })).rejects.toThrow(error);
    expect(await scratch()).toEqual([]);
    expect(await fs.pathExists(fresh.p.pages + '.staged')).toBe(false);
    expect(snapshotTree(fresh.p.pages)).toEqual(before);

    const { archiveReader } = await import('../../utils/directoryBackup');
    const provider = new VersioningFileProvider(fresh.engine);
    await provider.initialize();
    try {
      const beforeDirect = snapshotTree(fresh.p.pages);
      await expect(provider.restore(data, archiveReader(source.p.backups))).rejects.toThrow(error);
      expect(await scratch()).toEqual([]);
      expect(snapshotTree(fresh.p.pages)).toEqual(beforeDirect);
    } finally {
      await provider.shutdown();
    }
    expect(await fs.pathExists(path.join(root, 'outside.md'))).toBe(false);
  });

  it('accepts the plain archive the refusal tests are built from', async () => {
    delete process.env.NGDPBASE_BACKUP_KEY;
    const source = await site('source');
    await seed(source.p.pages);
    const file = await source.backup.createBackup(CTX);
    const doc = await readDoc(file);
    const record = doc.managers.PageManager.providerBackup.privateArchive;
    const built = tarOf([goodItem]);
    await fs.writeFile(path.join(source.p.backups, record.archive), built.bytes);
    record.files = built.files;
    record.bytes = built.size;
    const { extractPrivateArchive } = await import('../../providers/privateStoreBackup');
    const { archiveReader } = await import('../../utils/directoryBackup');
    const out = await extractPrivateArchive(doc.managers.PageManager.providerBackup, archiveReader(source.p.backups), source.p.pages, 'vaults');
    try {
      expect(out.files).toEqual(['vaults/shared-folders/board/plain.md']);
    } finally {
      await fs.remove(out.scratch);
    }
  });

  it('reports a symlinked store folder as an incomplete backup and tells admins', async () => {
    const source = await site('source');
    await seed(source.p.pages);
    const outside = path.join(root, 'outside');
    await fs.outputFile(path.join(outside, 'page.md'), 'outside data');
    await fs.symlink(outside, path.join(source.p.pages, 'vaults/alice/linked-store'));

    await expect(source.backup.createBackup(CTX, { requireComplete: true })).rejects.toThrow(/vaults\/alice\/linked-store/);

    const file = await source.backup.createBackup(CTX);
    const doc = await readDoc(file);
    const part = doc.managers.PageManager;
    expect(part.warnings).toEqual([expect.stringContaining('vaults/alice/linked-store')]);
    expect(part.warnings[0]).toContain('/admin/backup');
    expect(part.providerBackup.privateArchive.files).toBe(Object.keys(contents()).length);
    expect(notifications.some((n) => n.message.includes('vaults/alice/linked-store'))).toBe(true);
    expect(await fs.readFile(path.join(outside, 'page.md'), 'utf8')).toBe('outside data');
  });

  it('reports linked owners and links inside a store, including when nothing else can be backed up', async () => {
    const source = await site('source');
    const outside = path.join(root, 'outside');
    await fs.outputFile(path.join(outside, 'page.md'), 'outside data');
    await fs.ensureDir(path.join(source.p.pages, 'vaults'));
    await fs.symlink(outside, path.join(source.p.pages, 'vaults/bob'));

    const first = await readDoc(await source.backup.createBackup(CTX, { filename: '2026-12-31T00-00-01-000Z-ngdpbase-backup.json.gz' }));
    expect(first.managers.PageManager.warnings).toEqual([expect.stringContaining('vaults/bob')]);

    await seed(source.p.pages);
    await fs.symlink(path.join(outside, 'page.md'), path.join(source.p.pages, 'vaults/shared-folders/board/link.md'));
    await fs.ensureDir(path.join(source.p.pages, 'vaults/alice/Unknown'));
    const second = await readDoc(await source.backup.createBackup(CTX, { filename: '2026-12-31T00-00-02-000Z-ngdpbase-backup.json.gz' }));
    const warnings: string[] = second.managers.PageManager.warnings;
    expect(warnings).toHaveLength(3);
    for (const name of ['vaults/bob', 'vaults/shared-folders/board/link.md', 'vaults/alice/Unknown']) {
      expect(warnings.some((w) => w.includes(name))).toBe(true);
    }
    expect(warnings.some((w) => w.includes('.sealing-'))).toBe(false);
  });

  it('removes private-store copies left by an interrupted restore at start and keeps an active restore', async () => {
    const source = await site('source');
    await seed(source.p.pages);
    const file = await source.backup.createBackup(CTX);
    const doc = await readDoc(file);
    const { extractPrivateArchive } = await import('../../providers/privateStoreBackup');
    const { archiveReader } = await import('../../utils/directoryBackup');
    const active = await extractPrivateArchive(doc.managers.PageManager.providerBackup, archiveReader(source.p.backups), source.p.pages, 'vaults');
    try {
      await source.stop();
      const abandoned = path.join(source.p.base, '.private-restore-' + process.pid + '-AbC123');
      await fs.outputFile(path.join(abandoned, 'files/vaults/alice/page.md'), 'leftover');

      const child = spawnSync(process.execPath, ['-e', '']);
      expect(child.pid).toBeGreaterThan(0);
      const dead = path.join(source.p.base, '.private-restore-' + child.pid + '-DeF456');
      await fs.outputFile(path.join(dead, 'files/vaults/alice/page.md'), 'leftover');

      const otherProcess = path.join(source.p.base, '.private-restore-' + process.ppid + '-GhI789');
      await fs.ensureDir(otherProcess);
      const unrelated = path.join(source.p.base, '.private-restore-notes');
      await fs.ensureDir(unrelated);
      const outside = path.join(root, 'outside');
      await fs.outputFile(path.join(outside, 'keep.md'), 'keep');
      const link = path.join(source.p.base, '.private-restore-' + process.pid + '-LkM012');
      await fs.symlink(outside, link);

      const again = await site('source');

      expect(await fs.pathExists(abandoned)).toBe(false);
      expect(await fs.pathExists(dead)).toBe(false);
      expect(await fs.pathExists(active.scratch)).toBe(true);
      expect(await fs.pathExists(otherProcess)).toBe(true);
      expect(await fs.pathExists(unrelated)).toBe(true);
      expect(await fs.readFile(path.join(outside, 'keep.md'), 'utf8')).toBe('keep');
      for (const [rel, bytes] of Object.entries(contents())) {
        expect((await fs.readFile(path.join(again.p.pages, rel))).equals(bytes), rel).toBe(true);
      }
    } finally {
      await fs.remove(active.scratch);
    }
  });
});
