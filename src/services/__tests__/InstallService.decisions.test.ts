/**
 * #1627 first step: the setup form's security decisions are one table in
 * InstallService. These tests run real installs against a temp data folder
 * (never the site's own) and read back the custom config the install wrote.
 */
import os from 'os';
import path from 'path';
import fs from 'fs-extra';
import InstallService from '../InstallService.js';
import { installCompletePath } from '../../utils/configFiles.js';

type Config = Record<string, unknown>;

const CATEGORIES = {
  general: { storageLocation: { defaultstore: 'pages/', privatestore: 'pages/vaults/{user}/default/' }, encrypt: false, shareMaxDays: 15 },
  system: { storageLocation: { defaultstore: 'pages/' } },
  journal: { storageLocation: { defaultstore: 'journal/', privatestore: 'journal/vaults/{user}/' }, encrypt: true }
};

describe('InstallService setup decisions (#1627)', () => {
  let dataDir: string;
  let passwordsSet: string[];

  const customConfigPath = (): string => path.join(dataDir, 'config', 'app-custom-config.json');
  const configManager = {
    getInstanceDataFolder: () => dataDir,
    getInstallCompletePath: () => installCompletePath(dataDir),
    getCustomConfigPath: customConfigPath,
    getProperty: (key: string, fallback: unknown = null): unknown =>
      key === 'ngdpbase.system-category' ? CATEGORIES : fallback,
    reload: async (): Promise<void> => undefined
  };
  const engine = {
    getManager: (name: string): unknown => ({
      ConfigurationManager: configManager,
      OrganizationManager: { seedFromConfig: async (): Promise<void> => undefined },
      UserManager: { updateUser: async (_u: string, updates: { password: string }): Promise<void> => { passwordsSet.push(updates.password); } }
    } as Record<string, unknown>)[name] ?? null
  };

  const form = (extra: Config = {}): Config => ({
    applicationName: 'Test Wiki',
    baseURL: 'https://wiki.example.test',
    adminUsername: 'admin',
    adminPassword: 'a-long-enough-password',
    adminPasswordConfirm: 'a-long-enough-password',
    adminEmail: 'admin@localhost',
    orgName: 'Test Org',
    orgDescription: 'A test organization',
    ...extra
  });
  const install = async (extra: Config = {}) =>
    new InstallService(engine).processInstallation(form(extra) as never);
  const written = async (): Promise<Config> => fs.readJson(customConfigPath()) as Promise<Config>;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'install-decisions-test-'));
    passwordsSet = [];
  });

  afterEach(async () => {
    // Only the temp directory this test created.
    await fs.remove(dataDir);
  });

  test('skipping every decision writes the same keys as an install with none', async () => {
    const plain = await install();
    expect(plain.success).toBe(true);
    const plainKeys = Object.keys(await written()).sort();
    await fs.remove(customConfigPath());
    await fs.remove(installCompletePath(dataDir));

    const skipped = await install({
      decisions: { passwordMinLength: '', selfRegistration: '', encrypt: { general: '', journal: '' }, adminSecondFactor: '' }
    });
    expect(skipped.success).toBe(true);
    expect(Object.keys(await written()).sort()).toEqual(plainKeys);
    expect(plainKeys).not.toContain('ngdpbase.user.security.password-min-length');
    expect(plainKeys).not.toContain('ngdpbase.application.registration');
    expect(plainKeys).not.toContain('ngdpbase.system-category');
  });

  test('a chosen minimum length and registration setting are written to their keys', async () => {
    const result = await install({ decisions: { passwordMinLength: '10', selfRegistration: 'off' } });
    expect(result.success).toBe(true);
    const config = await written();
    expect(config['ngdpbase.user.security.password-min-length']).toBe(10);
    expect(config['ngdpbase.application.registration']).toBe(false);

    await fs.remove(installCompletePath(dataDir));
    await install({ decisions: { selfRegistration: 'on' } });
    expect((await written())['ngdpbase.application.registration']).toBe(true);
  });

  test.each(['3', 'abc', '5', '129', '8.5'])('a minimum length of %s is refused and nothing is written', async (bad) => {
    const result = await install({ decisions: { passwordMinLength: bad } });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/minimum/i);
    expect(await fs.pathExists(customConfigPath())).toBe(false);
    expect(await fs.pathExists(installCompletePath(dataDir))).toBe(false);
    expect(passwordsSet).toEqual([]);
  });

  test('the first admin password must meet a raised minimum length, and 8 stays the floor', async () => {
    const short = await install({
      adminPassword: 'only-12-char', adminPasswordConfirm: 'only-12-char',
      decisions: { passwordMinLength: '16' }
    });
    expect(short.success).toBe(false);
    expect(short.error).toMatch(/16/);
    expect(passwordsSet).toEqual([]);

    const exact = await install({
      adminPassword: 'sixteen-chars-ok', adminPasswordConfirm: 'sixteen-chars-ok',
      decisions: { passwordMinLength: '16' }
    });
    expect(exact.success).toBe(true);
    expect(passwordsSet).toEqual(['sixteen-chars-ok']);

    const tooShortForFloor = await install({
      adminPassword: 'seven77', adminPasswordConfirm: 'seven77',
      decisions: { passwordMinLength: '6' }
    });
    expect(tooShortForFloor.success).toBe(false);
    expect(tooShortForFloor.error).toMatch(/8/);
  });

  test('encryption choices write only the chosen categories and keep every other override', async () => {
    await fs.outputJson(customConfigPath(), {
      'ngdpbase.system-category': {
        general: { shareMaxDays: 3 },
        custom: { label: 'mine', enabled: true }
      },
      'ngdpbase.some.other-key': 'kept'
    });
    const result = await install({ decisions: { encrypt: { general: 'on', journal: '' } } });
    expect(result.success).toBe(true);
    const config = await written();
    expect(config['ngdpbase.system-category']).toEqual({
      general: { shareMaxDays: 3, encrypt: true },
      custom: { label: 'mine', enabled: true }
    });
    expect(config['ngdpbase.some.other-key']).toBe('kept');
  });

  test('an explicit off is written, and a category the site does not offer is refused', async () => {
    const off = await install({ decisions: { encrypt: { journal: 'off' } } });
    expect(off.success).toBe(true);
    expect((await written())['ngdpbase.system-category']).toEqual({ journal: { encrypt: false } });

    await fs.remove(customConfigPath());
    await fs.remove(installCompletePath(dataDir));
    for (const category of ['system', 'nonexistent']) {
      const refused = await install({ decisions: { encrypt: { [category]: 'on' } } });
      expect(refused.success).toBe(false);
      expect(refused.error).toContain(category);
      expect(await fs.pathExists(customConfigPath())).toBe(false);
    }
  });

  test('"enrol a passkey now" is a hand-off after install and changes no passkey setting', async () => {
    const now = await install({ decisions: { adminSecondFactor: 'now' } });
    expect(now.success).toBe(true);
    expect(now.handoff).toEqual({ enrolPasskey: true });
    expect(Object.keys(await written()).filter((k) => k.includes('passkey'))).toEqual([]);

    await fs.remove(installCompletePath(dataDir));
    const later = await install({ decisions: { adminSecondFactor: 'later' } });
    expect(later.handoff).toEqual({ enrolPasskey: false });
    await fs.remove(installCompletePath(dataDir));
    const none = await install();
    expect(none.handoff).toEqual({ enrolPasskey: false });
  });

  test('answers that are not a set of answers are refused, and nothing is written', async () => {
    for (const decisions of ['yes', ['passwordMinLength'], { encrypt: 'on' }]) {
      const result = await install({ decisions });
      expect(result.success).toBe(false);
      expect(await fs.pathExists(customConfigPath())).toBe(false);
    }
  });

  test('an unknown decision is refused rather than ignored', async () => {
    const result = await install({ decisions: { turnOnEverything: 'yes' } });
    expect(result.success).toBe(false);
    expect(result.error).toContain('turnOnEverything');
    expect(await fs.pathExists(customConfigPath())).toBe(false);
  });
});
