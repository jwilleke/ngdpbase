/**
 * #1449: sist2 is NAS search, not asset search.
 *
 * `register()` builds the Sist2AssetProvider for the NAS search routes (#1502)
 * and must NOT hand it to the AssetManager. A registered provider is asked for
 * 9,999 documents on every all-sources asset search (~2.5 s) and returns the
 * library photos MediaManager already returns (72,965 duplicates).
 *
 * - AssetManager.registerProvider is never called with the sist2 provider
 * - the NAS search routes are still mounted, and still reach a Sist2AssetProvider
 */
import elasticsearchAddon from '../index';
import { Sist2AssetProvider } from '../src/Sist2AssetProvider';
import { buildAddonHost } from '../../../dist/src/utils/addonHost.js';

const mounted = vi.hoisted(() => ({ getProvider: null, mounts: null }));
vi.mock('../routes/nasSearch', () => ({
  default: (_engine: unknown, getProvider: () => unknown, mounts: unknown) => {
    mounted.getProvider = getProvider;
    mounted.mounts = mounts;
    return (_req: unknown, _res: unknown, next: () => void) => next();
  }
}));

function engineWith(assetManager: { registerProvider: ReturnType<typeof vi.fn> }) {
  const app = { get: vi.fn(() => []), set: vi.fn(), use: vi.fn() };
  const managers: Record<string, unknown> = { AssetManager: assetManager };
  return {
    app,
    createRouter: () => ({ get: vi.fn(), post: vi.fn(), use: vi.fn() }),
    getManager: (name: string) => managers[name] ?? null,
    setCapability: vi.fn()
  };
}

describe('elasticsearch addon register (#1449)', () => {
  beforeEach(() => {
    mounted.getProvider = null;
    mounted.mounts = null;
  });

  test('the sist2 provider is not registered with the AssetManager', async () => {
    const assetManager = { registerProvider: vi.fn() };
    const engine = engineWith(assetManager);
    await elasticsearchAddon.register(
      engine,
      { 'es-url': 'http://es.example.test:9200', 'nas-mounts': [{ name: 'shared', mount: '/shared/', roles: [], users: ['ann'], active: true }] },
      buildAddonHost('elasticsearch', {})
    );
    expect(assetManager.registerProvider).not.toHaveBeenCalled();
  });

  test('NAS search is still mounted and still holds the sist2 provider', async () => {
    const assetManager = { registerProvider: vi.fn() };
    const engine = engineWith(assetManager);
    await elasticsearchAddon.register(
      engine,
      { 'es-url': 'http://es.example.test:9200', 'nas-mounts': [{ name: 'shared', mount: '/shared/', roles: [], users: ['ann'], active: true }] },
      buildAddonHost('elasticsearch', {})
    );
    expect(engine.app.use).toHaveBeenCalledWith('/addons/elasticsearch/api/nas-search', expect.anything());
    expect(mounted.getProvider?.()).toBeInstanceOf(Sist2AssetProvider);
    expect(mounted.mounts).toEqual([{ name: 'shared', mount: 'shared', roles: [], users: ['ann'], active: true }]);
  });

  test('a malformed entry is left out of what is mounted and reported once at startup', async () => {
    const engine = engineWith({ registerProvider: vi.fn() });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const host = { ...buildAddonHost('elasticsearch', {}), logger } as never;
    await elasticsearchAddon.register(
      engine,
      {
        'es-url': 'http://es.example.test:9200',
        'nas-mounts': [
          { name: 'shared', mount: '/shared', roles: [], users: ['ann'], active: true },
          { name: 'bad', mount: '/bad', roles: [], users: ['ann'], active: 'yes' }
        ]
      },
      host
    );
    expect((mounted.mounts as Array<{ name: string }>).map((m) => m.name)).toEqual(['shared']);
    const warned = logger.warn.mock.calls.filter((c: unknown[]) => String(c[0]).includes('nas-mounts'));
    expect(warned).toHaveLength(1);
    expect(String(warned[0][0])).toContain('bad');
  });

  test('no nas-mounts key: nothing is mounted open', async () => {
    const engine = engineWith({ registerProvider: vi.fn() });
    await elasticsearchAddon.register(engine, { 'es-url': 'http://es.example.test:9200' }, buildAddonHost('elasticsearch', {}));
    expect(mounted.mounts).toEqual([]);
  });
});
