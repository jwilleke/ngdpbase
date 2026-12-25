/**
 * Whether a shared folder is encrypted (#3075, from requirements 8 and 11 of
 * #3064; approach approved by @guswillecke on #3075). The answer is read from
 * the folder's own `store.json`. A folder that is missing it, or whose copy
 * cannot be read, counts as not encrypted and never throws, so the screens
 * that list folders stay up.
 *
 * Real files under a per-test mkdtemp folder (removed afterwards, never a
 * data/ tree) and a random server key per test; the configuration, the PDP,
 * ConsentManager and the audit sink are stand-ins, as in
 * SharedFolderManager.off.test.ts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import SharedFolderManager from '../SharedFolderManager';
import { SHARED_FOLDERS_KEY_ENV } from '../../utils/sharedFoldersKey';

const admin = { username: 'ann', roles: ['admin'], isAuthenticated: true, signIn: { aal: 2 } } as never;

describe('isEncrypted (#3075)', () => {
  let dir: string;
  let confirmed: Set<string>;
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
        permits: async () => true,
        decide: async () => ({ permit: true })
      },
      AuditManager: { logAuditEvent: async () => 'evt', flushAuditQueue: async () => {} }
    };
    const manager = new SharedFolderManager({ getManager: (n: string) => managers[n] ?? null });
    await manager.initialize();
    return manager;
  };

  const setUpWords = async (m: SharedFolderManager): Promise<void> => {
    const { token, words } = await m.prepareRecoveryWords(admin);
    const wordsId = await m.saveRecoveryWords(admin, token, words.join(' '));
    confirmed.add(`ann/${wordsId}`);
  };

  const storeJson = (name: string): string => path.join(dir, 'pages', 'vaults', 'shared-folders', name, 'store.json');

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-folders-3075-'));
    process.env[SHARED_FOLDERS_KEY_ENV] = randomBytes(32).toString('base64');
    confirmed = new Set();
  });

  afterEach(() => {
    // Only this test's own mkdtemp folder.
    fs.rmSync(dir, { recursive: true, force: true });
    if (savedKey === undefined) delete process.env[SHARED_FOLDERS_KEY_ENV]; else process.env[SHARED_FOLDERS_KEY_ENV] = savedKey;
  });

  test('a folder the manager made is encrypted', async () => {
    const m = await build();
    await setUpWords(m);
    await m.createFolder(admin, 'finance');
    expect(await m.isEncrypted('finance')).toBe(true);
  });

  test('a store.json that does not say encrypt: true is not encrypted', async () => {
    const m = await build();
    fs.mkdirSync(path.dirname(storeJson('plain')), { recursive: true });
    fs.writeFileSync(storeJson('plain'), JSON.stringify({ kind: 'shared-folder' }));
    expect(await m.isEncrypted('plain')).toBe(false);
  });

  test('a folder with no store.json is not encrypted, and nothing throws', async () => {
    const m = await build();
    expect(await m.isEncrypted('nothing-here')).toBe(false);
  });

  test('a store.json that is not JSON is not encrypted, and nothing throws', async () => {
    const m = await build();
    fs.mkdirSync(path.dirname(storeJson('broken')), { recursive: true });
    fs.writeFileSync(storeJson('broken'), '{ not json');
    expect(await m.isEncrypted('broken')).toBe(false);
  });

  test('a store.json that cannot be read as a file is not encrypted, and nothing throws', async () => {
    const m = await build();
    fs.mkdirSync(storeJson('a-directory'), { recursive: true });
    expect(await m.isEncrypted('a-directory')).toBe(false);
  });

  test('a name that is not a folder name is not encrypted, and reads nothing outside the folders', async () => {
    const m = await build();
    expect(await m.isEncrypted('../../etc')).toBe(false);
    expect(await m.isEncrypted('')).toBe(false);
  });
});
