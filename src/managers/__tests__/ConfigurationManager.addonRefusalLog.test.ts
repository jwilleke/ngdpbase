import fs from 'fs-extra';
import os from 'os';
import path from 'path';

vi.mock('../../utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

import ConfigurationManager from '../ConfigurationManager';
import logger from '../../utils/logger';

const DEFS = 'ngdpbase.permissions.definitions';

/** #2595: a refusal by the shipped-permission layer is an error in the log, not a warning. */
describe('ConfigurationManager: logs a shipped-permission refusal at error (#2595)', () => {
  let tempDir: string;
  let originalCwd: string;
  let originalEnv: NodeJS.ProcessEnv;

  const lines = (level: 'warn' | 'error'): string[] =>
    (logger[level] as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));

  async function boot(addonDefaults: Record<string, unknown>, custom: Record<string, unknown> = {}): Promise<void> {
    const dir = path.join(tempDir, 'addons', 'calendar');
    await fs.ensureDir(path.join(dir, 'config'));
    await fs.writeJson(path.join(dir, 'package.json'), { name: 'calendar', version: '1.0.0', ngdpbase: { slug: 'calendar' } });
    await fs.writeJson(path.join(dir, 'config', 'default-config.json'), addonDefaults);
    await fs.writeFile(path.join(dir, 'index.js'), "export default { name: 'calendar', register: async () => {} };\n");
    await fs.ensureDir(path.join(tempDir, 'data', 'config'));
    await fs.writeJson(path.join(tempDir, 'data', 'config', 'app-custom-config.json'), { 'ngdpbase.addons.calendar.enabled': true, ...custom });
    const cm = new ConfigurationManager({ getManager: vi.fn() });
    await cm.initialize();
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    originalEnv = { ...process.env };
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'addon-refusal-log-2595-'));
    await fs.ensureDir(path.join(tempDir, 'config'));
    await fs.writeJson(path.join(tempDir, 'config', 'app-default-config.json'), {
      'ngdpbase.application-name': 'TestWiki',
      'ngdpbase.managers.addons-manager.addons-path': './addons',
      [DEFS]: { 'config-write': { description: 'Change settings', 'step-up': true } }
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

  test('step-up false on a shipped permission: error naming the add-on and the permission', async () => {
    await boot({ [DEFS]: { 'config-write': { 'step-up': false } } });
    const errors = lines('error').filter((m) => m.includes("add-on 'calendar'"));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("'config-write'");
    expect(lines('warn').filter((m) => m.includes("add-on 'calendar'"))).toHaveLength(0);
  });

  test('its own ngdpbase.auth.step-up: error naming the add-on and the key', async () => {
    await boot({ 'ngdpbase.auth.step-up': { 'max-age-minutes': 0 } });
    const errors = lines('error').filter((m) => m.includes("add-on 'calendar'"));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("'ngdpbase.auth.step-up'");
  });

  test('a permissions map that is not an object: error naming the add-on and the key', async () => {
    await boot({ [DEFS]: 'nothing' });
    const errors = lines('error').filter((m) => m.includes("add-on 'calendar'"));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(`'${DEFS}'`);
  });

  test('other problems stay at warn', async () => {
    await boot({ 'ngdpbase.addons.calendar.database': { owner: 'calendar', ledgerTable: 'calendar_schema_migrations', encrypt: 'optional' } }, { 'ngdpbase.addons.calendar.database': { owner: 'calendar' } });
    expect(lines('error').filter((m) => m.includes("add-on 'calendar'"))).toHaveLength(0);
    expect(lines('warn').filter((m) => m.includes("add-on 'calendar'")).length).toBeGreaterThan(0);
  });
});
