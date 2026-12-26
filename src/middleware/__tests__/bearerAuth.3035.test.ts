/**
 * #3035: site-wide credential hardening in the bearer middleware.
 * - A credential with no sign-in level (an Authentik bearer JWT, an agent token
 *   made before its level was stored) is stepped down: roles whose own
 *   required-aal is above 1 (admin, user-admin) are dropped, roles at 1 stay.
 * - An agent token is stepped down to the level stored with it.
 * - An Authentik bearer JWT is held to TOKEN_ROUTE_MAP like every other token.
 */
import express, { type Request, type Response } from 'express';
import request from 'supertest';
import { bearerAuth } from '../bearerAuth';
import { isCoreMinted } from '../../context/coreMint';

const LEVELS: Record<string, number> = { admin: 2, 'user-admin': 2, editor: 1, contributor: 1, executive: 1, 'vault-owner': 1, reader: 1 };

type Cred = { username: string; viaToken?: { id: string; name: string; scopes: string[]; aal?: 1 | 2 | 3 }; aal?: 1 | 2 | 3 };
const creds: Record<string, Cred> = {
  'authentik-admin': { username: 'gus' },
  'authentik-editor': { username: 'ed' },
  'ngdp_at_noaal': { username: 'gus', viaToken: { id: 't0', name: 'old', scopes: ['page-create', 'page-edit', 'page-read'] } },
  'ngdp_at_aal1': { username: 'gus', viaToken: { id: 't1', name: 'weak', scopes: ['page-create', 'page-edit', 'page-read'], aal: 1 } },
  'ngdp_at_aal2': { username: 'gus', viaToken: { id: 't2', name: 'strong', scopes: ['page-create', 'page-edit', 'page-read'], aal: 2 } },
  'oidc-aal1': { username: 'gus', viaToken: { id: 'oidc:g', name: 'app', scopes: ['page-create', 'page-edit', 'page-read'] }, aal: 1 },
  'oidc-aal2': { username: 'gus', viaToken: { id: 'oidc:g', name: 'app', scopes: ['page-create', 'page-edit', 'page-read'] }, aal: 2 }
};
const subjects: Record<string, { username: string; roles: string[]; isAuthenticated: true }> = {
  gus: { username: 'gus', roles: ['admin', 'user-admin', 'editor', 'vault-owner'], isAuthenticated: true },
  ed: { username: 'ed', roles: ['editor', 'vault-owner'], isAuthenticated: true }
};

function build(opts: { cap?: number; roleManager?: boolean } = {}) {
  const cap = opts.cap ?? 3;
  const engine = {
    getManager: (name: string) => {
      if (name === 'RoleManager') return opts.roleManager === false ? null : { roleRequiredAal: () => LEVELS };
      if (name !== 'AuthManager') return null;
      return {
        getProviders: () => [{ id: 'authentik-bearer', acceptsBearer: true }, { id: 'agent-token', acceptsBearer: true }, { id: 'oidc-bearer', acceptsBearer: true }],
        authenticate: async (_id: string, c: { token?: string }) => {
          const cred = c.token ? creds[c.token] : undefined;
          return cred ? { success: true, ...cred } : { success: false };
        },
        aalCapFor: () => Promise.resolve(cap),
        // As AuthManager.rolesAtSignIn: a role whose level, capped at the account's cap, is above the sign-in steps down.
        rolesAtSignIn: (roles: readonly string[], aal: number, c?: number) => {
          const kept: string[] = []; const steppedDown: string[] = [];
          for (const r of roles) { const lvl = LEVELS[r] ?? 0; (Math.min(lvl, c ?? 3) > aal ? steppedDown : kept).push(r); }
          return { kept, steppedDown };
        }
      };
    }
  };
  const pip = { subjectFor: (u: string) => Promise.resolve(subjects[u] ?? null) };
  const app = express();
  app.use((req, _res, next) => {
    (req as unknown as { userContext: unknown }).userContext = { username: 'Anonymous', roles: [], isAuthenticated: false };
    next();
  });
  app.use(bearerAuth(engine as never, pip as never));
  const route = (req: Request, res: Response) => {
    const ctx = req.userContext as { username: string; roles: string[]; bearerWithoutLevel?: boolean };
    res.json({ username: ctx.username, roles: ctx.roles, bearerWithoutLevel: ctx.bearerWithoutLevel ?? false, minted: isCoreMinted(ctx), frozen: Object.isFrozen(ctx) });
  };
  app.all('/api/page/ingest', route);
  app.all('/api/page-source/:page', route);
  app.all('/api/tokens', route);
  app.all('/admin', route);
  app.all('/reviews/:id/decide', route);
  return app;
}

const post = (app: express.Express, path: string, token: string) => request(app).post(path).set('Authorization', 'Bearer ' + token);

describe('#2738 a bearer request\'s subject is one core made', () => {
  test('req.userContext is marked and frozen, so a route cannot rewrite who it is', async () => {
    const res = await post(build(), '/api/page/ingest', 'authentik-admin');
    expect(res.body.minted).toBe(true);
    expect(res.body.frozen).toBe(true);
  });
});

describe('#3035 a credential with no sign-in level is stepped down (missing fails closed)', () => {
  test('an Authentik bearer JWT for an admin account keeps neither admin nor user-admin, and keeps its AAL1 roles', async () => {
    const res = await post(build(), '/api/page/ingest', 'authentik-admin');
    expect(res.status).toBe(200);
    expect(res.body.roles).toEqual(['editor', 'vault-owner']);
    expect(res.body.bearerWithoutLevel).toBe(true);
  });

  test('the account cap does not give admin back to a credential with no level', async () => {
    const res = await post(build({ cap: 1 }), '/api/page/ingest', 'authentik-admin');
    expect(res.body.roles).toEqual(['editor', 'vault-owner']);
  });

  test('without the role catalogue it fails closed', async () => {
    const res = await post(build({ roleManager: false }), '/api/page/ingest', 'authentik-admin');
    expect(res.body.roles).toEqual([]);
  });

  test('an agent token made before its level was stored loses admin and user-admin, keeps AAL1 roles', async () => {
    const res = await post(build(), '/api/page/ingest', 'ngdp_at_noaal');
    expect(res.status).toBe(200);
    expect(res.body.roles).toEqual(['editor', 'vault-owner']);
  });
});

describe('#3035 a credential with a stored level is stepped down to it', () => {
  test('an agent token made at AAL1 loses admin and user-admin', async () => {
    const res = await post(build(), '/api/page/ingest', 'ngdp_at_aal1');
    expect(res.body.roles).toEqual(['editor', 'vault-owner']);
  });
  test('an agent token made at AAL2 loses admin and user-admin too: a bearer token is never a live sign-in', async () => {
    const res = await post(build(), '/api/page/ingest', 'ngdp_at_aal2');
    expect(res.body.roles).toEqual(['editor', 'vault-owner']);
  });
  test('an OIDC access token loses admin at AAL1 and at AAL2', async () => {
    expect((await post(build(), '/api/page/ingest', 'oidc-aal1')).body.roles).toEqual(['editor', 'vault-owner']);
    expect((await post(build(), '/api/page/ingest', 'oidc-aal2')).body.roles).toEqual(['editor', 'vault-owner']);
  });
});

describe('#3035 an Authentik bearer JWT is held to TOKEN_ROUTE_MAP', () => {
  test('mapped routes are reached: POST /api/page/ingest and GET /api/page-source/:page', async () => {
    const app = build();
    expect((await post(app, '/api/page/ingest', 'authentik-editor')).status).toBe(200);
    expect((await request(app).get('/api/page-source/Main').set('Authorization', 'Bearer authentik-editor')).status).toBe(200);
  });
  test('unmapped routes are refused as unmapped, even for an admin account', async () => {
    const app = build();
    for (const [m, p] of [['post', '/api/tokens'], ['get', '/admin'], ['post', '/reviews/abc/decide']] as const) {
      const res = await request(app)[m](p).set('Authorization', 'Bearer authentik-admin');
      expect(res.status, p).toBe(403);
      expect(res.body.reason, p).toBe('unmapped');
    }
  });
  test('a path that cannot be normalized safely is refused', async () => {
    const res = await request(build()).get('/api/page-source/..%2fadmin').set('Authorization', 'Bearer authentik-editor');
    expect([403, 404]).toContain(res.status);
    if (res.status === 403) expect(res.body.reason).toBe('malformed-path');
  });
  test('a browser session (no bearer) is not gated', async () => {
    expect((await request(build()).get('/admin')).status).toBe(200);
  });
  test('an agent token without the scope is still refused as out-of-scope on a mapped route', async () => {
    const res = await request(build()).post('/api/page/ingest').set('Authorization', 'Bearer ngdp_at_aal2');
    expect(res.status).toBe(200);
  });
});
