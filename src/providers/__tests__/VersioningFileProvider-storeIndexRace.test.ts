/**
 * A vault's pages-index.json keeps every page when saves run at once (#1463).
 * /my/journal lists a vault from this index, so an entry missing here is an
 * entry missing from the list while its file is still on disk.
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
import {
  DEFAULT_PRIVATE_STORE,
  formatPrivatePageName,
  storePageIndexPath
} from '../../utils/privateStorePath';
import { clearUnlockedPrivateStores } from '../../utils/privateStoreUnlock';

// The owner writes her own private pages; the handle reaches her unlocked keys (#1382).
const MOLLY = { ...actor('molly'), privateStoreHandle: 'sid' };


describe('a vault page index under concurrent saves (#1463)', () => {
  let testDir: string;
  let pagesDir: string;
  let requiredDir: string;
  let indexPath: string;
  let engine: { getManager: (name: string) => unknown };

  const config = (): Record<string, unknown> => ({
    'ngdpbase.page.enabled': true,
    'ngdpbase.page.provider.filesystem.storagedir': pagesDir,
    'ngdpbase.page.provider.filesystem.requiredpagesdir': requiredDir,
    'ngdpbase.page.provider.filesystem.encoding': 'utf-8',
    'ngdpbase.page.provider.versioning.indexfile': indexPath,
    'ngdpbase.page.provider.versioning.deltastorage': true,
    'ngdpbase.page.provider.versioning.compression': 'none',
    'ngdpbase.system-category': {
      general: { label: 'general', storageLocation: { defaultstore: 'pages/' } }
    }
  });

  const newProvider = async (): Promise<VersioningFileProvider> => {
    const p = new VersioningFileProvider(engine);
    await p.initialize();
    return p;
  };

  // #1456: each store keeps its own page index; private pages are never in page-index.json.
  const readStoreIndex = async (store: string = DEFAULT_PRIVATE_STORE) =>
    JSON.parse(await fs.readFile(storePageIndexPath(pagesDir, 'molly', store), 'utf8'));

  // The engine a private save needs: config, and ValidationManager to name the
  // page's slug (#1456 — FileSystemProvider has no fallback).
  const engineWith = (configManager: unknown): { getManager: (name: string) => unknown } => {
    const e: { getManager: (name: string) => unknown } = { getManager: () => null };
    const validation = new ValidationManager(e);
    e.getManager = vi.fn((name: string) =>
      name === 'ConfigurationManager' ? configManager : name === 'ValidationManager' ? validation : null);
    return e;
  };

  beforeEach(async () => {
    testDir = path.join(os.tmpdir(), `vfp-priv-store-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    pagesDir = path.join(testDir, 'pages');
    requiredDir = path.join(testDir, 'required-pages');
    indexPath = path.join(testDir, 'data', 'page-index.json');
    await fs.ensureDir(testDir);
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
    engine = engineWith(configManager);
  });

  afterEach(async () => {
    clearUnlockedPrivateStores();
    await fs.remove(testDir);
  });

  test('saves of different pages into one vault at once all stay in its index', async () => {
    const provider = await newProvider();
    const names = Array.from({ length: 23 }, (_, i) => `Journal — molly — 2026-06-${String(i + 1).padStart(2, '0')}`);
    await Promise.all(names.map((title, i) => provider.savePage(
      formatPrivatePageName('molly', DEFAULT_PRIVATE_STORE, title),
      `entry ${i}`,
      { uuid: `aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12, '0')}`, private: true, author: 'molly' },
      MOLLY
    )));
    const files = (await fs.readdir(path.join(pagesDir, 'vaults', 'molly', DEFAULT_PRIVATE_STORE))).filter((f) => f.endsWith('.md'));
    expect(files).toHaveLength(23);
    expect(Object.keys((await readStoreIndex()).pages)).toHaveLength(23);
    expect(await provider.getPagesByCreator('molly', MOLLY)).toHaveLength(23);
  });
});
