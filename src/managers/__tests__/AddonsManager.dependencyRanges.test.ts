/**
 * An add-on's `dependencies` and `optionalDependencies` can say which versions
 * of another add-on it works with (#2002):
 * `{ "accommodation": "^1" }`, checked against the installed version at load.
 * A plain slug list keeps working and means any version.
 *
 * Real add-on folders on disk, loaded by the real AddonsManager; only
 * configuration and notifications are stand-ins.
 */

import os from 'os';
import path from 'path';
import fs from 'fs-extra';
import logger from '../../utils/logger';

interface AddonSpec {
  /** The `version` in package.json; left out when undefined. */
  version?: string;
  dependencies?: string[] | Record<string, string>;
  optionalDependencies?: string[] | Record<string, string>;
  minVersion?: string;
}

describe('AddonsManager: dependency version ranges (#2002)', () => {
  let tmpDir: string;
  let AddonsManager: any;
  let notices: Array<{ level: string; title: string; message: string }>;

  const writeAddon = async (slug: string, spec: AddonSpec = {}): Promise<void> => {
    const dir = path.join(tmpDir, slug);
    await fs.ensureDir(dir);
    const pkg: Record<string, unknown> = { name: slug };
    if (spec.version !== undefined) pkg.version = spec.version;
    if (spec.minVersion) pkg.ngdpbase = { minVersion: spec.minVersion };
    await fs.writeJson(path.join(dir, 'package.json'), pkg);
    const module = {
      version: spec.version,
      dependencies: spec.dependencies,
      optionalDependencies: spec.optionalDependencies
    };
    await fs.writeFile(
      path.join(dir, 'index.js'),
      `module.exports = { name: ${JSON.stringify(slug)}, ...${JSON.stringify(module)}, register: () => {} };\n`
    );
  };

  const start = async (enabled: string[]): Promise<any> => {
    const cm = {
      getProperty: vi.fn((key: string, def: unknown) => {
        if (key === 'ngdpbase.managers.addons-manager.enabled') return true;
        if (key === 'ngdpbase.managers.addons-manager.addons-path') return tmpDir;
        if (key === 'ngdpbase.page.provider.filesystem.storagedir') return path.join(tmpDir, 'pages');
        if (key === 'ngdpbase.addons') return {};
        if (key === 'ngdpbase.version') return '5.2.2';
        const slug = /^ngdpbase\.addons\.([^.]+)\.enabled$/.exec(key)?.[1];
        if (slug) return enabled.includes(slug);
        return def;
      }),
      setProperty: vi.fn(async () => {}),
      getAllProperties: vi.fn(() => ({})),
      getResolvedDataPath: vi.fn(() => path.join(tmpDir, 'pages')),
      getCustomProperty: vi.fn(() => null),
      setRuntimeProperty: vi.fn()
    };
    const notifications = {
      notifyAdmins: (n: { level: string; title: string; message: string }) => {
        notices.push(n);
        return Promise.resolve('id');
      }
    };
    const manager = new AddonsManager({
      getManager: (n: string) => (n === 'ConfigurationManager' ? cm : n === 'NotificationManager' ? notifications : null)
    });
    await manager.initialize();
    return manager;
  };

  const statusOf = async (manager: any, slug: string): Promise<any> =>
    (await manager.getStatus()).find((s: { name: string }) => s.name === slug);

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'addons-deprange-'));
    notices = [];
    vi.resetModules();
    const mod = await import('../AddonsManager');
    AddonsManager = mod.default ?? mod;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.remove(tmpDir).catch(() => {});
  });

  describe('dependencies', () => {
    test('a plain slug list means any version', async () => {
      await writeAddon('accommodation', { version: '9.9.9' });
      await writeAddon('association', { version: '1.0.0', dependencies: ['accommodation'] });
      const manager = await start(['accommodation', 'association']);

      expect(manager.resolveLoadOrder()).toEqual(['accommodation', 'association']);
      expect(manager.isLoaded('association')).toBe(true);
    });

    test('a range the installed version meets loads, after its dependency', async () => {
      await writeAddon('accommodation', { version: '1.4.0' });
      // 'a-assoc' sorts before 'accommodation', so discovery order alone would put it first
      await writeAddon('a-assoc', { version: '1.0.0', dependencies: { accommodation: '^1' } });
      const manager = await start(['accommodation', 'a-assoc']);

      expect(manager.resolveLoadOrder()).toEqual(['accommodation', 'a-assoc']);
      expect(manager.isLoaded('a-assoc')).toBe(true);
      expect(notices).toEqual([]);
    });

    test('a range the installed version does not meet refuses only that add-on, with the reason', async () => {
      await writeAddon('accommodation', { version: '2.0.0' });
      await writeAddon('association', { version: '1.0.0', dependencies: { accommodation: '^1' } });
      await writeAddon('other', { version: '1.0.0' });
      const manager = await start(['accommodation', 'association', 'other']);

      expect(manager.isLoaded('association')).toBe(false);
      expect(manager.isLoaded('accommodation')).toBe(true);
      expect(manager.isLoaded('other')).toBe(true);
      const status = await statusOf(manager, 'association');
      expect(status).toMatchObject({ enabled: true, loaded: false, version: '1.0.0', error: 'needs accommodation ^1, found 2.0.0' });
      expect(manager.storeOwnerState('association')).toBe('failed');
      expect(manager.resolveLoadOrder()).not.toContain('association');
    });

    test('admins are told once, at the most severe level, with the reason', async () => {
      await writeAddon('accommodation', { version: '2.0.0' });
      await writeAddon('association', { version: '1.0.0', dependencies: { accommodation: '^1' } });
      await start(['accommodation', 'association']);

      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({ level: 'error', title: 'Critical: add-on association did not load' });
      expect(notices[0].message).toContain('needs accommodation ^1, found 2.0.0');
    });

    test('the installed version is the one in the dependency\'s package.json', async () => {
      await writeAddon('accommodation', { version: '1.9.9' });
      await writeAddon('association', { dependencies: { accommodation: '>=2' } });
      const manager = await start(['accommodation', 'association']);

      expect((await statusOf(manager, 'association')).error).toBe('needs accommodation >=2, found 1.9.9');
    });

    test('a prerelease meets only a range that names a prerelease', async () => {
      await writeAddon('accommodation', { version: '1.5.0-rc.1' });
      await writeAddon('association', { dependencies: { accommodation: '^1' } });
      await writeAddon('governance', { dependencies: { accommodation: '>=1.5.0-0 <2' } });
      const manager = await start(['accommodation', 'association', 'governance']);

      expect((await statusOf(manager, 'association')).error).toBe('needs accommodation ^1, found 1.5.0-rc.1');
      expect(manager.isLoaded('governance')).toBe(true);
    });

    test('a range that is not valid refuses the add-on with a reason and does not throw', async () => {
      await writeAddon('accommodation', { version: '1.0.0' });
      await writeAddon('association', { dependencies: { accommodation: 'one point x' } });
      await writeAddon('other', { version: '1.0.0' });
      const manager = await start(['accommodation', 'association', 'other']);

      expect(manager.isLoaded('association')).toBe(false);
      expect((await statusOf(manager, 'association')).error).toBe("declares 'one point x' as the version range of accommodation, which is not a valid semver range");
      expect(manager.isLoaded('other')).toBe(true);
    });

    test('a range that is not a string is refused the same way', async () => {
      await writeAddon('accommodation', { version: '1.0.0' });
      await writeAddon('association', { dependencies: { accommodation: 1 as unknown as string } });
      const manager = await start(['accommodation', 'association']);

      expect(manager.isLoaded('association')).toBe(false);
      expect((await statusOf(manager, 'association')).error).toMatch(/not a valid semver range/);
    });

    test('an installed version that is not a version refuses the add-on with a reason', async () => {
      await writeAddon('accommodation', { version: 'next' });
      await writeAddon('association', { dependencies: { accommodation: '^1' } });
      const manager = await start(['accommodation', 'association']);

      expect(manager.isLoaded('association')).toBe(false);
      expect((await statusOf(manager, 'association')).error).toBe("needs accommodation ^1, but its installed version 'next' is not a valid version");
    });

    test('an installed add-on with no version at all refuses the add-on with a reason', async () => {
      await writeAddon('accommodation');
      await writeAddon('association', { dependencies: { accommodation: '^1' } });
      const manager = await start(['accommodation', 'association']);

      expect(manager.isLoaded('association')).toBe(false);
      expect((await statusOf(manager, 'association')).error).toBe('needs accommodation ^1, but accommodation declares no version');
    });

    test('a range does not make a not-installed dependency a version problem: that stays the existing error', async () => {
      await writeAddon('association', { dependencies: { accommodation: '^1' } });
      const manager = await start(['association']);

      expect(manager.isLoaded('association')).toBe(false);
      expect(() => manager.resolveLoadOrder()).toThrow(/requires accommodation but it's not installed/);
    });
  });

  describe('a refusal reaches the add-ons that need the refused one', () => {
    test('an enabled add-on that needs a refused add-on is refused too, down the chain', async () => {
      await writeAddon('accommodation', { version: '2.0.0' });
      await writeAddon('governance', { version: '1.0.0', dependencies: { accommodation: '^1' } });
      await writeAddon('association', { version: '1.0.0', dependencies: ['governance'] });
      await writeAddon('treasury', { version: '1.0.0', dependencies: { association: '*' } });
      const manager = await start(['accommodation', 'governance', 'association', 'treasury']);

      expect(manager.isLoaded('accommodation')).toBe(true);
      for (const slug of ['governance', 'association', 'treasury']) {
        expect(manager.isLoaded(slug)).toBe(false);
        expect((await statusOf(manager, slug)).error).toMatch(/needs (accommodation|governance|association)/);
      }
      expect((await statusOf(manager, 'association')).error).toBe('needs governance, which did not load: needs accommodation ^1, found 2.0.0');
      expect(manager.resolveLoadOrder()).toEqual(['accommodation']);
    });

    test('each refused add-on raises its own notification, once', async () => {
      await writeAddon('accommodation', { version: '2.0.0' });
      await writeAddon('governance', { version: '1.0.0', dependencies: { accommodation: '^1' } });
      await writeAddon('association', { version: '1.0.0', dependencies: ['governance'] });
      await start(['accommodation', 'governance', 'association']);

      expect(notices.map(n => n.title).sort()).toEqual([
        'Critical: add-on association did not load',
        'Critical: add-on governance did not load'
      ]);
    });

    test('an add-on that needs one the core is too old for is refused, not loaded without it', async () => {
      await writeAddon('accommodation', { version: '1.0.0', minVersion: '9.0.0' });
      await writeAddon('association', { version: '1.0.0', dependencies: ['accommodation'] });
      const manager = await start(['accommodation', 'association']);

      expect(manager.isLoaded('association')).toBe(false);
      expect((await statusOf(manager, 'association')).error).toBe('needs accommodation, which did not load: needs ngdpbase 9.0.0 or later; this is 5.2.2');
    });

    test('a disabled add-on that needs a refused one raises no notification', async () => {
      await writeAddon('accommodation', { version: '2.0.0' });
      await writeAddon('association', { version: '1.0.0', dependencies: { accommodation: '^1' } });
      await start(['accommodation']);

      expect(notices).toEqual([]);
    });
  });

  describe('optionalDependencies', () => {
    test('a range that is met loads the optional dependency first, as a plain one does', async () => {
      await writeAddon('acct', { version: '1.0.0', optionalDependencies: { forms: '^1' } });
      await writeAddon('forms', { version: '1.2.0' });
      const manager = await start(['acct', 'forms']);

      expect(manager.resolveLoadOrder()).toEqual(['forms', 'acct']);
    });

    test('a range that is not met is skipped with a warning, and the add-on still loads', async () => {
      const warn = vi.spyOn(logger, 'warn');
      await writeAddon('acct', { version: '1.0.0', optionalDependencies: { forms: '^1' } });
      await writeAddon('forms', { version: '2.0.0' });
      const manager = await start(['acct', 'forms']);

      expect(manager.isLoaded('acct')).toBe(true);
      expect(manager.isLoaded('forms')).toBe(true);
      expect(manager.resolveLoadOrder()).toEqual(['acct', 'forms']);
      expect(warn.mock.calls.map(c => String(c[0])).some(m => m.includes('acct') && m.includes('needs forms ^1, found 2.0.0'))).toBe(true);
      expect(notices).toEqual([]);
      expect((await statusOf(manager, 'acct')).error).toBeNull();
    });

    test('an invalid optional range is skipped with a warning, never a throw', async () => {
      await writeAddon('acct', { version: '1.0.0', optionalDependencies: { forms: 'one point x' } });
      await writeAddon('forms', { version: '1.0.0' });
      const manager = await start(['acct', 'forms']);

      expect(manager.isLoaded('acct')).toBe(true);
      expect(manager.resolveLoadOrder()).toEqual(['acct', 'forms']);
    });
  });

  describe('disabling and status', () => {
    test('canDisable names the add-ons that need it, whichever form they declare', async () => {
      await writeAddon('accommodation', { version: '1.0.0' });
      await writeAddon('governance', { version: '1.0.0', dependencies: { accommodation: '^1' } });
      await writeAddon('association', { version: '1.0.0', dependencies: ['accommodation'] });
      const manager = await start(['accommodation', 'governance', 'association']);

      expect(manager.canDisable('accommodation')).toEqual({ ok: false, blockedBy: expect.arrayContaining(['governance', 'association']) });
      expect(manager.canDisable('governance')).toEqual({ ok: true });
    });

    test('status lists a ranged dependency as "slug range" and a plain one as its slug', async () => {
      await writeAddon('accommodation', { version: '1.0.0' });
      await writeAddon('forms', { version: '1.0.0' });
      await writeAddon('governance', {
        version: '1.0.0',
        dependencies: { accommodation: '^1' },
        optionalDependencies: ['forms']
      });
      await writeAddon('association', {
        version: '1.0.0',
        dependencies: ['accommodation'],
        optionalDependencies: { forms: '>=1 <3' }
      });
      const manager = await start(['accommodation', 'forms', 'governance', 'association']);

      expect(await statusOf(manager, 'governance')).toMatchObject({ dependencies: ['accommodation ^1'], optionalDependencies: ['forms'] });
      expect(await statusOf(manager, 'association')).toMatchObject({ dependencies: ['accommodation'], optionalDependencies: ['forms >=1 <3'] });
    });
  });
});
