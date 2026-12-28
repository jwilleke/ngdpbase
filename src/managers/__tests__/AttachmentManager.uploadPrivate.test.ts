/**
 * Private destination on uploadAttachment. #1396, #1398
 *
 * A new upload onto a private page is always private, in that page's author's
 * store — the author owns the page and every attachment uploaded onto it.
 * With no private page, options.private === true writes the uploader's store;
 * absent/false stays the public pool. Sealed writes need the owner's DEK (#1394).
 *
 * #1460: EVERY private store keeps its own files, so a private upload reaches
 * `storeFileInStore` with the store's location — plain or sealed — and never
 * `storeAttachment`. The destination decisions below are asserted on that
 * location; the public pool is what `stored` still records.
 */

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import AttachmentManager from '../AttachmentManager';
import { withFilesDoor } from '../../test-support/filesDoor';
import { mayActInPrivateContainer } from '../../utils/privateStoreAccess';
import type { ActorContext } from '../../context/ActorContext';
import {
  TEST_PRIVATE_STORE_KDF,
  createEncryptedStore,
  createUserKeys,
  unwrapDek
} from '../../utils/privateStoreCrypto';
import { storeMetaPath } from '../../utils/privateStorePath';
import {
  clearUnlockedPrivateStores,
  setUnlockedDek,
  unlockPrivateStores
} from '../../utils/privateStoreUnlock';
import { vaultCategories } from '../../test-support/vaults';

const CTX = { username: 'molly', isAuthenticated: true, roles: ['editor'] };
const FILE = { originalName: 'labs.pdf', mimeType: 'application/pdf', size: 4 };
const kdf = TEST_PRIVATE_STORE_KDF;

type StoredCall = unknown[];

function makeManager(opts: {
  pagesDir: string;
  stored: StoredCall[];
  /** #1400/#1460: uploads that went into a private store's own index. */
  storeStored?: unknown[];
  getProperty?: (key: string, fallback: unknown) => unknown;
  allow?: boolean;
  noConfig?: boolean;
  pageOwner?: ReturnType<typeof vi.fn>;
}): AttachmentManager {
  const getProperty = opts.getProperty ?? ((_key: string, fallback: unknown) => fallback);
  const pageOwner = opts.pageOwner ?? vi.fn().mockResolvedValue(null);
  const engine = {
    getManager: (name: string) => {
      // #1431 step 14: decisions are the PDP's.
      if (name === 'PolicyDecisionPoint') {
        return { permits: () => Promise.resolve(opts.allow !== false), decide: () => Promise.resolve({ permit: opts.allow !== false }) };
      }
      if (name === 'AuditManager') {
        return { logAuditEvent: vi.fn().mockResolvedValue('id'), flushAuditQueue: () => Promise.resolve() };
      }
      if (name === 'ConfigurationManager') {
        if (opts.noConfig) return null;
        return {
          getProperty,
          getResolvedDataPath: (k: string, d: string) =>
            k === 'ngdpbase.page.provider.filesystem.storagedir' ? opts.pagesDir : d
        };
      }
      if (name === 'PageManager') {
        return { getPrivatePageOwner: pageOwner };
      }
      if (name === 'PolicyInformationPoint') {
        // ACL Tier 0 on the real container rule, for the page the harness names.
        return {
          canUserAccessPage: vi.fn(async (subject: ActorContext, pageName: string) => {
            const owner = await pageOwner(pageName, subject);
            return owner ? mayActInPrivateContainer(subject, owner.creator) : true;
          })
        };
      }
      return null;
    }
  } as never;
  const m = withFilesDoor(new AttachmentManager(engine));
  (m as unknown as { attachmentProvider: unknown }).attachmentProvider = {
    storeAttachment: (...args: unknown[]) => {
      opts.stored.push(args);
      return Promise.resolve({ identifier: 'att-priv-1', name: FILE.originalName });
    },
    // #1400/#1460: a private store keeps its own files, encrypted or not.
    listFilesInStore: () => Promise.resolve([]),
    storeFileInStore: (...args: unknown[]) => {
      (opts.storeStored ?? []).push(args);
      return Promise.resolve({
        id: 'in-store-1', fileName: 'in-store-1.pdf', name: FILE.originalName, encodingFormat: FILE.mimeType,
        contentSize: 1, fingerprint: 'f', description: '', dateCreated: '', dateModified: '', mentions: []
      });
    }
  };
  return m;
}

function storedMeta(stored: StoredCall[]): {
  isPrivatePage?: boolean;
  pageCreator?: string;
  store?: string;
} {
  return (stored[0])[2];
}

/** #1460: the private destination a `storeFileInStore` call was given. */
function storeLocation(storeStored: unknown[], index = 0): { owner: string; store: string; io: { sealed: boolean } } {
  return (storeStored[index] as [{ owner: string; store: string; io: { sealed: boolean } }])[0];
}

describe('AttachmentManager.uploadAttachment options.private (#1396)', () => {
  let tmp: string;
  let pagesDir: string;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'att-upload-priv-'));
    pagesDir = path.join(tmp, 'pages');
    await fs.ensureDir(pagesDir);
    clearUnlockedPrivateStores();
  });

  afterEach(async () => {
    clearUnlockedPrivateStores();
    await fs.remove(tmp);
  });

  test('private true without pageName: owner is ctx; store from config; does not read a page', async () => {
    const stored: StoredCall[] = [];
    const storeStored: unknown[] = [];
    const getProperty = vi.fn((key: string, fallback: unknown) => {
      if (key === 'ngdpbase.system-category') return vaultCategories('vault');
      return fallback;
    });
    const pageOwner = vi.fn().mockResolvedValue(null);
    const m = makeManager({ pagesDir, stored, storeStored, getProperty, pageOwner });

    await expect(
      m.uploadAttachment(Buffer.from('x'), FILE, CTX, { private: true })
    ).resolves.toMatchObject({ identifier: 'in-store-1', isPrivate: true, creator: 'molly', store: 'vault' });

    expect(pageOwner).not.toHaveBeenCalled();
    expect(getProperty).toHaveBeenCalledWith(
      'ngdpbase.system-category',
      expect.anything()
    );
    // #1460: the store's own index, with a plain I/O — never the public pool.
    expect(stored).toHaveLength(0);
    expect(storeLocation(storeStored)).toMatchObject({ owner: 'molly', store: 'vault', io: { sealed: false } });
  });

  test('private true onto a public page: the uploader\'s store', async () => {
    const stored: StoredCall[] = [];
    const storeStored: unknown[] = [];
    const getProperty = vi.fn((key: string, fallback: unknown) => {
      if (key === 'ngdpbase.system-category') return vaultCategories('vault');
      return fallback;
    });
    const pageOwner = vi.fn().mockResolvedValue(null);
    const m = makeManager({ pagesDir, stored, storeStored, getProperty, pageOwner });

    await m.uploadAttachment(Buffer.from('x'), FILE, CTX, { private: true, pageName: 'Main' });

    expect(pageOwner).toHaveBeenCalledWith('Main', CTX);
    expect(stored).toHaveLength(0);
    expect(storeLocation(storeStored)).toMatchObject({ owner: 'molly', store: 'vault' });
    // The public page it was uploaded onto is the file's mention.
    expect((storeStored[0] as [unknown, unknown, { pageName?: string }])[2].pageName).toBe('Main');
  });

  test('options.store overrides the config default', async () => {
    const stored: StoredCall[] = [];
    const storeStored: unknown[] = [];
    const getProperty = vi.fn((key: string, fallback: unknown) => {
      if (key === 'ngdpbase.system-category') return vaultCategories('vault');
      return fallback;
    });
    const m = makeManager({ pagesDir, stored, storeStored, getProperty });

    await m.uploadAttachment(Buffer.from('x'), FILE, CTX, { private: true, store: 'yourphr' });
    expect(storeLocation(storeStored).store).toBe('yourphr');
  });

  test('absent private onto a public page stays the public pool', async () => {
    const stored: StoredCall[] = [];
    const pageOwner = vi.fn().mockResolvedValue(null);
    const m = makeManager({ pagesDir, stored, pageOwner });

    await m.uploadAttachment(Buffer.from('x'), FILE, CTX, { pageName: 'Main' });

    expect(pageOwner).toHaveBeenCalledWith('Main', CTX);
    const meta = storedMeta(stored);
    expect(meta.isPrivatePage).toBe(false);
    expect(meta.store).toBeUndefined();
    expect(meta.pageCreator).toBeUndefined();
  });

  test('#1398: upload onto a private page is forced private, into the page author\'s store', async () => {
    const stored: StoredCall[] = [];
    const storeStored: unknown[] = [];
    const pageOwner = vi.fn().mockResolvedValue({ creator: 'molly', store: 'yourphr' });
    const m = makeManager({ pagesDir, stored, storeStored, pageOwner });

    // Box unticked (absent) and explicitly false both still land private.
    await m.uploadAttachment(Buffer.from('x'), FILE, CTX, { pageName: 'Diary' });
    await m.uploadAttachment(Buffer.from('y'), FILE, CTX, { pageName: 'Diary', private: false });

    expect(storeStored).toHaveLength(2);
    for (let i = 0; i < storeStored.length; i++) {
      expect(storeLocation(storeStored, i)).toMatchObject({ owner: 'molly', store: 'yourphr' });
    }
    expect(stored).toHaveLength(0);
  });

  test('#1398: the owner\'s own store id wins over options.store', async () => {
    const stored: StoredCall[] = [];
    const storeStored: unknown[] = [];
    const pageOwner = vi.fn().mockResolvedValue({ creator: 'molly', store: 'default' });
    const m = makeManager({ pagesDir, stored, storeStored, pageOwner });

    await m.uploadAttachment(Buffer.from('x'), FILE, CTX, {
      pageName: 'Diary',
      private: true,
      store: 'elsewhere'
    });

    expect(storeLocation(storeStored)).toMatchObject({ owner: 'molly', store: 'default' });
  });

  test('private container: nobody but the owner uploads onto a private page — admin included', async () => {
    const pageOwner = vi.fn().mockResolvedValue({ creator: 'alice', store: 'default' });
    for (const who of [
      { username: 'admin', isAuthenticated: true, roles: ['admin'] },
      { username: 'bob', isAuthenticated: true, roles: ['editor'] }
    ]) {
      const stored: StoredCall[] = [];
      const storeStored: unknown[] = [];
      const m = makeManager({ pagesDir, stored, storeStored, pageOwner });
      await expect(
        m.uploadAttachment(Buffer.from('x'), FILE, who, { pageName: 'Diary' })
      ).rejects.toThrow(/permission denied/i);
      expect(stored).toHaveLength(0);
      expect(storeStored).toHaveLength(0);
    }
  });

  test('private container: a share visitor is refused until the store\'s Share switch exists (#1388)', async () => {
    const pageOwner = vi.fn().mockResolvedValue({ creator: 'alice', store: 'default' });
    const shareVisitor = {
      username: 'Anonymous',
      isAuthenticated: false,
      roles: ['anonymous'],
      viaShare: { id: 's1', issuer: 'alice', actions: ['asset-upload'], resources: [] }
    };
    const stored: StoredCall[] = [];
    const storeStored: unknown[] = [];
    const m = makeManager({ pagesDir, stored, storeStored, pageOwner });
    await expect(
      m.uploadAttachment(Buffer.from('x'), FILE, shareVisitor as never, { pageName: 'Diary' })
    ).rejects.toThrow(/permission denied/i);
    await expect(
      m.uploadAttachment(Buffer.from('x'), FILE, shareVisitor as never, { private: true })
    ).rejects.toThrow(/permission denied/i);
    expect(stored).toHaveLength(0);
    expect(storeStored).toHaveLength(0);
  });

  test('#1398: a failed page lookup refuses the upload rather than falling back to the public pool', async () => {
    const stored: StoredCall[] = [];
    const storeStored: unknown[] = [];
    const pageOwner = vi.fn().mockRejectedValue(new Error('index unavailable'));
    const m = makeManager({ pagesDir, stored, storeStored, pageOwner });

    await expect(
      m.uploadAttachment(Buffer.from('x'), FILE, CTX, { pageName: 'Diary' })
    ).rejects.toThrow(/index unavailable/);
    expect(stored).toHaveLength(0);
    expect(storeStored).toHaveLength(0);
  });

  test('private false stays the public pool', async () => {
    const stored: StoredCall[] = [];
    const m = makeManager({ pagesDir, stored });
    await m.uploadAttachment(Buffer.from('x'), FILE, CTX, { private: false });
    const meta = storedMeta(stored);
    expect(meta.isPrivatePage).toBe(false);
    expect(meta.store).toBeUndefined();
  });

  test('permission denied refuses before store', async () => {
    const stored: StoredCall[] = [];
    const storeStored: unknown[] = [];
    const m = makeManager({ pagesDir, stored, storeStored, allow: false });
    await expect(
      m.uploadAttachment(Buffer.from('x'), FILE, CTX, { private: true })
    ).rejects.toThrow(/permission denied/i);
    expect(stored).toHaveLength(0);
    expect(storeStored).toHaveLength(0);
  });

  test('private true requires ConfigurationManager from the engine', async () => {
    const stored: StoredCall[] = [];
    const storeStored: unknown[] = [];
    const m = makeManager({ pagesDir, stored, storeStored, noConfig: true });
    await expect(
      m.uploadAttachment(Buffer.from('x'), FILE, CTX, { private: true })
    ).rejects.toThrow(/ConfigurationManager/);
    expect(stored).toHaveLength(0);
    expect(storeStored).toHaveLength(0);
  });

  test('encrypt-on refuses without a session DEK', async () => {
    const { kek } = await createUserKeys('pw', { kdf });
    const record = createEncryptedStore(kek);
    const storeId = 'vault';
    await fs.ensureDir(path.dirname(storeMetaPath(pagesDir, 'molly', storeId)));
    await fs.writeJson(storeMetaPath(pagesDir, 'molly', storeId), record);

    const stored: StoredCall[] = [];
    const storeStored: unknown[] = [];
    const m = makeManager({
      pagesDir,
      stored,
      storeStored,
      getProperty: (key, fallback) =>
        key === 'ngdpbase.system-category' ? vaultCategories(storeId) : fallback
    });
    await expect(
      m.uploadAttachment(Buffer.from('x'), FILE, CTX, { private: true })
    ).rejects.toThrow(/locked|DEK/i);
    expect(stored).toHaveLength(0);
    expect(storeStored).toHaveLength(0);
  });

  test('encrypt-on proceeds when the session bag has the DEK', async () => {
    const { kek } = await createUserKeys('pw', { kdf });
    const record = createEncryptedStore(kek);
    const storeId = 'vault';
    await fs.ensureDir(path.dirname(storeMetaPath(pagesDir, 'molly', storeId)));
    await fs.writeJson(storeMetaPath(pagesDir, 'molly', storeId), record);

    unlockPrivateStores('sid', 'molly', kek);
    setUnlockedDek('sid', storeId, unwrapDek(kek, record));

    const stored: StoredCall[] = [];
    const storeStored: unknown[] = [];
    const m = makeManager({
      pagesDir,
      stored,
      storeStored,
      getProperty: (key, fallback) =>
        key === 'ngdpbase.system-category' ? vaultCategories(storeId) : fallback
    });
    // The key is reached through the context's handle, not an ambient session (P1).
    // #1400: the file goes into the store itself, sealed — not the global pool.
    await expect(
      m.uploadAttachment(Buffer.from('x'), FILE, { ...CTX, privateStoreHandle: 'sid' }, { private: true })
    ).resolves.toMatchObject({ identifier: 'in-store-1', isPrivate: true, creator: 'molly', store: storeId });
    expect(stored).toHaveLength(0);
    expect(storeStored).toHaveLength(1);
    expect(storeLocation(storeStored)).toMatchObject({ owner: 'molly', store: storeId, io: { sealed: true } });
  });

  test('encrypt-on: a context without the session handle cannot unlock the store', async () => {
    const { kek } = await createUserKeys('pw', { kdf });
    const record = createEncryptedStore(kek);
    await fs.ensureDir(path.dirname(storeMetaPath(pagesDir, 'molly', 'vault')));
    await fs.writeJson(storeMetaPath(pagesDir, 'molly', 'vault'), record);
    unlockPrivateStores('sid', 'molly', kek);
    setUnlockedDek('sid', 'vault', unwrapDek(kek, record));

    const stored: StoredCall[] = [];
    const storeStored: unknown[] = [];
    const m = makeManager({
      pagesDir,
      stored,
      storeStored,
      getProperty: (key, fallback) =>
        key === 'ngdpbase.system-category' ? vaultCategories('vault') : fallback
    });
    // Molly's keys are unlocked in the process, but this context carries no
    // handle to them — and there is no ambient session to fall back on (P1).
    await expect(
      m.uploadAttachment(Buffer.from('x'), FILE, CTX, { private: true })
    ).rejects.toThrow(/locked|DEK/i);
    expect(stored).toHaveLength(0);
    expect(storeStored).toHaveLength(0);
  });
});
