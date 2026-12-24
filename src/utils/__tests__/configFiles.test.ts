/**
 * #1214 — one read, one merge, before and after the engine exists.
 *
 * app.ts used to spread the custom file over the shipped one. For a scalar
 * that agrees with ConfigurationManager's deep merge; for a map it replaces
 * the whole map, drops nothing that starts with `_`, and derives the paths a
 * second time. Sabotage: replace deepMergeConfigs in loadMergedConfigSync
 * with `{ ...files.defaultConfig, ...files.customConfig }` and the nested-map
 * test goes red.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import ConfigurationManager from '../../managers/ConfigurationManager';
import { configFilePaths, instanceDataFolder, deepMergeConfigs, enabledEntries, readConfigFilesSync } from '../configFiles';
import { loadMergedConfigSync } from '../addonConfigLayer';

let dataDir: string;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'config-files-'));
  fs.mkdirSync(path.join(dataDir, 'config'));
});

afterEach(() => {
  // Only the per-test mkdtemp dir — never a live data/ tree.
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function writeCustom(custom: Record<string, unknown>): void {
  fs.writeFileSync(path.join(dataDir, 'config', 'app-custom-config.json'), JSON.stringify(custom));
}

describe('#1214 paths', () => {
  test('one derivation of both files, honouring FAST_STORAGE and INSTANCE_CONFIG_FILE', () => {
    const p = configFilePaths({ FAST_STORAGE: '/fast', INSTANCE_CONFIG_FILE: 'site.json' }, '/code');
    expect(p).toEqual({
      instanceDataFolder: '/fast',
      defaultConfigPath: path.join('/code', 'config', 'app-default-config.json'),
      customConfigPath: path.join('/fast', 'config', 'site.json')
    });
    expect(configFilePaths({ INSTANCE_DATA_FOLDER: '/legacy' }, '/code').instanceDataFolder).toBe('/legacy');
  });

  test('no silent ./data fallback: with FAST_STORAGE and INSTANCE_DATA_FOLDER unset or blank it throws and names FAST_STORAGE (#3038)', () => {
    expect(() => configFilePaths({}, '/code')).toThrow(/FAST_STORAGE is not set/);
    expect(() => instanceDataFolder({ FAST_STORAGE: '  ' })).toThrow(/FAST_STORAGE=\/srv\/ngdpbase\/data/);
  });
});

describe('#1214 reading', () => {
  test('comment keys are dropped from the custom file and the operator keys are listed', () => {
    writeCustom({ _comment: 'ignored', 'ngdpbase.server.port': 4000 });
    const files = readConfigFilesSync(configFilePaths({ FAST_STORAGE: dataDir }));
    expect(files.customConfig).toEqual({ 'ngdpbase.server.port': 4000 });
    expect([...files.customKeys]).toEqual(['ngdpbase.server.port']);
    expect(files.customConfigFound).toBe(true);
    expect(files.defaultConfig).not.toBeNull();
  });

  test('a missing shipped file is null, not a throw — the caller decides', () => {
    const files = readConfigFilesSync({ instanceDataFolder: dataDir, defaultConfigPath: path.join(dataDir, 'nope.json'), customConfigPath: path.join(dataDir, 'nope2.json') });
    expect(files.defaultConfig).toBeNull();
    expect(files.customConfigFound).toBe(false);
  });
});

describe('#1214 merging', () => {
  test('a nested map merges per key; null removes; arrays with ids merge by id; other arrays replace', () => {
    const merged = deepMergeConfigs(
      { map: { a: { x: 1 }, b: { y: 2 }, c: { z: 3 } }, ids: [{ id: 'p', v: 1 }, { id: 'q', v: 2 }], list: [1, 2], s: 'default' },
      { map: { a: { x: 10 }, c: null, d: { w: 4 } }, ids: [{ id: 'q', v: 20 }, { id: 'r', v: 3 }], list: [9], s: 'custom' }
    );
    expect(merged.map).toEqual({ a: { x: 10 }, b: { y: 2 }, c: null, d: { w: 4 } });
    expect(merged.ids).toEqual([{ id: 'p', v: 1 }, { id: 'q', v: 20 }, { id: 'r', v: 3 }]);
    expect(merged.list).toEqual([9]);
    expect(merged.s).toBe('custom');
  });

  test('#1612 auth factors merge by authproviderid, not wholesale', () => {
    const merged = deepMergeConfigs(
      { factors: [{ authproviderid: 'password', enabled: true }, { authproviderid: 'passkey', enabled: true }] },
      { factors: [{ authproviderid: 'passkey', enabled: false }, { authproviderid: 'totp', enabled: true }] }
    );
    expect(merged.factors).toEqual([
      { authproviderid: 'password', enabled: true },
      { authproviderid: 'passkey', enabled: false },
      { authproviderid: 'totp', enabled: true }
    ]);
  });

  test('#1612 enabledEntries reads a set map or a list, and nothing else', () => {
    expect(enabledEntries({ a: true, b: false, c: true })).toEqual(['a', 'c']);
    expect(enabledEntries(['a', 3, 'b'])).toEqual(['a', 'b']);
    expect(enabledEntries('a,b')).toEqual([]);
    expect(enabledEntries(null)).toEqual([]);
  });
});

describe('#1214 the pre-engine read agrees with the manager', () => {
  test('a one-entry override of ngdpbase.permissions.definitions keeps the other entries', async () => {
    // #1638: every event is a permission entry; the catalog is the map an operator overrides.
    writeCustom({ 'ngdpbase.permissions.definitions': { 'share-create': { description: 'lowered', grantable: false, audit: { 'on-failure': 'continue' } } } });

    const pre = loadMergedConfigSync({ FAST_STORAGE: dataDir });
    const preEvents = pre?.merged['ngdpbase.permissions.definitions'] as Record<string, { audit?: { 'on-failure': string } }>;
    expect(preEvents['share-create'].audit?.['on-failure']).toBe('continue');
    expect(preEvents['token-revoke'].audit?.['on-failure']).toBe('refuse');
    expect(Object.keys(preEvents).length).toBeGreaterThan(30);
    expect(pre?.customKeys.has('ngdpbase.permissions.definitions')).toBe(true);

    const saved = process.env.FAST_STORAGE;
    process.env.FAST_STORAGE = dataDir;
    try {
      const cm = new ConfigurationManager({ getManager: () => null });
      await cm.initialize();
      expect(cm.getProperty('ngdpbase.permissions.definitions')).toEqual(preEvents);
    } finally {
      if (saved === undefined) delete process.env.FAST_STORAGE; else process.env.FAST_STORAGE = saved;
    }
  });

  test('a malformed custom file yields null pre-engine rather than a crash', () => {
    fs.writeFileSync(path.join(dataDir, 'config', 'app-custom-config.json'), '{ not json');
    expect(loadMergedConfigSync({ FAST_STORAGE: dataDir })).toBeNull();
  });
});
