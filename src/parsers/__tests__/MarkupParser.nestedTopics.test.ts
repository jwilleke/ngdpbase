/**
 * #2712: a page that pulls a plugin in through Insert or an include renders it
 * in a nested parse. The topic the plugin depends on (NoticeManager) must also
 * invalidate the host page, or a posted notice shows on its own page but not on
 * Home. Real MarkupParser, PluginManager, RenderingManager, RegionCache and
 * InsertPlugin; an in-memory adapter.
 */
import MarkupParser from '../MarkupParser';
import PluginManager from '../../managers/PluginManager';
import RenderingManager from '../../managers/RenderingManager';
import RegionCache from '../../cache/RegionCache';
import NodeCacheAdapter from '../../cache/NodeCacheAdapter';
import InsertPlugin from '../../plugins/InsertPlugin';

const reader = { pageName: 'Home', userContext: { username: 'jim', authenticated: true, roles: ['reader'] } };

describe('a topic a plugin declares inside Insert or include invalidates the host page (#2712)', () => {
  let adapter: NodeCacheAdapter;
  let versions: Map<string, string>;
  let parser: MarkupParser;
  let notices: string[];
  let pages: Record<string, string>;

  beforeEach(async () => {
    adapter = new NodeCacheAdapter({ stdTTL: 300, checkperiod: 0, maxKeys: 100 });
    versions = new Map();
    const regions = new Map<string, RegionCache>();
    const region = (name: string) => {
      if (!regions.has(name)) regions.set(name, new RegionCache(adapter as never, name, async (t) => versions.get(t) ?? '0'));
      return regions.get(name);
    };
    notices = ['No notices right now.'];
    pages = { Notices: '[{NoticeList}]', Landing: "Welcome [{Insert page='Notices'}]" };

    const managers: Record<string, unknown> = {
      ConfigurationManager: { getProperty: (_k: string, d: unknown) => d, getAllProperties: () => ({}) },
      CacheManager: { isInitialized: () => true, region },
      PageManager: {
        isSharedIndexable: () => true,
        readPage: async (name: string) => ({ ok: true, value: { content: pages[name] ?? '', metadata: {} } })
      }
    };
    const engine = { getManager: (name: string) => managers[name] ?? null, logger: { info() {}, warn() {}, debug() {}, error() {} } };

    const rendering = new RenderingManager(engine);
    rendering.loadRenderingConfiguration();
    managers.RenderingManager = rendering;

    const plugins = new PluginManager(engine);
    managers.PluginManager = plugins;
    await plugins.registerPlugin('Insert', InsertPlugin as never);
    await plugins.registerPlugin('NoticeList', {
      execute: (context: { dependsOn?: (t: string) => void }) => {
        context.dependsOn?.('NoticeManager');
        return `<ul class="notices">${notices.map((n) => `<li>${n}</li>`).join('')}</ul>`;
      }
    });

    parser = new MarkupParser(engine);
    managers.MarkupParser = parser;
    await parser.initialize?.();
  });

  afterEach(async () => { await adapter.close(); });

  const hosts = [
    ['Insert', "Welcome [{Insert page='Notices'}]"],
    ['include', 'Welcome <wiki:Include page="Notices" />']
  ];

  test.each(hosts)('through %s: a bump after a miss re-renders the host', async (_how, host) => {
    expect(await parser.parse(host, reader)).toContain('No notices right now.');

    notices = ['Pool opens Saturday'];
    versions.set('NoticeManager', 'v2'); // NoticeManager bumps after a post
    expect(await parser.parse(host, reader)).toContain('Pool opens Saturday');
  });

  test.each(hosts)('through %s: a bump after the nested render was a cache hit re-renders the host', async (_how, host) => {
    expect(await parser.parse(host, reader)).toContain('No notices right now.');

    // The host entry goes stale for another reason while the nested entry stays current,
    // so the host is rebuilt from the nested entry's cache hit.
    versions.set('PageManager', 'v2');
    expect(await parser.parse(host, reader)).toContain('No notices right now.');

    notices = ['Pool opens Saturday'];
    versions.set('NoticeManager', 'v2');
    expect(await parser.parse(host, reader)).toContain('Pool opens Saturday');
  });

  test.each(hosts)('through %s: with no bump the host stays cached', async (_how, host) => {
    await parser.parse(host, reader);
    notices = ['Pool opens Saturday'];
    expect(await parser.parse(host, reader)).toContain('No notices right now.');
  });
});
