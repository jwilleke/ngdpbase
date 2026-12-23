/**
 * #2719: the parse cache key carries the delegation a viewer acts under.
 *
 * The PolicyDecisionPoint bounds every decision by `viaToken` (scopes), `viaProxy`
 * (grant scopes) and `viaShare` (actions), so a plugin that asks it about the viewer
 * renders differently for the account's own session and for a delegate of that account.
 * The key left those out: a token without `user-read` was served the email and roles
 * table the session rendered first. Real MarkupParser, PluginManager and RegionCache.
 */
import MarkupParser from '../MarkupParser';
import PluginManager from '../../managers/PluginManager';
import RegionCache from '../../cache/RegionCache';
import NodeCacheAdapter from '../../cache/NodeCacheAdapter';

type Subject = Record<string, unknown>;

const session = (extra: Subject = {}): Subject => ({
  username: 'molly',
  isAuthenticated: true,
  roles: ['reader'],
  signIn: { provider: 'local', aal: 2, factors: [] },
  aalCap: 2,
  ...extra
});

const token = (scopes: unknown, id = 'tok-1'): Subject => session({ viaToken: { id, name: 'agent', scopes, aal: 2 } });
const proxy = (scopes: unknown, extra: Subject = {}): Subject =>
  session({ viaProxy: { kind: 'proxy', actor: 'sam', grantId: 'grant-1', scopes, ...extra } });
const share = (actions: unknown, id = 'share-1'): Subject => session({ viaShare: { id, actions, resources: [] } });

/** What `pdp.permits(userContext, 'user-read')` answers: a delegate holds only what it carries. */
const mayReadUsers = (subject: Subject | undefined): boolean => {
  const via = (subject?.viaToken ?? subject?.viaProxy) as { scopes?: unknown } | undefined;
  if (via) return Array.isArray(via.scopes) && via.scopes.includes('user-read');
  const shared = subject?.viaShare as { actions?: unknown } | undefined;
  if (shared) return Array.isArray(shared.actions) && shared.actions.includes('user-read');
  return true;
};

describe('MarkupParser parse cache: the delegation a viewer acts under (#2719)', () => {
  let adapter: NodeCacheAdapter;
  let parser: MarkupParser;

  beforeEach(async () => {
    adapter = new NodeCacheAdapter({ stdTTL: 300, checkperiod: 0, maxKeys: 100 });
    const regions = new Map<string, RegionCache>();
    const region = (name: string) => {
      if (!regions.has(name)) regions.set(name, new RegionCache(adapter as never, name, async () => '0'));
      return regions.get(name);
    };
    const managers: Record<string, unknown> = {
      ConfigurationManager: { getProperty: (_k: string, d: unknown) => d, getAllProperties: () => ({}) },
      CacheManager: { isInitialized: () => true, region },
      AuthManager: { signInFresh: () => true },
      RenderingManager: { converter: { makeHtml: (t: string) => t } }
    };
    const engine = { getManager: (name: string) => managers[name] ?? null, logger: { info() {}, warn() {}, debug() {}, error() {} } };
    const plugins = new PluginManager(engine);
    managers.PluginManager = plugins;
    // A plugin that prints a table only when the viewer holds `user-read`, as UserLookup does.
    await plugins.registerPlugin('UserTable', {
      execute: (context: { userContext?: Subject }) => (mayReadUsers(context.userContext) ? '<span>EMAIL-TABLE</span>' : '<span>denied</span>')
    });
    parser = new MarkupParser(engine);
    managers.MarkupParser = parser;
    await parser.initialize?.();
  });

  afterEach(async () => { await adapter.close(); });

  const render = (userContext: Subject) => parser.parse('[{UserTable}]', { pageName: 'Users', userContext });
  const key = (userContext: Subject) => parser.generateCacheKey('[{UserTable}]', { pageName: 'Users', userContext });

  test('a token without user-read is not served the session\'s render', async () => {
    expect(await render(session())).toContain('EMAIL-TABLE');
    const second = await render(token(['page-read']));
    expect(second).not.toContain('EMAIL-TABLE');
    expect(second).toContain('denied');
  });

  test('a proxy actor without user-read is not served the session\'s render', async () => {
    expect(await render(session())).toContain('EMAIL-TABLE');
    expect(await render(proxy(['page-read']))).not.toContain('EMAIL-TABLE');
  });

  test('a share that does not delegate user-read is not served the session\'s render', async () => {
    expect(await render(session())).toContain('EMAIL-TABLE');
    expect(await render(share(['page-read']))).not.toContain('EMAIL-TABLE');
  });

  test('a session, a token, a proxy actor and a share of one account get four keys', () => {
    const keys = [session(), token(['page-read']), proxy(['page-read']), share(['page-read'])].map(key);
    expect(new Set(keys).size).toBe(4);
  });

  test('two tokens with different scopes or different ids get two keys', () => {
    expect(key(token(['page-read']))).not.toBe(key(token(['page-read', 'user-read'])));
    expect(key(token(['page-read'], 'tok-1'))).not.toBe(key(token(['page-read'], 'tok-2')));
  });

  test('two proxy grants, or two actors, with different scopes get two keys', () => {
    expect(key(proxy(['page-read']))).not.toBe(key(proxy(['page-read', 'user-read'])));
    expect(key(proxy(['page-read']))).not.toBe(key(proxy(['page-read'], { actor: 'pat' })));
    expect(key(proxy(['page-read']))).not.toBe(key(proxy(['page-read'], { grantId: 'grant-2' })));
  });

  test('two shares with different ids or actions get two keys', () => {
    expect(key(share(['page-read']))).not.toBe(key(share(['page-read'], 'share-2')));
    expect(key(share(['page-read']))).not.toBe(key(share(['page-read', 'user-read'])));
  });

  test('a proxy claim of another kind does not share the proxy\'s key', () => {
    expect(key(proxy(['page-read']))).not.toBe(key(proxy(['page-read'], { kind: 'impersonation' })));
  });

  test('a proxy mixed with a token or a share does not collide with the plain proxy', () => {
    const plain = key(proxy(['page-read']));
    const withToken = key(session({ ...proxy(['page-read']), viaToken: { id: 'tok-1', name: 'agent', scopes: ['page-read'] } }));
    const withShare = key(session({ ...proxy(['page-read']), viaShare: { id: 'share-1', actions: ['page-read'], resources: [] } }));
    expect(withToken).not.toBe(plain);
    expect(withShare).not.toBe(plain);
    expect(withToken).not.toBe(withShare);
  });

  test('the same delegation reuses its own entry whatever the order of its scopes: it is still a cache', () => {
    expect(key(token(['page-read', 'user-read']))).toBe(key(token(['user-read', 'page-read'])));
    expect(key(proxy(['b', 'a']))).toBe(key(proxy(['a', 'b'])));
    expect(key(share(['b', 'a']))).toBe(key(share(['a', 'b'])));
    expect(key(session())).toBe(key(session()));
  });

  test('scopes or actions that are not arrays do not throw and do not match an empty list', () => {
    for (const bad of [undefined, null, 'page-read', 7, { 0: 'page-read' }]) {
      expect(() => key(token(bad))).not.toThrow();
      expect(() => key(proxy(bad))).not.toThrow();
      expect(() => key(share(bad))).not.toThrow();
    }
    expect(key(token('page-read'))).not.toBe(key(session()));
    expect(key(token(undefined))).not.toBe(key(session()));
  });
});
