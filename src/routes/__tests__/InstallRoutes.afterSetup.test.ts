/**
 * #3169: the decision inputs on the install form must not reopen the first-run
 * path. Once setup is done, a POST to /install carrying decision answers (and
 * an admin password) redirects away and writes nothing. Real InstallService,
 * temp data folder, never the site's own.
 */
import os from 'os';
import path from 'path';
import fs from 'fs-extra';
import InstallRoutes from '../InstallRoutes';
import { installCompletePath } from '../../utils/configFiles.js';

type Handler = (req: unknown, res: unknown) => Promise<void>;

describe('POST /install after setup (#3169)', () => {
  let dataDir: string;
  const customConfigPath = () => path.join(dataDir, 'config', 'app-custom-config.json');

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'install-after-setup-test-'));
    await fs.ensureDir(path.dirname(customConfigPath()));
    await fs.writeJson(installCompletePath(dataDir), { completedAt: new Date().toISOString(), version: '1.0.0' });
    await fs.writeJson(customConfigPath(), { 'ngdpbase.application-name': 'Done' });
  });

  afterEach(async () => {
    await fs.remove(dataDir);
  });

  test('redirects and writes nothing, whatever the form carries', async () => {
    const configManager = {
      getInstanceDataFolder: () => dataDir,
      getInstallCompletePath: () => installCompletePath(dataDir),
      getCustomConfigPath: customConfigPath,
      getProperty: (_key: string, fallback: unknown = null) => fallback,
      reload: vi.fn()
    };
    const updateUser = vi.fn();
    const engine = { getManager: (name: string) => ({ ConfigurationManager: configManager, UserManager: { updateUser } } as Record<string, unknown>)[name] ?? null };
    const layer = (new InstallRoutes(engine as never).getRouter() as unknown as {
      stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> } }>;
    }).stack.find((l) => l.route?.path === '/' && l.route.methods.post);
    const before = await fs.readFile(customConfigPath(), 'utf8');
    const res = { render: vi.fn(), redirect: vi.fn() };
    await layer.route.stack[0].handle({
      session: {},
      body: {
        applicationName: 'Taken over', baseURL: 'https://evil.test', adminPassword: 'a-long-enough-password', adminPasswordConfirm: 'a-long-enough-password',
        orgName: 'X', orgDescription: 'Y', decision: { passwordMinLength: '6', selfRegistration: 'on', encrypt: { general: 'off' } }
      }
    }, res);
    expect(res.redirect).toHaveBeenCalledWith('/');
    expect(res.render).not.toHaveBeenCalled();
    expect(await fs.readFile(customConfigPath(), 'utf8')).toBe(before);
    expect(updateUser).not.toHaveBeenCalled();
    expect(configManager.reload).not.toHaveBeenCalled();
  });
});
