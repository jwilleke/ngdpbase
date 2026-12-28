/**
 * Provider parity for #3273: `FileSystemProvider`, the other page provider in
 * `src/providers/`, stores a file as a record plus `{uuid}.bin` the same way
 * `VersioningFileProvider` does (its own test file covers that one).
 *
 * Every test runs the real provider over a fresh temporary data folder. The
 * bytes are deliberately not valid UTF-8, so a text round trip would show.
 */

vi.unmock('../VersioningFileProvider');
vi.unmock('../../providers/VersioningFileProvider');
vi.unmock('../FileSystemProvider');
vi.unmock('../../providers/FileSystemProvider');

import FileSystemProvider from '../FileSystemProvider';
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
import { clearUnlockedPrivateStores, setUnlockedDek, unlockPrivateStores } from '../../utils/privateStoreUnlock';

const MOLLY = { ...actor('molly'), privateStoreHandle: 'sid' };
const STORE = 'photos';
/** Not valid UTF-8, with a plain-text marker a leak would show. */
const BYTES = Buffer.concat([Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28]), Buffer.from('SECRET-PDF-BODY')]);
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

describe('file records on FileSystemProvider (#3273)', () => {
  let testDir: string;
  let pagesDir: string;
  let requiredDir: string;
  let engine: { getManager: (name: string) => unknown };

  const newProvider = async (): Promise<FileSystemProvider> => {
    const p = new FileSystemProvider(engine);
    await p.initialize();
    return p;
  };
  const save = (p: FileSystemProvider, name: string, bytes: Buffer = BYTES) =>
    p.saveFileRecord({ name, bytes, encodingFormat: 'application/pdf', metadata: { 'x-custom': { a: [1] }, legacyId: 'abc' } }, MOLLY);

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fsp-file-records-'));
    pagesDir = path.join(testDir, 'pages');
    requiredDir = path.join(testDir, 'required-pages');
    const values: Record<string, unknown> = {
      'ngdpbase.page.enabled': true,
      'ngdpbase.page.provider.filesystem.storagedir': pagesDir,
      'ngdpbase.page.provider.filesystem.requiredpagesdir': requiredDir,
      'ngdpbase.page.provider.filesystem.encoding': 'utf-8',
      'ngdpbase.files.storage': 'records',
      'ngdpbase.system-category': { general: { label: 'general', storageLocation: { defaultstore: 'pages/' } } }
    };
    const configManager = {
      getProperty: vi.fn((key: string, def: unknown) => (values[key] !== undefined ? values[key] : def)),
      getResolvedDataPath: vi.fn((key: string, def: unknown) => {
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

  test('saves a record and bytes, reads them back with unknown front matter, and keeps them out of page lists', async () => {
    const p = await newProvider();
    await p.savePage('Home', 'hello', { author: 'molly' }, MOLLY);
    const before = { all: await p.getAllPages(), info: (await p.getAllPageInfo()).map(i => i.title) };
    const saved = await save(p, 'Lease.pdf');
    expect({ all: await p.getAllPages(), info: (await p.getAllPageInfo()).map(i => i.title) }).toEqual(before);

    expect(Buffer.compare(await fs.readFile(path.join(pagesDir, `${saved.uuid}.bin`)), BYTES)).toBe(0);
    const back = await p.getFileRecord(saved.uuid, MOLLY);
    expect(Buffer.compare(back!.bytes, BYTES)).toBe(0);
    expect(back!.metadata).toMatchObject({ title: 'Lease.pdf', sha256: sha(BYTES), legacyId: 'abc', 'x-custom': { a: [1] } });
    expect((await p.getAllRecords(MOLLY)).map(r => [r.title, r.kind]).sort()).toEqual([['Home', 'page'], ['Lease.pdf', 'file']]);
  });

  test('two saves of identical bytes make two records', async () => {
    const p = await newProvider();
    const a = await save(p, 'Lease.pdf');
    const b = await save(p, 'Lease.pdf');
    expect(a.uuid).not.toBe(b.uuid);
    expect((await p.getAllRecords(MOLLY)).filter(r => r.kind === 'file')).toHaveLength(2);
  });

  test('a sealed vault holds the bytes sealed on disk', async () => {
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
    const bin = await fs.readFile(path.join(pagesDir, 'vaults', 'molly', STORE, `${saved.uuid}.bin`));
    expect(isSealedBytes(bin)).toBe(true);
    expect(Buffer.compare((await p.getFileRecord(saved.uuid, MOLLY, place))!.bytes, BYTES)).toBe(0);
  });

  test('backup carries the public .bin with its record', async () => {
    const p = await newProvider();
    const saved = await save(p, 'Lease.pdf');
    const backup = await p.backup();
    const names = (backup.publicFiles ?? []).map(f => f.name).sort();
    expect(names).toEqual([`${saved.uuid}.bin`, `${saved.uuid}.file`].sort());
    const bin = backup.publicFiles!.find(f => f.name.endsWith('.bin'))!;
    expect(Buffer.compare(Buffer.from(bin.base64, 'base64'), BYTES)).toBe(0);
  });
});
