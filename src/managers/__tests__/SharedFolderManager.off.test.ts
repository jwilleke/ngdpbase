/**
 * A site can turn shared folders off, and an admin can remove one that is
 * empty (#3066, from requirement 7 of #3064; approach approved by
 * @guswillecke on #3066).
 *
 * `ngdpbase.shared-folders.enabled` (default true). Off: no shipped folder is
 * made (at start or when the words are confirmed), `createFolder` refuses, no
 * folder is listed or opened, and nothing asks for recovery words.
 * `removeFolder` takes out one empty folder (its place, its key and its entry
 * in keys.json), for an admin with a fresh sign-in, recorded before anything
 * is removed; it works with the setting off, which is how a site clears the
 * folders it made before turning shared folders off.
 *
 * Real files under a per-test mkdtemp folder (removed afterwards, never a
 * data/ tree) and a random server key per test; the configuration, the PDP,
 * ConsentManager and the audit sink are stand-ins, as in
 * SharedFolderManager.test.ts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import SharedFolderManager, { SharedFolderRefusedError } from '../SharedFolderManager';
import { SHARED_FOLDERS_KEY_ENV } from '../../utils/sharedFoldersKey';

const ENABLED = 'ngdpbase.shared-folders.enabled';
const admin = (username = 'ann'): never => ({ username, roles: ['admin'], isAuthenticated: true, signIn: { aal: 2 } }) as never;

describe('shared folders off, and removing a folder (#3066)', () => {
  let dir: string;
  let settings: Record<string, unknown>;
  let custom: Record<string, unknown>;
  let audited: Array<Record<string, unknown>>;
  let auditFails: boolean;
  let admins: Set<string>;
  let fresh: Set<string>;
  let confirmed: Set<string>;
  const savedKey = process.env[SHARED_FOLDERS_KEY_ENV];

  const build = async (): Promise<SharedFolderManager> => {
    const managers: Record<string, unknown> = {
      ConfigurationManager: {
        getProperty: (k: string, d: unknown) => (k in settings ? settings[k] : d),
        getCustomProperty: (k: string) => custom[k] ?? null,
        getResolvedDataPath: (k: string, d: string) => (k === 'ngdpbase.shared-folders.storagedir' ? dir : k === 'ngdpbase.page.provider.filesystem.storagedir' ? path.join(dir, 'pages') : d)
      },
      ConsentManager: {
        documents: async (scope: string) => [{ id: scope }],
        pendingFor: async (u: string, _scope: string, subject?: string) => (confirmed.has(`${u}/${subject}`) ? [] : [{ id: 'w' }])
      },
      PolicyDecisionPoint: {
        policies: () => [],
        permits: (s: { username: string; isAuthenticated: boolean }, a: string) => Promise.resolve(s.isAuthenticated && (a === 'admin-system' ? admins.has(s.username) : a === 'config-manage' && fresh.has(s.username))),
        decide: (s: { isAuthenticated: boolean }, r: { action: string }) => Promise.resolve({ permit: r.action === 'shared-folder-read' && s.isAuthenticated })
      },
      AuditManager: {
        logAuditEvent: (e: Record<string, unknown>) => {
          if (auditFails) return Promise.reject(new Error('audit device full'));
          audited.push(e);
          return Promise.resolve('evt');
        },
        flushAuditQueue: () => Promise.resolve()
      }
    };
    const manager = new SharedFolderManager({ getManager: (n: string) => managers[n] ?? null });
    await manager.initialize();
    return manager;
  };

  /** Words made, saved and confirmed by ann. */
  const setUpWords = async (m: SharedFolderManager): Promise<void> => {
    const { token, words } = await m.prepareRecoveryWords(admin());
    const wordsId = await m.saveRecoveryWords(admin(), token, words.join(' '));
    confirmed.add(`ann/${wordsId}`);
  };

  const vaultDir = (name: string): string => path.join(dir, 'pages', 'vaults', 'shared-folders', name);
  const keysFile = (): string => fs.readFileSync(path.join(dir, 'keys.json'), 'utf8');

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-folders-3066-'));
    process.env[SHARED_FOLDERS_KEY_ENV] = randomBytes(32).toString('base64');
    settings = {};
    custom = {};
    audited = [];
    auditFails = false;
    admins = new Set(['ann', 'bob']);
    fresh = new Set(['ann', 'bob']);
    confirmed = new Set();
  });

  afterEach(() => {
    // Only this test's own mkdtemp folder.
    fs.rmSync(dir, { recursive: true, force: true });
    if (savedKey === undefined) delete process.env[SHARED_FOLDERS_KEY_ENV]; else process.env[SHARED_FOLDERS_KEY_ENV] = savedKey;
  });

  describe('the setting', () => {
    test('is on unless the site sets it to false (a site that never set it keeps its folders)', async () => {
      expect((await build()).enabled()).toBe(true);
      settings[ENABLED] = true;
      expect((await build()).enabled()).toBe(true);
      settings[ENABLED] = false;
      expect((await build()).enabled()).toBe(false);
      settings[ENABLED] = 'false';
      expect((await build()).enabled()).toBe(false);
    });

    test('ships on, in the default configuration', () => {
      const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../config/app-default-config.json'), 'utf8')) as Record<string, unknown>;
      expect(shipped[ENABLED]).toBe(true);
    });
  });

  describe('off', () => {
    test('no shipped folder is made when the words are confirmed, and none at start', async () => {
      const on = await build();
      await setUpWords(on);
      settings[ENABLED] = false;
      const m = await build();
      expect(await m.ensureShippedFolders(admin())).toEqual([]);
      await m.ensureShippedFoldersAtBoot();
      expect(m.folderNames()).toEqual([]);
      expect(fs.existsSync(vaultDir('default'))).toBe(false);
      expect(audited.filter((e) => e.eventType === 'shared-folder-create')).toEqual([]);
    });

    test('createFolder refuses, says shared folders are off, and records nothing', async () => {
      const on = await build();
      await setUpWords(on);
      settings[ENABLED] = false;
      const m = await build();
      audited = [];
      await expect(m.createFolder(admin(), 'finance')).rejects.toBeInstanceOf(SharedFolderRefusedError);
      await expect(m.createFolder(admin(), 'finance')).rejects.toThrow(/shared folders are turned off/i);
      expect(m.folderNames()).toEqual([]);
      expect(fs.existsSync(vaultDir('finance'))).toBe(false);
      expect(audited).toEqual([]);
    });

    test('no folder is listed or opened, even for an admin and a folder made before it was turned off', async () => {
      const on = await build();
      await setUpWords(on);
      await on.createFolder(admin(), 'finance');
      expect(await on.foldersReadableBy(admin())).toEqual(['finance']);
      settings[ENABLED] = false;
      const m = await build();
      expect(await m.foldersReadableBy(admin())).toEqual([]);
      expect(await m.mayInFolder(admin(), 'shared-folder-read', 'finance')).toBe(false);
      // The folder is still there to be removed.
      expect(m.folderNames()).toEqual(['finance']);
    });
  });

  describe('removeFolder', () => {
    const withFolders = async (names: string[]): Promise<SharedFolderManager> => {
      const m = await build();
      await setUpWords(m);
      for (const n of names) await m.createFolder(admin(), n);
      audited = [];
      return m;
    };

    test('an admin with a fresh sign-in removes an empty folder: its place, its key and its entry, recorded', async () => {
      const m = await withFolders(['deleteme', 'finance']);
      await m.removeFolder(admin(), 'deleteme');
      expect(m.folderNames()).toEqual(['finance']);
      expect(fs.existsSync(vaultDir('deleteme'))).toBe(false);
      expect(Object.keys(JSON.parse(keysFile()).folders)).toEqual(['finance']);
      expect(audited.map((e) => [e.eventType, e.user, e.resource])).toEqual([['shared-folder-remove', 'ann', 'shared/deleteme']]);
      // The other folder is untouched, and its key still opens it.
      expect(fs.existsSync(path.join(vaultDir('finance'), 'store.json'))).toBe(true);
      expect((await m.openFolderKey(admin(), 'finance')).length).toBe(32);
      // The name is free again.
      await m.createFolder(admin(), 'deleteme');
      expect(m.folderNames()).toEqual(['deleteme', 'finance']);
    });

    test('a removed folder stays removed after a restart', async () => {
      const m = await withFolders(['deleteme']);
      await m.removeFolder(admin(), 'deleteme');
      const again = await build();
      expect(again.folderNames()).toEqual([]);
    });

    test('works with the setting off: the way a site clears its folders', async () => {
      await withFolders(['default', 'executive', 'deleteme']);
      settings[ENABLED] = false;
      const m = await build();
      for (const n of ['default', 'executive', 'deleteme']) await m.removeFolder(admin(), n);
      expect(m.folderNames()).toEqual([]);
      await m.ensureShippedFoldersAtBoot();
      expect(m.folderNames()).toEqual([]);
      expect(fs.existsSync(vaultDir('default'))).toBe(false);
    });

    test('the index files a folder keeps for itself do not make it non-empty', async () => {
      const m = await withFolders(['deleteme']);
      fs.writeFileSync(path.join(vaultDir('deleteme'), 'pages-index.json'), '{}');
      fs.mkdirSync(path.join(vaultDir('deleteme'), 'attachments'));
      await m.removeFolder(admin(), 'deleteme');
      expect(m.folderNames()).toEqual([]);
      expect(fs.existsSync(vaultDir('deleteme'))).toBe(false);
    });

    test.each([
      ['a page', 'Notes.md'],
      ['an uploaded file', path.join('attachments', 'abc.pdf')],
      ['a saved version', path.join('versions', 'abc', 'v1.json')]
    ])('refuses a folder that holds %s: nothing is removed or recorded', async (_what, rel) => {
      const m = await withFolders(['finance']);
      const file = path.join(vaultDir('finance'), rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'x');
      await expect(m.removeFolder(admin(), 'finance')).rejects.toThrow(/not empty/);
      expect(m.folderNames()).toEqual(['finance']);
      expect(fs.existsSync(file)).toBe(true);
      expect(audited).toEqual([]);
    });

    test('refuses a folder whose access policy id holds a policy the screen did not write: nothing is removed or recorded as a success (#3066)', async () => {
      const m = await withFolders(['finance']);
      // A policy under the screen's id in another shape (a deny): setFolderAccess would refuse to touch it.
      custom['ngdpbase.access.policies'] = [
        { id: 'shared-folder-access-finance-read', name: 'Held for someone else', effect: 'deny', subjects: [{ type: 'role', value: 'editor' }], resources: [{ type: 'shared-folder', pattern: 'shared/finance' }], actions: ['shared-folder-read'] }
      ];
      await expect(m.removeFolder(admin(), 'finance')).rejects.toBeInstanceOf(SharedFolderRefusedError);
      expect(m.folderNames()).toEqual(['finance']);
      expect(fs.existsSync(path.join(vaultDir('finance'), 'store.json'))).toBe(true);
      expect(Object.keys(JSON.parse(keysFile()).folders)).toEqual(['finance']);
      expect(audited.filter((e) => e.result === 'success')).toEqual([]);
    });

    test('refuses a folder that is not there, and a name that is not a folder name', async () => {
      const m = await withFolders(['finance']);
      await expect(m.removeFolder(admin(), 'ghost')).rejects.toThrow(/no shared folder 'ghost'/);
      await expect(m.removeFolder(admin(), '../pages')).rejects.toBeInstanceOf(SharedFolderRefusedError);
      expect(m.folderNames()).toEqual(['finance']);
    });

    test('admins only, and only with a fresh sign-in: nothing is removed or recorded', async () => {
      const m = await withFolders(['deleteme']);
      await expect(m.removeFolder(admin('rita'), 'deleteme')).rejects.toBeInstanceOf(SharedFolderRefusedError);
      fresh.delete('ann');
      await expect(m.removeFolder(admin('ann'), 'deleteme')).rejects.toThrow(/fresh sign-in/);
      expect(m.folderNames()).toEqual(['deleteme']);
      expect(fs.existsSync(vaultDir('deleteme'))).toBe(true);
      expect(audited).toEqual([]);
    });

    test('is not removed when the record cannot be written (on-failure refuse)', async () => {
      const m = await withFolders(['deleteme']);
      auditFails = true;
      await expect(m.removeFolder(admin(), 'deleteme')).rejects.toThrow();
      expect(m.folderNames()).toEqual(['deleteme']);
      expect(fs.existsSync(vaultDir('deleteme'))).toBe(true);
    });
  });
});
