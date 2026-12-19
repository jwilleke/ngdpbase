/**
 * #1502 slice 1: NAS search is gated by one permission per share.
 *
 * Mocks only: the Elasticsearch client is a stub, nothing contacts a NAS.
 *
 * - no shares configured, or none held: nobody searches, and Elasticsearch is not asked
 * - a share matches its top level (`path: "shared"`) and its folders (`shared/...`),
 *   and not a sibling that merely starts with the same letters (`sharedx`)
 * - a hit outside the held shares is dropped even if Elasticsearch returned it
 * - `content` is not returned
 */
import { readFileSync } from 'fs';
import type { Client } from '@elastic/elasticsearch';
import { Sist2AssetProvider } from '../src/Sist2AssetProvider';
import { heldShares, nasPermission, parseShares, shareFilter, shareOfPath } from '../src/nasSearch';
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

describe('nasPermission', () => {
  test('is nas-search-<share>', () => {
    expect(nasPermission('jims')).toBe('nas-search-jims');
  });
});

describe('parseShares', () => {
  test('keeps valid names once, in order', () => {
    expect(parseShares(['shared', 'jims', 'shared', 'my.share_1-b'])).toEqual(['shared', 'jims', 'my.share_1-b']);
  });

  test.each([undefined, null, 'shared', 42, {}, []])('%j is no shares', (raw) => {
    expect(parseShares(raw)).toEqual([]);
  });

  test('drops names that are not text or hold a character a permission name should not', () => {
    expect(parseShares(['ok', '', ' ', 'a/b', 'a b', '../x', 'x*', 7, null, '*'])).toEqual(['ok']);
  });
});

describe('shareOfPath', () => {
  test.each([
    ['shared', 'shared'],
    ['shared/docs', 'shared'],
    ['jims/data/backups/2026', 'jims'],
    ['', '']
  ])('%j belongs to %j', (p, share) => {
    expect(shareOfPath(p)).toBe(share);
  });
});

describe('shareFilter', () => {
  test('no shares matches nothing', () => {
    expect(shareFilter([])).toEqual({ match_none: {} });
  });

  test('a share matches its own folder and everything under it, and nothing that merely starts like it', () => {
    expect(shareFilter(['shared'])).toEqual({
      bool: {
        should: [{ term: { path: 'shared' } }, { prefix: { path: 'shared/' } }],
        minimum_should_match: 1
      }
    });
  });

  test('several shares are alternatives', () => {
    const f = shareFilter(['shared', 'jims']) as { bool: { should: unknown[] } };
    expect(f.bool.should).toEqual([
      { term: { path: 'shared' } }, { prefix: { path: 'shared/' } },
      { term: { path: 'jims' } }, { prefix: { path: 'jims/' } }
    ]);
  });
});

describe('heldShares', () => {
  const ctx = (held: string[]) => ({ hasPermission: async (a: string) => held.includes(a) });

  test('only the shares whose permission is held', async () => {
    expect(await heldShares(ctx(['nas-search-jims']), ['shared', 'jims', 'family'])).toEqual(['jims']);
  });

  test('a permission for another feature opens nothing', async () => {
    expect(await heldShares(ctx(['search-all', 'asset-read', 'nas-search']), ['shared'])).toEqual([]);
  });

  test('no shares configured: nothing, whatever is held', async () => {
    expect(await heldShares(ctx(['nas-search-shared']), [])).toEqual([]);
  });

  test('a failed permission check is thrown, never read as a refusal', async () => {
    const c = { hasPermission: async (a: string) => { if (a === 'nas-search-jims') throw new Error('boom'); return a === 'nas-search-mjs'; } };
    await expect(heldShares(c, ['jims', 'mjs'])).rejects.toThrow('boom');
  });
});

describe('Sist2AssetProvider.searchNas', () => {
  test('no shares: empty page, Elasticsearch is not asked', async () => {
    const { client, search } = makeClient([{ _id: 'a', _source: doc('shared') }]);
    const page = await makeProvider(client).searchNas({ q: 'report' }, []);
    expect(page).toEqual({ results: [], total: 0, hasMore: false });
    expect(search).not.toHaveBeenCalled();
  });

  test('asks for the held shares only, one page, without content', async () => {
    const { client, search } = makeClient([]);
    await makeProvider(client).searchNas({ q: 'report', limit: 10, offset: 20 }, ['shared']);
    expect(search).toHaveBeenCalledTimes(1);
    const body = search.mock.calls[0][0].body;
    expect(body.size).toBe(10);
    expect(body.from).toBe(20);
    expect(body._source).toEqual({ excludes: ['content'] });
    expect(body.query.bool.filter).toContainEqual(shareFilter(['shared']));
    expect(body.query.bool.must.multi_match.query).toBe('report');
  });

  test('a blank query lists the held shares', async () => {
    const { client, search } = makeClient([]);
    await makeProvider(client).searchNas({ q: '  ' }, ['jims']);
    expect(search.mock.calls[0][0].body.query.bool.must).toEqual({ match_all: {} });
  });

  test('hidden-paths does not apply: backups are found', async () => {
    const { client, search } = makeClient([]);
    const p = new Sist2AssetProvider(HOST, client, 'sist2', null, [], () => undefined, null, ['jims/data/']);
    await p.searchNas({ q: 'backup' }, ['jims']);
    expect(search.mock.calls[0][0].body.query.bool.must_not).toBeUndefined();
  });

  test('returns name, path, share, type, size, date and no sist2 address', async () => {
    const { client } = makeClient([{ _id: 'h1', _source: doc('jims/data/backups', { name: 'ngdpbase-2026', extension: 'tgz', mime: 'application/gzip', tag: 'backup old' }) }]);
    const page = await makeProvider(client).searchNas({ q: 'ngdpbase' }, ['jims']);
    expect(page.results).toEqual([{
      id: 'h1', filename: 'ngdpbase-2026.tgz', path: 'jims/data/backups', share: 'jims', mime: 'application/gzip',
      size: 1024, dateModified: '2023-11-14T22:13:20.000Z', keywords: ['backup', 'old']
    }]);
    expect(JSON.stringify(page)).not.toContain('sist2.example.test');
  });

  test('a hit outside the held shares is dropped even when Elasticsearch returns it', async () => {
    const { client } = makeClient([
      { _id: 'in', _source: doc('shared') },
      { _id: 'in2', _source: doc('shared/docs') },
      { _id: 'out', _source: doc('jims/data') },
      { _id: 'near', _source: doc('sharedx/docs') }
    ]);
    const page = await makeProvider(client).searchNas({}, ['shared']);
    expect(page.results.map((r) => r.id)).toEqual(['in', 'in2']);
  });

  test('hasMore follows the total', async () => {
    const { client } = makeClient([{ _id: 'a', _source: doc('shared') }], 5);
    const page = await makeProvider(client).searchNas({ limit: 1 }, ['shared']);
    expect(page.total).toBe(5);
    expect(page.hasMore).toBe(true);
  });

  test('an Elasticsearch failure is thrown, not shown as no matches, and health reports it', async () => {
    const search = vi.fn().mockRejectedValue(new Error('index_not_found'));
    const client = { search, indices: { exists: vi.fn().mockResolvedValue(true) } } as unknown as Client;
    const p = makeProvider(client);
    await expect(p.searchNas({ q: 'x' }, ['shared'])).rejects.toThrow('index_not_found');
    expect((await p.healthCheckDetailed()).healthy).toBe(false);
  });
});

describe('the add-on ships no shares', () => {
  const defaults = JSON.parse(readFileSync(new URL('../config/default-config.json', import.meta.url), 'utf8')) as Record<string, unknown>;

  test('the share list is empty, so a site that lists none grants nobody NAS search', () => {
    expect(defaults['ngdpbase.addons.elasticsearch.nas-search-shares']).toEqual([]);
  });

  test('no nas-search permission or delegating policy is shipped: each site declares its own', () => {
    expect(Object.keys((defaults['ngdpbase.permissions.definitions'] as Record<string, unknown> | undefined) ?? {})).toEqual([]);
    expect(JSON.stringify(defaults['ngdpbase.access.policies'] ?? [])).not.toContain('nas-search');
  });
});
