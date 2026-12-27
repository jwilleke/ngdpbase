/**
 * #3169: GET /install hands the form its steps from the decision table and the
 * site's own categories, and reports (never reads out) whether a backup key is set.
 */
import InstallRoutes from '../InstallRoutes';
import { INSTALL_DECISIONS, SITE_KINDS } from '../../services/InstallService.js';

vi.mock('../../services/InstallService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/InstallService.js')>();
  return {
    ...actual,
    default: class {
      isInstallRequired = vi.fn().mockResolvedValue(true);
      detectPartialInstallation = vi.fn().mockResolvedValue({ isPartial: false, steps: {} });
      generateSessionSecret = vi.fn().mockReturnValue('secret');
    }
  };
});

type Handler = (req: unknown, res: unknown) => Promise<void>;

const CATEGORIES = { general: { storageLocation: { privatestore: 'pages/vaults/{user}/' } }, system: {} };

async function get() {
  const engine = {
    getManager: (name: string) => name === 'ConfigurationManager'
      ? { getProperty: (key: string, fallback: unknown) => (key === 'ngdpbase.system-category' ? CATEGORIES : fallback) }
      : null
  };
  const router = new InstallRoutes(engine as never).getRouter();
  const layer = (router as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> } }> })
    .stack.find((l) => l.route?.path === '/' && l.route.methods.get);
  const res = { render: vi.fn(), redirect: vi.fn(), status: vi.fn().mockReturnThis(), send: vi.fn() };
  await layer?.route?.stack[0].handle({ session: {} }, res);
  return res;
}

describe('GET /install decision steps (#3169)', () => {
  afterEach(() => { delete process.env.NGDPBASE_BACKUP_KEY; });

  test('the form gets one step per decision, the kinds of site, and the site\'s private-store categories', async () => {
    const res = await get();
    const view = res.render.mock.calls[0][1];
    expect(res.render.mock.calls[0][0]).toBe('install');
    expect(view.decisions.map((s: { id: string }) => s.id)).toEqual(INSTALL_DECISIONS.map((d) => d.id));
    expect(view.decisions.find((s: { id: string }) => s.id === 'encrypt').categories).toEqual(['general']);
    expect(view.siteKinds).toEqual(SITE_KINDS);
  });

  test('a backup key is reported as set or not set, and its value is never given to the page', async () => {
    expect((await get()).render.mock.calls[0][1].backupKeySet).toBe(false);
    process.env.NGDPBASE_BACKUP_KEY = 'a-secret-backup-key-value';
    const view = (await get()).render.mock.calls[0][1];
    expect(view.backupKeySet).toBe(true);
    expect(JSON.stringify(view)).not.toContain('a-secret-backup-key-value');
  });
});
