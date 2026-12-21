/**
 * A vault index entry carries its page's system-category (#2933): written on
 * save, kept through a rename, gone with a delete, and filled in on first read
 * for an index written before the field existed.
 */

vi.unmock('../FileSystemProvider');
vi.unmock('../../providers/FileSystemProvider');

import FileSystemProvider from '../FileSystemProvider';
import ValidationManager from '../../managers/ValidationManager';
import { actor } from '../../test-support/actors';
import fs from 'fs-extra';
import path from 'path';
import os from 'os';
import { DEFAULT_PRIVATE_STORE, formatPrivatePageName, storePageIndexPath } from '../../utils/privateStorePath';
import { clearUnlockedPrivateStores } from '../../utils/privateStoreUnlock';

const UUID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OTHER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const MOLLY = { ...actor('molly'), privateStoreHandle: 'sid' };
const ENTRY = formatPrivatePageName('molly', DEFAULT_PRIVATE_STORE, '2026-03-01 Entry');
const RENAMED = formatPrivatePageName('molly', DEFAULT_PRIVATE_STORE, '2026-03-01 Entry, renamed');

describe('FileSystemProvider vault index system-category (#2933)', () => {
  let testDir: string;
  let pagesDir: string;

  const newProvider = async (): Promise<FileSystemProvider> => {
    const configManager = {
      getProperty: vi.fn((key: string, def: unknown) => ({
        'ngdpbase.page.provider.filesystem.storagedir': pagesDir,
        'ngdpbase.page.provider.filesystem.requiredpagesdir': path.join(testDir, 'required-pages'),
        'ngdpbase.page.provider.filesystem.encoding': 'utf-8'
      } as Record<string, unknown>)[key] ?? def),
      getResolvedDataPath: vi.fn((key: string, def: unknown) =>
        key === 'ngdpbase.page.provider.filesystem.storagedir' ? pagesDir : def),
      getInstanceDataFolder: vi.fn(() => testDir)
    };
    let validationManager: unknown = null;
    const engine = {
      getManager: vi.fn((name: string) => {
        if (name === 'ConfigurationManager') return configManager;
        if (name === 'ValidationManager') return validationManager;
        return null;
      })
    };
    validationManager = new ValidationManager(engine);
    const provider = new FileSystemProvider(engine);
    await provider.initialize();
    return provider;
  };

  const indexFile = (): string => storePageIndexPath(pagesDir, 'molly', DEFAULT_PRIVATE_STORE);
  const readIndex = async (): Promise<Record<string, { systemCategory?: string }>> =>
    ((await fs.readJson(indexFile())) as { pages: Record<string, { systemCategory?: string }> }).pages;
  /** The index as an older release wrote it: no entry has the field. */
  const stripCategories = async (): Promise<void> => {
    const file = (await fs.readJson(indexFile())) as { pages: Record<string, Record<string, unknown>> };
    for (const entry of Object.values(file.pages)) delete entry.systemCategory;
    await fs.writeJson(indexFile(), file);
  };
  const mine = async (provider: FileSystemProvider): Promise<Array<{ uuid: string; systemCategory?: string }>> =>
    provider.getPagesByCreator('molly', MOLLY, { onlyPrivate: true });

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fsp-store-cat-'));
    pagesDir = path.join(testDir, 'pages');
    await fs.ensureDir(pagesDir);
    await fs.ensureDir(path.join(testDir, 'required-pages'));
  });

  afterEach(async () => {
    clearUnlockedPrivateStores();
    await fs.remove(testDir);
  });

  test('a saved page is indexed with its system-category', async () => {
    const provider = await newProvider();
    await provider.savePage(ENTRY, 'body', { uuid: UUID, 'system-category': 'journal' }, MOLLY);
    expect((await readIndex())[UUID].systemCategory).toBe('journal');
    expect((await mine(provider)).find((e) => e.uuid === UUID)?.systemCategory).toBe('journal');
  });

  test('a rename keeps it, and a change of category replaces it', async () => {
    const provider = await newProvider();
    await provider.savePage(ENTRY, 'body', { uuid: UUID, 'system-category': 'journal' }, MOLLY);
    await provider.savePage(RENAMED, 'body', { uuid: UUID, 'system-category': 'journal' }, MOLLY);
    expect((await readIndex())[UUID].systemCategory).toBe('journal');
    await provider.savePage(RENAMED, 'body', { uuid: UUID, 'system-category': 'general' }, MOLLY);
    expect((await readIndex())[UUID].systemCategory).toBe('general');
  });

  test('a deleted page leaves the index with its category', async () => {
    const provider = await newProvider();
    await provider.savePage(ENTRY, 'body', { uuid: UUID, 'system-category': 'journal' }, MOLLY);
    await provider.deletePage(ENTRY, MOLLY);
    expect((await readIndex())[UUID]).toBeUndefined();
    expect((await mine(provider)).find((e) => e.uuid === UUID)).toBeUndefined();
  });

  test('the first read fills an index written before the field existed, with no restart', async () => {
    const provider = await newProvider();
    await provider.savePage(ENTRY, 'body', { uuid: UUID, 'system-category': 'journal' }, MOLLY);
    await provider.savePage(formatPrivatePageName('molly', DEFAULT_PRIVATE_STORE, 'Shopping'), 'milk', { uuid: OTHER }, MOLLY);
    await stripCategories();
    expect((await readIndex())[UUID].systemCategory).toBeUndefined();

    const listed = await mine(provider);
    expect(listed.find((e) => e.uuid === UUID)?.systemCategory).toBe('journal');
    // A page with no category is filled too, so the next read does not open it again.
    expect(listed.find((e) => e.uuid === OTHER)?.systemCategory).toBe('general');
    expect((await readIndex())[UUID].systemCategory).toBe('journal');
  });

  test('a filled index is not read from the page files again', async () => {
    const provider = await newProvider();
    await provider.savePage(ENTRY, 'body', { uuid: UUID, 'system-category': 'journal' }, MOLLY);
    await fs.remove(path.join(pagesDir, 'vaults', 'molly', DEFAULT_PRIVATE_STORE, `${UUID}.md`));
    expect((await mine(provider)).find((e) => e.uuid === UUID)?.systemCategory).toBe('journal');
  });

  test('a page whose file cannot be read stays unfilled, and the rest are filled', async () => {
    const provider = await newProvider();
    await provider.savePage(ENTRY, 'body', { uuid: UUID, 'system-category': 'journal' }, MOLLY);
    await provider.savePage(formatPrivatePageName('molly', DEFAULT_PRIVATE_STORE, 'Other'), 'x', { uuid: OTHER, 'system-category': 'journal' }, MOLLY);
    await stripCategories();
    await fs.remove(path.join(pagesDir, 'vaults', 'molly', DEFAULT_PRIVATE_STORE, `${UUID}.md`));

    const listed = await mine(provider);
    expect(listed.find((e) => e.uuid === UUID)).toBeDefined();
    expect(listed.find((e) => e.uuid === UUID)?.systemCategory).toBeUndefined();
    expect(listed.find((e) => e.uuid === OTHER)?.systemCategory).toBe('journal');
  });
});
