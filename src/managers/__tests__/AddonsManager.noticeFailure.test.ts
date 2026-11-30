import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Engine from '../../core/Engine';
import logger from '../../utils/logger';

/** #2595: an admin notice that cannot be created is logged at error, naming the notice, not dropped. */
describe('AddonsManager: a failed admin notice is logged (#2595)', () => {
  let root: string;

  beforeEach(() => {
    vi.clearAllMocks();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'addon-notice-failure-'));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('a refused add-on whose notice is rejected leaves an error line with the notice title', async () => {
    const dir = path.join(root, 'addons', 'calendar');
    fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'calendar', version: '1.0.0', ngdpbase: { slug: 'calendar' } }));
    fs.writeFileSync(path.join(dir, 'config', 'default-config.json'), '{}');
    fs.writeFileSync(path.join(dir, 'index.js'), "export default { name: 'calendar', register: async () => {} };\n");
    const props: Record<string, unknown> = {
      'ngdpbase.managers.addons-manager.enabled': true,
      'ngdpbase.managers.addons-manager.addons-path': path.join(root, 'addons'),
      'ngdpbase.addons.calendar.enabled': true,
      'ngdpbase.version': '5.19.0'
    };
    const engine = new Engine();
    engine.registerManager('ConfigurationManager', {
      getProperty: (key: string, def: unknown) => (key in props ? props[key] : def),
      getAllProperties: () => props,
      getResolvedDataPath: (_key: string, def: string) => def,
      getCustomProperty: () => null,
      setRuntimeProperty: () => undefined,
      getAddonRefusal: (s: string) => (s === 'calendar' ? 'its entry was refused' : null),
      isAddonSiteCritical: () => false,
      getSystemCategoryProblems: () => [],
      getAddonDatabaseDeclarations: () => [],
      getAddonDeclaredDefaults: () => ({})
    });
    engine.registerManager('NotificationManager', { notifyAdmins: () => Promise.reject(new Error('store is down')) });
    const mod = await import('../AddonsManager');
    const AddonsManager = (mod.default ?? mod) as unknown as new (e: unknown) => { initialize(): Promise<void> };
    await new AddonsManager(engine).initialize();
    await new Promise((r) => setTimeout(r, 20));

    const errors = (logger.error as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    const line = errors.find((m) => m.includes('was not delivered'));
    expect(line).toBeDefined();
    expect(line).toContain('[AddonsManager] admin notice');
    expect(line).toContain('calendar');
    expect(line).toContain('store is down');
  });
});
