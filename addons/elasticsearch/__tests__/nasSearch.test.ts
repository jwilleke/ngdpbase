/**
 * #2953: NAS search is gated by one list, `nas-mounts`.
 *
 * Mocks only: the Elasticsearch client is a stub, nothing contacts a NAS.
 *
 * - an entry opens only when it is active and names the caller, by username or by role
 * - a mount is compared without its leading and trailing slashes
 * - a malformed or duplicate entry is ignored, and reported once
 * - a mount matches its own folder and everything under it, and not a sibling
 *   that merely starts with the same letters
 * - a hit outside the caller's mounts is dropped even if Elasticsearch returned it
 * - `content` is not returned
 */
import { readFileSync } from 'fs';
import type { Client } from '@elastic/elasticsearch';
import { Sist2AssetProvider } from '../src/Sist2AssetProvider';
import { mountFilter, mountOfPath, mountsFor, normaliseMount, parseNasMounts } from '../src/nasSearch';
import { buildAddonHost } from '../../../dist/src/utils/addonHost.js';

const HOST = buildAddonHost('elasticsearch', {});

function makeClient(hits: Array<{ _id: string; _source: Record<string, unknown> }> = [], total = hits.length) {
  const search = vi.fn().mockResolvedValue({ hits: { total: { value: total }, hits } });
  return { client: { search, get: vi.fn(), indices: { exists: vi.fn() } } as unknown as Client, search };
}

function makeProvider(client: Client) {
  return new Sist2AssetProvider(HOST, client, 'sist2', 'http://sist2.example.test:4090', [], () => undefined);
}

const doc = (path: string, extra: Record<string, unknown> = {}) => ({
  name: 'report', path, mime: 'application/pdf', extension: 'pdf', size: 1024, mtime: 1700000000, ...extra
});

const entry = (name: string, mount: string, extra: Record<string, unknown> = {}) => ({
  name, mount, roles: [], users: [], active: true, ...extra
});

/** A parsed mount, for the provider tests that do not go through the parser. */
const mount = (name: string, m: string) => ({ name, mount: normaliseMount(m), roles: [], users: [], active: true });

describe('normaliseMount', () => {
  test.each([
    ['/jims', 'jims'],
    ['jims/', 'jims'],
    ['jims', 'jims'],
    ['/jims/', 'jims'],
    ['//jims//', 'jims'],
    ['/mnt/tank/jims', 'mnt/tank/jims'],
    ['  /jims  ', 'jims'],
    ['/', ''],
    ['', '']
  ])('%j becomes %j', (raw, normal) => {
    expect(normaliseMount(raw)).toBe(normal);
  });
});

describe('parseNasMounts', () => {
  test('keeps a valid entry with its mount normalised', () => {
    const { mounts, problems } = parseNasMounts([entry('jims', '/mnt/tank/jims/', { roles: ['admin'], users: ['jim'] })]);
    expect(mounts).toEqual([{ name: 'jims', mount: 'mnt/tank/jims', roles: ['admin'], users: ['jim'], active: true }]);
    expect(problems).toEqual([]);
  });

  test('keeps an inactive entry as inactive', () => {
    const { mounts } = parseNasMounts([entry('molly', 'molly/', { active: false })]);
    expect(mounts).toHaveLength(1);
    expect(mounts[0].active).toBe(false);
  });

  test.each([undefined, null, 'jims', 42, {}, true])('%j is no entries', (raw) => {
    expect(parseNasMounts(raw).mounts).toEqual([]);
  });

  test('an empty list is no entries and no problem', () => {
    expect(parseNasMounts([])).toEqual({ mounts: [], problems: [] });
  });

  test.each([
    ['not an object', 'jims'],
    ['null', null],
    ['an array', ['jims']],
    ['no name', { mount: '/jims', roles: [], users: ['ann'], active: true }],
    ['an empty name', entry('', '/jims', { users: ['ann'] })],
    ['a name that is not text', entry(7 as never, '/jims', { users: ['ann'] })],
    ['no mount', { name: 'jims', roles: [], users: ['ann'], active: true }],
    ['an empty mount', entry('jims', '', { users: ['ann'] })],
    ['a mount that is only slashes (it would match every file)', entry('jims', '///', { users: ['ann'] })],
    ['active as text', entry('jims', '/jims', { users: ['ann'], active: 'true' })],
    ['active missing', { name: 'jims', mount: '/jims', roles: [], users: ['ann'] }],
    ['roles that is not a list', entry('jims', '/jims', { roles: 'admin' })],
    ['users that is not a list', entry('jims', '/jims', { users: 'ann' })],
    ['a user that is not text', entry('jims', '/jims', { users: ['ann', 5] })]
  ])('an entry with %s is ignored and reported', (_what, bad) => {
    const { mounts, problems } = parseNasMounts([bad, entry('ok', '/ok', { users: ['ann'] })]);
    expect(mounts.map((m) => m.name)).toEqual(['ok']);
    expect(problems).toHaveLength(1);
  });

  test('a duplicate name drops every entry with that name, so neither opens', () => {
    const { mounts, problems } = parseNasMounts([
      entry('jims', '/jims', { users: ['ann'] }),
      entry('molly', '/molly', { users: ['ann'] }),
      entry('jims', '/other', { users: ['ann'] })
    ]);
    expect(mounts.map((m) => m.name)).toEqual(['molly']);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('jims');
  });

  test('a problem message says what to fix', () => {
    const { problems } = parseNasMounts([{ name: 'jims' }]);
    expect(problems[0]).toMatch(/nas-mounts/);
    expect(problems[0]).toMatch(/jims/);
  });
});

describe('mountsFor', () => {
  const all = parseNasMounts([
    entry('jims', '/jims', { roles: ['admin'], users: ['jim'] }),
    entry('molly', '/molly', { users: ['molly'], active: false }),
    entry('shared', '/shared', { roles: ['family'] }),
    entry('mjs', '/mjs', { users: ['jim'] })
  ]).mounts;
  const names = (u: string, r: string[]) => mountsFor(all, u, r).map((m) => m.name);

  test('by username', () => {
    expect(names('jim', [])).toEqual(['jims', 'mjs']);
  });

  test('by role', () => {
    expect(names('ann', ['family'])).toEqual(['shared']);
  });

  test('an inactive entry opens for nobody, the user it names included', () => {
    expect(names('molly', [])).toEqual([]);
  });

  test('a caller named in no entry gets nothing', () => {
    expect(names('ann', ['editor'])).toEqual([]);
  });

  test('a user named like a role does not match through roles', () => {
    expect(names('family', [])).toEqual([]);
    expect(names('admin', [])).toEqual([]);
  });

  test('a role named like a user does not match through users', () => {
    expect(names('ann', ['jim'])).toEqual([]);
  });

  test('comparison is exact: case and prefixes do not match', () => {
    expect(names('Jim', [])).toEqual([]);
    expect(names('jimmy', [])).toEqual([]);
    expect(names('ji', [])).toEqual([]);
    expect(names('ann', ['Family', 'famil', 'family2'])).toEqual([]);
  });

  test('admin gets in only where it is listed', () => {
    expect(names('ann', ['admin'])).toEqual(['jims']);
  });

  test('no entries: nothing', () => {
    expect(mountsFor([], 'jim', ['admin'])).toEqual([]);
  });
});

describe('mountFilter', () => {
  test('no mounts matches nothing', () => {
    expect(mountFilter([])).toEqual({ match_none: {} });
  });

  test('a mount matches its own folder and everything under it, and nothing that merely starts like it', () => {
    expect(mountFilter([mount('shared', '/shared/')])).toEqual({
      bool: {
        should: [{ term: { path: 'shared' } }, { prefix: { path: 'shared/' } }],
        minimum_should_match: 1
      }
    });
  });

  test('several mounts are alternatives, and a deep mount keeps its segments', () => {
    const f = mountFilter([mount('shared', 'shared'), mount('jims', '/mnt/tank/jims')]) as { bool: { should: unknown[] } };
    expect(f.bool.should).toEqual([
      { term: { path: 'shared' } }, { prefix: { path: 'shared/' } },
      { term: { path: 'mnt/tank/jims' } }, { prefix: { path: 'mnt/tank/jims/' } }
    ]);
  });
});

describe('mountOfPath', () => {
  const mounts = [mount('shared', 'shared'), mount('jims', 'mnt/tank/jims'), mount('deep', 'mnt/tank/jims/deep')];

  test.each([
    ['shared', 'shared'],
    ['shared/docs', 'shared'],
    ['/shared/docs', 'shared'],
    ['mnt/tank/jims', 'jims'],
    ['mnt/tank/jims/data/x', 'jims'],
    ['mnt/tank/jims/deep/x', 'deep']
  ])('%j belongs to %j', (p, name) => {
    expect(mountOfPath(p, mounts)?.name).toBe(name);
  });

  test.each(['sharedx', 'sharedx/docs', 'mnt/tank/jimsx', 'mnt/tank', '', 'other'])('%j belongs to no mount', (p) => {
    expect(mountOfPath(p, mounts)).toBeUndefined();
  });
});

describe('Sist2AssetProvider.searchNas', () => {
  test('no mounts: empty page, Elasticsearch is not asked', async () => {
    const { client, search } = makeClient([{ _id: 'a', _source: doc('shared') }]);
    const page = await makeProvider(client).searchNas({ q: 'report' }, []);
    expect(page).toEqual({ results: [], total: 0, hasMore: false });
    expect(search).not.toHaveBeenCalled();
  });

  test('asks for the given mounts only, one page, without content', async () => {
    const { client, search } = makeClient([]);
    await makeProvider(client).searchNas({ q: 'report', limit: 10, offset: 20 }, [mount('shared', '/shared')]);
    expect(search).toHaveBeenCalledTimes(1);
    const body = search.mock.calls[0][0].body;
    expect(body.size).toBe(10);
    expect(body.from).toBe(20);
    expect(body._source).toEqual({ excludes: ['content'] });
    expect(body.query.bool.filter).toContainEqual(mountFilter([mount('shared', 'shared')]));
    expect(body.query.bool.must.multi_match.query).toBe('report');
  });

  test('a blank query lists the given mounts', async () => {
    const { client, search } = makeClient([]);
    await makeProvider(client).searchNas({ q: '  ' }, [mount('jims', 'jims')]);
    expect(search.mock.calls[0][0].body.query.bool.must).toEqual({ match_all: {} });
  });

  test('hidden-paths does not apply: backups are found', async () => {
    const { client, search } = makeClient([]);
    const p = new Sist2AssetProvider(HOST, client, 'sist2', null, [], () => undefined, null, ['jims/data/']);
    await p.searchNas({ q: 'backup' }, [mount('jims', 'jims')]);
    expect(search.mock.calls[0][0].body.query.bool.must_not).toBeUndefined();
  });

  test('returns name, path, mount name, type, size, date and no sist2 address', async () => {
    const { client } = makeClient([{ _id: 'h1', _source: doc('mnt/tank/jims/backups', { name: 'ngdpbase-2026', extension: 'tgz', mime: 'application/gzip', tag: 'backup old' }) }]);
    const page = await makeProvider(client).searchNas({ q: 'ngdpbase' }, [mount('jims', '/mnt/tank/jims')]);
    expect(page.results).toEqual([{
      id: 'h1', filename: 'ngdpbase-2026.tgz', path: 'mnt/tank/jims/backups', share: 'jims', mime: 'application/gzip',
      size: 1024, dateModified: '2023-11-14T22:13:20.000Z', keywords: ['backup', 'old']
    }]);
    expect(JSON.stringify(page)).not.toContain('sist2.example.test');
  });

  test('a hit outside the given mounts is dropped even when Elasticsearch returns it', async () => {
    const { client } = makeClient([
      { _id: 'in', _source: doc('shared') },
      { _id: 'in2', _source: doc('shared/docs') },
      { _id: 'out', _source: doc('jims/data') },
      { _id: 'near', _source: doc('sharedx/docs') }
    ]);
    const page = await makeProvider(client).searchNas({}, [mount('shared', 'shared')]);
    expect(page.results.map((r) => r.id)).toEqual(['in', 'in2']);
  });

  test('hasMore follows the total', async () => {
    const { client } = makeClient([{ _id: 'a', _source: doc('shared') }], 5);
    const page = await makeProvider(client).searchNas({ limit: 1 }, [mount('shared', 'shared')]);
    expect(page.total).toBe(5);
    expect(page.hasMore).toBe(true);
  });

  test('an Elasticsearch failure is thrown, not shown as no matches, and health reports it', async () => {
    const search = vi.fn().mockRejectedValue(new Error('index_not_found'));
    const client = { search, indices: { exists: vi.fn().mockResolvedValue(true) } } as unknown as Client;
    const p = makeProvider(client);
    await expect(p.searchNas({ q: 'x' }, [mount('shared', 'shared')])).rejects.toThrow('index_not_found');
    expect((await p.healthCheckDetailed()).healthy).toBe(false);
  });
});

describe('the add-on ships no mounts', () => {
  const defaults = JSON.parse(readFileSync(new URL('../config/default-config.json', import.meta.url), 'utf8')) as Record<string, unknown>;

  test('the list is empty, so a site that lists none grants nobody NAS search', () => {
    expect(defaults['ngdpbase.addons.elasticsearch.nas-mounts']).toEqual([]);
  });

  test('the per-share key and its permissions are gone', () => {
    expect(defaults).not.toHaveProperty('ngdpbase.addons.elasticsearch.nas-search-shares');
    expect(Object.keys((defaults['ngdpbase.permissions.definitions'] as Record<string, unknown> | undefined) ?? {})).toEqual([]);
    expect(JSON.stringify(defaults['ngdpbase.access.policies'] ?? [])).not.toContain('nas-search');
  });
});
