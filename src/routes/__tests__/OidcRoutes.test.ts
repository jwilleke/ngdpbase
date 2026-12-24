/**
 * #1572 — the sign-in bridge, end to end against the real provider: a fake
 * ngdpbase session stands in for the session middleware; the provider, the
 * store and the routes are the real ones. A temp instance directory per test;
 * the temp directory is all that is removed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import OidcManager, { OIDC_COOKIE_KEYS_ENV, OIDC_INTERACTION_PREFIX, OIDC_JWKS_ENV, OIDC_MOUNT } from '../../managers/OidcManager';
import { consentLines, freshSignInNeeded, registerOidcRoutes } from '../OidcRoutes';
import { describeScopes } from '../../utils/permissionCatalog';
import { declareAddonProtectedResource, resetProtectedResources } from '../../security/protectedResources';

const BASE = 'http://localhost:3000';
const REDIRECT = 'https://app.example.com/cb';
const ENV_NAMES = [OIDC_JWKS_ENV, OIDC_COOKIE_KEYS_ENV];
/** #2841: an add-on endpoint that requires its own token. */
const MCP_PATH = '/api/phr/mcp';
const MCP = `${BASE}${MCP_PATH}`;

interface FakeSession {
  username?: string;
  signIn?: { provider: string; factors: never[]; amr: string[]; aal: 2; acr: 'phr'; mfa: boolean; at: string };
}

/** #1762 slice 6: what policy grants each person, by name. */
const HOLDS: Record<string, string[]> = {
  sam: ['account-security', 'page-read', 'page-edit'],
  jim: ['account-security', 'page-read']
};

const decodeJwt = (jwt: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()) as Record<string, unknown>;

describe('OIDC sign-in bridge (#1572)', () => {
  let dir: string;
  let views: string;
  let session: FakeSession;
  let manager: OidcManager;
  let audited: Array<Record<string, unknown>>;
  let users: Record<string, { username: string; displayName: string; isActive: boolean; passwordChangedAt?: string; isTest?: boolean }>;
  let permitAnswer: boolean;
  let permitted: string[];
  /** #1762 slice 6: the session acts for someone under this claim; null for themselves. */
  let acting: { for: string; claim: { kind: 'proxy'; grantId: string; actor: string; scopes: string[] } } | null;
  /** Whether the stand-in AuthManager reports the proxy grant in force. */
  let proxyLive: boolean;
  let app: express.Express;
  const saved: Record<string, string | undefined> = {};

  const signIn = (username = 'jim', at = new Date()) => {
    session = { username, signIn: { provider: 'passkey', factors: [], amr: ['hwk', 'user'], aal: 2, acr: 'phr', mfa: false, at: at.toISOString() } };
  };

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-1572-'));
    views = path.join(dir, 'views');
    fs.mkdirSync(views);
    for (const v of ['oidc-consent', 'error']) fs.writeFileSync(path.join(views, `${v}.ejs`), '');
    for (const name of ENV_NAMES) { saved[name] = process.env[name]; delete process.env[name]; }
    session = {};
    audited = [];
    permitAnswer = true;
    permitted = [];
    acting = null;
    proxyLive = true;

    const custom: Record<string, unknown> = {
      'oidc-auth-server.enabled': true,
      'ngdpbase.permissions.definitions': { 'page-read': {}, 'page-edit': {}, 'admin-users': {}, 'token-mint': {} },
      'oidc-auth-server.clients': [{
        client_id: 'app', client_name: 'Test App', token_endpoint_auth_method: 'none',
        redirect_uris: [REDIRECT], grant_types: ['authorization_code'], response_types: ['code']
      }, {
        client_id: 'tv', client_name: 'Living Room TV', token_endpoint_auth_method: 'none',
        grant_types: ['urn:ietf:params:oauth:grant-type:device_code'], response_types: [], redirect_uris: []
      }, {
        // #1764: a device that may renew its own access.
        client_id: 'speaker', client_name: 'Kitchen Speaker', token_endpoint_auth_method: 'none',
        grant_types: ['urn:ietf:params:oauth:grant-type:device_code', 'refresh_token'], response_types: [], redirect_uris: []
      }],
      'oidc-auth-server.device-flow.enabled': true
    };
    users = {
      jim: { username: 'jim', displayName: 'Jim', isActive: true },
      sam: { username: 'sam', displayName: 'Sam', isActive: true }
    };
    const managers: Record<string, unknown> = {
      ConfigurationManager: {
        getProperty: (k: string, d: unknown) => (k in custom ? custom[k] : d),
        getCustomProperties: () => custom,
        isBaseUrlExplicit: () => true,
        getBaseURL: () => BASE,
        getInstanceDataFolder: () => dir
      },
      UserManager: { getUser: (u: string) => Promise.resolve(users[u]) },
      // #1762 slice 6: the proxy ceiling as the real PDP decides it — the grant, the represented person and the actor
      // all allow; a person themselves is allowed everything here (their own limits are covered elsewhere).
      PolicyDecisionPoint: {
        permits: (s: { username: string; viaProxy?: { actor: string; scopes: string[] } }, action: string) => Promise.resolve(
          !s.viaProxy || (proxyLive && s.viaProxy.scopes.includes(action) && (HOLDS[s.username] ?? []).includes(action) && (HOLDS[s.viaProxy.actor] ?? []).includes(action)))
      },
      AuthManager: { liveProxyGrant: (id: string) => (proxyLive && id === 'g1' ? { id } : null) },
      AuditManager: { logAuditEvent: (e: Record<string, unknown>) => { audited.push(e); return Promise.resolve('evt'); } }
    };
    manager = new OidcManager({ getManager: (n: string) => managers[n] ?? null });
    declareAddonProtectedResource('phr', { path: MCP_PATH, scopes: ['page-read'] });
    await manager.initialize();
    const handler = manager.start({ trustProxy: false })!;

    app = express();
    // What app.ts does: the provider first, the interaction path passed on.
    app.use(OIDC_MOUNT, (req: Request, res: Response, next: NextFunction) => {
      if (req.url.startsWith(OIDC_INTERACTION_PREFIX)) { next(); return; }
      void handler(req, res);
    });
    app.use(express.urlencoded({ extended: false }));
    // Stand-in for the session middleware.
    app.use((req: Request, _res: Response, next: NextFunction) => {
      (req as unknown as { session: FakeSession }).session = session;
      (req as unknown as { userContext: unknown }).userContext = acting && session.username
        ? { username: acting.for, roles: [], isAuthenticated: true, viaProxy: acting.claim }
        : { username: session.username ?? 'anonymous', roles: [], isAuthenticated: Boolean(session.username) };
      next();
    });
    // Views render their locals as JSON, so the test reads what the page was given.
    app.engine('ejs', (file: string, locals: Record<string, unknown>, cb: (e: unknown, s?: string) => void) =>
      cb(null, JSON.stringify({ view: path.basename(file, '.ejs'), clientName: locals.clientName, lines: locals.lines, uid: locals.uid, message: locals.message, deviceFlow: locals.deviceFlow })));
    app.set('view engine', 'ejs');
    app.set('views', views);
    // Stand-in for WikiRoutes.permitRequest: records what was asked; a refusal answers like a stale session (#1577).
    registerOidcRoutes(app, {
      oidc: manager,
      templateData: () => Promise.resolve({ csrfToken: 't' }),
      permit: async (req, res, permission) => {
        permitted.push(permission);
        // The real door asks the PDP with the request's subject: under a proxy, the ceiling.
        const ok = permitAnswer && await (managers.PolicyDecisionPoint as { permits(s: unknown, a: string): Promise<boolean> }).permits(req.userContext, permission);
        if (!ok) res.redirect(`/auth/reauth?next=${encodeURIComponent(req.originalUrl)}`);
        return ok;
      }
    });
  });

  afterEach(() => {
    resetProtectedResources();
    for (const name of ENV_NAMES) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
    // Only the per-test temp directory — never a live data tree.
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const pkce = () => {
    const verifier = randomBytes(32).toString('base64url');
    return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
  };

  /** Start an authorization request; returns the agent and the interaction path it was sent to. */
  const authorize = async (agent: ReturnType<typeof request.agent>, extra: Record<string, string> = {}) => {
    const { verifier, challenge } = pkce();
    const query = new URLSearchParams({
      client_id: 'app', redirect_uri: REDIRECT, response_type: 'code', scope: 'openid profile', state: 's1',
      code_challenge: challenge, code_challenge_method: 'S256', ...extra
    });
    const res = await agent.get(`/oidc/auth?${query.toString()}`);
    return { res, verifier };
  };

  /** Follow same-site redirects until one leaves for the app or stops. */
  const follow = async (agent: ReturnType<typeof request.agent>, res: request.Response): Promise<request.Response> => {
    let current = res;
    for (let i = 0; i < 10 && current.status >= 300 && current.status < 400; i++) {
      const location = current.headers.location as string;
      if (location.startsWith(REDIRECT)) return current;
      current = await agent.get(new URL(location, BASE).pathname + new URL(location, BASE).search);
    }
    return current;
  };

  const codeFrom = (res: request.Response): URL => new URL(res.headers.location as string);

  test('signed out: the bridge sends the person to /login and back to this request', async () => {
    const agent = request.agent(app);
    const { res } = await authorize(agent);
    const interaction = new URL(res.headers.location as string, BASE).pathname;
    expect(interaction).toMatch(/^\/oidc\/interaction\//);
    const bridge = await agent.get(interaction);
    expect(bridge.status).toBe(302);
    expect(bridge.headers.location).toBe(`/login?redirect=${encodeURIComponent(interaction)}`);
  });

  test('signed in: consent once, then a code whose ID token carries the session\'s amr and acr', async () => {
    signIn();
    const agent = request.agent(app);
    const { res, verifier } = await authorize(agent);
    const consent = await follow(agent, res);
    const page = JSON.parse(consent.text) as { view: string; clientName: string; lines: Array<{ scope: string }>; uid: string };
    expect(page.view).toBe('oidc-consent');
    expect(page.clientName).toBe('Test App');
    expect(page.lines.map((l) => l.scope)).toEqual(['openid', 'profile']);

    const back = await follow(agent, await agent.post(`/oidc/interaction/${page.uid}/allow`));
    const url = codeFrom(back);
    expect(url.searchParams.get('state')).toBe('s1');
    const code = url.searchParams.get('code');

    const token = await agent.post('/oidc/token').type('form')
      .send({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: 'app', code_verifier: verifier });
    expect(token.status).toBe(200);
    const idToken = decodeJwt((token.body as { id_token: string }).id_token);
    expect(idToken).toMatchObject({ sub: 'jim', acr: 'phr', amr: ['hwk', 'user'], iss: `${BASE}/oidc` });
    expect(idToken).not.toHaveProperty('roles');

    // #1575: the provider's events land in ngdpbase's audit log, as the account, about the app.
    await new Promise((r) => setImmediate(r));
    expect(audited).toContainEqual(expect.objectContaining({ eventType: 'oidcauthorize-allow', user: 'jim', resource: 'app', resourceType: 'oidc-client', result: 'success' }));
    expect(audited).toContainEqual(expect.objectContaining({ eventType: 'oidctoken-issue', resource: 'app', metadata: expect.objectContaining({ grantType: 'authorization_code' }) }));
    expect(JSON.stringify(audited)).not.toContain(code);

    // Asked once per app: the same app again goes straight back with a code.
    const again = await follow(agent, (await authorize(agent)).res);
    expect(codeFrom(again).searchParams.get('code')).toBeTruthy();
  });

  test('after a password change the app\'s access token is refused at UserInfo (#1592)', async () => {
    signIn();
    const agent = request.agent(app);
    const { res, verifier } = await authorize(agent);
    const consent = await follow(agent, res);
    const back = await follow(agent, await agent.post(`/oidc/interaction/${(JSON.parse(consent.text) as { uid: string }).uid}/allow`));
    const token = await agent.post('/oidc/token').type('form')
      .send({ grant_type: 'authorization_code', code: codeFrom(back).searchParams.get('code'), redirect_uri: REDIRECT, client_id: 'app', code_verifier: verifier });
    const access = (token.body as { access_token: string }).access_token;
    expect((await agent.get('/oidc/me').set('Authorization', `Bearer ${access}`)).status).toBe(200);

    users.jim.passwordChangedAt = new Date(Date.now() + 60_000).toISOString();
    expect((await agent.get('/oidc/me').set('Authorization', `Bearer ${access}`)).status).toBe(401);
  });

  test('#1805: UserInfo says whether the account is a test account — with profile, always a boolean; without it, nothing', async () => {
    const userinfo = async (scope: string) => {
      signIn();
      const agent = request.agent(app);
      const { res, verifier } = await authorize(agent, { scope });
      const consent = await follow(agent, res);
      const back = await follow(agent, await agent.post(`/oidc/interaction/${(JSON.parse(consent.text) as { uid: string }).uid}/allow`));
      const token = await agent.post('/oidc/token').type('form')
        .send({ grant_type: 'authorization_code', code: codeFrom(back).searchParams.get('code'), redirect_uri: REDIRECT, client_id: 'app', code_verifier: verifier });
      const me = await agent.get('/oidc/me').set('Authorization', `Bearer ${(token.body as { access_token: string }).access_token}`);
      expect(me.status).toBe(200);
      return me.body as Record<string, unknown>;
    };
    expect(await userinfo('openid profile')).toMatchObject({ sub: 'jim', test_account: false });
    users.jim.isTest = true;
    expect(await userinfo('openid profile')).toMatchObject({ sub: 'jim', test_account: true });
    expect(await userinfo('openid')).not.toHaveProperty('test_account');
  });

  test('#1576: an app asks for ngdpbase\'s API and its token verifies as a delegation, stepped to the sign-in level', async () => {
    signIn();
    const agent = request.agent(app);
    const api = `${BASE}/api`;
    const { res, verifier } = await authorize(agent, { scope: 'openid page-read', resource: api });
    const consent = await follow(agent, res);
    const back = await follow(agent, await agent.post(`/oidc/interaction/${(JSON.parse(consent.text) as { uid: string }).uid}/allow`));
    const token = await agent.post('/oidc/token').type('form')
      .send({ grant_type: 'authorization_code', code: codeFrom(back).searchParams.get('code'), redirect_uri: REDIRECT, client_id: 'app', code_verifier: verifier, resource: api });
    expect(token.status).toBe(200);
    const access = (token.body as { access_token: string }).access_token;

    expect(manager.getApiResource()).toBe(api);
    expect(await manager.verifyAccessToken(access)).toMatchObject({ username: 'jim', clientId: 'app', scopes: ['page-read'], aal: 2 });

    users.jim.passwordChangedAt = new Date(Date.now() + 60_000).toISOString();
    expect(await manager.verifyAccessToken(access)).toBeNull();
  });

  test('#1576: a token without the API audience, or a made-up one, does not verify', async () => {
    signIn();
    const agent = request.agent(app);
    const { res, verifier } = await authorize(agent);
    const consent = await follow(agent, res);
    const back = await follow(agent, await agent.post(`/oidc/interaction/${(JSON.parse(consent.text) as { uid: string }).uid}/allow`));
    const token = await agent.post('/oidc/token').type('form')
      .send({ grant_type: 'authorization_code', code: codeFrom(back).searchParams.get('code'), redirect_uri: REDIRECT, client_id: 'app', code_verifier: verifier });
    expect(await manager.verifyAccessToken((token.body as { access_token: string }).access_token)).toBeNull();
    expect(await manager.verifyAccessToken('not-a-token')).toBeNull();
  });

  /** Run the whole code flow for `resource` as an app; returns the token response. */
  const tokenFor = async (resource: string, scope = 'openid page-read'): Promise<{ access_token: string; expires_in: number }> => {
    signIn();
    const agent = request.agent(app);
    const { res, verifier } = await authorize(agent, { scope, resource });
    let back = await follow(agent, res);
    // The first ask shows the consent page; the app is remembered after that.
    if (back.status === 200) back = await follow(agent, await agent.post(`/oidc/interaction/${(JSON.parse(back.text) as { uid: string }).uid}/allow`));
    const token = await agent.post('/oidc/token').type('form')
      .send({ grant_type: 'authorization_code', code: codeFrom(back).searchParams.get('code'), redirect_uri: REDIRECT, client_id: 'app', code_verifier: verifier, resource });
    expect(token.status).toBe(200);
    return token.body as { access_token: string; expires_in: number };
  };

  describe('#2841: an add-on endpoint as a resource server', () => {
    test('its token names the endpoint as audience and verifies there with the client_id', async () => {
      const token = await tokenFor(MCP);
      expect(await manager.verifyAccessToken(token.access_token, MCP)).toMatchObject({
        username: 'jim', clientId: 'app', audience: MCP, scopes: ['page-read'], aal: 2
      });
    });

    test('wrong audience, both directions: an /api token is refused at the endpoint, and the endpoint\'s at /api', async () => {
      const addon = await tokenFor(MCP);
      const api = await tokenFor(`${BASE}/api`);
      expect(await manager.verifyAccessToken(api.access_token, MCP)).toBeNull();
      expect(await manager.verifyAccessToken(addon.access_token)).toBeNull();
      expect(await manager.verifyAccessToken(addon.access_token, `${BASE}/api`)).toBeNull();
      expect(await manager.verifyAccessToken(api.access_token)).not.toBeNull();
    });

    test('a resource nobody declared is refused by the provider', async () => {
      signIn();
      const agent = request.agent(app);
      const { res } = await authorize(agent, { scope: 'openid page-read', resource: `${BASE}/api/phr/other` });
      expect(new URL(res.headers.location as string, BASE).searchParams.get('error')).toBe('invalid_target');
    });

    // The package (0.4.0) does not apply a resource server's own access-token-ttl, so core
    // refuses an add-on token past that age itself: 15 minutes, as the HOW on #2841 asked.
    test('an add-on token is good for 15 minutes, while an /api token of the same age is still good for its hour', async () => {
      const addon = await tokenFor(MCP);
      const api = await tokenFor(`${BASE}/api`);
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(Date.now() + 840_000);
        expect(await manager.verifyAccessToken(addon.access_token, MCP)).not.toBeNull();
        vi.setSystemTime(Date.now() + 61_000);
        expect(await manager.verifyAccessToken(addon.access_token, MCP)).toBeNull();
        expect(await manager.verifyAccessToken(api.access_token)).not.toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    test('a disabled account, or one whose password changed after sign-in, is refused', async () => {
      const addon = await tokenFor(MCP);
      users.jim.isActive = false;
      expect(await manager.verifyAccessToken(addon.access_token, MCP)).toBeNull();
      users.jim.isActive = true;
      expect(await manager.verifyAccessToken(addon.access_token, MCP)).not.toBeNull();
      users.jim.passwordChangedAt = new Date(Date.now() + 60_000).toISOString();
      expect(await manager.verifyAccessToken(addon.access_token, MCP)).toBeNull();
    });

    test('admin and token-mint are never carried to the endpoint either', async () => {
      const token = await tokenFor(MCP, 'openid page-read admin-users token-mint');
      expect((await manager.verifyAccessToken(token.access_token, MCP))?.scopes).toEqual(['page-read']);
    });
  });

  describe('#2841: the protected resource metadata (RFC 9728)', () => {
    const WELL_KNOWN = `/.well-known/oauth-protected-resource${MCP_PATH}`;

    test('is public, names the resource and issuer from the base-url, and ignores a forged Host', async () => {
      const res = await request(app).get(WELL_KNOWN).set('Host', 'evil.example');
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/application\/json/);
      expect(res.body).toEqual({
        resource: MCP,
        authorization_servers: [`${BASE}/oidc`],
        scopes_supported: ['page-read'],
        bearer_methods_supported: ['header']
      });
      expect(JSON.stringify(res.body)).not.toContain('evil.example');
    });

    test('is served for no path that was not declared', async () => {
      expect((await request(app).get('/.well-known/oauth-protected-resource/api/phr/other')).status).toBe(404);
      expect((await request(app).get(`${WELL_KNOWN}/below`)).status).toBe(404);
      expect((await request(app).get('/.well-known/oauth-protected-resource')).status).toBe(404);
    });
  });

  test('#1576: an app asking for admin-* or token-mint gets a token without them', async () => {
    signIn();
    const agent = request.agent(app);
    const api = `${BASE}/api`;
    const { res, verifier } = await authorize(agent, { scope: 'openid page-read admin-users token-mint', resource: api });
    const consent = await follow(agent, res);
    const back = await follow(agent, await agent.post(`/oidc/interaction/${(JSON.parse(consent.text) as { uid: string }).uid}/allow`));
    const token = await agent.post('/oidc/token').type('form')
      .send({ grant_type: 'authorization_code', code: codeFrom(back).searchParams.get('code'), redirect_uri: REDIRECT, client_id: 'app', code_verifier: verifier, resource: api });
    const verified = await manager.verifyAccessToken((token.body as { access_token: string }).access_token);
    expect(verified?.scopes).toEqual(['page-read']);
  });

  /** The person's side of RFC 8628: open the device page, enter the code, confirm; returns the agent and where it was sent. */
  const enterDeviceCode = async (agent: ReturnType<typeof request.agent>, userCode: string) => {
    const xsrfOf = (html: string): string => /name="xsrf" value="([^"]+)"/.exec(html)?.[1] ?? '';
    const page = await agent.get('/oidc/device');
    const entered = await agent.post('/oidc/device').type('form').send({ xsrf: xsrfOf(page.text), user_code: userCode });
    return agent.post('/oidc/device').type('form').send({ xsrf: xsrfOf(entered.text), user_code: userCode, confirm: 'yes' });
  };

  const startDevice = async () => {
    const start = await request(app).post('/oidc/device/auth').type('form').send({ client_id: 'tv', scope: 'openid' });
    expect(start.status).toBe(200);
    return start.body as { device_code: string; user_code: string };
  };

  const poll = (deviceCode: string) => request(app).post('/oidc/token').type('form')
    .send({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode, client_id: 'tv' });

  test('#1577: approving a device asks account-security (step-up) at sign-in and at the approval, then the device gets its tokens', async () => {
    signIn();
    const agent = request.agent(app);
    const device = await startDevice();
    const consent = await follow(agent, await enterDeviceCode(agent, device.user_code));
    const page = JSON.parse(consent.text) as { view: string; clientName: string; deviceFlow: boolean; uid: string };
    expect(page).toMatchObject({ view: 'oidc-consent', clientName: 'Living Room TV', deviceFlow: true });

    await follow(agent, await agent.post(`/oidc/interaction/${page.uid}/allow`));
    expect(permitted.length).toBeGreaterThanOrEqual(2);
    expect(new Set(permitted)).toEqual(new Set(['account-security']));

    const tokens = await poll(device.device_code);
    expect(tokens.status).toBe(200);
    expect((tokens.body as { access_token?: string }).access_token).toBeTruthy();
  });

  test('#1577: a stale session is sent to re-authenticate and the device is not approved', async () => {
    signIn();
    permitAnswer = false;
    const agent = request.agent(app);
    const device = await startDevice();
    // Follow the provider's redirects until the bridge answers with the re-authentication prompt.
    let step = await enterDeviceCode(agent, device.user_code);
    for (let i = 0; i < 10 && step.status >= 300 && step.status < 400 && !String(step.headers.location).startsWith('/auth/reauth'); i++) {
      const next = new URL(step.headers.location as string, BASE);
      step = await agent.get(next.pathname + next.search);
    }
    expect(step.headers.location).toMatch(/^\/auth\/reauth\?next=%2Foidc%2Finteraction%2F/);
    expect((await poll(device.device_code)).body).toMatchObject({ error: 'authorization_pending' });
  });

  test('an ordinary app sign-in does not ask account-security', async () => {
    signIn();
    const agent = request.agent(app);
    const consent = await follow(agent, (await authorize(agent)).res);
    await follow(agent, await agent.post(`/oidc/interaction/${(JSON.parse(consent.text) as { uid: string }).uid}/allow`));
    expect(permitted).toEqual([]);
  });

  test('#1601: a consented app is listed; only its owner can revoke it; revoking ends its tokens and is audited', async () => {
    signIn();
    const agent = request.agent(app);
    const { res, verifier } = await authorize(agent);
    const consent = await follow(agent, res);
    const back = await follow(agent, await agent.post(`/oidc/interaction/${(JSON.parse(consent.text) as { uid: string }).uid}/allow`));
    const token = await agent.post('/oidc/token').type('form')
      .send({ grant_type: 'authorization_code', code: codeFrom(back).searchParams.get('code'), redirect_uri: REDIRECT, client_id: 'app', code_verifier: verifier });
    const access = (token.body as { access_token: string }).access_token;

    const listed = await manager.listGrants('jim');
    expect(listed).toEqual([expect.objectContaining({ clientId: 'app', name: 'Test App', device: false, scopes: ['openid', 'profile'] })]);
    expect(await manager.listGrants('sam')).toEqual([]);

    expect(await manager.revokeGrant('sam', listed[0].grantId, { username: 'sam', roles: [], isAuthenticated: true })).toBe(false);
    expect((await agent.get('/oidc/me').set('Authorization', `Bearer ${access}`)).status).toBe(200);

    expect(await manager.revokeGrant('jim', listed[0].grantId, { username: 'jim', roles: [], isAuthenticated: true })).toBe(true);
    expect((await agent.get('/oidc/me').set('Authorization', `Bearer ${access}`)).status).toBe(401);
    expect(await manager.listGrants('jim')).toEqual([]);
    expect(audited).toContainEqual(expect.objectContaining({ eventType: 'oidcgrant-revoke', user: 'jim', resource: 'app' }));
  });

  test('#1601: an approved device is listed as a device', async () => {
    signIn();
    const agent = request.agent(app);
    const device = await startDevice();
    const consent = await follow(agent, await enterDeviceCode(agent, device.user_code));
    await follow(agent, await agent.post(`/oidc/interaction/${(JSON.parse(consent.text) as { uid: string }).uid}/allow`));
    expect(await manager.listGrants('jim')).toEqual([expect.objectContaining({ clientId: 'tv', name: 'Living Room TV', device: true })]);
  });

  test('#1764: a device holding a refresh key is listed as renewing itself, with when it last renewed; a revoke names who did it', async () => {
    signIn();
    const agent = request.agent(app);
    const start = await request(app).post('/oidc/device/auth').type('form').send({ client_id: 'speaker', scope: 'openid offline_access' });
    const device = start.body as { device_code: string; user_code: string };
    const consent = await follow(agent, await enterDeviceCode(agent, device.user_code));
    await follow(agent, await agent.post(`/oidc/interaction/${(JSON.parse(consent.text) as { uid: string }).uid}/allow`));
    const issued = await request(app).post('/oidc/token').type('form')
      .send({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: device.device_code, client_id: 'speaker' });
    const refreshKey = (issued.body as { refresh_token?: string }).refresh_token;
    expect(refreshKey).toBeTruthy();

    const [first] = await manager.listGrants('jim');
    expect(first).toMatchObject({ clientId: 'speaker', device: true, refreshable: true, renewedAt: null });

    const renewed = await request(app).post('/oidc/token').type('form')
      .send({ grant_type: 'refresh_token', refresh_token: refreshKey, client_id: 'speaker' });
    expect(renewed.status).toBe(200);
    const [after] = await manager.listGrants('jim');
    expect(after.renewedAt).toEqual(expect.any(String));

    expect(await manager.revokeGrant('jim', after.grantId, { username: 'admin', roles: [], isAuthenticated: true })).toBe(true);
    expect(audited).toContainEqual(expect.objectContaining({
      eventType: 'oidcgrant-revoke', user: 'admin', resource: 'speaker', metadata: expect.objectContaining({ owner: 'jim', revokedBy: 'admin' })
    }));
  });

  test('#1764: an app with no refresh key is not listed as renewing itself', async () => {
    signIn();
    const agent = request.agent(app);
    const consent = await follow(agent, (await authorize(agent)).res);
    await follow(agent, await agent.post(`/oidc/interaction/${(JSON.parse(consent.text) as { uid: string }).uid}/allow`));
    expect(await manager.listGrants('jim')).toEqual([expect.objectContaining({ clientId: 'app', refreshable: false, renewedAt: null })]);
  });

  test('Deny ends the request with access_denied and no code', async () => {
    signIn();
    const agent = request.agent(app);
    const consent = await follow(agent, (await authorize(agent)).res);
    const { uid } = JSON.parse(consent.text) as { uid: string };
    const back = await follow(agent, await agent.post(`/oidc/interaction/${uid}/deny`));
    expect(codeFrom(back).searchParams.get('error')).toBe('access_denied');
    expect(codeFrom(back).searchParams.get('code')).toBeNull();
  });

  test('a code presented twice is recorded as oidctoken-reuse, high severity (#1575)', async () => {
    signIn();
    const agent = request.agent(app);
    const { res, verifier } = await authorize(agent);
    const consent = await follow(agent, res);
    const back = await follow(agent, await agent.post(`/oidc/interaction/${(JSON.parse(consent.text) as { uid: string }).uid}/allow`));
    const code = codeFrom(back).searchParams.get('code');
    const exchange = () => agent.post('/oidc/token').type('form')
      .send({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: 'app', code_verifier: verifier });
    expect((await exchange()).status).toBe(200);
    expect((await exchange()).status).toBe(400);
    await new Promise((r) => setImmediate(r));
    expect(audited).toContainEqual(expect.objectContaining({ eventType: 'oidctoken-reuse', severity: 'high', result: 'failure' }));
  });

  describe('#1605: a request for a fresh sign-in goes to the step-up confirm page', () => {
    const interactionOf = (res: request.Response): string => new URL(res.headers.location as string, BASE).pathname;

    test('prompt=login against an older sign-in goes to /auth/reauth and back to the same request', async () => {
      signIn('jim', new Date(Date.now() - 3600_000));
      const agent = request.agent(app);
      const { res } = await authorize(agent, { prompt: 'login consent' });
      const interaction = interactionOf(res);
      const bridge = await agent.get(interaction);
      expect(bridge.status).toBe(302);
      expect(bridge.headers.location).toBe(`/auth/reauth?next=${encodeURIComponent(`${interaction}?stepup=1`)}`);
    });

    test('max_age the session is older than goes to /auth/reauth too', async () => {
      signIn('jim', new Date(Date.now() - 3600_000));
      const agent = request.agent(app);
      const { res } = await authorize(agent, { max_age: '60' });
      const bridge = await agent.get(interactionOf(res));
      expect(bridge.headers.location).toMatch(/^\/auth\/reauth\?next=/);
    });

    test('after re-authenticating, the same request finishes with a code whose auth_time is new', async () => {
      signIn('jim', new Date(Date.now() - 3600_000));
      const agent = request.agent(app);
      const { res, verifier } = await authorize(agent, { prompt: 'login consent' });
      const interaction = interactionOf(res);
      const bridge = await agent.get(interaction);
      const next = new URL(bridge.headers.location as string, BASE).searchParams.get('next');
      expect(next).toBe(`${interaction}?stepup=1`);
      const before = Math.floor(Date.now() / 1000);
      signIn('jim', new Date()); // what /auth/reauth does: the sign-in time moves
      const consent = await follow(agent, await agent.get(next));
      const { uid } = JSON.parse(consent.text) as { uid: string };
      const back = await follow(agent, await agent.post(`/oidc/interaction/${uid}/allow`));
      const code = codeFrom(back).searchParams.get('code');
      expect(code).toBeTruthy();
      const token = await agent.post('/oidc/token').type('form')
        .send({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: 'app', code_verifier: verifier });
      expect(token.status).toBe(200);
      const idToken = decodeJwt((token.body as { id_token: string }).id_token);
      expect(idToken.auth_time).toBeGreaterThanOrEqual(before);
    });

    test('Cancel, which comes back with the sign-in still old, returns login_required and does not loop', async () => {
      signIn('jim', new Date(Date.now() - 3600_000));
      const agent = request.agent(app);
      const { res } = await authorize(agent, { prompt: 'login consent' });
      const interaction = interactionOf(res);
      const back = await follow(agent, await agent.get(`${interaction}?stepup=1`));
      expect(codeFrom(back).searchParams.get('error')).toBe('login_required');
    });
  });

  test('consent is only for the person the request was signed in as', async () => {
    signIn('jim');
    const agent = request.agent(app);
    const consent = await follow(agent, (await authorize(agent)).res);
    const { uid } = JSON.parse(consent.text) as { uid: string };
    signIn('sam');
    const back = await follow(agent, await agent.post(`/oidc/interaction/${uid}/allow`));
    expect(back.status).toBe(400);
    expect((JSON.parse(back.text) as { view: string }).view).toBe('error');
  });

  test('the consent page is not shown to someone else signed in on the same browser', async () => {
    signIn('jim');
    const agent = request.agent(app);
    const consent = await follow(agent, (await authorize(agent)).res);
    const { uid } = JSON.parse(consent.text) as { uid: string };
    signIn('sam');
    const page = await follow(agent, await agent.get(`/oidc/interaction/${uid}`));
    expect(codeFrom(page).searchParams.get('error')).toBe('login_required');
  });

  test('signing out of ngdpbase ends the provider session: the next request asks ngdpbase again', async () => {
    signIn();
    const agent = request.agent(app);
    const consent = await follow(agent, (await authorize(agent)).res);
    await follow(agent, await agent.post(`/oidc/interaction/${(JSON.parse(consent.text) as { uid: string }).uid}/allow`));

    expect(await manager.endSessionsFor('jim')).toBe(1);
    session = {};
    const { res } = await authorize(agent);
    const bridge = await agent.get(new URL(res.headers.location as string, BASE).pathname);
    expect(bridge.headers.location).toMatch(/^\/login\?redirect=/);
  });

  describe('#1762 slice 6: a device approved by someone acting for its owner', () => {
    const api = `${BASE}/api`;
    /** Jim signed in, acting for Sam under grant g1 carrying `scopes`. */
    const jimActsForSam = (scopes: string[]) => {
      signIn('jim');
      acting = { for: 'sam', claim: { kind: 'proxy', grantId: 'g1', actor: 'jim', scopes } };
    };
    const startDeviceFor = async (scope: string) => {
      const start = await request(app).post('/oidc/device/auth').type('form').send({ client_id: 'tv', scope, resource: api });
      expect(start.status).toBe(200);
      return start.body as { device_code: string; user_code: string };
    };
    const pollApi = (deviceCode: string) => request(app).post('/oidc/token').type('form')
      .send({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode, client_id: 'tv', resource: api });
    /** Enter the code and follow the bridge until it shows consent or stops. */
    const approve = async (agent: ReturnType<typeof request.agent>, userCode: string) => {
      const consent = await follow(agent, await enterDeviceCode(agent, userCode));
      if (!consent.text.startsWith('{')) return consent;
      return follow(agent, await agent.post(`/oidc/interaction/${(JSON.parse(consent.text) as { uid: string }).uid}/allow`));
    };

    test('the device is Sam\'s, records Jim as the approver and the grant, and the approval names both people', async () => {
      jimActsForSam(['account-security', 'page-read']);
      const agent = request.agent(app);
      const device = await startDeviceFor('openid page-read');
      await approve(agent, device.user_code);

      const tokens = await pollApi(device.device_code);
      expect(tokens.status).toBe(200);
      expect(await manager.verifyAccessToken((tokens.body as { access_token: string }).access_token))
        .toMatchObject({ username: 'sam', scopes: ['page-read'] });
      expect(await manager.listGrants('sam')).toEqual([expect.objectContaining({ clientId: 'tv', device: true, approvedBy: 'jim', proxyGrantId: 'g1' })]);
      expect(await manager.listGrants('jim')).toEqual([]);
      expect(audited).toContainEqual(expect.objectContaining({
        eventType: 'oidcauthorize-allow', user: 'sam', actor: 'jim', reason: 'approved-by-proxy', resource: 'tv',
        metadata: expect.objectContaining({ delegated: 'proxy', proxyGrantId: 'g1', approvedBy: 'jim' })
      }));
    });

    test('without the device-approval permission on the grant, the device is not approved', async () => {
      jimActsForSam(['page-read']);
      const agent = request.agent(app);
      const device = await startDeviceFor('openid page-read');
      await approve(agent, device.user_code);
      expect(permitted).toContain('account-security');
      expect((await pollApi(device.device_code)).body).toMatchObject({ error: 'authorization_pending' });
      expect(await manager.listGrants('sam')).toEqual([]);
    });

    test('a device asking for what Jim does not hold is refused, though the grant and Sam allow it', async () => {
      jimActsForSam(['account-security', 'page-read', 'page-edit']);
      const agent = request.agent(app);
      const device = await startDeviceFor('openid page-edit');
      await approve(agent, device.user_code);
      expect((await pollApi(device.device_code)).body).toMatchObject({ error: 'access_denied' });
      expect(await manager.listGrants('sam')).toEqual([]);
    });

    test('an app sign-in while acting for someone is refused', async () => {
      jimActsForSam(['account-security', 'page-read']);
      const agent = request.agent(app);
      const back = await follow(agent, (await authorize(agent)).res);
      expect(codeFrom(back).searchParams.get('error')).toBe('access_denied');
      expect(codeFrom(back).searchParams.get('error_description')).toMatch(/Switch back to yourself/);
    });

    test('the device works only while the grant is in force; a revoke by someone acting names both people', async () => {
      jimActsForSam(['account-security', 'page-read']);
      const agent = request.agent(app);
      const device = await startDeviceFor('openid page-read');
      await approve(agent, device.user_code);
      const access = ((await pollApi(device.device_code)).body as { access_token: string }).access_token;
      expect(await manager.verifyAccessToken(access)).not.toBeNull();
      proxyLive = false;
      expect(await manager.verifyAccessToken(access)).toBeNull();
      proxyLive = true;

      const [grant] = await manager.listGrants('sam');
      const actingSubject = { username: 'sam', roles: [], isAuthenticated: true, viaProxy: { kind: 'proxy' as const, grantId: 'g1', actor: 'jim', scopes: [] } };
      expect(await manager.revokeGrant('sam', grant.grantId, actingSubject)).toBe(true);
      expect(audited).toContainEqual(expect.objectContaining({
        eventType: 'oidcgrant-revoke', user: 'sam', actor: 'jim', metadata: expect.objectContaining({ owner: 'sam', revokedBy: 'jim', proxyGrantId: 'g1' })
      }));
    });
  });

  test('an unknown or used interaction renders the expired page', async () => {
    signIn();
    const res = await request(app).get('/oidc/interaction/not-a-real-uid');
    expect(res.status).toBe(400);
    expect((JSON.parse(res.text) as { view: string }).view).toBe('error');
  });
});

describe('bridge rules (#1572)', () => {
  test('freshSignInNeeded: a sign-in after the request began is always fresh', () => {
    expect(freshSignInNeeded({ prompt: 'login' }, 1000, 900, 1100)).toBeNull();
    expect(freshSignInNeeded({ prompt: 'login' }, 800, 900, 1100)).toMatch(/sign in again/);
    expect(freshSignInNeeded({ max_age: 60 }, 800, 900, 1100)).toMatch(/more recent sign-in/);
    expect(freshSignInNeeded({ max_age: 600 }, 800, 900, 1100)).toBeNull();
    expect(freshSignInNeeded({}, 800, 900, 1100)).toBeNull();
  });

  test('consentLines: described scopes, unknown ones by name, no repeats', () => {
    expect(consentLines('openid email openid custom:read')).toEqual([
      { scope: 'openid', text: 'Confirm who you are (your username)' },
      { scope: 'email', text: 'Your email address' },
      { scope: 'custom:read', text: 'custom:read' }
    ]);
  });

  test('consentLines: a permission scope reads in the catalog\'s plain words (#1764)', () => {
    const lookup = (names: readonly string[]) => describeScopes(names, { 'page-read': { description: 'dev text', label: 'Read pages' } });
    expect(consentLines('openid page-read', lookup)).toEqual([
      { scope: 'openid', text: 'Confirm who you are (your username)' },
      { scope: 'page-read', text: 'Read pages' }
    ]);
  });
});
