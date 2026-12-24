/**
 * #1190 step 7: `media.index.file` and `media.thumbnail.dir` are declared in the
 * shipped config under `${FAST_STORAGE}`, the folder MediaManager already falls
 * back to. Declaring them moves nothing: the path a reader gets is the path it
 * got from its code default, with FAST_STORAGE set and with only the legacy
 * INSTANCE_DATA_FOLDER set (the Docker image). The two keys that default to
 * `./data/...` (`asset.page-assets-index`, `import.runs-dir`) stay unshipped.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ConfigurationManager from '../../src/managers/ConfigurationManager';
import { CONFIG_KEY_ALLOWLIST } from '../../src/utils/configKeyAllowlist';

const ROOT = path.resolve(__dirname, '..', '..');
const shipped = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/app-default-config.json'), 'utf8')) as Record<string, unknown>;

const DECLARED = {
  'ngdpbase.media.index.file': '${FAST_STORAGE}/media-index.json',
  'ngdpbase.media.thumbnail.dir': '${FAST_STORAGE}/media/thumbs'
} as const;

describe('#1190 step 7: the media path keys are declared under FAST_STORAGE', () => {
  test.each(Object.entries(DECLARED))('%s is shipped as %s', (key, value) => {
    expect(shipped[key]).toBe(value);
  });

  test.each(Object.keys(DECLARED))('%s is no longer allow-listed', (key) => {
    expect(CONFIG_KEY_ALLOWLIST).not.toHaveProperty(key);
  });

  test('the other two path keys stay unshipped and allow-listed with a reason', () => {
    for (const key of ['ngdpbase.asset.page-assets-index', 'ngdpbase.import.runs-dir']) {
      expect(shipped).not.toHaveProperty(key);
      expect(CONFIG_KEY_ALLOWLIST[key].trim().length).toBeGreaterThan(20);
    }
  });
});

describe('#1190 step 7: declaring the keys moves no file', () => {
  type Resolver = {
    resolveEnvRef(v: unknown, key: string): unknown;
    resolveConfiguredPath(v: string): string;
    getResolvedDataPath(k: string, d: string): string;
  };
  const proto = ConfigurationManager.prototype as unknown as Resolver;
  const saved = { fast: process.env.FAST_STORAGE };
  let instance: string;

  /** The real path resolver, reading the shipped value for a key, with instance data folder `instance`. */
  function resolver(props: Record<string, unknown>): Resolver {
    const r = {
      getProperty: (k: string, d: unknown) => r.resolveEnvRef(k in props ? props[k] : d, k),
      getInstanceDataFolder: () => instance,
      resolveDataPath: ConfigurationManager.prototype.resolveDataPath,
      resolveEnvRef: proto.resolveEnvRef,
      resolveConfiguredPath: (v: string): string => proto.resolveConfiguredPath.call(r, v),
      getResolvedDataPath: (k: string, d: string): string => proto.getResolvedDataPath.call(r, k, d)
    };
    return r as unknown as Resolver;
  }

  /** What MediaManager.initialize asks for: the key, with its code default. */
  function mediaPaths(props: Record<string, unknown>): { index: string; thumbs: string } {
    const r = resolver(props);
    const base = process.env.FAST_STORAGE ?? './data';
    return {
      index: r.getResolvedDataPath('ngdpbase.media.index.file', path.join(base, 'media-index.json')),
      thumbs: r.getResolvedDataPath('ngdpbase.media.thumbnail.dir', path.join(base, 'media', 'thumbs'))
    };
  }

  const declared = (): Record<string, unknown> => ({
    'ngdpbase.media.index.file': shipped['ngdpbase.media.index.file'],
    'ngdpbase.media.thumbnail.dir': shipped['ngdpbase.media.thumbnail.dir']
  });

  beforeEach(() => {
    instance = fs.mkdtempSync(path.join(os.tmpdir(), 'path-keys-'));
  });

  afterEach(() => {
    if (saved.fast === undefined) delete process.env.FAST_STORAGE; else process.env.FAST_STORAGE = saved.fast;
    fs.rmSync(instance, { recursive: true, force: true });
  });

  test('with FAST_STORAGE set, the declared values give the paths the code defaults gave', () => {
    process.env.FAST_STORAGE = instance;
    const before = mediaPaths({});
    expect(before).toEqual({ index: path.join(instance, 'media-index.json'), thumbs: path.join(instance, 'media', 'thumbs') });
    expect(mediaPaths(declared())).toEqual(before);
  });

  test('with only INSTANCE_DATA_FOLDER set (the Docker image), the declared values give the same paths', () => {
    delete process.env.FAST_STORAGE;
    const before = mediaPaths({});
    expect(before).toEqual({ index: path.join(instance, 'media-index.json'), thumbs: path.join(instance, 'media', 'thumbs') });
    expect(mediaPaths(declared())).toEqual(before);
  });
});
