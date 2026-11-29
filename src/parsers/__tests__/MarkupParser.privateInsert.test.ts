/**
 * #2580: a shared page that Inserts a private page renders the inserted body in
 * a nested parse that is itself uncacheable (#1423). That nested parse must make
 * the host volatile, or the host HTML, private body included, sits in the shared
 * parse cache until the TTL and outlives the vault lock. Real MarkupParser,
 * PluginManager, RenderingManager, RegionCache and InsertPlugin; an in-memory adapter.
 */
import MarkupParser from '../MarkupParser';
import PluginManager from '../../managers/PluginManager';
import RenderingManager from '../../managers/RenderingManager';
import RegionCache from '../../cache/RegionCache';
import NodeCacheAdapter from '../../cache/NodeCacheAdapter';
import InsertPlugin from '../../plugins/InsertPlugin';

const PRIVATE = 'vaults/jim/journal/x';
const SHARED = 'SharedNotes';
const jim = { pageName: 'Home', userContext: { username: 'jim', authenticated: true, roles: ['reader'] } };

describe('Insert of a private page keeps the host page out of the parse cache (#2580)', () => {
  let adapter: NodeCacheAdapter;
  let parser: MarkupParser;
  let unlocked: boolean;
  let reads: number;

  beforeEach(async () => {
    adapter = new NodeCacheAdapter({ stdTTL: 300, checkperiod: 0, maxKeys: 100 });
    const regions = new Map<string, RegionCache>();
    const region = (name: string) => {
      if (!regions.has(name)) regions.set(name, new RegionCache(adapter as never, name));
      return regions.get(name);
    };
    unlocked = true;
    reads = 0;

    const managers: Record<string, unknown> = {
      ConfigurationManager: { getProperty: (_k: string, d: unknown) => d, getAllProperties: () => ({}) },
      CacheManager: { isInitialized: () => true, region },
      PageManager: {
        isSharedIndexable: (name: string) => name !== PRIVATE,
        readPage: async (name: string) => {
          reads++;
          if (name === PRIVATE) {
            return unlocked
              ? { ok: true, value: { content: 'sealed journal body', metadata: { private: true } } }
              : { ok: false, refusal: 'denied' };
          }
          return { ok: true, value: { content: 'shared notes body', metadata: {} } };
        }
      }
    };
    const engine = { getManager: (name: string) => managers[name] ?? null, logger: { info() {}, warn() {}, debug() {}, error() {} } };

    const rendering = new RenderingManager(engine);
    rendering.loadRenderingConfiguration();
    managers.RenderingManager = rendering;

    const plugins = new PluginManager(engine);
    managers.PluginManager = plugins;
    await plugins.registerPlugin('Insert', InsertPlugin as never);

    parser = new MarkupParser(engine);
    managers.MarkupParser = parser;
    await parser.initialize?.();
  });

  afterEach(async () => { await adapter.close(); });

  test('a shared host that Inserts a private page is not served from cache once the vault is locked', async () => {
    const host = `Top [{Insert page='${PRIVATE}'}]`;
    expect(await parser.parse(host, jim)).toContain('sealed journal body');

    unlocked = false;
    const html = await parser.parse(host, jim);
    expect(html).not.toContain('sealed journal body');
  });

  test('a shared host that Inserts a shared page is still cached', async () => {
    const host = `Top [{Insert page='${SHARED}'}]`;
    expect(await parser.parse(host, jim)).toContain('shared notes body');
    expect(reads).toBe(1);
    await parser.parse(host, jim);
    expect(reads).toBe(1);
  });
});
