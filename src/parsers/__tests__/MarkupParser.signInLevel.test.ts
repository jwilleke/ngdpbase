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
import AuthManager from '../../managers/AuthManager';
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

/**
 * The key is built on every render, so a viewer whose context holds a malformed
 * `roles`, `stepUpRoles` or `signIn.factors` must not make it throw, and a failure
 * in reading the sign-in must never fall back to an entry another viewer shares.
 * The step-up half runs the real AuthManager, not a stand-in for `signInFresh`.
 */
describe('MarkupParser cache key: malformed sign-in facts and a real AuthManager (#2682)', () => {
  const STEP_UP_CONFIG: Record<string, unknown> = {
    'ngdpbase.auth.step-up': { 'max-age-minutes': 5 },
    'ngdpbase.permissions.definitions': { 'account-security': { 'step-up': true } }
  };

  const build = async (auth?: { signInFresh: (...args: unknown[]) => boolean }) => {
    const config = {
      getProperty: (k: string, d: unknown) => STEP_UP_CONFIG[k] ?? d,
      getCustomProperty: () => undefined,
      getUnresolvedProperty: (_k: string, d: unknown) => d,
      isBaseUrlExplicit: () => true,
      getBaseURL: () => 'https://wiki.example.com'
    };
    const authManagers: Record<string, unknown> = {
      ConfigurationManager: config,
      RoleManager: { roleRequiredAal: () => ({ reader: 1 }), operatorRequiredAal: () => ({ reader: 1 }) },
      EmailManager: { isEnabled: () => false, getProviderName: () => 'console' }
    };
    const realAuth = new AuthManager({ getManager: (n: string) => authManagers[n] ?? null });
    await realAuth.initialize();
    const managers: Record<string, unknown> = {
      ConfigurationManager: config,
      AuthManager: auth ?? realAuth
    };
    const engine = { getManager: (n: string) => managers[n] ?? null, logger: { info() {}, warn() {}, debug() {}, error() {} } };
    const parser = new MarkupParser(engine);
    return { parser, key: (userContext: Subject) => parser.generateCacheKey('[{Anything}]', { pageName: 'Gated', userContext }) };
  };

  const factor = (minutesAgo: number) => ({ provider: 'password', amr: ['pwd'], aal: 1, at: new Date(Date.now() - minutesAgo * 60_000).toISOString() });
  const viewer = (extra: Subject = {}): Subject => ({
    username: 'molly', isAuthenticated: true, roles: ['reader'], aalCap: 2,
    signIn: { provider: 'password', factors: [factor(1)], amr: [], aal: 1, acr: 'aal1', mfa: false, at: '' },
    ...extra
  });

  test('a fresh and a stale sign-in under a real AuthManager with a step-up permission get different keys', async () => {
    const { key } = await build();
    const fresh = viewer();
    const stale = viewer({ signIn: { provider: 'password', factors: [factor(30)], amr: [], aal: 1, acr: 'aal1', mfa: false, at: '' } });
    expect(key(fresh)).toBe(key(viewer()));
    expect(key(fresh)).not.toBe(key(stale));
  });

  test.each([
    ['a string', 'admin'],
    ['an object', { admin: true }],
    ['a number', 7]
  ])('roles that are %s do not make the key throw', async (_what, roles) => {
    const { key } = await build();
    expect(() => key(viewer({ roles }))).not.toThrow();
  });

  test.each([
    ['a string', 'admin'],
    ['an object', { admin: true }]
  ])('stepUpRoles that are %s do not make the key throw', async (_what, stepUpRoles) => {
    const { key } = await build();
    expect(() => key(viewer({ stepUpRoles }))).not.toThrow();
  });

  test.each([
    ['a string', 'password'],
    ['an object', { at: 'now' }],
    ['null', null]
  ])('signIn.factors that are %s do not make the key throw', async (_what, factors) => {
    const { key } = await build();
    expect(() => key(viewer({ signIn: { provider: 'password', factors, amr: [], aal: 1, acr: 'aal1', mfa: false, at: '' } }))).not.toThrow();
  });

  test('malformed factors are not fresh: the key differs from a viewer with a fresh factor', async () => {
    const { key } = await build();
    const bad = viewer({ signIn: { provider: 'password', factors: 'password', amr: [], aal: 1, acr: 'aal1', mfa: false, at: '' } });
    expect(key(bad)).not.toBe(key(viewer()));
  });

  test('when reading the sign-in throws, the key is unique per call, so no entry is shared', async () => {
    const { key } = await build({ signInFresh: () => { throw new Error('boom'); } });
    const a = key(viewer());
    const b = key(viewer());
    expect(a).toMatch(/^parse:/);
    expect(a).not.toBe(b);
  });
});
