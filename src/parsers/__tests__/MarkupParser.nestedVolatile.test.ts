/**
 * #2579: a page that pulls ReferringPagesPlugin in through Insert or an include
 * renders it in a nested parse. When the list names the reader's own private
 * page, that nested render is volatile, and so must be the page around it:
 * otherwise the host page is stored in the shared parse cache with the private
 * title in it (#1423). Real MarkupParser, PluginManager, RenderingManager,
 * RegionCache, InsertPlugin and ReferringPagesPlugin; an in-memory adapter.
 */
import MarkupParser from '../MarkupParser';
import PluginManager from '../../managers/PluginManager';
import RenderingManager from '../../managers/RenderingManager';
import RegionCache from '../../cache/RegionCache';
import NodeCacheAdapter from '../../cache/NodeCacheAdapter';
import InsertPlugin from '../../plugins/InsertPlugin';
import ReferringPagesPlugin from '../../plugins/referringPagesPlugin';

const JOURNAL = 'vaults/jim/journal/2026-11-18-1-journal-jim';
const jim = { pageName: 'Home', userContext: { username: 'jim', authenticated: true, roles: ['reader'] } };

describe('a volatile plugin inside Insert or include keeps the host page out of the parse cache (#2579)', () => {
  let adapter: NodeCacheAdapter;
  let parser: MarkupParser;
  let referrers: string[];
  let lookups: number;

  beforeEach(async () => {
    adapter = new NodeCacheAdapter({ stdTTL: 300, checkperiod: 0, maxKeys: 100 });
    const regions = new Map<string, RegionCache>();
    const region = (name: string) => {
      if (!regions.has(name)) regions.set(name, new RegionCache(adapter as never, name));
      return regions.get(name);
    };
    referrers = [JOURNAL];
    lookups = 0;

    const managers: Record<string, unknown> = {
      ConfigurationManager: { getProperty: (_k: string, d: unknown) => d, getAllProperties: () => ({}) },
      CacheManager: { isInitialized: () => true, region },
      PageManager: {
        isSharedIndexable: () => true,
        readPage: async () => ({ ok: true, value: { content: "[{ReferringPagesPlugin page='ModuBOX'}]", metadata: {} } })
      }
    };
    const engine = { getManager: (name: string) => managers[name] ?? null, logger: { info() {}, warn() {}, debug() {}, error() {} } };

    const rendering = new RenderingManager(engine);
    rendering.loadRenderingConfiguration();
    // The reader's own private referrers: the journal page while the vault is open.
    rendering.getReferringPagesFor = async () => { lookups++; return referrers.slice(); };
    managers.RenderingManager = rendering;

    const plugins = new PluginManager(engine);
    managers.PluginManager = plugins;
    await plugins.registerPlugin('Insert', InsertPlugin as never);
    await plugins.registerPlugin('ReferringPagesPlugin', ReferringPagesPlugin as never);

    parser = new MarkupParser(engine);
    managers.MarkupParser = parser;
    await parser.initialize?.();
  });

  afterEach(async () => { await adapter.close(); });

  const hosts = [
    ['Insert', "Top [{Insert page='JournalLinks'}]"],
    ['include', 'Top <wiki:Include page="JournalLinks" />']
  ];

  test.each(hosts)('through %s: the host page is not cached while it lists a private title', async (_how, host) => {
    expect(await parser.parse(host, jim)).toContain(JOURNAL);

    referrers = []; // the vault is locked
    const html = await parser.parse(host, jim);
    expect(html).not.toContain(JOURNAL);
    expect(lookups).toBe(2);
  });

  test.each(hosts)('through %s: a host page listing no private title is still cached', async (_how, host) => {
    referrers = ['ModuBOX Notes'];
    expect(await parser.parse(host, jim)).toContain('ModuBOX Notes');
    await parser.parse(host, jim);
    expect(lookups).toBe(1);
  });
});
