/**
 * #1639 — a partial ngdpbase.permissions.definitions overlay saved through
 * setProperty is in force merged with the layers beneath, now as after a
 * restart, so the other permissions stay in force.
 */
import fs from 'fs-extra';
import path from 'path';

vi.mock('../../utils/logger', () => ({
  default: {
    info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(),
    child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
  }
}));

import ConfigurationManager from '../ConfigurationManager';

describe('#1639 setProperty on the permission map', () => {
  const P = 'ngdpbase.permissions.definitions';
  const actor = { username: 'admin', isAuthenticated: true, roles: ['admin'] };
  const shipped = {
    'page-read': { description: 'r', audit: { 'on-failure': 'continue', enabled: false } },
    'page-edit': { description: 'e', audit: { 'on-failure': 'continue' } }
  };
  let tempDir: string;
  let originalCwd: string;

  beforeEach(async () => {
    tempDir = path.join(__dirname, 'temp', `perm-merge-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`);
    await fs.ensureDir(path.join(tempDir, 'config'));
    await fs.ensureDir(path.join(tempDir, 'data', 'config'));
    await fs.writeJson(path.join(tempDir, 'config', 'app-default-config.json'), { [P]: shipped }, { spaces: 2 });
    process.env.FAST_STORAGE = path.join(tempDir, 'data');
    originalCwd = process.cwd();
    process.chdir(tempDir);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    await fs.remove(tempDir);
  });

  async function makeCm() {
    const cm = new ConfigurationManager({ getManager: vi.fn(() => null) });
    await cm.initialize();
    return cm;
  }

  test('a site overlay holding one permission leaves every other permission in force, now and after a restart', async () => {
    const cm = await makeCm();
    await cm.setProperty(P, { 'page-read': { audit: { enabled: true } } }, actor);
    expect((await fs.readJson(cm.getCustomConfigPath()))[P]).toEqual({ 'page-read': { audit: { enabled: true } } });
    const expected = {
      'page-read': { description: 'r', audit: { 'on-failure': 'continue', enabled: true } },
      'page-edit': { description: 'e', audit: { 'on-failure': 'continue' } }
    };
    expect(cm.getProperty(P)).toEqual(expected);
    const restarted = await makeCm();
    expect(restarted.getProperty(P)).toEqual(expected);
  });

  test('undefined takes the overlay out: the layers beneath are in force again', async () => {
    const cm = await makeCm();
    await cm.setProperty(P, { 'page-read': { 'step-up': true } }, actor);
    await cm.setProperty(P, undefined, actor);
    expect(cm.getProperty(P)).toEqual(shipped);
  });
});
