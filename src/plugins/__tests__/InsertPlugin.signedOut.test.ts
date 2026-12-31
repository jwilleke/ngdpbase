/**
 * #2574: Insert `show='signedout'` shows a section only to a signed-out viewer.
 *
 * Real InsertPlugin, MarkupParser, PluginManager, RegionCache, PageManager and
 * PolicyInformationPoint. Only storage and global policy are stubbed (policy
 * lets every reader view every page), so a refusal here comes from the
 * inserted page's own `audience` — the Fairways Home case: one host page, one
 * section for signed-in members and nothing from it for a signed-out visitor.
 *
 * @jest-environment node
 */
vi.unmock('../../managers/PageManager');
import { describe, expect, test, beforeEach, afterEach, vi } from 'vitest';
import MarkupParser from '../../parsers/MarkupParser';
import PluginManager from '../../managers/PluginManager';
import PageManager from '../../managers/PageManager';
import PolicyInformationPoint from '../../security/PolicyInformationPoint';
import RegionCache from '../../cache/RegionCache';
import NodeCacheAdapter from '../../cache/NodeCacheAdapter';
import InsertPlugin from '../InsertPlugin';
import { markSubject } from '../../context/coreMint';

type Meta = Record<string, unknown>;

const PAGES: Record<string, Meta> = {
  Home: { title: 'Home', uuid: 'u-home' },
  PublicNews: { title: 'PublicNews', uuid: 'u-news' },
  OccupantsSecret: { title: 'OccupantsSecret', uuid: 'u-occ', audience: ['reader'] },
  Buyers: { title: 'Buyers', uuid: 'u-buy' }
};
const CONTENT: Record<string, string> = {
  Home: 'host body',
  PublicNews: 'PUBLIC-NEWS-TEXT',
  OccupantsSecret: 'MEMBERS-ONLY-TEXT',
  Buyers: 'BUYER-TEXT'
};

const anonymous = markSubject({ username: 'Anonymous', roles: ['anonymous', 'All'], isAuthenticated: false });
const admin = markSubject({ username: 'root', roles: ['admin', 'Authenticated', 'All'], isAuthenticated: true });
const noRole = markSubject({ username: 'dana', roles: ['Authenticated', 'All'], isAuthenticated: true });
const member = markSubject({ username: 'bob', roles: ['reader', 'Authenticated', 'All'], isAuthenticated: true });

describe('Insert show=\'signedout\' (#2574)', () => {
  let adapter: NodeCacheAdapter;
  let parser: MarkupParser;
  let engine: ConstructorParameters<typeof PageManager>[0];

  beforeEach(async () => {
    adapter = new NodeCacheAdapter({ stdTTL: 300, checkperiod: 0, maxKeys: 100 });
    const regions = new Map<string, RegionCache>();
    const region = (name: string) => {
      if (!regions.has(name)) regions.set(name, new RegionCache(adapter as never, name, async () => '0'));
      return regions.get(name);
    };
    const managers: Record<string, unknown> = {
      ConfigurationManager: { getProperty: (k: string, d: unknown) => (k === 'ngdpbase.system.principal' ? 'system' : d), getAllProperties: () => ({}) },
      CacheManager: { isInitialized: () => true, region },
      RenderingManager: {
        converter: { makeHtml: (t: string) => t },
        renderMarkdown: async (content: string) => `<rendered>${content}</rendered>`
      },
      // Global policy: every reader views every page. Only a page's own rules refuse.
      PolicyEvaluator: {
        evaluateAccess: async () => ({ hasDecision: true, allowed: true, policyName: 'everyone-reads', reason: 'test' })
      }
    };
    engine = {
      getManager: (name: string) => managers[name] ?? null,
      logger: { info() {}, warn() {}, debug() {}, error() {} }
    };
    const resolve = (id: string) => Object.keys(PAGES).find((t) => id === t || id === PAGES[t].uuid) ?? null;
    const provider = {
      getPageMetadata: async (id: string) => { const t = resolve(id); return t ? { ...PAGES[t] } : null; },
      pageExists: (id: string) => resolve(id) !== null,
      getPage: async (id: string) => {
        const t = resolve(id);
        return t ? { title: t, uuid: PAGES[t].uuid, content: CONTENT[t], metadata: PAGES[t], filePath: '' } : null;
      }
    };
    const pm = new PageManager(engine);
    pm.__setProviderForTest(provider);
    (pm as unknown as { isSharedIndexable: () => boolean }).isSharedIndexable = () => true;
    managers.PageManager = pm;
    // The PIP reads each account's roles from the role store; the stub answers for the accounts below.
    const held: Record<string, string[]> = {
      root: ['admin', 'Authenticated', 'All'],
      dana: ['Authenticated', 'All'],
      bob: ['reader', 'Authenticated', 'All']
    };
    managers.UserManager = { getUser: async (name: string) => (name in held ? { username: name, isActive: true } : null) };
    managers.RoleManager = { resolveUserRoles: async (_ctx: unknown, name: string) => held[name] ?? [] };
    managers.PolicyInformationPoint = new PolicyInformationPoint(engine);

    const plugins = new PluginManager(engine);
    managers.PluginManager = plugins;
    await plugins.registerPlugin('Insert', InsertPlugin as never);
    parser = new MarkupParser(engine);
    managers.MarkupParser = parser;
    await parser.initialize?.();
  });

  afterEach(async () => { await adapter.close(); });

  const HOME = [
    'Welcome.',
    '',
    '[{Insert page=\'Buyers\', show=\'signedout\'}]',
    '',
    '[{Insert page=\'PublicNews\'}]'
  ].join('\n');
  const as = (userContext: unknown) => ({ pageName: 'Home', userContext });

  test('a signed-out viewer gets the section', async () => {
    const html = await parser.parse(HOME, as(anonymous));
    expect(html).toContain('BUYER-TEXT');
    expect(html).toContain('PUBLIC-NEWS-TEXT');
  });

  test.each([['Admin', admin], ['a member', member], ['an account with no role', noRole]])(
    '%s gets nothing from it and no note',
    async (_label, viewer) => {
      const html = await parser.parse(HOME, as(viewer));
      expect(html).not.toContain('BUYER-TEXT');
      expect(html).not.toContain('Buyers');
      expect(html).not.toContain('insert-plugin-placeholder');
      expect(html).not.toMatch(/not visible|not found|malformed/i);
      expect(html).toContain('PUBLIC-NEWS-TEXT');
    }
  );

  test('a viewer whose signed-in state is unknown gets nothing', async () => {
    const html = await parser.parse(HOME, as({ username: 'x', roles: [] }));
    expect(html).not.toContain('BUYER-TEXT');
  });

  test('no viewer at all reads as signed out', async () => {
    const html = await parser.parse(HOME, { pageName: 'Home' });
    expect(html).toContain('BUYER-TEXT');
  });

  test.each([['signedOut'], ['SIGNEDOUT'], [' signedout ']])('the value %j is read the same way', async (value) => {
    const markup = `[{Insert page='Buyers', show='${value}'}]`;
    expect(await parser.parse(markup, as(anonymous))).toContain('BUYER-TEXT');
    expect(await parser.parse(markup, as(admin))).not.toContain('BUYER-TEXT');
  });

  test.each([['show=\'everyone\''], ['show=\'\''], ['show=false']])(
    'an unrecognised %s shows nobody anything, with no note',
    async (option) => {
      const markup = `[{Insert page='Buyers', ${option}}]`;
      for (const viewer of [anonymous, admin]) {
        const html = await parser.parse(markup, as(viewer));
        expect(html).not.toContain('BUYER-TEXT');
        expect(html).not.toContain('Buyers');
        expect(html).not.toContain('insert-plugin-placeholder');
      }
    }
  );

  test('a signed-out viewer is still refused a page whose own audience refuses them', async () => {
    const html = await parser.parse('[{Insert page=\'OccupantsSecret\', show=\'signedout\'}]', as(anonymous));
    expect(html).not.toContain('MEMBERS-ONLY-TEXT');
    // `show` does not touch `denied`: the refusal keeps its note unless asked otherwise.
    expect(html).toContain('Insert: page not visible');
    const quiet = await parser.parse('[{Insert page=\'OccupantsSecret\', show=\'signedout\', denied=\'none\'}]', as(anonymous));
    expect(quiet).not.toContain('OccupantsSecret');
  });

  test.each([
    ['signed out, then Admin', [anonymous, admin]],
    ['Admin, then signed out', [admin, anonymous]],
    ['signed out, then a member', [anonymous, member]],
    ['a member, then signed out', [member, anonymous]]
  ])('one cache, %s: the two renders are never mixed', async (_label, order) => {
    const first = await parser.parse(HOME, as(order[0]));
    const second = await parser.parse(HOME, as(order[1]));
    const [signedOut, signedIn] = order[0] === anonymous ? [first, second] : [second, first];
    expect(signedOut).toContain('BUYER-TEXT');
    expect(signedIn).not.toContain('BUYER-TEXT');
    const parse = vi.spyOn(parser as unknown as { renderUncached: () => Promise<string> }, 'renderUncached');
    expect(await parser.parse(HOME, as(anonymous))).toBe(signedOut);
    expect(await parser.parse(HOME, as(order[0] === anonymous ? order[1] : order[0]))).toBe(signedIn);
    expect(parse).not.toHaveBeenCalled();
  });

  test('an Insert without the option is unchanged, for every viewer', async () => {
    for (const viewer of [anonymous, admin, member]) {
      const html = await parser.parse('[{Insert page=\'Buyers\'}]', as(viewer));
      expect(html).toContain('BUYER-TEXT');
      expect(html).toContain('insert-plugin-attribution');
    }
    const note = await parser.parse('[{Insert page=\'OccupantsSecret\'}]', as(anonymous));
    expect(note).toContain('Insert: page not visible');
  });
});
