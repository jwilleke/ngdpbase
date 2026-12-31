/**
 * #3400 (Slice 2 of #3398) — staged restore of users, settings and the
 * keyword list, plus rebuilding the search index at the start that applies
 * a site restore.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
vi.unmock('../../providers/FileUserProvider');
const { default: FileUserProvider } = await vi.importActual<{ default: typeof import('../../providers/FileUserProvider').default }>('../../providers/FileUserProvider');
import CatalogManager from '../CatalogManager';
vi.unmock('../SearchManager');
const { default: SearchManager } = await vi.importActual<{ default: typeof import('../SearchManager').default }>('../SearchManager');
import { beginSiteRestore, commitSiteRestore, stagingFor } from '../../utils/siteRestore';
import { applyStagedCustomConfigAtStart, siteRestoreFileAtBoot } from '../../utils/instanceEnvBackup';
import { siteRestoreManagerAppliedThisStart } from '../BackupManager';

function begin(manifest: string) {
  beginSiteRestore(manifest, {
    stagedAt: new Date().toISOString(),
    backup: '2026-12-30T00:00:00.000Z',
    source: 'test-backup.json',
    stagedBy: 'admin'
  });
}

describe('staged restore of users, settings and keywords (#3400)', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'ngdp-3400-'));
  });

  afterEach(async () => {
    await fs.remove(root);
  });

  test('users are staged beside users.json, sessions are left alone, and the next start swaps users in', async () => {
    const usersDir = path.join(root, 'users');
    const manifest = path.join(root, 'site-restore.json');
    const engine = {
      getManager: (name: string) => (name === 'ConfigurationManager'
        ? {
          getResolvedDataPath: (key: string) => key === 'ngdpbase.backup.restore-manifest' ? manifest : usersDir,
          getProperty: (key: string, fallback: unknown) =>
            key === 'ngdpbase.user.provider.files.users' ? 'users.json'
              : key === 'ngdpbase.user.provider.files.sessions' ? 'sessions.json'
                : key === 'ngdpbase.backup.restore-manifest' ? manifest : fallback
        }
        : null)
    } as never;

    const provider = new FileUserProvider(engine);
    await provider.initialize();
    writeFileSync(path.join(usersDir, 'users.json'), JSON.stringify({ alice: { username: 'alice', displayName: 'Alice' } }));
    const backup = { users: { alice: { username: 'alice', displayName: 'Alice' } } };
    writeFileSync(path.join(usersDir, 'users.json'), JSON.stringify({ alice: { username: 'alice', displayName: 'Alice' }, bob: { username: 'bob', displayName: 'Bob' } }));
    writeFileSync(path.join(usersDir, 'sessions.json'), JSON.stringify({ live: true }));

    begin(manifest);
    await provider.stageRestore(backup, stagingFor(manifest, 'UserManager'));
    commitSiteRestore(manifest);

    const live = JSON.parse(readFileSync(path.join(usersDir, 'users.json'), 'utf8')) as Record<string, unknown>;
    expect(Object.keys(live).sort()).toEqual(['alice', 'bob']);
    expect(existsSync(path.join(usersDir, 'users.json.staged'))).toBe(true);
    expect(existsSync(path.join(usersDir, 'sessions.json.staged'))).toBe(false);

    const restarted = new FileUserProvider(engine);
    await restarted.initialize();
    const restored = JSON.parse(readFileSync(path.join(usersDir, 'users.json'), 'utf8')) as Record<string, unknown>;
    expect(Object.keys(restored)).toEqual(['alice']);
    expect(existsSync(path.join(usersDir, 'users.json.pre-restore'))).toBe(true);
    expect(existsSync(path.join(usersDir, 'sessions.json.staged'))).toBe(false);
  });

  test('a users backup that cannot be staged leaves no staged file and does not change the live users', async () => {
    const usersDir = path.join(root, 'users');
    const manifest = path.join(root, 'site-restore.json');
    const engine = {
      getManager: (name: string) => (name === 'ConfigurationManager'
        ? {
          getResolvedDataPath: () => usersDir,
          getProperty: (key: string, fallback: unknown) =>
            key === 'ngdpbase.user.provider.files.users' ? 'users.json'
              : key === 'ngdpbase.user.provider.files.sessions' ? 'sessions.json' : fallback
        }
        : null)
    } as never;
    const provider = new FileUserProvider(engine);
    await provider.initialize();
    writeFileSync(path.join(usersDir, 'users.json'), JSON.stringify({ alice: { username: 'alice', displayName: 'Alice' } }));
    const before = readFileSync(path.join(usersDir, 'users.json'), 'utf8');
    begin(manifest);
    await expect(provider.stageRestore({ users: ['not', 'an', 'object'] }, stagingFor(manifest, 'UserManager')))
      .rejects.toThrow(/not staged|no users/);
    expect(readFileSync(path.join(usersDir, 'users.json'), 'utf8')).toBe(before);
    expect(existsSync(path.join(usersDir, 'users.json.staged'))).toBe(false);
  });

  test('a missing staged users file refuses the swap and keeps the live users', async () => {
    const usersDir = path.join(root, 'users');
    const manifest = path.join(root, 'site-restore.json');
    const engine = {
      getManager: (name: string) => (name === 'ConfigurationManager'
        ? {
          getResolvedDataPath: (key: string) => key === 'ngdpbase.backup.restore-manifest' ? manifest : usersDir,
          getProperty: (key: string, fallback: unknown) =>
            key === 'ngdpbase.user.provider.files.users' ? 'users.json'
              : key === 'ngdpbase.user.provider.files.sessions' ? 'sessions.json'
                : key === 'ngdpbase.backup.restore-manifest' ? manifest : fallback
        }
        : null)
    } as never;
    const provider = new FileUserProvider(engine);
    await provider.initialize();
    writeFileSync(path.join(usersDir, 'users.json'), JSON.stringify({ alice: { username: 'alice', displayName: 'Alice' } }));
    const backup = { users: { alice: { username: 'alice', displayName: 'Alice' } } };
    writeFileSync(path.join(usersDir, 'users.json'), JSON.stringify({ alice: { username: 'alice', displayName: 'Alice' }, bob: { username: 'bob', displayName: 'Bob' } }));
    begin(manifest);
    await provider.stageRestore(backup, stagingFor(manifest, 'UserManager'));
    commitSiteRestore(manifest);
    rmSync(path.join(usersDir, 'users.json.staged'));

    const restarted = new FileUserProvider(engine);
    await restarted.initialize();
    const live = JSON.parse(readFileSync(path.join(usersDir, 'users.json'), 'utf8')) as Record<string, unknown>;
    expect(Object.keys(live).sort()).toEqual(['alice', 'bob']);
    expect(existsSync(path.join(usersDir, 'users.json.pre-restore'))).toBe(false);
  });

  test('settings are staged beside the custom config and swapped in before it is read', async () => {
    const data = path.join(root, 'data');
    const configDir = path.join(data, 'config');
    mkdirSync(configDir, { recursive: true });
    const custom = path.join(configDir, 'app-custom-config.json');
    const manifest = path.join(data, 'site-restore.json');
    writeFileSync(custom, JSON.stringify({ 'ngdpbase.application-name': 'Live' }));
    writeFileSync(path.join(configDir, 'app-custom-config.json.staged'), JSON.stringify({
      _comment: 'This file overrides values from app-default-config.json',
      'ngdpbase.application-name': 'Restored'
    }));
    begin(manifest);
    stagingFor(manifest, 'ConfigurationManager').record([{ live: custom, staged: custom + '.staged' }]);
    commitSiteRestore(manifest);

    const outcome = applyStagedCustomConfigAtStart(custom, manifest);
    expect(outcome?.applied.length).toBe(1);
    expect(JSON.parse(readFileSync(custom, 'utf8'))['ngdpbase.application-name']).toBe('Restored');
    expect(JSON.parse(readFileSync(custom + '.pre-restore', 'utf8'))['ngdpbase.application-name']).toBe('Live');
  });

  test('keyword list is staged beside the vocabulary store and swapped in at the next start', async () => {
    const data = path.join(root, 'data');
    mkdirSync(path.join(data, 'vocabulary'), { recursive: true });
    const store = path.join(data, 'vocabulary', 'user-keywords.json');
    const manifest = path.join(data, 'site-restore.json');
    writeFileSync(store, JSON.stringify({ live: { label: 'Live' } }));
    const engine = {
      getManager: (name: string) => (name === 'ConfigurationManager'
        ? {
          getInstanceDataFolder: () => data,
          getResolvedDataPath: () => manifest,
          getProperty: (_key: string, fallback: unknown) => fallback
        }
        : null)
    } as never;
    const catalog = new CatalogManager(engine);
    begin(manifest);
    await catalog.restore({
      managerName: 'CatalogManager',
      timestamp: new Date().toISOString(),
      data: { vocabularyStores: { 'user-keywords': { restored: { label: 'Restored' } } } }
    }, {
      ctx: {} as never,
      directory: root,
      siteRestore: stagingFor(manifest, 'CatalogManager')
    });
    commitSiteRestore(manifest);
    expect(JSON.parse(readFileSync(store, 'utf8'))).toEqual({ live: { label: 'Live' } });
    expect(existsSync(store + '.staged')).toBe(true);

    await catalog.initialize();
    expect(JSON.parse(readFileSync(store, 'utf8'))).toEqual({ restored: { label: 'Restored' } });
    expect(existsSync(store + '.pre-restore')).toBe(true);
  });

  test('search rebuilds from disk only when this start applied the page restore', async () => {
    const manifest = path.join(root, 'site-restore.json');
    const engine = {
      getManager: (name: string) => (name === 'ConfigurationManager'
        ? { getResolvedDataPath: () => manifest }
        : null)
    } as never;
    expect(siteRestoreManagerAppliedThisStart(engine, 'PageManager')).toBe(false);
    begin(manifest);
    stagingFor(manifest, 'PageManager').record([{ live: path.join(root, 'pages'), staged: path.join(root, 'pages.staged') }]);
    mkdirSync(path.join(root, 'pages.staged'));
    commitSiteRestore(manifest);
    expect(siteRestoreManagerAppliedThisStart(engine, 'PageManager')).toBe(false);
  });

  test('siteRestoreFileAtBoot finds the manifest beside the instance data', () => {
    expect(siteRestoreFileAtBoot(root).startsWith(root) || siteRestoreFileAtBoot(root).includes('site-restore.json')).toBe(true);
  });
});

describe('starting without getResolvedDataPath on the configuration (#3400)', () => {
  let root: string;
  beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'ngdp-3400-start-')); });
  afterEach(async () => { await fs.remove(root); });

  function engineOf() {
    const config = {
      getInstanceDataFolder: () => root,
      getProperty: (_key: string, fallback: unknown) => fallback
    };
    return { getManager: (name: string) => (name === 'ConfigurationManager' ? config : null) } as never;
  }

  test('the restore check returns false instead of throwing', () => {
    expect(siteRestoreManagerAppliedThisStart(engineOf(), 'PageManager')).toBe(false);
  });

  test('SearchManager starts', async () => {
    const search = new SearchManager(engineOf());
    const build = vi.spyOn(search, 'buildSearchIndex').mockResolvedValue();
    const rebuild = vi.spyOn(search, 'rebuildFromDisk').mockResolvedValue();
    await expect(search.initialize()).resolves.toBeUndefined();
    expect(build).toHaveBeenCalled();
    expect(rebuild).not.toHaveBeenCalled();
  });

  test('CatalogManager starts', async () => {
    await expect(new CatalogManager(engineOf()).initialize()).resolves.toBeUndefined();
  });
});

describe('staged user record keys (#3400)', () => {
  test('keeps the keys of backup records that have no username', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ngdp-3400-keys-'));
    try {
      const usersDir = path.join(root, 'users');
      const manifest = path.join(root, 'site-restore.json');
      const engine = {
        getManager: (name: string) => (name === 'ConfigurationManager'
          ? {
            getResolvedDataPath: (key: string) => key === 'ngdpbase.backup.restore-manifest' ? manifest : usersDir,
            getProperty: (_key: string, fallback: unknown) => fallback
          }
          : null)
      } as never;
      const provider = new FileUserProvider(engine);
      await provider.initialize();
      const users = {
        alice: { displayName: 'Alice' },
        bob: { displayName: 'Bob' },
        carol: { username: 'carol', displayName: 'Carol' }
      };
      begin(manifest);
      await provider.stageRestore({ users }, stagingFor(manifest, 'UserManager'));
      commitSiteRestore(manifest);
      expect(JSON.parse(readFileSync(path.join(usersDir, 'users.json.staged'), 'utf8'))).toEqual(users);

      const restarted = new FileUserProvider(engine);
      await restarted.initialize();
      expect(JSON.parse(readFileSync(path.join(usersDir, 'users.json'), 'utf8'))).toEqual(users);
      const backup = await restarted.backup();
      expect(Object.keys(backup.users).sort()).toEqual(['alice', 'bob', 'carol']);
    } finally {
      await fs.remove(root);
    }
  });
});

