/**
 * #2841: the real bearer middleware in front of an add-on endpoint that declared itself a
 * protected resource. The provider is the real OidcBearerAuthProvider over a stand-in for
 * OidcManager that judges tokens by audience, as the real one does (the real one is held
 * against real tokens in OidcRoutes.test.ts). Every refusal must answer before the route runs.
 */
import express, { type Request, type Response } from 'express';
import request from 'supertest';
import { bearerAuth } from '../bearerAuth';
import { OidcBearerAuthProvider } from '../../providers/OidcBearerAuthProvider';
import { actorOf } from '../../context/ActorContext';
import { declareAddonProtectedResource, resetProtectedResources } from '../../security/protectedResources';

const BASE = 'https://wiki.example.com';
const API = `${BASE}/api`;
const MCP = `${BASE}/api/phr/mcp`;
const METADATA = `${BASE}/.well-known/oauth-protected-resource/api/phr/mcp`;

interface Held { username: string; clientId: string; audience: string; scopes: string[]; expired?: boolean }
const tokens: Record<string, Held> = {
  'api-token': { username: 'jim', clientId: 'app', audience: API, scopes: ['page-read'] },
  'mcp-token': { username: 'jim', clientId: 'https://agent.example.com/client.json', audience: MCP, scopes: ['page-read'] },
  'mcp-token-no-scope': { username: 'jim', clientId: 'agent', audience: MCP, scopes: ['page-edit'] },
  'mcp-token-expired': { username: 'jim', clientId: 'agent', audience: MCP, scopes: ['page-read'], expired: true },
  'mcp-token-gone': { username: 'gone', clientId: 'agent', audience: MCP, scopes: ['page-read'] }
};

/** Judges as OidcManager.verifyAccessToken does: unknown, expired or wrong audience is null. */
const oidc = {
  verifyAccessToken: (token: string, audience: string = API) => {
    const held = tokens[token];
    if (!held || held.expired || held.audience !== audience) return Promise.resolve(null);
    return Promise.resolve({ username: held.username, clientId: held.clientId, audience: held.audience, grantId: 'g1', scopes: held.scopes, aal: 2 as const });
  },
  clientName: (id: string) => Promise.resolve(id)
};

const subjects: Record<string, { username: string; roles: string[]; isAuthenticated: true }> = {
  jim: { username: 'jim', roles: ['reader'], isAuthenticated: true }
};

function build(opts: { authenticate?: 'throws'; session?: boolean } = {}) {
  const reached: string[] = [];
  const engine = {
    getManager: (name: string) => {
      if (name === 'OidcManager') return oidc;
      if (name === 'ConfigurationManager') return { getBaseURL: () => BASE };
      if (name !== 'AuthManager') return null;
      const providers = [
        { id: 'agent-token', acceptsBearer: true },
        { id: 'oidc-bearer', acceptsBearer: true }
      ];
      const oidcProvider = new OidcBearerAuthProvider({ getManager: (n: string) => (n === 'OidcManager' ? oidc : null) });
      return {
        getProviders: () => providers,
        // An agent token provider that accepts any ngdp_at_ token: it must never be asked on a protected path.
        authenticate: async (id: string, creds: { token?: string; audience?: string }) => {
          if (opts.authenticate === 'throws') throw new Error('store unreadable');
          if (id === 'agent-token') return creds.token?.startsWith('ngdp_at_') ? { success: true, username: 'jim', viaToken: { id: 't', name: 'agent', scopes: ['page-read'] } } : { success: false };
          const result = await oidcProvider.verify(creds);
          return result ? { success: true, ...result } : { success: false };
        },
        aalCapFor: () => Promise.resolve(3),
        rolesAtSignIn: (roles: string[]) => ({ kept: roles, steppedDown: [] })
      };
    }
  };
  const pip = { subjectFor: (u: string) => Promise.resolve(subjects[u] ?? null) };
  const app = express();
  app.use((req, _res, next) => {
    (req as unknown as { userContext: unknown }).userContext = opts.session
      ? { username: 'jim', roles: ['reader'], isAuthenticated: true }
      : { username: 'Anonymous', roles: [], isAuthenticated: false };
    next();
  });
  app.use(bearerAuth(engine, pip as never));
  const route = (req: Request, res: Response) => {
    reached.push(`${req.method} ${req.path}`);
    const ctx = (req as unknown as { userContext: { username: string; viaToken?: { clientId?: string } } }).userContext;
    res.json({ reached: true, viaToken: ctx.viaToken, actor: actorOf(ctx) });
  };
  app.all('/api/phr/mcp', route);
  app.all('/api/phr/mcp/:id', route);
  app.all('/api/page-source/:page', route);
  return { app, reached };
}

beforeEach(() => declareAddonProtectedResource('phr', { path: '/api/phr/mcp', scopes: ['page-read'] }));
afterEach(() => resetProtectedResources());

describe('an add-on endpoint that requires an OAuth token (#2841)', () => {
  test('no token: 401 with the RFC 9728 challenge, and the route does not run', async () => {
    const { app, reached } = build();
    const res = await request(app).post('/api/phr/mcp').send({});
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBe(`Bearer resource_metadata="${METADATA}"`);
    expect(reached).toEqual([]);
  });

  test('a signed-in session without a token is not enough', async () => {
    const { app, reached } = build({ session: true });
    expect((await request(app).post('/api/phr/mcp')).status).toBe(401);
    expect((await request(app).get('/api/phr/mcp')).status).toBe(401);
    expect(reached).toEqual([]);
  });

  test.each([
    ['an unknown token', 'nope'],
    ['an expired token', 'mcp-token-expired'],
    ['a token for /api, presented at the add-on endpoint', 'api-token']
  ])('%s: 401 invalid_token, route does not run', async (_why, token) => {
    const { app, reached } = build();
    const res = await request(app).post('/api/phr/mcp').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBe(`Bearer error="invalid_token", resource_metadata="${METADATA}"`);
    expect(reached).toEqual([]);
  });

  test('an agent token is not bound to the add-on audience and is refused, as is x-api-key', async () => {
    const { app, reached } = build();
    expect((await request(app).post('/api/phr/mcp').set('Authorization', 'Bearer ngdp_at_abc')).status).toBe(401);
    expect((await request(app).post('/api/phr/mcp').set('x-api-key', 'ngdp_at_abc')).status).toBe(401);
    expect(reached).toEqual([]);
  });

  test('a disabled account (the subject is gone): 401, route does not run', async () => {
    const { app, reached } = build();
    const res = await request(app).post('/api/phr/mcp').set('Authorization', 'Bearer mcp-token-gone');
    expect(res.status).toBe(401);
    expect(reached).toEqual([]);
  });

  test('a token holding none of the declared scopes: 403 insufficient_scope, route does not run', async () => {
    const { app, reached } = build();
    const res = await request(app).post('/api/phr/mcp').set('Authorization', 'Bearer mcp-token-no-scope');
    expect(res.status).toBe(403);
    expect(res.headers['www-authenticate']).toBe(`Bearer error="insufficient_scope", scope="page-read", resource_metadata="${METADATA}"`);
    expect(reached).toEqual([]);
  });

  test('if verification itself fails, the request is refused, never passed on', async () => {
    const { app, reached } = build({ authenticate: 'throws' });
    const res = await request(app).post('/api/phr/mcp').set('Authorization', 'Bearer mcp-token');
    expect(res.status).toBe(500);
    expect(reached).toEqual([]);
  });

  test('the right token reaches the route with the verified client_id and audience on the request and the audit attribution', async () => {
    const { app, reached } = build();
    const res = await request(app).post('/api/phr/mcp').set('Authorization', 'Bearer mcp-token');
    expect(res.status).toBe(200);
    expect(reached).toEqual(['POST /api/phr/mcp']);
    const body = res.body as { viaToken: Record<string, unknown>; actor: { user: string; metadata: Record<string, unknown> } };
    expect(body.viaToken).toMatchObject({ id: 'oidc:g1', scopes: ['page-read'], clientId: 'https://agent.example.com/client.json', audience: MCP });
    expect(body.actor.user).toBe('jim');
    expect(body.actor.metadata).toMatchObject({ delegated: 'token', oauthClientId: 'https://agent.example.com/client.json' });
  });

  test('a different spelling of the path is the same endpoint', async () => {
    const { app, reached } = build();
    expect((await request(app).post('/API/PHR/MCP/')).status).toBe(401);
    expect((await request(app).post('/API/PHR/MCP/').set('Authorization', 'Bearer api-token')).status).toBe(401);
    expect(reached).toEqual([]);
  });
});

describe('a path the normaliser refuses under a declared endpoint (#2845)', () => {
  // Express 5 hands these to a /:id route below the endpoint; the gate must not let them by.
  test.each([
    ['a dot segment', '/api/phr/mcp/..'],
    ['an encoded dot segment', '/api/phr/mcp/%2e%2e'],
    ['an encoded slash', '/api/phr/mcp/a%2fb'],
    ['an encoded backslash', '/api/phr/mcp/a%5cb'],
    ['an encoded NUL', '/api/phr/mcp/%00'],
    ['other letter case', '/API/PHR/MCP/%2E%2E']
  ])('%s: 401 with the challenge, route does not run', async (_why, path) => {
    const { app, reached } = build();
    const res = await request(app).get(path);
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBe(`Bearer resource_metadata="${METADATA}"`);
    expect(reached).toEqual([]);
  });

  test('a token for another audience is refused there too, and the right token reaches the route', async () => {
    const { app, reached } = build();
    expect((await request(app).get('/api/phr/mcp/a%2fb').set('Authorization', 'Bearer api-token')).status).toBe(401);
    expect(reached).toEqual([]);
    expect((await request(app).get('/api/phr/mcp/a%2fb').set('Authorization', 'Bearer mcp-token')).status).toBe(200);
    expect(reached).toHaveLength(1);
  });

  test('a normal sub-path and an unrelated path with an encoded slash are unchanged', async () => {
    const { app, reached } = build();
    expect((await request(app).get('/api/phr/mcp/x')).status).toBe(401);
    expect((await request(app).get('/api/page-source/a%2fb')).status).toBe(200);
    expect(reached).toEqual(['GET /api/page-source/a%2fb']);
  });
});

describe('everything else is as it was (#2841)', () => {
  test('a path that is not declared: no token passes on, as before', async () => {
    const { app, reached } = build();
    expect((await request(app).get('/api/page-source/Main')).status).toBe(200);
    expect(reached).toEqual(['GET /api/page-source/Main']);
  });

  test('a token for the add-on endpoint, presented at /api, does not authenticate: the route sees an anonymous caller', async () => {
    const { app } = build();
    const res = await request(app).get('/api/page-source/Main').set('Authorization', 'Bearer mcp-token');
    const body = res.body as { viaToken?: unknown; actor: { user: string } };
    expect(body.viaToken).toBeUndefined();
    expect(body.actor.user).toBe('Anonymous');
  });

  test('a token for /api still authenticates at /api, with its client_id', async () => {
    const { app } = build();
    const res = await request(app).get('/api/page-source/Main').set('Authorization', 'Bearer api-token');
    expect(res.status).toBe(200);
    expect((res.body as { viaToken: unknown }).viaToken).toMatchObject({ clientId: 'app', audience: API });
  });
});
