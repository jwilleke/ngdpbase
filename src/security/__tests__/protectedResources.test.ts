/**
 * #2841: the protected-resource list. An add-on declares an endpoint that needs an
 * OAuth access token bound to its own audience; core serves the challenge and the
 * metadata, and checks the audience, for exactly the paths declared here.
 */
import {
  bearerChallenge, declareAddonProtectedResource, metadataUrlFor, protectedResourceAt, protectedResources,
  resetProtectedResources, resourceUriFor, sealProtectedResources
} from '../protectedResources';

afterEach(() => resetProtectedResources());

describe('declareAddonProtectedResource (#2841)', () => {
  test('accepts a literal path under the add-on\'s own /api/<slug>/ or /addons/<slug>/', () => {
    declareAddonProtectedResource('phr', { path: '/api/phr/mcp', scopes: ['page-read'] });
    declareAddonProtectedResource('phr', { path: '/addons/phr/feed', scopes: ['page-read', 'page-edit'] });
    expect(protectedResources()).toEqual([
      { slug: 'phr', path: '/api/phr/mcp', scopes: ['page-read'] },
      { slug: 'phr', path: '/addons/phr/feed', scopes: ['page-read', 'page-edit'] }
    ]);
  });

  test.each([
    ['a path outside the add-on\'s own prefix', 'phr', '/api/other/mcp'],
    ['a path that shadows a core route', 'phr', '/api/pages'],
    ['the add-on\'s prefix with no endpoint under it', 'phr', '/api/phr/'],
    ['a :name parameter', 'phr', '/api/phr/:id'],
    ['a dot segment', 'phr', '/api/phr/../admin'],
    ['a slug that is one of core\'s own prefixes', 'admin', '/api/admin/mcp'],
    ['an encoded separator', 'phr', '/api/phr/a%2Fb']
  ])('refuses %s', (_why, slug, path) => {
    expect(() => declareAddonProtectedResource(slug, { path, scopes: ['page-read'] })).toThrow(/cannot protect/);
    expect(protectedResources()).toEqual([]);
  });

  test.each([
    ['no scope', []],
    ['an admin permission, which is never delegated', ['admin-users']],
    ['token-mint, which is never delegated', ['token-mint']],
    ['a blank scope', ['page-read', ' ']],
    ['a scope with a space in it', ['page read']]
  ])('refuses %s', (_why, scopes) => {
    expect(() => declareAddonProtectedResource('phr', { path: '/api/phr/mcp', scopes })).toThrow(/cannot protect/);
  });

  test('refuses the same path twice, and any declaration after the list is sealed', () => {
    declareAddonProtectedResource('phr', { path: '/api/phr/mcp', scopes: ['page-read'] });
    expect(() => declareAddonProtectedResource('phr', { path: '/API/phr/mcp/', scopes: ['page-read'] })).toThrow(/already/);
    sealProtectedResources();
    expect(() => declareAddonProtectedResource('phr', { path: '/api/phr/other', scopes: ['page-read'] })).toThrow(/sealed/);
  });

  test('resetProtectedResources reopens the list', () => {
    sealProtectedResources();
    resetProtectedResources();
    expect(() => declareAddonProtectedResource('phr', { path: '/api/phr/mcp', scopes: ['page-read'] })).not.toThrow();
  });
});

describe('protectedResourceAt (#2841)', () => {
  beforeEach(() => declareAddonProtectedResource('phr', { path: '/api/phr/mcp', scopes: ['page-read'] }));

  test.each([
    '/api/phr/mcp',
    '/api/phr/mcp/',
    '/API/PHR/MCP',
    '/api//phr/mcp',
    '/api/phr/mcp/anything/below'
  ])('%s is the protected resource: Express would route all of these to the add-on', (path) => {
    expect(protectedResourceAt(path)?.path).toBe('/api/phr/mcp');
  });

  test.each(['/api/phr/mcpx', '/api/phr', '/api/pages', '/api/phr/mcp2/a', '/view/Main', '/api/phr/%2e%2e/mcp'])('%s is not', (path) => {
    expect(protectedResourceAt(path)).toBeNull();
  });
});

describe('URLs and the challenge (#2841)', () => {
  test('the resource is the base-url plus the path, and its metadata is the RFC 9728 path form', () => {
    expect(resourceUriFor('https://wiki.example.com/', '/api/phr/mcp')).toBe('https://wiki.example.com/api/phr/mcp');
    expect(metadataUrlFor('https://wiki.example.com/', '/api/phr/mcp')).toBe('https://wiki.example.com/.well-known/oauth-protected-resource/api/phr/mcp');
  });

  test('a challenge with no credentials names only the metadata; a refused token names why', () => {
    const url = 'https://wiki.example.com/.well-known/oauth-protected-resource/api/phr/mcp';
    expect(bearerChallenge(url)).toBe(`Bearer resource_metadata="${url}"`);
    expect(bearerChallenge(url, { code: 'invalid_token' })).toBe(`Bearer error="invalid_token", resource_metadata="${url}"`);
    expect(bearerChallenge(url, { code: 'insufficient_scope', scope: ['page-read', 'page-edit'] }))
      .toBe(`Bearer error="insufficient_scope", scope="page-read page-edit", resource_metadata="${url}"`);
  });
});
