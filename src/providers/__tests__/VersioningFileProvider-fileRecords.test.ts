/**
 * A file is a front-matter record plus `{uuid}.bin` on the page path (#3273,
 * step 1 of #1859's revised design), behind `ngdpbase.files.storage`.
 *
 * Every test runs the real provider over a fresh temporary data folder. The
 * bytes are deliberately not valid UTF-8, so a text round trip would show.
 */

vi.unmock('../VersioningFileProvider');
vi.unmock('../../providers/VersioningFileProvider');
vi.unmock('../FileSystemProvider');
vi.unmock('../../providers/FileSystemProvider');

import VersioningFileProvider from '../VersioningFileProvider';
import ValidationManager from '../../managers/ValidationManager';
import { actor } from '../../test-support/actors';
import fs from 'fs-extra';
import path from 'path';
import os from 'os';
import { createHash } from 'crypto';
import { storeMetaPath, privateUserKeysPath } from '../../utils/privateStorePath';
import {
  TEST_PRIVATE_STORE_KDF,
  createEncryptedStore,
  createUserKeys,
  isSealedBytes,
  unwrapDek
} from '../../utils/privateStoreCrypto';
import { clearUnlockedPrivateStores, lockPrivateStores, setUnlockedDek, unlockPrivateStores } from '../../utils/privateStoreUnlock';

const MOLLY = { ...actor('molly'), privateStoreHandle: 'sid' };
const STORE = 'photos';
/** Not valid UTF-8, with a plain-text marker a leak would show. */
const BYTES = Buffer.concat([Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28]), Buffer.from('SECRET-PDF-BODY')]);
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

async function filesUnder(dir: string): Promise<string[]> {
  if (!await fs.pathExists(dir)) return [];
  const out: string[] = [];
  for (const ent of await fs.readdir(dir, { recursive: true, withFileTypes: true })) {
    if (ent.isFile()) out.push(path.join(ent.parentPath, ent.name));
  }
  return out;
}

describe('file records on the page path (#3273)', () => {
  let testDir: string;
  let pagesDir: string;
  let requiredDir: string;
  let indexPath: string;
  let engine: { getManager: (name: string) => unknown };
  let storageMode: string | undefined;

  const config = (): Record<string, unknown> => ({
    'ngdpbase.page.enabled': true,
    'ngdpbase.page.provider.filesystem.storagedir': pagesDir,
    'ngdpbase.page.provider.filesystem.requiredpagesdir': requiredDir,
    'ngdpbase.page.provider.filesystem.encoding': 'utf-8',
    'ngdpbase.page.provider.versioning.indexfile': indexPath,
    'ngdpbase.page.provider.versioning.deltastorage': true,
    'ngdpbase.page.provider.versioning.compression': 'none',
    ...(storageMode ? { 'ngdpbase.files.storage': storageMode } : {}),
    'ngdpbase.system-category': {
      general: { label: 'general', storageLocation: { defaultstore: 'pages/' } }
    }
  });

  const newProvider = async (): Promise<VersioningFileProvider> => {
    const p = new VersioningFileProvider(engine);
    await p.initialize();
    return p;
  };

  beforeEach(async () => {
    storageMode = 'records';
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vfp-file-records-'));
    pagesDir = path.join(testDir, 'pages');
    requiredDir = path.join(testDir, 'required-pages');
    indexPath = path.join(testDir, 'data', 'page-index.json');
    const configManager = {
      getProperty: vi.fn((key: string, def: unknown) => (config()[key] !== undefined ? config()[key] : def)),
      getResolvedDataPath: vi.fn((key: string, def: unknown) => {
        if (key === 'ngdpbase.page.provider.versioning.indexfile') return indexPath;
        if (key === 'ngdpbase.page.provider.filesystem.storagedir') return pagesDir;
        if (key === 'ngdpbase.page.provider.filesystem.requiredpagesdir') return requiredDir;
        return def;
      }),
      getInstanceDataFolder: vi.fn(() => testDir)
    };
    let validation: unknown = null;
    engine = {
      getManager: vi.fn((name: string) => {
        if (name === 'ConfigurationManager') return configManager;
        if (name === 'ValidationManager') return validation;
        return null;
      })
    };
    validation = new ValidationManager(engine);
  });

  afterEach(async () => {
    clearUnlockedPrivateStores();
    await fs.remove(testDir);
  });

  const save = (p: VersioningFileProvider, name: string, bytes: Buffer = BYTES, extra: Record<string, unknown> = {}) =>
    p.saveFileRecord({ name, bytes, encodingFormat: 'application/pdf', metadata: extra }, MOLLY);

  describe('a record with bytes', () => {
    test('saves as {uuid}.file and {uuid}.bin and reads back with unknown front matter intact', async () => {
      const p = await newProvider();
      const saved = await save(p, 'Lease.pdf', BYTES, { 'x-custom': { nested: ['a', 1] }, legacyId: 'abc123' });

      expect(await fs.pathExists(path.join(pagesDir, `${saved.uuid}.file`))).toBe(true);
      expect(Buffer.compare(await fs.readFile(path.join(pagesDir, `${saved.uuid}.bin`)), BYTES)).toBe(0);

      const back = await p.getFileRecord(saved.uuid, MOLLY);
      expect(Buffer.compare(back!.bytes, BYTES)).toBe(0);
      expect(back!.metadata).toMatchObject({
        title: 'Lease.pdf',
        uuid: saved.uuid,
        encodingFormat: 'application/pdf',
        contentSize: BYTES.length,
        sha256: sha(BYTES),
        legacyId: 'abc123',
        'x-custom': { nested: ['a', 1] }
      });
    });

    test('is not in any page list: all pages, names, page info, recent changes, creators, the count', async () => {
      const p = await newProvider();
      await p.savePage('Home', 'hello', { author: 'molly' }, MOLLY);
      const before = {
        all: await p.getAllPages(),
        names: await p.getAllPageNames(),
        info: (await p.getAllPageInfo()).map(i => i.title),
        recent: (await p.getRecentChanges(MOLLY)).map(r => r.title),
        byCreator: (await p.getPagesByCreator('molly', MOLLY)).length,
        count: (p as unknown as { pageIndex: { pageCount: number } }).pageIndex.pageCount
      };
      await save(p, 'Lease.pdf');
      const after = {
        all: await p.getAllPages(),
        names: await p.getAllPageNames(),
        info: (await p.getAllPageInfo()).map(i => i.title),
        recent: (await p.getRecentChanges(MOLLY)).map(r => r.title),
        byCreator: (await p.getPagesByCreator('molly', MOLLY)).length,
        count: (p as unknown as { pageIndex: { pageCount: number } }).pageIndex.pageCount
      };
      expect(after).toEqual(before);
      expect(after.all).toEqual(['Home']);
    });

    test('is in the new listing, with pages, and the listing says which is which', async () => {
      const p = await newProvider();
      await p.savePage('Home', 'hello', { author: 'molly' }, MOLLY);
      const saved = await save(p, 'Lease.pdf');
      const list = await p.getAllRecords(MOLLY);
      expect(list.map(r => [r.title, r.encodingFormat, r.kind]).sort()).toEqual([
        ['Home', 'text/markdown', 'page'],
        ['Lease.pdf', 'application/pdf', 'file']
      ]);
      expect(list.find(r => r.kind === 'file')!.uuid).toBe(saved.uuid);
    });

    test('survives a restart and a page-index rebuild, still out of every page list', async () => {
      const first = await newProvider();
      await first.savePage('Home', 'hello', { author: 'molly' }, MOLLY);
      const saved = await save(first, 'Lease.pdf');

      const second = await newProvider();
      expect(await second.getAllPages()).toEqual(['Home']);
      expect((await second.getAllRecords(MOLLY)).map(r => r.uuid)).toContain(saved.uuid);
      expect(Buffer.compare((await second.getFileRecord(saved.uuid, MOLLY))!.bytes, BYTES)).toBe(0);

      await second.rebuildPageIndexFromDisk();
      expect(await second.getAllPages()).toEqual(['Home']);
      const indexed = JSON.parse(await fs.readFile(indexPath, 'utf8')) as { pages: Record<string, unknown> };
      expect(Object.keys(indexed.pages)).not.toContain(saved.uuid);
    });

    test('is not scanned as a page by a plain vault\'s index repair', async () => {
      const p = await newProvider();
      await p.savePage('Home', 'hello', { author: 'molly' }, MOLLY);
      const saved = await p.saveFileRecord(
        { name: 'Scan.pdf', bytes: BYTES, encodingFormat: 'application/pdf', place: { owner: 'molly', store: STORE } },
        MOLLY
      );
      await p.indexPlainStorePages();
      const pages = await p.listPrivateStorePages(MOLLY, 'molly');
      expect(pages.map(r => r.uuid)).not.toContain(saved.uuid);
      expect((await p.getAllRecords(MOLLY, { owner: 'molly', store: STORE })).map(r => r.uuid)).toContain(saved.uuid);
    });
  });

  test('two saves of identical bytes make two records and two byte files', async () => {
    const p = await newProvider();
    const a = await save(p, 'Lease.pdf');
    const b = await save(p, 'Lease.pdf');
    expect(a.uuid).not.toBe(b.uuid);
    const bins = (await fs.readdir(pagesDir)).filter(f => f.endsWith('.bin'));
    expect(bins.sort()).toEqual([`${a.uuid}.bin`, `${b.uuid}.bin`].sort());
    expect((await p.getAllRecords(MOLLY)).filter(r => r.kind === 'file')).toHaveLength(2);
  });

  describe('the ngdpbase.files.storage switch', () => {
    test('legacy (and unset) refuses a record and writes nothing; flipping back leaves records alone', async () => {
      const p = await newProvider();
      const saved = await save(p, 'Lease.pdf');

      storageMode = 'legacy';
      const legacy = await newProvider();
      await expect(save(legacy, 'Other.pdf')).rejects.toThrow(/ngdpbase\.files\.storage/);
      storageMode = undefined;
      const unset = await newProvider();
      await expect(save(unset, 'Other.pdf')).rejects.toThrow(/ngdpbase\.files\.storage/);

      expect((await fs.readdir(pagesDir)).filter(f => f.endsWith('.bin'))).toEqual([`${saved.uuid}.bin`]);
      expect(await legacy.getAllPages()).toEqual([]);
    });

    test('the old attachments pool is byte-for-byte unchanged by records, and by flipping the switch either way', async () => {
      const pool = path.join(testDir, 'attachments');
      await fs.outputFile(path.join(pool, 'attachment-metadata.json'), '{"abc":{"name":"old.pdf"}}');
      await fs.outputFile(path.join(pool, 'abc.pdf'), BYTES);
      const snapshot = async (): Promise<Record<string, string>> => {
        const out: Record<string, string> = {};
        for (const f of await filesUnder(pool)) out[path.relative(pool, f)] = sha(await fs.readFile(f));
        return out;
      };
      const before = await snapshot();

      await save(await newProvider(), 'Lease.pdf');
      storageMode = 'legacy';
      await expect(save(await newProvider(), 'Other.pdf')).rejects.toThrow();
      storageMode = 'records';
      await save(await newProvider(), 'Lease.pdf');

      expect(await snapshot()).toEqual(before);
    });
  });

  describe('a sealed vault', () => {
    beforeEach(async () => {
      const created = await createUserKeys('pw', { kdf: TEST_PRIVATE_STORE_KDF });
      const record = createEncryptedStore(created.kek);
      await fs.ensureDir(path.dirname(privateUserKeysPath(pagesDir, 'molly')));
      await fs.writeJson(privateUserKeysPath(pagesDir, 'molly'), created.envelope);
      await fs.ensureDir(path.dirname(storeMetaPath(pagesDir, 'molly', STORE)));
      await fs.writeJson(storeMetaPath(pagesDir, 'molly', STORE), record);
      unlockPrivateStores('sid', 'molly', created.kek);
      setUnlockedDek('sid', STORE, unwrapDek(created.kek, record));
    });

    const place = { owner: 'molly', store: STORE };

    test('keeps the bytes and the record sealed on disk and reads them back for the owner', async () => {
      const p = await newProvider();
      const saved = await p.saveFileRecord({ name: 'Diary Scan.pdf', bytes: BYTES, encodingFormat: 'application/pdf', place }, MOLLY);

      const storeRoot = path.join(pagesDir, 'vaults', 'molly', STORE);
      const bin = await fs.readFile(path.join(storeRoot, `${saved.uuid}.bin`));
      expect(isSealedBytes(bin)).toBe(true);
      const leaks: string[] = [];
      for (const f of await filesUnder(pagesDir)) {
        const text = (await fs.readFile(f)).toString('latin1');
        if (text.includes('SECRET-PDF-BODY') || text.includes('Diary Scan')) leaks.push(path.relative(pagesDir, f));
      }
      expect(leaks).toEqual([]);
      expect(await fs.readFile(indexPath, 'utf8').catch(() => '')).not.toContain(saved.uuid);

      const back = await p.getFileRecord(saved.uuid, MOLLY, place);
      expect(Buffer.compare(back!.bytes, BYTES)).toBe(0);
      expect(back!.metadata.title).toBe('Diary Scan.pdf');
    });

    test('refuses a save without the key and writes nothing; a locked read finds nothing', async () => {
      const p = await newProvider();
      const saved = await p.saveFileRecord({ name: 'Diary Scan.pdf', bytes: BYTES, encodingFormat: 'application/pdf', place }, MOLLY);
      const storeRoot = path.join(pagesDir, 'vaults', 'molly', STORE);
      const before = (await fs.readdir(storeRoot)).sort();

      lockPrivateStores('sid');
      await expect(
        p.saveFileRecord({ name: 'More.pdf', bytes: BYTES, encodingFormat: 'application/pdf', place }, MOLLY)
      ).rejects.toThrow(/locked/);
      expect((await fs.readdir(storeRoot)).sort()).toEqual(before);
      await expect(p.getFileRecord(saved.uuid, MOLLY, place)).rejects.toThrow(/locked/);
    });
  });

  describe('backup and restore', () => {
    test('carry the public .bin with its record, byte for byte', async () => {
      const p = await newProvider();
      const saved = await save(p, 'Lease.pdf');
      const backup = await p.backup();

      const fresh = await fs.mkdtemp(path.join(os.tmpdir(), 'vfp-file-records-restore-'));
      try {
        const saveDirs = { pagesDir, requiredDir, indexPath, testDir };
        pagesDir = path.join(fresh, 'pages');
        requiredDir = path.join(fresh, 'required-pages');
        indexPath = path.join(fresh, 'data', 'page-index.json');
        testDir = fresh;
        const target = await newProvider();
        await target.restore(backup);
        expect(Buffer.compare(await fs.readFile(path.join(pagesDir, `${saved.uuid}.bin`)), BYTES)).toBe(0);
        expect(Buffer.compare((await target.getFileRecord(saved.uuid, MOLLY))!.bytes, BYTES)).toBe(0);
        expect(await target.getAllPages()).toEqual([]);
        ({ pagesDir, requiredDir, indexPath, testDir } = saveDirs);
      } finally {
        await fs.remove(fresh);
      }
    });

    test('carry a sealed vault\'s .bin as stored (still sealed)', async () => {
      const created = await createUserKeys('pw', { kdf: TEST_PRIVATE_STORE_KDF });
      const record = createEncryptedStore(created.kek);
      await fs.ensureDir(path.dirname(privateUserKeysPath(pagesDir, 'molly')));
      await fs.writeJson(privateUserKeysPath(pagesDir, 'molly'), created.envelope);
      await fs.ensureDir(path.dirname(storeMetaPath(pagesDir, 'molly', STORE)));
      await fs.writeJson(storeMetaPath(pagesDir, 'molly', STORE), record);
      unlockPrivateStores('sid', 'molly', created.kek);
      setUnlockedDek('sid', STORE, unwrapDek(created.kek, record));

      const p = await newProvider();
      const place = { owner: 'molly', store: STORE };
      const saved = await p.saveFileRecord({ name: 'Diary Scan.pdf', bytes: BYTES, encodingFormat: 'application/pdf', place }, MOLLY);
      const backup = await p.backup();
      const entry = backup.privateFiles?.find(f => f.relativePath === `vaults/molly/${STORE}/${saved.uuid}.bin`);
      expect(entry).toBeDefined();
      expect(isSealedBytes(Buffer.from(entry!.base64, 'base64'))).toBe(true);
    });

    test('restore a sealed vault\'s record and .bin: still sealed on disk, readable once unlocked', async () => {
      const created = await createUserKeys('pw', { kdf: TEST_PRIVATE_STORE_KDF });
      const record = createEncryptedStore(created.kek);
      await fs.ensureDir(path.dirname(privateUserKeysPath(pagesDir, 'molly')));
      await fs.writeJson(privateUserKeysPath(pagesDir, 'molly'), created.envelope);
      await fs.ensureDir(path.dirname(storeMetaPath(pagesDir, 'molly', STORE)));
      await fs.writeJson(storeMetaPath(pagesDir, 'molly', STORE), record);
      unlockPrivateStores('sid', 'molly', created.kek);
      setUnlockedDek('sid', STORE, unwrapDek(created.kek, record));

      const p = await newProvider();
      const place = { owner: 'molly', store: STORE };
      const saved = await p.saveFileRecord({ name: 'Diary Scan.pdf', bytes: BYTES, encodingFormat: 'application/pdf', place }, MOLLY);
      const backup = await p.backup();

      const fresh = await fs.mkdtemp(path.join(os.tmpdir(), 'vfp-file-records-restore-'));
      try {
        const saveDirs = { pagesDir, requiredDir, indexPath, testDir };
        pagesDir = path.join(fresh, 'pages');
        requiredDir = path.join(fresh, 'required-pages');
        indexPath = path.join(fresh, 'data', 'page-index.json');
        testDir = fresh;
        const target = await newProvider();
        await target.restore(backup);
        const bin = await fs.readFile(path.join(pagesDir, 'vaults', 'molly', STORE, `${saved.uuid}.bin`));
        expect(isSealedBytes(bin)).toBe(true);
        expect(bin.toString('latin1')).not.toContain('SECRET-PDF-BODY');
        const back = await target.getFileRecord(saved.uuid, MOLLY, place);
        expect(Buffer.compare(back!.bytes, BYTES)).toBe(0);
        ({ pagesDir, requiredDir, indexPath, testDir } = saveDirs);
      } finally {
        await fs.remove(fresh);
      }
    });
  });
});
