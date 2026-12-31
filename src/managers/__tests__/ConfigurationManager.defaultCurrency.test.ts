import fs from 'fs-extra';
import os from 'os';
import path from 'path';

vi.mock('../../utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

import ConfigurationManager from '../ConfigurationManager';
import logger from '../../utils/logger';
import { getDefaultCurrency } from '../../utils/defaultCurrency';

const KEY = 'ngdpbase.default.currency';
const shipped = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../config/app-default-config.json'), 'utf8')) as Record<string, unknown>;

/** #1711: the site-wide default currency. */
describe('ngdpbase.default.currency (#1711)', () => {
  let tempDir: string;
  let originalCwd: string;
  let originalEnv: NodeJS.ProcessEnv;

  async function boot(custom: Record<string, unknown> = {}): Promise<ConfigurationManager> {
    await fs.ensureDir(path.join(tempDir, 'data', 'config'));
    await fs.writeJson(path.join(tempDir, 'data', 'config', 'app-custom-config.json'), custom);
    const cm = new ConfigurationManager({ getManager: vi.fn() });
    await cm.initialize();
    return cm;
  }

  const currencyErrors = (): string[] => (logger.error as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0])).filter((m) => m.includes(KEY));

  beforeEach(async () => {
    vi.clearAllMocks();
    originalEnv = { ...process.env };
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'default-currency-'));
    await fs.ensureDir(path.join(tempDir, 'config'));
    await fs.writeJson(path.join(tempDir, 'config', 'app-default-config.json'), {
      'ngdpbase.application-name': 'TestSite',
      [KEY]: shipped[KEY]
    });
    originalCwd = process.cwd();
    process.chdir(tempDir);
    delete process.env.INSTANCE_DATA_FOLDER;
    process.env.FAST_STORAGE = './data';
    delete process.env.SLOW_STORAGE;
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    process.env = originalEnv;
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('defaults to USD', async () => {
    expect(shipped[KEY]).toBe('USD');
    const cm = await boot();
    expect(getDefaultCurrency(cm)).toBe('USD');
    expect(cm.getProperty(KEY)).toBe('USD');
    expect(currencyErrors()).toEqual([]);
  });

  it('returns a valid override and logs no error at boot', async () => {
    const cm = await boot({ [KEY]: 'EUR' });
    expect(getDefaultCurrency(cm)).toBe('EUR');
    expect(cm.getProperty(KEY)).toBe('EUR');
    expect(currencyErrors()).toEqual([]);
  });

  it.each([
    ['lowercase', 'usd'],
    ['empty', ''],
    ['too short', 'US'],
    ['too long', 'USDX'],
    ['not a string', 840],
    ['null', null]
  ])('rejects a %s value with a configuration error naming the key', async (_name, value) => {
    const cm = await boot({ [KEY]: value });
    expect(() => getDefaultCurrency(cm)).toThrow(/Configuration error.*ngdpbase\.default\.currency/);
    const errors = currencyErrors();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('Configuration error');
  });
});
