import fs from 'fs-extra';
import os from 'os';
import path from 'path';

vi.mock('../../utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

import ConfigurationManager from '../ConfigurationManager';
import logger from '../../utils/logger';

/** #1190: config/interwiki.json is no longer read; a site that still has one is told at startup. */
describe('ConfigurationManager: leftover config/interwiki.json (#1190)', () => {
  let tempDir: string;
  let originalCwd: string;
  let originalEnv: NodeJS.ProcessEnv;

  const interwikiWarnings = (): string[] =>
    (logger.warn as unknown as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => String(c[0]))
      .filter((m) => m.includes('interwiki.json'));

  async function boot(): Promise<ConfigurationManager> {
    const cm = new ConfigurationManager({ getManager: vi.fn() });
    await cm.initialize();
    return cm;
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    originalEnv = { ...process.env };
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'interwiki-file-'));
    await fs.ensureDir(path.join(tempDir, 'config'));
    await fs.writeJson(path.join(tempDir, 'config', 'app-default-config.json'), {
      'ngdpbase.application-name': 'TestWiki',
      'ngdpbase.interwiki.sites': { Wikipedia: { url: 'https://en.wikipedia.org/wiki/%s' } }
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

  it('with no config/interwiki.json: no warning', async () => {
    await boot();
    expect(interwikiWarnings()).toEqual([]);
  });

  it('with a config/interwiki.json: one warning that says it is ignored and where the sites live', async () => {
    await fs.writeJson(path.join(tempDir, 'config', 'interwiki.json'), { interwiki: { Old: { url: 'https://old.example.org/%s' } } });
    await boot();
    const warnings = interwikiWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('[config]');
    expect(warnings[0]).toContain('no longer read');
    expect(warnings[0]).toContain('ngdpbase.interwiki.sites');
  });

  it('does not carry the file into the configuration', async () => {
    await fs.writeJson(path.join(tempDir, 'config', 'interwiki.json'), { interwiki: { Old: { url: 'https://old.example.org/%s' } } });
    const cm = await boot();
    const sites = cm.getProperty('ngdpbase.interwiki.sites') as Record<string, unknown>;
    expect(Object.keys(sites)).toEqual(['Wikipedia']);
  });
});
