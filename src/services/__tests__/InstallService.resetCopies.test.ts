/**
 * #2746: an install reset keeps its safety copies of the custom config,
 * organizations.json and users.json in the backup folder, owner-only, one per
 * file. A second reset replaces the first's copies; none is left beside the
 * live file.
 */
import os from 'os';
import path from 'path';
import fs from 'fs-extra';
import InstallService from '../InstallService.js';
import { installCompletePath } from '../../utils/configFiles.js';

describe('InstallService reset safety copies (#2746)', () => {
  let dataDir: string;
  const usersDir = (): string => path.join(dataDir, 'users');
  const backupDir = (): string => path.join(dataDir, 'backups');
  const configManager = {
    getInstanceDataFolder: () => dataDir,
    getInstallCompletePath: () => installCompletePath(dataDir),
    getCustomConfigPath: () => path.join(dataDir, 'config', 'app-custom-config.json'),
    getResolvedDataPath: (_key: string, def: string) => path.join(dataDir, def.replace('./data/', ''))
  };
  const engine = {
    getManager: (name: string): unknown => ({
      ConfigurationManager: configManager,
      RoleManager: { hasRole: async () => true },
      UserManager: {}
    } as Record<string, unknown>)[name] ?? null
  };
  const mode = async (p: string): Promise<number> => (await fs.stat(p)).mode & 0o777;

  const partialSite = async (run: number): Promise<void> => {
    await fs.outputJson(configManager.getCustomConfigPath(), { run });
    await fs.outputJson(path.join(usersDir(), 'organizations.json'), { run });
    await fs.outputJson(path.join(usersDir(), 'users.json'), { admin: { username: 'admin' }, run });
  };

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'install-reset-2746-'));
  });

  afterEach(async () => {
    // Only the temp directory this test created.
    await fs.remove(dataDir);
  });

  test('one owner-only copy per file in the backup folder, none in data/users, after two resets', async () => {
    for (const run of [1, 2]) {
      await partialSite(run);
      const result = await new InstallService(engine).resetInstallation();
      expect(result.success).toBe(true);
    }
    const copies = path.join(backupDir(), 'install-reset');
    expect((await fs.readdir(copies)).sort()).toEqual(['app-custom-config.json', 'organizations.json', 'users.json']);
    expect(await mode(copies)).toBe(0o700);
    for (const name of await fs.readdir(copies)) {
      expect(await mode(path.join(copies, name))).toBe(0o600);
      expect((await fs.readJson(path.join(copies, name)) as { run: number }).run).toBe(2);
    }
    expect(await fs.readdir(usersDir())).toEqual(['users.json']);
    expect(await fs.readdir(path.dirname(configManager.getCustomConfigPath()))).toEqual([]);
  });
});
