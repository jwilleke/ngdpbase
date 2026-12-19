/**
 * #1502 slice 1: GET /addons/elasticsearch/api/nas-search.
 *
 * Route-level, with the request's permission answers coming from `who`
 * (standing in for policy) and a stub provider (no Elasticsearch, no NAS).
 *
 * - signed out, or signed in holding no share's permission: refused (401, 403), provider not asked
 * - holding some shares: the provider is asked for exactly those
 * - no shares configured: refused for everyone, an admin included
 */
import express from 'express';
import request from 'supertest';
import nasSearchRoutes from '../routes/nasSearch';
import { buildAddonHost } from '../../../dist/src/utils/addonHost.js';

const host = () => buildAddonHost('elasticsearch', {});

const who = vi.hoisted((): { signedIn: boolean; permissions: Set<string> } => ({ signedIn: false, permissions: new Set<string>() }));
vi.mock('../../../dist/src/context/ApiContext', async () => {
  const real = await vi.importActual<typeof import('../../../dist/src/context/ApiContext.js')>('../../../dist/src/context/ApiContext.js');
  return {
    ...real,
    ApiContext: {
      from: () => ({
        username: who.signedIn ? 'ann' : null,
        isAuthenticated: who.signedIn,
        hasPermission: async (p: string) => who.permissions.has(p),
        enforceDeny: async () => { throw new real.ApiError(who.signedIn ? 403 : 401, who.signedIn ? 'Forbidden' : 'Authentication required'); }
      })
    }
  };
});

const searchNas = vi.fn();
const provider = { searchNas };

function app(shares: string[], p: unknown = provider) {
  const a = express();
  const engine = { createRouter: () => express.Router() };
  a.use('/addons/elasticsearch/api/nas-search', nasSearchRoutes(engine as never, () => p as never, shares, host()));
  return a;
}
const URL = '/addons/elasticsearch/api/nas-search';

beforeEach(() => {
  who.signedIn = false;
  who.permissions = new Set();
  searchNas.mockReset();
  searchNas.mockResolvedValue({ results: [], total: 0, hasMore: false });
});

describe('who may search', () => {
  test('signed out: 401, the provider is not asked', async () => {
    const res = await request(app(['shared'])).get(URL);
    expect(res.status).toBe(401);
    expect(searchNas).not.toHaveBeenCalled();
  });

  test('signed in with no share permission: 403, the provider is not asked', async () => {
    who.signedIn = true;
    who.permissions = new Set(['asset-read', 'search-all', 'nas-search']);
    const res = await request(app(['shared'])).get(URL);
    expect(res.status).toBe(403);
    expect(searchNas).not.toHaveBeenCalled();
  });

  test('no shares configured: 403 even for someone holding every permission', async () => {
    who.signedIn = true;
    who.permissions = new Set(['nas-search-shared', 'admin-system']);
    const res = await request(app([])).get(URL);
    expect(res.status).toBe(403);
    expect(searchNas).not.toHaveBeenCalled();
  });

  test('a permission for a share that is not configured opens nothing', async () => {
    who.signedIn = true;
    who.permissions = new Set(['nas-search-jims']);
    const res = await request(app(['shared'])).get(URL);
    expect(res.status).toBe(403);
  });

  test('holding some shares: the provider is asked for exactly those', async () => {
    who.signedIn = true;
    who.permissions = new Set(['nas-search-jims', 'nas-search-mjs']);
    const res = await request(app(['shared', 'jims', 'family', 'mjs'])).get(URL).query({ q: 'report' });
    expect(res.status).toBe(200);
    expect(searchNas).toHaveBeenCalledWith({ q: 'report', limit: 25, offset: 0 }, ['jims', 'mjs']);
    expect(res.body.shares).toEqual(['jims', 'mjs']);
  });
});

describe('the query', () => {
  beforeEach(() => { who.signedIn = true; who.permissions = new Set(['nas-search-shared']); });

  test('limit is held to 1..100 and offset to 0..10000 less the page', async () => {
    await request(app(['shared'])).get(URL).query({ limit: '5000', offset: '-3' });
    expect(searchNas).toHaveBeenLastCalledWith({ q: '', limit: 100, offset: 0 }, ['shared']);
    await request(app(['shared'])).get(URL).query({ limit: '0', offset: '99999' });
    expect(searchNas).toHaveBeenLastCalledWith({ q: '', limit: 25, offset: 9900 }, ['shared']);
    await request(app(['shared'])).get(URL).query({ limit: 'abc', offset: 'x' });
    expect(searchNas).toHaveBeenLastCalledWith({ q: '', limit: 25, offset: 0 }, ['shared']);
  });

  test('the query text is trimmed and cut to 200 characters; a list is not accepted', async () => {
    await request(app(['shared'])).get(URL).query({ q: `  ${'a'.repeat(300)}  ` });
    expect(searchNas.mock.calls[0][0].q).toBe('a'.repeat(200));
    await request(app(['shared'])).get(`${URL}?q=a&q=b`);
    expect(searchNas.mock.calls[1][0].q).toBe('');
  });
});

describe('the answer', () => {
  beforeEach(() => { who.signedIn = true; who.permissions = new Set(['nas-search-shared']); });

  test('the page is passed through with the shares searched', async () => {
    searchNas.mockResolvedValue({ results: [{ id: 'a', filename: 'x.pdf', path: 'shared', share: 'shared', keywords: [] }], total: 1, hasMore: false });
    const res = await request(app(['shared'])).get(URL);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ results: [{ id: 'a', filename: 'x.pdf', path: 'shared', share: 'shared', keywords: [] }], total: 1, hasMore: false, shares: ['shared'] });
  });

  test('an index failure is 502 with a next step, not an empty page', async () => {
    searchNas.mockRejectedValue(new Error('index_not_found'));
    const res = await request(app(['shared'])).get(URL);
    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/Elasticsearch/);
    expect(JSON.stringify(res.body)).not.toContain('index_not_found');
  });

  test('no provider: 503', async () => {
    const res = await request(app(['shared'], null)).get(URL);
    expect(res.status).toBe(503);
  });
});
