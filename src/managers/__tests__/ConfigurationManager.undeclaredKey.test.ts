import fs from 'fs-extra';
import os from 'os';
import path from 'path';

vi.mock('../../utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

import ConfigurationManager from '../ConfigurationManager';
import { CONFIG_KEY_ALLOWLIST, isProbedKey } from '../../utils/configKeyAllowlist';
import logger from '../../utils/logger';

/**
 * #1190 step 3: a read of a key that no config declares and no allow-list entry
 * explains warns once, and returns the fallback as it always did.
 */
describe('ConfigurationManager: undeclared key warning (#1190)', () => {
  let tempDir: string;
  let originalCwd: string;
  let originalEnv: NodeJS.ProcessEnv;

  const warnings = (): string[] =>
    (logger.warn as unknown as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => String(c[0]))
      .filter((m) => m.includes('reads undeclared key'));

  async function boot(custom: Record<string, unknown> = {}): Promise<ConfigurationManager> {
    await fs.ensureDir(path.join(tempDir, 'data', 'config'));
    await fs.writeJson(path.join(tempDir, 'data', 'config', 'app-custom-config.json'), custom);
    const cm = new ConfigurationManager({ getManager: vi.fn() });
    await cm.initialize();
    vi.clearAllMocks();
    return cm;
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    originalEnv = { ...process.env };
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'undeclared-key-'));
    await fs.ensureDir(path.join(tempDir, 'config'));
    await fs.writeJson(path.join(tempDir, 'config', 'app-default-config.json'), {
      'ngdpbase.application-name': 'TestWiki',
      'ngdpbase.declared.null': null
    });
    originalCwd = process.cwd();
    process.chdir(tempDir);
    delete process.env.INSTANCE_DATA_FOLDER;
    // FAST_STORAGE is required, with no ./data fallback (#3038): the explicit ./data is the old default.
    process.env.FAST_STORAGE = './data';
    delete process.env.SLOW_STORAGE;
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    process.env = originalEnv;
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('warns once for an undeclared key, naming it and the default, and returns the fallback', async () => {
    const cm = await boot();
    expect(cm.getProperty('ngdpbase.attachment.enhanced.generate-thumbnails', 42)).toBe(42);
    expect(cm.getProperty('ngdpbase.attachment.enhanced.generate-thumbnails', 42)).toBe(42);
    const found = warnings();
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('[config] reads undeclared key');
    expect(found[0]).toContain('ngdpbase.attachment.enhanced.generate-thumbnails');
    expect(found[0]).toMatch(/default was used/);
    expect(found[0]).toMatch(/declare it/i);
    expect(found[0]).toMatch(/spelling/);
  });

  it('warns once per key, not once per process for all keys', async () => {
    const cm = await boot();
    cm.getProperty('ngdpbase.undeclared.one', 1);
    cm.getProperty('ngdpbase.undeclared.two', 2);
    cm.getProperty('ngdpbase.undeclared.one', 1);
    expect(warnings()).toHaveLength(2);
  });

  it('stays silent for a declared key', async () => {
    const cm = await boot();
    expect(cm.getProperty('ngdpbase.application-name', 'x')).toBe('TestWiki');
    expect(warnings()).toEqual([]);
  });

  it('stays silent for a key only the operator file declares', async () => {
    const cm = await boot({ 'ngdpbase.only.in.custom': 7 });
    expect(cm.getProperty('ngdpbase.only.in.custom', 1)).toBe(7);
    expect(warnings()).toEqual([]);
  });

  it('stays silent for a declared key whose value is null, and still returns the fallback', async () => {
    const cm = await boot();
    expect(cm.getProperty('ngdpbase.declared.null', 'fallback')).toBe('fallback');
    expect(warnings()).toEqual([]);
  });

  it('stays silent for every allow-listed key', async () => {
    const cm = await boot();
    for (const key of Object.keys(CONFIG_KEY_ALLOWLIST)) cm.getProperty(key, 'fallback');
    expect(warnings()).toEqual([]);
  });

  // The keys a clean boot of the shipped config reads and nothing declares (#1190):
  // each is an optional, run-time-built or retired read, listed with a reason.
  it.each([
    'ngdpbase.addons.calendar.enabled',
    'ngdpbase.markup.handlers.wikilink.enabled',
    'ngdpbase.markup.handlers.wikilink.priority',
    'ngdpbase.jobs.sessions.key-sweep.enabled',
    'ngdpbase.jobs.audit.archive-retention.schedule',
    'ngdpbase.filters.security.enabled',
    'ngdpbase.page.provider.filesystem.private.files.storemeta',
    'ngdpbase.config.secret-keys'
  ])('stays silent for the probed key %s', async (key) => {
    const cm = await boot();
    expect(isProbedKey(key)).toBe(true);
    cm.getProperty(key, false);
    expect(warnings()).toEqual([]);
  });

  it('does not probe a misspelling of a probed key', async () => {
    const cm = await boot();
    for (const key of ['ngdpbase.addons.calendar.enable', 'ngdpbase.markup.handlers.wikilink.priorty', 'ngdpbase.jobs.x.schedul']) {
      expect(isProbedKey(key)).toBe(false);
      cm.getProperty(key, 1);
    }
    expect(warnings()).toHaveLength(3);
  });

  it('stays silent before initialize(), when no config is loaded yet', () => {
    const cm = new ConfigurationManager({ getManager: vi.fn() });
    expect(cm.getProperty('ngdpbase.undeclared.early', 'early')).toBe('early');
    expect(warnings()).toEqual([]);
  });

  it('never throws, and returns the fallback, when the logger throws', async () => {
    const cm = await boot();
    (logger.warn as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      throw new Error('log sink down');
    });
    expect(() => cm.getProperty('ngdpbase.undeclared.throwing', 'ok')).not.toThrow();
    expect(cm.getProperty('ngdpbase.undeclared.throwing', 'ok')).toBe('ok');
  });

  it('returns the default argument unchanged for a null fallback', async () => {
    const cm = await boot();
    expect(cm.getProperty('ngdpbase.undeclared.nofallback')).toBeNull();
    expect(warnings()).toHaveLength(1);
  });
});
