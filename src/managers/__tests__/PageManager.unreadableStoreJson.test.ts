/**
 * A store.json that cannot be read must not turn a page lookup into a 500 — #3118.
 *
 * A shared folder (a kind that is not sealed) whose `store.json` is corrupt was read
 * as plain, so its page index, which is sealed bytes, went to JSON.parse and every
 * lookup threw SyntaxError. The folder must read as closed instead: not found.
 * Exercised through the real PageManager and FileSystemProvider.
 */

vi.unmock('../PageManager');
vi.unmock('../../providers/FileSystemProvider');

import { randomBytes } from 'crypto';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import PageManager from '../PageManager';
import ValidationManager from '../../managers/ValidationManager';
import FileSystemProvider from '../../providers/FileSystemProvider';
import { actor } from '../../test-support/actors';
import type { ActorContext } from '../../context/ActorContext';
import { formatPrivatePageName, storeMetaPath, storePageIndexPath } from '../../utils/privateStorePath';
import { sealBytes } from '../../utils/privateStoreCrypto';
import { clearUnlockedPrivateStores } from '../../utils/privateStoreUnlock';
import { withWriteDoorAllowing } from '../../__tests__/__fixtures__/pageWriteDoor';

const MOLLY: ActorContext = { ...actor('molly'), privateStoreHandle: 'sid' };

/** `notes` is a vault kind that is not sealed: the shape of a shared folder. */
const SYSTEM_CATEGORIES = {
  general: { label: 'general', default: true, storageLocation: { defaultstore: 'pages/', privatestore: 'pages/vaults/{user}/default/' } },
  notes: { label: 'notes', encrypt: false, storageLocation: { defaultstore: 'pages/', privatestore: 'pages/vaults/{user}/notes/' } }
};

const NOTE = formatPrivatePageName('molly', 'notes', 'Shopping');

describe('an unreadable store.json reads as closed, not as a 500 (#3118)', () => {
  let testDir: string;
  let pagesDir: string;
  let manager: PageManager;

  const build = async (): Promise<void> => {
    const configManager = {
      getProperty: vi.fn((key: string, fallback: unknown) => {
        const config: Record<string, unknown> = {
          'ngdpbase.page.provider.filesystem.storagedir': pagesDir,
          'ngdpbase.page.provider.filesystem.requiredpagesdir': path.join(testDir, 'required-pages'),
          'ngdpbase.page.provider.filesystem.encoding': 'utf-8',
          'ngdpbase.page.provider': 'filesystemprovider',
          'ngdpbase.system-category': SYSTEM_CATEGORIES
        };
        return config[key] !== undefined ? config[key] : fallback;
      }),
      getResolvedDataPath: vi.fn((key: string, fallback: string) =>
        (key === 'ngdpbase.page.provider.filesystem.storagedir' ? pagesDir : fallback)),
      getInstanceDataFolder: vi.fn(() => testDir)
    };
    const notificationManager = { notifyAdmins: vi.fn(async () => 'id') };
    const searchManager = { updatePageInIndex: vi.fn(), removePageFromIndex: vi.fn() };
    let validation: unknown = null;
    const engine = {
      getManager: vi.fn(withWriteDoorAllowing((name: string) => {
        if (name === 'ConfigurationManager') return configManager;
        if (name === 'ValidationManager') return validation;
        if (name === 'SearchManager') return searchManager;
        if (name === 'NotificationManager') return notificationManager;
        return null;
      }))
    };
    validation = new ValidationManager(engine);
    const provider = new FileSystemProvider(engine);
    await provider.initialize();
    manager = new PageManager(engine);
    (manager as unknown as { provider: unknown }).provider = provider;
  };

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'unreadable-store-json-'));
    pagesDir = path.join(testDir, 'pages');
    await fs.ensureDir(pagesDir);
    await build();
    // A page index that is sealed bytes, beside a store.json that cannot be parsed.
    const index = storePageIndexPath(pagesDir, 'molly', 'notes');
    await fs.ensureDir(path.dirname(index));
    await fs.writeFile(index, sealBytes(randomBytes(32), Buffer.from('{"version":1,"pages":{}}')));
    await fs.writeFile(storeMetaPath(pagesDir, 'molly', 'notes'), '{ not json');
  });

  afterEach(async () => {
    clearUnlockedPrivateStores();
    await fs.remove(testDir);
  });

  test('a page lookup in that folder is not found, and does not throw', async () => {
    expect(manager.pageExists(NOTE, MOLLY)).toBe(false);
    expect(await manager.getPage(NOTE, MOLLY)).toBeNull();
  });
});
