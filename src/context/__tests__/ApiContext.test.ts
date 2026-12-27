'use strict';

import { ApiContext, ApiError } from '../ApiContext';
import { ANONYMOUS_SUBJECT } from '../../managers/UserManager';
import type { Request } from 'express';
import AuthManager from '../../managers/AuthManager';

// ── helpers ──────────────────────────────────────────────────────────────────

const mockEngine = { getManager: vi.fn() };

// #1399: the middleware writes a subject on every request — the anonymous
// principal when nobody has signed in. The default here models that.
function makeReq({ userContext = ANONYMOUS_SUBJECT, session = {} } = {}) {
  return { userContext, session } as unknown as Request;
}

// ── ApiError ─────────────────────────────────────────────────────────────────

describe('ApiError', () => {
  test('carries status and message', () => {
    const err = new ApiError(403, 'Forbidden');
    expect(err.status).toBe(403);
    expect(err.message).toBe('Forbidden');
    expect(err.name).toBe('ApiError');
    expect(err).toBeInstanceOf(Error);
  });

  test('is distinguishable from generic Error', () => {
    expect(new ApiError(401, 'x')).toBeInstanceOf(ApiError);
    expect(new Error('x')).not.toBeInstanceOf(ApiError);
  });
});

// ── ApiContext.from() ─────────────────────────────────────────────────────────

describe('ApiContext.from()', () => {
  describe('authenticated user', () => {
    let ctx;
    beforeEach(() => {
      ctx = ApiContext.from(
        makeReq({
          userContext: {
            username: 'jane',
            displayName: 'Jane Smith',
            email: 'jane@example.com',
            roles: ['reader', 'clubhouse-manager', 'Authenticated', 'All'],
            isAuthenticated: true
          },
          session: { isAuthenticated: true }
        }),
        mockEngine
      );
    });

    test('isAuthenticated is true', () => expect(ctx.isAuthenticated).toBe(true));
    test('username populated', () => expect(ctx.username).toBe('jane'));
    test('displayName populated', () => expect(ctx.displayName).toBe('Jane Smith'));
    test('email populated', () => expect(ctx.email).toBe('jane@example.com'));
    test('roles populated', () => expect(ctx.roles).toEqual(['reader', 'clubhouse-manager', 'Authenticated', 'All']));
    test('engine reference passed through', () => expect(ctx.engine).toBe(mockEngine));
  });

  describe('anonymous / unauthenticated user', () => {
    let ctx;
    beforeEach(() => {
      ctx = ApiContext.from(
        makeReq({
          userContext: {
            username: 'Anonymous',
            roles: ['Anonymous', 'All'],
            isAuthenticated: false
          },
          session: { isAuthenticated: false }
        }),
        mockEngine
      );
    });

    test('isAuthenticated is false', () => expect(ctx.isAuthenticated).toBe(false));
    test('username is Anonymous', () => expect(ctx.username).toBe('Anonymous'));
    test('roles contain Anonymous and All', () => {
      expect(ctx.roles).toContain('Anonymous');
      expect(ctx.roles).toContain('All');
    });
  });

  describe('missing / empty userContext', () => {
    test('a request with no subject is refused (#1399)', () => {
      expect(() => ApiContext.from(makeReq({ userContext: null }), mockEngine))
        .toThrow(/no subject/);
    });

    test('an empty userContext is refused too — it names no caller (#1399)', () => {
      expect(() => ApiContext.from(makeReq({ userContext: {} }), mockEngine))
        .toThrow(/no subject/);
    });

    test('falls back to session.isAuthenticated when userContext lacks it', () => {
      const ctx = ApiContext.from(
        makeReq({
          userContext: { username: 'bob', roles: ['reader'] },
          session: { isAuthenticated: true }
        }),
        mockEngine
      );
      expect(ctx.isAuthenticated).toBe(true);
    });
  });
});

// ── hasRole() ─────────────────────────────────────────────────────────────────

// #1198: hasRole / requireRole are gone from ApiContext — a role name is not authority (docs/guides/security-developer-guide.md P2).

// ── actingUsername() ─────────────────────────────────────────────────────────

// #1430: there is no "signed in" gate — policy decides. actingUsername only
// says who a per-person feature acts as, after requirePermission.
describe('ApiContext#actingUsername()', () => {
  test('returns the signed-in username', () => {
    const ctx = ApiContext.from(
      makeReq({ userContext: { username: 'jane', isAuthenticated: true, roles: [] } }),
      mockEngine
    );
    expect(ctx.actingUsername()).toBe('jane');
  });

  test('refuses with 401 when there is nobody to act as', () => {
    const ctx = ApiContext.from(makeReq({ userContext: ANONYMOUS_SUBJECT }), mockEngine);
    expect(() => ctx.actingUsername()).toThrow(ApiError);
    try {
      ctx.actingUsername();
    } catch (err) {
      expect((err as ApiError).status).toBe(401);
    }
  });

  test('requireAuthenticated is gone: a signed-in check is not a gate (#1430)', () => {
    const ctx = ApiContext.from(makeReq({ userContext: ANONYMOUS_SUBJECT }), mockEngine);
    expect((ctx as unknown as Record<string, unknown>).requireAuthenticated).toBeUndefined();
  });
});

// ── hasPermission() ───────────────────────────────────────────────────────────

describe('ApiContext#hasPermission()', () => {
  // #630: hasPermission delegates to the canonical PolicyEvaluator-backed path
  // rather than reading roles.definitions directly from ConfigurationManager.
  // #1431 step 14: decisions are the PDP's. Tests mock PolicyDecisionPoint.permits.

  function makeEngineWithPdp(allowed: boolean | ((user: string, action: string) => boolean)) {
    const permits = typeof allowed === 'function'
      ? vi.fn(async (u: string, a: string) => allowed(u, a))
      : vi.fn().mockResolvedValue(allowed);
    return {
      getManager: vi.fn((name: string) => name === 'PolicyDecisionPoint' ? { permits } : null),
      _permits: permits
    };
  }

  test('delegates to PolicyDecisionPoint.permits passing the resolved userContext (#637 fast path)', async () => {
    const engine = makeEngineWithPdp(true);
    const ctx = ApiContext.from(
      makeReq({ userContext: { username: 'jane', roles: ['editor'], isAuthenticated: true } }),
      engine
    );
    const result = await ctx.hasPermission('page-edit');
    // #637: caller passes a structured userContext object instead of just the
    // username so the PDP can skip provider.getUser + resolveUserRoles.
    expect(engine._permits).toHaveBeenCalledWith(
      { username: 'jane', roles: ['editor'], isAuthenticated: true },
      'page-edit'
    );
    expect(result).toBe(true);
  });

  test('a request with no subject is refused, not treated as anonymous (#1173, #1399)', () => {
    // The username-form of this call is gone: it could not carry an agent
    // token, so the scope ceiling had nothing to read. One code path in, always
    // a subject — and a request carrying none is a failure upstream, since the
    // session middleware assigns the anonymous PRINCIPAL when nobody has signed
    // in. Substituting anonymous here would be a default actor (P1).
    const engine = makeEngineWithPdp(false);
    expect(() => ApiContext.from(makeReq({ userContext: null }), engine))
      .toThrow(/no subject/);
  });

  test('forwards the anonymous principal the middleware assigned (#1173)', async () => {
    const engine = makeEngineWithPdp(false);
    const ctx = ApiContext.from(makeReq({ userContext: ANONYMOUS_SUBJECT }), engine);
    const result = await ctx.hasPermission('admin-system');
    expect(engine._permits).toHaveBeenCalledWith(
      expect.objectContaining({ username: 'Anonymous', isAuthenticated: false }),
      'admin-system'
    );
    expect(result).toBe(false);
  });

  test('returns whatever PolicyDecisionPoint.permits returns (true)', async () => {
    const engine = makeEngineWithPdp(true);
    const ctx = ApiContext.from(
      makeReq({ userContext: { username: 'alice', roles: ['admin'], isAuthenticated: true } }),
      engine
    );
    expect(await ctx.hasPermission('admin-system')).toBe(true);
  });

  test('returns whatever PolicyDecisionPoint.permits returns (false)', async () => {
    const engine = makeEngineWithPdp(false);
    const ctx = ApiContext.from(
      makeReq({ userContext: { username: 'bob', roles: ['reader'], isAuthenticated: true } }),
      engine
    );
    expect(await ctx.hasPermission('admin-system')).toBe(false);
  });

  test('returns false when the PolicyDecisionPoint is unavailable', async () => {
    const engine = { getManager: vi.fn().mockReturnValue(null) };
    const ctx = ApiContext.from(
      makeReq({ userContext: { username: 'alice', roles: ['admin'], isAuthenticated: true } }),
      engine
    );
    expect(await ctx.hasPermission('admin-system')).toBe(false);
  });
});

// ── requirePermission() ───────────────────────────────────────────────────────

describe('ApiContext#requirePermission()', () => {
  function makeEngineWithPdp(allowed: boolean) {
    // #1431 step 14: decisions are the PDP's.
    return {
      getManager: vi.fn((name: string) => name === 'PolicyDecisionPoint' ? {
        permits: vi.fn().mockResolvedValue(allowed)
      } : null)
    };
  }

  test('does not throw when caller has the permission', async () => {
    const engine = makeEngineWithPdp(true);
    const ctx = ApiContext.from(
      makeReq({ userContext: { username: 'alice', roles: ['admin'], isAuthenticated: true } }),
      engine
    );
    await expect(ctx.requirePermission('search-user')).resolves.not.toThrow();
  });

  test('throws ApiError(403) when caller lacks the permission', async () => {
    const engine = makeEngineWithPdp(false);
    const ctx = ApiContext.from(
      makeReq({ userContext: { username: 'bob', roles: ['reader'], isAuthenticated: true } }),
      engine
    );
    await expect(ctx.requirePermission('search-user')).rejects.toThrow(ApiError);
    try { await ctx.requirePermission('search-user'); } catch (err) {
      expect(err.status).toBe(403);
    }
  });
});

// ── #1745: the step-up answer, the same one core routes give ─────────────────

describe('#1745 ApiContext#requirePermission() answers step-up with the way to re-authenticate', () => {
  function engineWith({ permits, holds, audit = [] as unknown[] }: { permits: boolean; holds: boolean; audit?: unknown[] }) {
    // #1758: step-up's answer and record are AuthManager's; the real ones, on a double.
    const authManager = {
      engine: null as unknown,
      askForFreshSignIn(...a: Parameters<AuthManager['askForFreshSignIn']>) { return AuthManager.prototype.askForFreshSignIn.apply(this as never, a); },
      // #2154: a page's form POST is kept to be redone after the prompt.
      stepUpReplays: new Map(),
      keepStepUpReplay(...a: unknown[]) { return (AuthManager.prototype as unknown as { keepStepUpReplay: (...x: unknown[]) => unknown }).keepStepUpReplay.apply(this, a); },
      recordReauth(...a: Parameters<AuthManager['recordReauth']>) { return AuthManager.prototype.recordReauth.apply(this as never, a); }
    };
    const engine = {
      audit,
      getManager: vi.fn((name: string) => {
        if (name === 'PolicyDecisionPoint') return { permits: vi.fn().mockResolvedValue(permits), holds: vi.fn().mockResolvedValue(holds) };
        if (name === 'AuditManager') return { logAuditEvent: vi.fn(async (e: unknown) => { audit.push(e); }) };
        if (name === 'AuthManager') return authManager;
        return null;
      })
    };
    authManager.engine = engine;
    return engine;
  }
  function postFrom(page: string, userContext: Record<string, unknown> = { username: 'tess', roles: ['treasurer'], isAuthenticated: true }) {
    return {
      userContext, session: { username: 'tess' }, method: 'POST', ip: '203.0.113.7', originalUrl: '/api/forms/submit/x',
      get: (h: string) => (h.toLowerCase() === 'referer' ? `http://localhost${page}` : undefined)
    } as unknown as Request;
  }

  test('a person who holds the permission but is not fresh gets 403 with reauth back to their page, audited', async () => {
    const engine = engineWith({ permits: false, holds: true });
    const ctx = ApiContext.from(postFrom('/view/Books'), engine);
    const err = await ctx.requirePermission('ledger-adjust').catch((e: unknown) => e) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(403);
    // #2193: a script's refusal names its own prompt.
    expect(err.reauth).toMatch(/^\/auth\/reauth\?next=%2Fview%2FBooks&prompt=[0-9a-f]{32}$/);
    expect(err.message).toBe('A fresh sign-in is needed');
    expect(engine.audit).toHaveLength(1);
    expect(engine.audit[0]).toMatchObject({ eventType: 'reauth-prompt', resource: 'ledger-adjust' });
  });

  test('a delegated credential is refused outright: no reauth', async () => {
    const engine = engineWith({ permits: false, holds: true });
    const ctx = ApiContext.from(postFrom('/view/Books', { username: 'tess', roles: ['treasurer'], isAuthenticated: true, viaToken: { id: 't1' } }), engine);
    const err = await ctx.requirePermission('ledger-adjust').catch((e: unknown) => e) as ApiError;
    expect(err.status).toBe(403);
    expect(err.reauth).toBeUndefined();
  });

  test('someone who does not hold it gets the plain refusal, with no prompt recorded', async () => {
    const engine = engineWith({ permits: false, holds: false });
    const ctx = ApiContext.from(postFrom('/view/Books'), engine);
    const err = await ctx.requirePermission('ledger-adjust').catch((e: unknown) => e) as ApiError;
    expect(err.status).toBe(403);
    expect(err.message).toBe('Forbidden');
    expect(err.reauth).toBeUndefined();
    expect(engine.audit).toHaveLength(0);
  });
});

// ── #1431: enforceDeny(), the one refusal for a manager that asks the PDP itself ──

describe('#1431 ApiContext#enforceDeny() turns a deny decision into the refusal', () => {
  const deny = (reason: string) => ({ permit: false, applicable: true, reason });
  function engineWith(audit: unknown[] = []) {
    const authManager = {
      engine: null as unknown,
      askForFreshSignIn: vi.fn(function (this: unknown, ...a: Parameters<AuthManager['askForFreshSignIn']>) { return AuthManager.prototype.askForFreshSignIn.apply(this, a); }),
      // #2154: a page's form POST is kept to be redone after the prompt.
      stepUpReplays: new Map(),
      keepStepUpReplay(...a: unknown[]) { return (AuthManager.prototype as unknown as { keepStepUpReplay: (...x: unknown[]) => unknown }).keepStepUpReplay.apply(this, a); },
      recordReauth(...a: Parameters<AuthManager['recordReauth']>) { return AuthManager.prototype.recordReauth.apply(this as never, a); }
    };
    const engine = {
      audit,
      authManager,
      getManager: vi.fn((name: string) => {
        if (name === 'AuditManager') return { logAuditEvent: vi.fn(async (e: unknown) => { audit.push(e); }) };
        if (name === 'AuthManager') return authManager;
        return null;
      })
    };
    authManager.engine = engine;
    return engine;
  }
  function reqFor(userContext: Record<string, unknown>) {
    return {
      userContext, session: { username: String(userContext.username) }, method: 'POST', ip: '203.0.113.7', originalUrl: '/api/ledger/adjust',
      get: (h: string) => (h.toLowerCase() === 'referer' ? 'http://localhost/view/Books' : undefined)
    } as unknown as Request;
  }
  const tess = { username: 'tess', roles: ['treasurer'], isAuthenticated: true };

  test('an anonymous caller gets 401', async () => {
    const engine = engineWith();
    const ctx = ApiContext.from(reqFor({ ...ANONYMOUS_SUBJECT }), engine);
    const err = await ctx.enforceDeny('ledger-read', deny('policy_deny')).catch((e: unknown) => e) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(401);
    expect(err.message).toBe('Authentication required');
    expect(engine.authManager.askForFreshSignIn).not.toHaveBeenCalled();
  });

  test('a signed-in caller gets 403, no reauth', async () => {
    const engine = engineWith();
    const ctx = ApiContext.from(reqFor(tess), engine);
    const err = await ctx.enforceDeny('ledger-read', deny('default_deny')).catch((e: unknown) => e) as ApiError;
    expect(err.status).toBe(403);
    expect(err.message).toBe('Forbidden');
    expect(err.reauth).toBeUndefined();
    expect(engine.authManager.askForFreshSignIn).not.toHaveBeenCalled();
    expect(engine.audit).toHaveLength(0);
  });

  test('a step-up deny asks AuthManager: 403 with reauth, the prompt audited', async () => {
    const engine = engineWith();
    const req = reqFor(tess);
    const ctx = ApiContext.from(req, engine);
    const err = await ctx.enforceDeny('ledger-adjust', deny('step-up')).catch((e: unknown) => e) as ApiError;
    expect(engine.authManager.askForFreshSignIn).toHaveBeenCalledWith(req, req.userContext, 'ledger-adjust', 'json');
    expect(err.status).toBe(403);
    expect(err.message).toBe('A fresh sign-in is needed');
    // #2193: a script's refusal names its own prompt.
    expect(err.reauth).toMatch(/^\/auth\/reauth\?next=%2Fview%2FBooks&prompt=[0-9a-f]{32}$/);
    expect(engine.audit).toHaveLength(1);
    expect(engine.audit[0]).toMatchObject({ eventType: 'reauth-prompt', resource: 'ledger-adjust' });
  });

  test('#2360: an add-on\'s plain form post gets the page prompt (no script prompt id); a script\'s request keeps its own', async () => {
    const engine = engineWith();
    const form = Object.assign(reqFor(tess), { headers: { accept: 'text/html,application/xhtml+xml' } });
    const formErr = await ApiContext.from(form, engine).enforceDeny('ledger-adjust', deny('step-up')).catch((e: unknown) => e) as ApiError;
    expect(formErr.reauth).toBe('/auth/reauth?next=%2Fview%2FBooks');
    const script = Object.assign(reqFor(tess), { headers: { accept: 'application/json', 'x-requested-with': 'XMLHttpRequest' } });
    const scriptErr = await ApiContext.from(script, engine).enforceDeny('ledger-adjust', deny('step-up')).catch((e: unknown) => e) as ApiError;
    expect(scriptErr.reauth).toMatch(/&prompt=[0-9a-f]{32}$/);
  });

  test.each(['token_scope_deny', 'share_action_deny', 'proxy_scope_deny'])('a delegated-credential ceiling deny (%s) is a plain 403, never a reauth', async (reason) => {
    const engine = engineWith();
    const ctx = ApiContext.from(reqFor({ ...tess, viaToken: { id: 't1' } }), engine);
    const err = await ctx.enforceDeny('ledger-adjust', deny(reason)).catch((e: unknown) => e) as ApiError;
    expect(err.status).toBe(403);
    expect(err.message).toBe('Forbidden');
    expect(err.reauth).toBeUndefined();
    expect(engine.authManager.askForFreshSignIn).not.toHaveBeenCalled();
  });

  test('a step-up deny for a delegated credential is 403 with no reauth', async () => {
    const engine = engineWith();
    const ctx = ApiContext.from(reqFor({ ...tess, viaToken: { id: 't1' } }), engine);
    const err = await ctx.enforceDeny('ledger-adjust', deny('step-up')).catch((e: unknown) => e) as ApiError;
    expect(err.status).toBe(403);
    expect(err.reauth).toBeUndefined();
  });

  test('a record refusal is audited with the stored owner, and the actor under a proxy grant (#1823)', async () => {
    const engine = engineWith();
    const mom = { ...tess, username: 'mom', viaProxy: { kind: 'proxy', grantId: 'g1', actor: 'jim', scopes: ['phr-read'] } };
    const ctx = ApiContext.from(reqFor(mom), engine);
    const err = await ctx.enforceDeny('phr-read', { permit: false, applicable: true, reason: 'not-the-owner', policyIds: [] }, {
      type: 'phr-record', id: 'm1', owner: 'urn:uuid:mom', ownerUser: 'mom'
    }).catch((e: unknown) => e) as ApiError;
    expect(err.status).toBe(403);
    expect(engine.audit).toEqual([
      expect.objectContaining({
        eventType: 'authorization-deny',
        user: 'mom',
        actor: 'jim',
        action: 'phr-read',
        resource: 'm1',
        resourceType: 'phr-record',
        result: 'deny',
        reason: 'not-the-owner',
        metadata: expect.objectContaining({ owner: 'urn:uuid:mom', ownerUser: 'mom', delegated: 'proxy', proxyGrantId: 'g1' })
      })
    ]);
  });

  test('an allow decision is a programming error, never a silent pass', async () => {
    const engine = engineWith();
    const ctx = ApiContext.from(reqFor(tess), engine);
    const err = await ctx.enforceDeny('ledger-read', { permit: true, applicable: true, reason: 'policy_allow' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ApiError);
    expect(String(err)).toMatch(/allow decision/);
  });
});

// ── requireRole() ─────────────────────────────────────────────────────────────

// #1198: hasRole / requireRole are gone from ApiContext — a role name is not authority (docs/guides/security-developer-guide.md P2).

// ── #1667: the address travels with the context ─────────────────────────────

describe('#1667 ApiContext carries the request address', () => {
  test('reads it from the subject the middleware wrote', () => {
    const ctx = ApiContext.from(makeReq({ userContext: { ...ANONYMOUS_SUBJECT, ipAddress: '203.0.113.7' } as never }), mockEngine);
    expect(ctx.ipAddress).toBe('203.0.113.7');
  });

  test('undefined when the subject has none', () => {
    expect(ApiContext.from(makeReq(), mockEngine as never).ipAddress).toBeUndefined();
  });

  test('a job started from a forwarded ApiContext records the address', async () => {
    const { jobContextFromRequest } = await import('../JobContext');
    const ctx = ApiContext.from(makeReq({ userContext: { username: 'jim', roles: ['admin'], isAuthenticated: true, ipAddress: '203.0.113.7' } as never }), mockEngine);
    const job = jobContextFromRequest(ctx);
    expect(job).toMatchObject({ username: 'jim', origin: 'request', ipAddress: '203.0.113.7' });
  });
});
