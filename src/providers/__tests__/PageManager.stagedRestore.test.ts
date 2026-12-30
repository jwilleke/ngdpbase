/**
 * @file PageManager.stagedRestore.test.ts
 * @description #3399 (Slice 1 of #3398) — staged restore for PageManager
 * (FileSystemProvider and VersioningFileProvider): pages, version history,
 * public trash, private vaults, shared folders, and public file records (#3273)
 * stage beside live data and swap in at the next start, all or nothing.
 */

vi.unmock('../VersioningFileProvider');
vi.unmock('../../providers/VersioningFileProvider');
vi.unmock('../FileSystemProvider');
vi.unmock('../../providers/FileSystemProvider');

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import PageManager from '../../managers/PageManager';
import BackupManager from '../../managers/BackupManager';
import VersioningFileProvider from '../VersioningFileProvider';
import FileSystemProvider from '../FileSystemProvider';
import { beginSiteRestore, commitSiteRestore, readSiteRestore, stagingFor } from '../../utils/siteRestore';
import { TEST_ACTOR } from '../../test-support/actors';
import { sealBytes } from '../../utils/privateStoreCrypto';

const TEST_DEK = Buffer.alloc(32, 0x42);
const SEALED_HEADER = sealBytes(TEST_DEK, Buffer.from('sealed payload', 'utf8'));

function makeEnv(root: string, providerName: 'versioningfileprovider' | 'filesystemprovider' = 'versioningfileprovider') {
  const dataDir = path.join(root, 'data');
  const pagesDir = path.join(root, 'pages');
  const requiredDir = path.join(root, 'required-pages');
  const indexPath = path.join(dataDir, 'page-index.json');
  const manifestPath = path.join(dataDir, 'site-restore.json');
  const notifications: Array<{ level: string; title: string; message: string }> = [];

  const configManager = {
    getProperty: vi.fn((key: string, defaultValue: unknown) => {
      const cfg: Record<string, unknown> = {
        'ngdpbase.page.enabled': true,
        'ngdpbase.page.provider': providerName,
        'ngdpbase.page.provider.default': providerName,
        'ngdpbase.page.provider.filesystem.storagedir': pagesDir,
        'ngdpbase.page.provider.filesystem.requiredpagesdir': requiredDir,
        'ngdpbase.page.provider.filesystem.encoding': 'utf-8',
        'ngdpbase.page.provider.versioning.indexfile': indexPath,
        'ngdpbase.page.provider.versioning.maxversions': 50,
        'ngdpbase.page.provider.versioning.checkpointinterval': 10,
        'ngdpbase.backup.restore-manifest': manifestPath
      };
      return cfg[key] !== undefined ? cfg[key] : defaultValue;
    }),
    getResolvedDataPath: vi.fn((key: string, defaultValue: unknown) => {
      if (key === 'ngdpbase.page.provider.versioning.indexfile') return indexPath;
      if (key === 'ngdpbase.page.provider.filesystem.storagedir') return pagesDir;
      if (key === 'ngdpbase.page.provider.filesystem.requiredpagesdir') return requiredDir;
      if (key === 'ngdpbase.backup.restore-manifest') return manifestPath;
      return defaultValue;
    }),
    getInstanceDataFolder: vi.fn(() => dataDir)
  };

  const notificationManager = {
    notifyAdmins: vi.fn(async (n: { level: string; title: string; message: string }) => {
      notifications.push(n);
    })
  };

  const engine = {
    getManager: vi.fn((name: string) => {
      if (name === 'ConfigurationManager') return configManager;
      if (name === 'NotificationManager') return notificationManager;
      return null;
    })
  };

  return { dataDir, pagesDir, requiredDir, indexPath, manifestPath, configManager, notificationManager, notifications, engine };
}

describe('PageManager staged site restore (#3399)', () => {
  let root: string;

  beforeEach(async () => {
    root = path.join(os.tmpdir(), `page-staged-restore-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await fs.ensureDir(root);
  });

  afterEach(async () => {
    if (await fs.pathExists(root)) await fs.remove(root);
  });

  test('PageManager.restoreIsStaged() is true for VersioningFileProvider and FileSystemProvider', async () => {
    const envV = makeEnv(path.join(root, 'v'), 'versioningfileprovider');
    const pmV = new PageManager(envV.engine);
    await pmV.initialize();
    expect(pmV.restoreIsStaged()).toBe(true);

    const envF = makeEnv(path.join(root, 'f'), 'filesystemprovider');
    const pmF = new PageManager(envF.engine);
    await pmF.initialize();
    expect(pmF.restoreIsStaged()).toBe(true);
  });

  test('stages pages, history, trash, sealed vaults, shared folders and public file records, and swaps at next start', async () => {
    const env = makeEnv(root, 'versioningfileprovider');
    const provider = new VersioningFileProvider(env.engine);
    await provider.initialize();

    // 1. Public page with version history
    await provider.savePage('Welcome', 'first revision', { author: 'alice' });
    await provider.savePage('Welcome', 'second revision', { author: 'alice' });
    const welcomeUuid = (await provider.getPage('Welcome'))!.metadata.uuid as string;

    // 2. Soft-deleted public page (trash)
    await provider.savePage('OldNotes', 'soon deleted', { author: 'alice' });
    const oldUuid = (await provider.getPage('OldNotes'))!.metadata.uuid as string;
    await provider.deletePage('OldNotes', TEST_ACTOR);

    // 3. Public file record and bytes (#3273)
    const fileUuid = '11111111-2222-4333-8444-555555555555';
    const fileRecordBytes = Buffer.from(JSON.stringify({ id: fileUuid, name: 'report.pdf' }), 'utf8');
    const fileDataBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x10]);
    writeFileSync(path.join(env.pagesDir, `${fileUuid}.file`), fileRecordBytes);
    writeFileSync(path.join(env.pagesDir, `${fileUuid}.bin`), fileDataBytes);

    // 4. Sealed private vault and shared folder (raw sealed bytes)
    const vaultDir = path.join(env.pagesDir, 'vaults', 'alice', 'phr');
    mkdirSync(vaultDir, { recursive: true });
    writeFileSync(path.join(env.pagesDir, 'vaults', 'alice', 'user-keys.json'), JSON.stringify({ v: 1 }));
    writeFileSync(path.join(vaultDir, 'store.json'), JSON.stringify({ encrypt: true, wrappedDek: 'abc' }));
    const sealedPageBytes = Buffer.concat([SEALED_HEADER, Buffer.from([0xde, 0xad, 0xbe, 0xef])]);
    writeFileSync(path.join(vaultDir, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.md'), sealedPageBytes);

    const sharedDir = path.join(env.pagesDir, 'vaults', 'shared-folders', 'board');
    mkdirSync(sharedDir, { recursive: true });
    writeFileSync(path.join(sharedDir, 'store.json'), JSON.stringify({ encrypt: true, wrappedDek: 'xyz' }));
    const sharedPageBytes = Buffer.concat([SEALED_HEADER, Buffer.from([0x01, 0x02, 0x03, 0x04])]);
    writeFileSync(path.join(sharedDir, 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff.md'), sharedPageBytes);

    const backup = JSON.parse(JSON.stringify(await provider.backup()));

    // Mutate the live site after the backup: edit Welcome, add a new page, delete public file & vault file
    await provider.savePage('Welcome', 'post-backup edit', { author: 'alice' });
    await provider.savePage('OnlyOnLive', 'should not survive restore', { author: 'alice' });
    await fs.remove(path.join(env.pagesDir, `${fileUuid}.bin`));
    await fs.remove(path.join(vaultDir, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.md'));

    // Stage the restore through siteRestore manifest
    beginSiteRestore(env.manifestPath, {
      stagedAt: new Date().toISOString(),
      backup: backup.timestamp,
      source: 'test-backup.json.gz',
      stagedBy: 'admin'
    });
    await provider.stageRestore(backup, stagingFor(env.manifestPath, 'PageManager'));
    commitSiteRestore(env.manifestPath);

    // Live site must NOT have changed before restart!
    expect((await provider.getPage('Welcome'))!.content).toContain('post-backup edit');
    expect(await provider.getPage('OnlyOnLive')).not.toBeNull();
    expect(existsSync(`${env.pagesDir}.staged`)).toBe(true);
    expect(existsSync(`${env.indexPath}.staged`)).toBe(true);

    // Simulate next start: initialize a fresh provider instance on the same directories
    const restarted = new VersioningFileProvider(env.engine);
    await restarted.initialize();

    // Verify public page + version history came back, and post-backup-only page is gone
    const welcome = await restarted.getPage('Welcome');
    expect(welcome?.content).toContain('second revision');
    expect(welcome?.metadata.uuid).toBe(welcomeUuid);
    expect(await restarted.getPage('OnlyOnLive')).toBeNull();

    const history = await restarted.getVersionHistory('Welcome', TEST_ACTOR);
    expect(history.map((v: { version: number }) => v.version)).toEqual([2, 1]);
    expect(await restarted.getPageVersion('Welcome', 1, TEST_ACTOR)).toMatchObject({ content: 'first revision' });

    // Verify public trash came back and can be restored
    const deleted = restarted.getDeletedPages();
    expect(deleted.map((d: { uuid: string }) => d.uuid)).toContain(oldUuid);

    // Verify public file record and binary bytes came back byte-for-byte
    expect(readFileSync(path.join(env.pagesDir, `${fileUuid}.file`))).toEqual(fileRecordBytes);
    expect(readFileSync(path.join(env.pagesDir, `${fileUuid}.bin`))).toEqual(fileDataBytes);

    // Verify sealed vault and shared folder bytes stayed sealed byte-for-byte
    expect(readFileSync(path.join(vaultDir, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.md'))).toEqual(sealedPageBytes);
    expect(readFileSync(path.join(sharedDir, 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff.md'))).toEqual(sharedPageBytes);

    // Verify previous live pages were kept as .pre-restore
    expect(existsSync(`${env.pagesDir}.pre-restore`)).toBe(true);
  });

  test('restores a trashed required-pages entry with its content after restart (#1693)', async () => {
    const env = makeEnv(root, 'versioningfileprovider');
    const provider = new VersioningFileProvider(env.engine);
    await provider.initialize();
    await provider.savePage('RemovedRequired', 'required page content in trash', { author: 'alice' });
    const uuid = (await provider.getPage('RemovedRequired'))!.metadata.uuid as string;
    await provider.deletePage('RemovedRequired', TEST_ACTOR);

    const backup = JSON.parse(JSON.stringify(await provider.backup()));
    const trash = backup.trash.find((item: { uuid: string }) => item.uuid === uuid);
    expect(trash.content).toContain('required page content in trash');
    trash.entry.location = 'required-pages';
    trash.entry.deletedFrom = path.basename(trash.entry.deletedFrom);

    beginSiteRestore(env.manifestPath, {
      stagedAt: new Date().toISOString(),
      backup: backup.timestamp,
      source: 'test-backup.json.gz',
      stagedBy: 'admin'
    });
    await provider.stageRestore(backup, stagingFor(env.manifestPath, 'PageManager'));
    commitSiteRestore(env.manifestPath);

    const restarted = new VersioningFileProvider(env.engine);
    await restarted.initialize();

    expect(restarted.getDeletedPages().map((d: { uuid: string }) => d.uuid)).toContain(uuid);
    expect(readFileSync(path.join(env.pagesDir, 'deleted', uuid + '.md'), 'utf8')).toBe(trash.content);
    expect(await restarted.restoreDeletedPage(uuid)).toEqual({ ok: true, title: 'RemovedRequired' });
    expect(readFileSync(path.join(env.requiredDir, trash.entry.deletedFrom), 'utf8')).toBe(trash.content);
  });

  test('rejects path traversal in pages, requiredPages, privateFiles, publicFiles, versions, and trash (all-or-nothing)', async () => {
    const env = makeEnv(root, 'versioningfileprovider');
    const provider = new VersioningFileProvider(env.engine);
    await provider.initialize();
    await provider.savePage('Safe', 'hello', { author: 'alice' });
    const baseBackup = JSON.parse(JSON.stringify(await provider.backup()));

    const cases: Array<[string, (b: Record<string, unknown>) => void]> = [
      ['pages traversal', (b) => { (b.pages as Array<Record<string, unknown>>).push({ relativePath: '../escape.md', content: 'x', size: 1 }); }],
      ['requiredPages traversal', (b) => { (b.requiredPages as Array<Record<string, unknown>>).push({ relativePath: '../escape.md', content: 'x', size: 1 }); }],
      ['privateFiles traversal', (b) => { b.privateFiles = [{ relativePath: '../../escape.bin', base64: Buffer.from('x').toString('base64'), size: 1, mtime: new Date().toISOString() }]; }],
      ['publicFiles traversal', (b) => { b.publicFiles = [{ name: '../escape.bin', base64: Buffer.from('x').toString('base64'), size: 1 }]; }],
      ['versions traversal', (b) => { (b.versions as Array<Record<string, unknown>>).push({ relativePath: '../../escape.json', content: '{}', size: 2 }); }],
      ['trash traversal', (b) => { b.trash = [{ uuid: 't1', entry: { title: 'T', uuid: 't1', location: 'pages', deletedFrom: '../../escape.md', deletedAt: new Date().toISOString(), deletedBy: 'a', versionCount: 1 }, content: 'x' }]; }]
    ];

    for (const [label, mutate] of cases) {
      await fs.remove(env.manifestPath);
      beginSiteRestore(env.manifestPath, {
        stagedAt: new Date().toISOString(),
        backup: baseBackup.timestamp,
        source: 'bad.json.gz',
        stagedBy: 'admin'
      });
      const bad = JSON.parse(JSON.stringify(baseBackup));
      mutate(bad);
      await expect(provider.stageRestore(bad, stagingFor(env.manifestPath, 'PageManager')), label).rejects.toThrow();
      expect(existsSync(`${env.pagesDir}.staged`), `${label}: pages.staged cleaned`).toBe(false);
      expect(existsSync(`${env.indexPath}.staged`), `${label}: index.staged cleaned`).toBe(false);
      expect(existsSync(path.join(root, 'escape.md'))).toBe(false);
      expect(existsSync(path.join(root, 'escape.bin'))).toBe(false);
      expect(existsSync(path.join(root, 'escape.json'))).toBe(false);
    }
  });

  test('refuses plaintext files targeting a sealed vault (all-or-nothing)', async () => {
    const env = makeEnv(root, 'filesystemprovider');
    const provider = new FileSystemProvider(env.engine);
    await provider.initialize();

    // Sealed vault on disk
    const vaultDir = path.join(env.pagesDir, 'vaults', 'alice', 'phr');
    mkdirSync(vaultDir, { recursive: true });
    writeFileSync(path.join(vaultDir, 'store.json'), JSON.stringify({ encrypt: true, wrappedDek: 'abc' }));

    const backup = JSON.parse(JSON.stringify(await provider.backup()));
    // Tamper backup with a plaintext markdown file inside the sealed vault
    backup.privateFiles = [
      {
        relativePath: 'vaults/alice/phr/store.json',
        base64: Buffer.from(JSON.stringify({ encrypt: true, wrappedDek: 'abc' })).toString('base64'),
        size: 35,
        mtime: new Date().toISOString()
      },
      {
        relativePath: 'vaults/alice/phr/11111111-1111-4111-8111-111111111111.md',
        base64: Buffer.from('---\ntitle: Plaintext\n---\nsecret').toString('base64'),
        size: 32,
        mtime: new Date().toISOString()
      }
    ];

    beginSiteRestore(env.manifestPath, {
      stagedAt: new Date().toISOString(),
      backup: backup.timestamp,
      source: 'plain.json.gz',
      stagedBy: 'admin'
    });
    await expect(provider.stageRestore(backup, stagingFor(env.manifestPath, 'PageManager'))).rejects.toThrow(/sealed/i);
    expect(existsSync(`${env.pagesDir}.staged`)).toBe(false);
  });

  test('carries over pending AttachmentManager staged vault files when pagesDirectory swaps at start', async () => {
    const env = makeEnv(root, 'filesystemprovider');
    const provider = new FileSystemProvider(env.engine);
    await provider.initialize();

    const vaultDir = path.join(env.pagesDir, 'vaults', 'alice', 'phr');
    mkdirSync(vaultDir, { recursive: true });
    writeFileSync(path.join(vaultDir, 'store.json'), JSON.stringify({ encrypt: true, wrappedDek: 'abc' }));
    const backup = JSON.parse(JSON.stringify(await provider.backup()));

    // Stage PageManager
    beginSiteRestore(env.manifestPath, {
      stagedAt: new Date().toISOString(),
      backup: backup.timestamp,
      source: 'site.json.gz',
      stagedBy: 'admin'
    });
    await provider.stageRestore(backup, stagingFor(env.manifestPath, 'PageManager'));

    // Simulate AttachmentManager staging vault attachments inside live pagesDirectory
    const attStaged = path.join(vaultDir, 'attachments.staged');
    const idxStaged = path.join(vaultDir, 'files-index.json.staged');
    mkdirSync(attStaged, { recursive: true });
    writeFileSync(path.join(attStaged, 'blob1'), SEALED_HEADER);
    writeFileSync(idxStaged, SEALED_HEADER);
    stagingFor(env.manifestPath, 'AttachmentManager').record([
      { live: path.join(vaultDir, 'attachments'), staged: attStaged },
      { live: path.join(vaultDir, 'files-index.json'), staged: idxStaged }
    ]);
    commitSiteRestore(env.manifestPath);

    // PageManager initializes BEFORE AttachmentManager and swaps pagesDirectory
    const restarted = new FileSystemProvider(env.engine);
    await restarted.initialize();

    // AttachmentManager's staged files MUST still exist at their manifest paths inside the new pagesDirectory!
    expect(existsSync(attStaged)).toBe(true);
    expect(existsSync(idxStaged)).toBe(true);
    expect(readFileSync(path.join(attStaged, 'blob1'))).toEqual(SEALED_HEADER);
    // Manifest should have PageManager marked applied and AttachmentManager still pending (not refused)
    const manifest = readSiteRestore(env.manifestPath);
    expect(manifest?.state).toBe('staged');
    expect(manifest?.parts.find((p) => p.manager === 'PageManager')?.status).toBe('applied');
  });

  test('PageManager notifies admins when a staged backup carries privateOmitted', async () => {
    const env = makeEnv(root, 'filesystemprovider');
    const pm = new PageManager(env.engine);
    await pm.initialize();

    const backup = JSON.parse(JSON.stringify(await pm.backup()));
    backup.providerBackup.privateOmitted = { reason: 'over 256 MB', files: 10, bytes: 300 * 1024 * 1024 };
    delete backup.providerBackup.privateFiles;

    beginSiteRestore(env.manifestPath, {
      stagedAt: new Date().toISOString(),
      backup: backup.timestamp,
      source: 'big.json.gz',
      stagedBy: 'admin'
    });
    await pm.restore(backup, { siteRestore: stagingFor(env.manifestPath, 'PageManager') });
    expect(env.notifications.some((n) => /private stores/i.test(n.title) && /256 MB/.test(n.message))).toBe(true);
  });

  test('BackupManager.siteRestoreScope() includes PageManager under restored rather than notRestored', async () => {
    const env = makeEnv(root, 'versioningfileprovider');
    const pm = new PageManager(env.engine);
    await pm.initialize();
    const bmEngine = {
      getRegisteredManagers: () => ['PageManager', 'BackupManager'],
      getManager: (name: string) => {
        if (name === 'PageManager') return pm;
        if (name === 'ConfigurationManager') return env.configManager;
        return null;
      }
    };
    const bm = new BackupManager(bmEngine);
    const scope = bm.siteRestoreScope();
    expect(scope.restored.some((label) => /pages/i.test(label))).toBe(true);
    expect(scope.notRestored.some((label) => /pages/i.test(label))).toBe(false);
  });
});
