/**
 * #2682: the parse cache key carries the sign-in level a policy condition reads.
 *
 * Roles step down with the level, so a role-based rule is already separated by
 * the key. A condition such as `subject:aal >= 2` reads the level from the
 * subject's sign-in, which the key left out: a password-only session of an
 * account served the render its passkey session made. Real MarkupParser,
 * PluginManager and RegionCache; the plugin reads the level the way the
 * PolicyDecisionPoint does (`effectiveAal(aalFactsOf(subject))`).
 */
import MarkupParser from '../MarkupParser';
import PluginManager from '../../managers/PluginManager';
import RegionCache from '../../cache/RegionCache';
import NodeCacheAdapter from '../../cache/NodeCacheAdapter';
import { aalFactsOf, effectiveAal } from '../../utils/policyAttributes';

type Subject = Record<string, unknown>;

/** The subject `app.ts` builds for a session: same account and roles, a given sign-in level. */
const session = (aal: 1 | 2, extra: Subject = {}): Subject => ({
  username: 'molly',
  isAuthenticated: true,
  roles: ['reader'],
  signIn: { provider: 'local', aal, factors: [] },
  aalCap: 2,
  ...extra
});

describe('MarkupParser parse cache: the sign-in level a policy condition reads (#2682)', () => {
  let adapter: NodeCacheAdapter;
  let parser: MarkupParser;
  let freshSignIn: (signIn: unknown) => boolean;

  beforeEach(async () => {
    adapter = new NodeCacheAdapter({ stdTTL: 300, checkperiod: 0, maxKeys: 100 });
    const regions = new Map<string, RegionCache>();
    const region = (name: string) => {
      if (!regions.has(name)) regions.set(name, new RegionCache(adapter as never, name, async () => '0'));
      return regions.get(name);
    };
    freshSignIn = () => true;
    const managers: Record<string, unknown> = {
      ConfigurationManager: { getProperty: (_k: string, d: unknown) => d, getAllProperties: () => ({}) },
      CacheManager: { isInitialized: () => true, region },
      AuthManager: { signInFresh: (signIn: unknown) => freshSignIn(signIn) },
      RenderingManager: { converter: { makeHtml: (t: string) => t } }
    };
    const engine = { getManager: (name: string) => managers[name] ?? null, logger: { info() {}, warn() {}, debug() {}, error() {} } };
    const plugins = new PluginManager(engine);
    managers.PluginManager = plugins;
    // A plugin answering per viewer on a `subject:aal >= 2` condition, as Insert with `denied` does.
    await plugins.registerPlugin('Aal2Only', {
      execute: (context: { userContext?: Subject }) => {
        const level = effectiveAal({ ...aalFactsOf(context.userContext), isAuthenticated: context.userContext?.isAuthenticated === true });
        return level !== undefined && level >= 2 ? '<span>PASSKEY-ONLY-TEXT</span>' : '<span>denied</span>';
      }
    });
    // A plugin gated on a fresh step-up, the other thing `permits` reads from the sign-in.
    await plugins.registerPlugin('FreshOnly', {
      execute: (context: { userContext?: Subject }) => (freshSignIn(context.userContext?.signIn) ? '<span>FRESH-ONLY-TEXT</span>' : '<span>stale</span>')
    });
    parser = new MarkupParser(engine);
    managers.MarkupParser = parser;
    await parser.initialize?.();
  });

  afterEach(async () => { await adapter.close(); });

  const render = (page: string, userContext: Subject) => parser.parse(page, { pageName: 'Gated', userContext });

  test('a level 1 session of the account is not served the level 2 render', async () => {
    expect(await render('[{Aal2Only}]', session(2))).toContain('PASSKEY-ONLY-TEXT');
    const second = await render('[{Aal2Only}]', session(1));
    expect(second).not.toContain('PASSKEY-ONLY-TEXT');
    expect(second).toContain('denied');
  });

  test('a session whose level is capped lower is not served the uncapped render', async () => {
    expect(await render('[{Aal2Only}]', session(2, { aalCap: 3 }))).toContain('PASSKEY-ONLY-TEXT');
    expect(await render('[{Aal2Only}]', session(2, { aalCap: 1 }))).not.toContain('PASSKEY-ONLY-TEXT');
  });

  test('a session with a stale step-up is not served the fresh one\'s render', async () => {
    freshSignIn = (signIn) => (signIn as { aal?: number } | undefined)?.aal === 2;
    expect(await render('[{FreshOnly}]', session(2))).toContain('FRESH-ONLY-TEXT');
    const second = await render('[{FreshOnly}]', session(1));
    expect(second).not.toContain('FRESH-ONLY-TEXT');
  });

  test('the same session reuses its own entry: it is still a cache', () => {
    const key = (s: Subject) => parser.generateCacheKey('[{Aal2Only}]', { pageName: 'Gated', userContext: s });
    expect(key(session(2))).toBe(key(session(2)));
    expect(key(session(2))).not.toBe(key(session(1)));
  });
});
