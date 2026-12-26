/**
 * #2953: GET /addons/elasticsearch/api/nas-search, gated by the `nas-mounts` list.
 *
 * Route-level, with the caller (username and roles) coming from `who` and a
 * stub provider (no Elasticsearch, no NAS). Entries go through the real parser.
 *
 * - signed out: 401. Signed in and named in no active entry: 403. The provider is not asked.
 * - an entry opens by username or by role, separately, and only while active
 * - `admin` opens an entry only where it is listed
 * - a caller in two entries searches exactly those two mounts
 * - the old `nas-search-<share>` permission opens nothing
 * - a delegated credential (agent token, share grant, proxy grant) carries the
 *   owner's username and roles but is refused: 403, the provider is not asked
 */
import express from 'express';
import request from 'supertest';
import nasSearchRoutes from '../routes/nasSearch';
import { parseNasMounts } from '../src/nasSearch';
import { buildAddonHost } from '../../../dist/src/utils/addonHost.js';
import { sessionStub } from '../../../dist/src/test-support/sessionStub.js';

const host = () => buildAddonHost('elasticsearch', {});

const who = vi.hoisted((): { signedIn: boolean; username: string; roles: string[]; permissions: Set<string>; asked: string[]; via: Record<string, unknown> } => ({
  signedIn: false, username: 'anonymous', roles: [], permissions: new Set<string>(), asked: [], via: {}
}));
vi.mock('../../../dist/src/context/ApiContext', async () => {
  const real = await vi.importActual<typeof import('../../../dist/src/context/ApiContext.js')>('../../../dist/src/context/ApiContext.js');
  return {
    ...real,
    ApiContext: {
      from: () => ({
        username: who.signedIn ? who.username : null,
        roles: who.signedIn ? who.roles : ['Anonymous'],
        isAuthenticated: who.signedIn,
        ...who.via,
        hasPermission: async (p: string) => { who.asked.push(p); return who.permissions.has(p); },
        enforceDeny: async () => { throw new real.ApiError(who.signedIn ? 403 : 401, who.signedIn ? 'Forbidden' : 'Authentication required'); }
      })
    }
  };
});

const searchNas = vi.fn();
const provider = { searchNas };

type Raw = Record<string, unknown> | string | null;
function app(entries: Raw[], p: unknown = provider) {
  const a = express();
  a.use(sessionStub());
  const engine = { createRouter: () => express.Router() };
  a.use('/addons/elasticsearch/api/nas-search', nasSearchRoutes(engine as never, () => p as never, parseNasMounts(entries).mounts, host()));
  return a;
}
const URL = '/addons/elasticsearch/api/nas-search';
const entry = (name: string, mount: string, extra: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ name, mount, roles: [], users: [], active: true, ...extra });
const signIn = (username: string, roles: string[] = []) => { who.signedIn = true; who.username = username; who.roles = roles; };

beforeEach(() => {
  who.signedIn = false;
  who.username = 'anonymous';
  who.roles = [];
  who.permissions = new Set();
  who.asked = [];
  who.via = {};
  searchNas.mockReset();
  searchNas.mockResolvedValue({ results: [], total: 0, hasMore: false });
});

describe('who may search', () => {
  test('signed out: 401, the provider is not asked, even when an entry lists the anonymous role', async () => {
    const res = await request(app([entry('shared', '/shared', { roles: ['Anonymous'], users: ['anonymous'] })])).get(URL);
    expect(res.status).toBe(401);
    expect(searchNas).not.toHaveBeenCalled();
  });

  test('no entries: 403 even for an admin holding every permission', async () => {
    signIn('root', ['admin']);
    who.permissions = new Set(['admin-system', 'nas-search-shared']);
    const res = await request(app([])).get(URL);
    expect(res.status).toBe(403);
    expect(searchNas).not.toHaveBeenCalled();
  });

  test('named by username: the provider is asked for that mount', async () => {
    signIn('ann');
    const res = await request(app([entry('jims', '/mnt/tank/jims', { users: ['ann'] })])).get(URL).query({ q: 'report' });
    expect(res.status).toBe(200);
    expect(searchNas).toHaveBeenCalledTimes(1);
    expect(searchNas.mock.calls[0][0]).toEqual({ q: 'report', limit: 25, offset: 0 });
    expect(searchNas.mock.calls[0][1]).toEqual([expect.objectContaining({ name: 'jims', mount: 'mnt/tank/jims' })]);
    expect(res.body.shares).toEqual(['jims']);
  });

  test('named by role: the provider is asked for that mount', async () => {
    signIn('ann', ['family']);
    const res = await request(app([entry('shared', '/shared', { roles: ['family'] })])).get(URL);
    expect(res.status).toBe(200);
    expect(res.body.shares).toEqual(['shared']);
  });

  test('a user named like a role does not match through roles', async () => {
    signIn('family');
    const res = await request(app([entry('shared', '/shared', { roles: ['family'] })])).get(URL);
    expect(res.status).toBe(403);
    expect(searchNas).not.toHaveBeenCalled();
  });

  test('a role named like a user does not match through users', async () => {
    signIn('ann', ['jim']);
    const res = await request(app([entry('jims', '/jims', { users: ['jim'] })])).get(URL);
    expect(res.status).toBe(403);
    expect(searchNas).not.toHaveBeenCalled();
  });

  test.each(['Jim', 'jimmy', 'ji', ' jim'])('the name %j does not match jim', async (name) => {
    signIn(name);
    const res = await request(app([entry('jims', '/jims', { users: ['jim'] })])).get(URL);
    expect(res.status).toBe(403);
  });

  test('active: false is 403 for the user the entry names', async () => {
    signIn('molly', ['admin']);
    const res = await request(app([entry('molly', '/molly', { users: ['molly'], roles: ['admin'], active: false })])).get(URL);
    expect(res.status).toBe(403);
    expect(searchNas).not.toHaveBeenCalled();
  });

  test('admin not listed is 403', async () => {
    signIn('root', ['admin']);
    const res = await request(app([entry('jims', '/jims', { users: ['jim'] })])).get(URL);
    expect(res.status).toBe(403);
    expect(searchNas).not.toHaveBeenCalled();
  });

  test('admin listed gets in', async () => {
    signIn('root', ['admin']);
    const res = await request(app([entry('jims', '/jims', { roles: ['admin'] })])).get(URL);
    expect(res.status).toBe(200);
    expect(res.body.shares).toEqual(['jims']);
  });

  test('a caller in two entries searches exactly those two mounts, not the third', async () => {
    signIn('jim', ['family']);
    const res = await request(app([
      entry('jims', '/mnt/tank/jims/', { users: ['jim'] }),
      entry('molly', 'molly', { users: ['molly'] }),
      entry('shared', 'shared/', { roles: ['family'] })
    ])).get(URL);
    expect(res.status).toBe(200);
    expect(searchNas.mock.calls[0][1].map((m: { mount: string }) => m.mount)).toEqual(['mnt/tank/jims', 'shared']);
    expect(res.body.shares).toEqual(['jims', 'shared']);
  });

  test('leading and trailing slashes in a mount do not change who gets in', async () => {
    signIn('ann');
    for (const mount of ['/jims', 'jims/', 'jims', '/jims/']) {
      searchNas.mockClear();
      const res = await request(app([entry('jims', mount, { users: ['ann'] })])).get(URL);
      expect(res.status).toBe(200);
      expect(searchNas.mock.calls[0][1][0].mount).toBe('jims');
    }
  });

  test('malformed and duplicate entries open nothing', async () => {
    signIn('ann', ['admin']);
    const res = await request(app([
      'jims',
      null,
      { mount: '/a', users: ['ann'], roles: ['admin'], active: true },
      { name: 'b', users: ['ann'], roles: ['admin'], active: true },
      entry('c', '/c', { users: ['ann'], active: 'true' }),
      entry('d', '/', { users: ['ann'] }),
      entry('dup', '/one', { users: ['ann'] }),
      entry('dup', '/two', { users: ['ann'] })
    ])).get(URL);
    expect(res.status).toBe(403);
    expect(searchNas).not.toHaveBeenCalled();
  });

  test('a valid entry still opens beside a malformed one, for the callers it names', async () => {
    signIn('ann');
    const res = await request(app(['junk', entry('jims', '/jims', { users: ['ann'] })])).get(URL);
    expect(res.status).toBe(200);
    expect(res.body.shares).toEqual(['jims']);
  });

  test('the old nas-search-<share> permission alone opens nothing, and is not asked', async () => {
    signIn('ann');
    who.permissions = new Set(['nas-search-jims', 'nas-search', 'search-all', 'admin-system']);
    const res = await request(app([entry('jims', '/jims', { users: ['bob'] })])).get(URL);
    expect(res.status).toBe(403);
    expect(searchNas).not.toHaveBeenCalled();
    expect(who.asked).toEqual([]);
  });
});

describe('delegated credentials', () => {
  // The caller carries the owner's username and roles, as ApiContext does for an
  // agent token (viaToken), share grant (viaShare) or proxy grant (viaProxy).
  test.each([
    ['viaToken', { viaToken: { scopes: ['page-read'] } }],
    ['viaShare', { viaShare: { pageId: 'p1' } }],
    ['viaProxy', { viaProxy: { actor: 'agent' } }]
  ])('%s: 403 for a user and role an entry names, the provider is not asked', async (_name, via) => {
    signIn('ann', ['family']);
    who.via = via;
    const res = await request(app([entry('jims', '/jims', { users: ['ann'], roles: ['family'] })])).get(URL);
    expect(res.status).toBe(403);
    expect(searchNas).not.toHaveBeenCalled();
  });

  test('the same caller without a delegated credential still gets in', async () => {
    signIn('ann', ['family']);
    const res = await request(app([entry('jims', '/jims', { users: ['ann'], roles: ['family'] })])).get(URL);
    expect(res.status).toBe(200);
    expect(searchNas).toHaveBeenCalledTimes(1);
  });
});

describe('the query', () => {
  beforeEach(() => { signIn('ann'); });
  const open = () => app([entry('shared', '/shared', { users: ['ann'] })]);
  const mounts = [expect.objectContaining({ name: 'shared', mount: 'shared' })];

  test('limit is held to 1..100 and offset to 0..10000 less the page', async () => {
    await request(open()).get(URL).query({ limit: '5000', offset: '-3' });
    expect(searchNas).toHaveBeenLastCalledWith({ q: '', limit: 100, offset: 0 }, mounts);
    await request(open()).get(URL).query({ limit: '0', offset: '99999' });
    expect(searchNas).toHaveBeenLastCalledWith({ q: '', limit: 25, offset: 9975 }, mounts);
    await request(open()).get(URL).query({ limit: 'abc', offset: 'x' });
    expect(searchNas).toHaveBeenLastCalledWith({ q: '', limit: 25, offset: 0 }, mounts);
  });

  test('the query text is trimmed and cut to 200 characters; a list is not accepted', async () => {
    await request(open()).get(URL).query({ q: `  ${'a'.repeat(300)}  ` });
    expect(searchNas.mock.calls[0][0].q).toBe('a'.repeat(200));
    await request(open()).get(`${URL}?q=a&q=b`);
    expect(searchNas.mock.calls[1][0].q).toBe('');
  });
});

describe('the answer', () => {
  beforeEach(() => { signIn('ann'); });
  const open = (p: unknown = provider) => app([entry('shared', '/shared', { users: ['ann'] })], p);

  test('the page is passed through with the entry names searched', async () => {
    searchNas.mockResolvedValue({ results: [{ id: 'a', filename: 'x.pdf', path: 'shared', share: 'shared', keywords: [] }], total: 1, hasMore: false });
    const res = await request(open()).get(URL);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ results: [{ id: 'a', filename: 'x.pdf', path: 'shared', share: 'shared', keywords: [] }], total: 1, hasMore: false, shares: ['shared'] });
  });

  test('an index failure is 502 with a next step, not an empty page', async () => {
    searchNas.mockRejectedValue(new Error('index_not_found'));
    const res = await request(open()).get(URL);
    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/Elasticsearch/);
    expect(JSON.stringify(res.body)).not.toContain('index_not_found');
  });

  test('no provider: 503', async () => {
    const res = await request(open(null)).get(URL);
    expect(res.status).toBe(503);
  });
});
