/**
 * An admin encrypts the files of a shared folder that are not encrypted
 * (#3100, epic #3064; approach approved by @guswillecke on #3100).
 *
 * `folderEncryption` says how a folder stands (Encrypted, Needs attention) and
 * how many files are in the clear; `sealFolder` seals them where they stand
 * with the folder's own key. Admins only, recorded before anything changes
 * (refuse on failure), and the unwrapped key is zeroed when it is done.
 *
 * Real files under a per-test mkdtemp folder (removed afterwards, never a
 * data/ tree) and a random server key per test; the configuration, the PDP,
 * ConsentManager, PageManager and the audit sink are stand-ins, as in
 * SharedFolderManager.encrypted.test.ts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import SharedFolderManager, { SharedFolderRefusedError } from '../SharedFolderManager';
import { SHARED_FOLDERS_KEY_ENV } from '../../utils/sharedFoldersKey';
import { isSealedBytes, openBytes, sealBytes } from '../../utils/privateStoreCrypto';

const admin = { username: 'ann', roles: ['admin'], isAuthenticated: true, signIn: { aal: 2 } } as never;
const rita = { username: 'rita', roles: ['editor'], isAuthenticated: true } as never;

describe('folderEncryption and sealFolder (#3100)', () => {
  let dir: string;
  let confirmed: Set<string>;
  let audited: Array<Record<string, unknown>>;
  let auditFails: boolean;
  let sealedCaches: Array<[string, string]>;
  const savedKey = process.env[SHARED_FOLDERS_KEY_ENV];

  const build = async (): Promise<SharedFolderManager> => {
    const managers: Record<string, unknown> = {
      ConfigurationManager: {
        getProperty: (_k: string, d: unknown) => d,
        getCustomProperty: () => null,
        getResolvedDataPath: (k: string, d: string) => (k === 'ngdpbase.shared-folders.storagedir' ? dir : k === 'ngdpbase.page.provider.filesystem.storagedir' ? path.join(dir, 'pages') : d)
      },
      ConsentManager: {
        documents: async (scope: string) => [{ id: scope }],
        pendingFor: async (u: string, _scope: string, subject?: string) => (confirmed.has(`${u}/${subject}`) ? [] : [{ id: 'w' }])
      },
      PolicyDecisionPoint: {
        policies: () => [],
        permits: async (s: { roles: string[] }) => s.roles.includes('admin'),
        decide: async () => ({ permit: true })
      },
      AuditManager: {
        logAuditEvent: async (e: Record<string, unknown>) => {
          if (auditFails && e.action === 'shared-folder-seal') throw new Error('audit store down');
          audited.push(e);
          return 'evt';
        },
        flushAuditQueue: async () => {}
      },
      PageManager: { afterVaultSealed: async (_ctx: unknown, owner: string, store: string) => { sealedCaches.push([owner, store]); } }
    };
    const manager = new SharedFolderManager({ getManager: (n: string) => managers[n] ?? null });
    await manager.initialize();
    return manager;
  };

  /** A manager with a folder `finance` made the normal way, so it has a key and an encrypted store.json. */
  const withFolder = async (): Promise<SharedFolderManager> => {
    const m = await build();
    const { token, words } = await m.prepareRecoveryWords(admin);
    const wordsId = await m.saveRecoveryWords(admin, token, words.join(' '));
    confirmed.add(`ann/${wordsId}`);
    await m.createFolder(admin, 'finance');
    return m;
  };

  const folderDir = (name = 'finance'): string => path.join(dir, 'pages', 'vaults', 'shared-folders', name);
  const storeJson = (name = 'finance'): string => path.join(folderDir(name), 'store.json');
  const put = (rel: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(folderDir(), rel)), { recursive: true });
    fs.writeFileSync(path.join(folderDir(), rel), text);
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-folders-3100-'));
    process.env[SHARED_FOLDERS_KEY_ENV] = randomBytes(32).toString('base64');
    confirmed = new Set();
    audited = [];
    auditFails = false;
    sealedCaches = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
    if (savedKey === undefined) delete process.env[SHARED_FOLDERS_KEY_ENV]; else process.env[SHARED_FOLDERS_KEY_ENV] = savedKey;
  });

  describe('folderEncryption', () => {
    test('a folder with its key and an encrypted store.json and nothing in the clear is Encrypted', async () => {
      const m = await withFolder();
      expect(await m.folderEncryption('finance')).toEqual({ state: 'encrypted', plaintextFiles: 0, unreadable: false });
    });

    test('a folder holding files in the clear is Needs attention, with how many', async () => {
      const m = await withFolder();
      put('u1.md', 'in the clear');
      put('versions/u1/v1.md', 'in the clear');
      expect(await m.folderEncryption('finance')).toEqual({ state: 'needs-attention', plaintextFiles: 2, unreadable: false });
    });

    test('a folder with a key whose store.json is missing is Needs attention even with no files', async () => {
      const m = await withFolder();
      fs.rmSync(storeJson());
      expect(await m.folderEncryption('finance')).toEqual({ state: 'needs-attention', plaintextFiles: 0, unreadable: false });
    });

    test('a folder with a key whose store.json says encrypt: false is Needs attention', async () => {
      const m = await withFolder();
      fs.writeFileSync(storeJson(), JSON.stringify({ kind: 'shared-folder', encrypt: false }));
      expect((await m.folderEncryption('finance')).state).toBe('needs-attention');
    });

    test('a store.json that cannot be read is Needs attention and says it is unreadable, so no button is offered', async () => {
      const m = await withFolder();
      fs.writeFileSync(storeJson(), '{ not json');
      expect(await m.folderEncryption('finance')).toEqual({ state: 'needs-attention', plaintextFiles: 0, unreadable: true });
    });

    test('a name with no folder key is Not encrypted and nothing throws', async () => {
      const m = await withFolder();
      expect((await m.folderEncryption('nothing-here')).state).toBe('not-encrypted');
      expect((await m.folderEncryption('../../etc')).state).toBe('not-encrypted');
    });
  });

  describe('sealFolder', () => {
    test('seals the files in the clear with the folder key: every file opens with it, none is readable in plaintext, the folder shows Encrypted', async () => {
      const m = await withFolder();
      put('u1.md', 'the budget');
      put('attachments/a1.bin', 'attachment');
      const { files } = await m.sealFolder(admin, 'finance');
      expect(files).toBe(2);
      const key = await m.openFolderKey(admin, 'finance').catch(() => null);
      // openFolderKey asks the PDP for shared-folder-read, which this stand-in permits an admin.
      expect(key).not.toBeNull();
      for (const [rel, text] of [['u1.md', 'the budget'], ['attachments/a1.bin', 'attachment']]) {
        const bytes = fs.readFileSync(path.join(folderDir(), rel));
        expect(isSealedBytes(bytes)).toBe(true);
        expect(bytes.includes(Buffer.from(text))).toBe(false);
        expect(openBytes(key as Buffer, bytes).toString('utf8')).toBe(text);
      }
      expect(await m.folderEncryption('finance')).toEqual({ state: 'encrypted', plaintextFiles: 0, unreadable: false });
      expect(await m.isEncrypted('finance')).toBe(true);
    });

    test('writes store.json for a folder with a key and no store.json, with no plaintext files', async () => {
      const m = await withFolder();
      fs.rmSync(storeJson());
      await m.sealFolder(admin, 'finance');
      const record = JSON.parse(fs.readFileSync(storeJson(), 'utf8'));
      expect(record).toMatchObject({ kind: 'shared-folder', encrypt: true });
      expect(record.dekWrap).toBeUndefined();
      expect(await m.isEncrypted('finance')).toBe(true);
    });

    test('a store.json that cannot be read is refused with a message that says what to fix, and nothing changes', async () => {
      const m = await withFolder();
      put('u1.md', 'in the clear');
      fs.writeFileSync(storeJson(), '{ not json');
      await expect(m.sealFolder(admin, 'finance')).rejects.toThrow(/cannot be read/);
      expect(fs.readFileSync(path.join(folderDir(), 'u1.md'), 'utf8')).toBe('in the clear');
      expect(fs.readFileSync(storeJson(), 'utf8')).toBe('{ not json');
    });

    test('a person who is not an admin is refused, and nothing is recorded or changed', async () => {
      const m = await withFolder();
      put('u1.md', 'in the clear');
      audited = [];
      await expect(m.sealFolder(rita, 'finance')).rejects.toBeInstanceOf(SharedFolderRefusedError);
      expect(audited).toEqual([]);
      expect(fs.readFileSync(path.join(folderDir(), 'u1.md'), 'utf8')).toBe('in the clear');
    });

    test('it is recorded as shared-folder-seal before anything changes; when the record cannot be written, nothing changes', async () => {
      const m = await withFolder();
      put('u1.md', 'in the clear');
      audited = [];
      auditFails = true;
      await expect(m.sealFolder(admin, 'finance')).rejects.toThrow();
      expect(fs.readFileSync(path.join(folderDir(), 'u1.md'), 'utf8')).toBe('in the clear');
      auditFails = false;
      await m.sealFolder(admin, 'finance');
      expect(audited.find((e) => e.action === 'shared-folder-seal')).toMatchObject({ eventType: 'shared-folder-seal', resource: 'shared/finance', result: 'success' });
    });

    test('a folder with no key is refused', async () => {
      const m = await withFolder();
      fs.mkdirSync(folderDir('orphan'), { recursive: true });
      await expect(m.sealFolder(admin, 'orphan')).rejects.toThrow(/no key|no shared folder/i);
    });

    test('a folder that is already Encrypted with nothing in the clear is refused', async () => {
      const m = await withFolder();
      await expect(m.sealFolder(admin, 'finance')).rejects.toThrow(/already encrypted/);
    });

    test('the unwrapped folder key is zeroed when the seal ends, on success and on failure', async () => {
      const m = await withFolder();
      put('u1.md', 'in the clear');
      const handed: Buffer[] = [];
      const real = (m as unknown as { folderKey: (n: string) => Buffer | undefined }).folderKey.bind(m);
      vi.spyOn(m as unknown as { folderKey: (n: string) => Buffer | undefined }, 'folderKey').mockImplementation((n: string) => {
        const key = real(n);
        if (key) handed.push(key);
        return key;
      });
      await m.sealFolder(admin, 'finance');
      expect(handed.length).toBeGreaterThan(0);
      for (const key of handed) expect(key.every((b) => b === 0)).toBe(true);

      handed.length = 0;
      // A file sealed with another key makes the seal itself throw, after the key was fetched.
      fs.rmSync(storeJson());
      put('u2.md', 'in the clear');
      fs.writeFileSync(path.join(folderDir(), 'u3.md'), sealBytes(randomBytes(32), Buffer.from('another key')));
      await expect(m.sealFolder(admin, 'finance')).rejects.toThrow();
      expect(handed.length).toBeGreaterThan(0);
      for (const key of handed) expect(key.every((b) => b === 0)).toBe(true);
    });

    test('the page and search caches of the folder are refreshed once it is sealed', async () => {
      const m = await withFolder();
      put('u1.md', 'in the clear');
      await m.sealFolder(admin, 'finance');
      expect(sealedCaches).toEqual([['shared-folders', 'finance']]);
    });
  });
});
