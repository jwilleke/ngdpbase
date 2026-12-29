/**
 * #3323 (slice 1 of #2256): `PolicyInformationPoint.rolesFor(subject)` gives the
 * roles a request acts with and the roles step-up reads, worked out from the
 * identity and the facts the subject carries, never from a `roles` it carries.
 * Nothing calls it yet; these pin it to what app.ts and bearerAuth build today.
 */
import type { Request, Response } from 'express';
import PolicyInformationPoint from '../PolicyInformationPoint';
import { bearerAuth } from '../../middleware/bearerAuth';

const SCOPES = ['page-create', 'page-edit', 'page-read'];
const LEVELS: Record<string, number> = { admin: 2, 'user-admin': 2, editor: 1, 'vault-owner': 1, reader: 1 };


/** As AuthManager.rolesAtSignIn: a role whose level, capped at the account's cap, is above the sign-in steps down. */
function rolesAtSignIn(roles: readonly string[], aal: number, cap?: number): { kept: string[]; steppedDown: string[] } {
  const kept: string[] = [];
  const steppedDown: string[] = [];
  for (const r of roles) (Math.min(LEVELS[r] ?? 0, cap ?? 3) > aal ? steppedDown : kept).push(r);
  return { kept, steppedDown };
}

/** As AuthManager.subjectRoles. */
function subjectRoles(roles: readonly string[], aal: number, cap?: number): { roles: string[]; stepUpRoles?: string[] } {
  const held = rolesAtSignIn(roles, aal, cap);
  return { roles: held.kept, ...(held.steppedDown.length > 0 ? { stepUpRoles: [...roles] } : {}) };
}

function build(store: Record<string, string[]>, failReads = 0) {
  const reads: string[] = [];
  let failures = failReads;
  const creds: Record<string, { username: string; viaToken?: { id: string; name: string; scopes: string[]; aal?: 1 | 2 | 3 }; aal?: 1 | 2 | 3 }> = {
    'authentik-admin': { username: 'gus' },
    'ngdp_at_aal2': { username: 'gus', viaToken: { id: 't2', name: 'strong', scopes: SCOPES, aal: 2 } },
    'ngdp_at_noaal': { username: 'gus', viaToken: { id: 't0', name: 'old', scopes: SCOPES } },
    'oidc-aal2': { username: 'gus', viaToken: { id: 'oidc:g', name: 'app', scopes: SCOPES }, aal: 2 },
    'jwt-aal2': { username: 'gus', aal: 2 }
  };
  const managers: Record<string, unknown> = {
    ConfigurationManager: { getProperty: (key: string, d: unknown) => (key === 'ngdpbase.system.principal' ? 'system' : d) },
    UserManager: { getUser: (u: string) => Promise.resolve(store[u] ? { username: u, isActive: true } : null) },
    RoleManager: {
      resolveUserRoles: (_ctx: unknown, u: string) => {
        reads.push(u);
        if (failures-- > 0) return Promise.reject(new Error('role store unavailable'));
        return Promise.resolve([...(store[u] ?? [])]);
      },
      roleRequiredAal: () => LEVELS
    },
    AuthManager: {
      rolesAtSignIn,
      subjectRoles,
      getProviders: () => [{ id: 'authentik-bearer', acceptsBearer: true }, { id: 'agent-token', acceptsBearer: true }, { id: 'oidc-bearer', acceptsBearer: true }],
      authenticate: (_id: string, c: { token?: string }) => Promise.resolve(c.token && creds[c.token] ? { success: true, ...creds[c.token] } : { success: false }),
      aalCapFor: () => Promise.resolve(3)
    },
    PolicyDecisionPoint: { namesJob: () => false }
  };
  const engine = { getManager: (name: string) => managers[name] ?? null };
  const pip = new PolicyInformationPoint(engine);
  return { engine, pip, reads, rolesFor: (s: object | null | undefined) => pip.rolesFor(s) };
}

/** The subject bearerAuth builds today for this token, read off the request. */
async function bearerSubject(engine: { getManager(name: string): unknown }, pip: PolicyInformationPoint, token: string): Promise<{ username: string; roles: string[] }> {
  const req = {
    path: '/api/page/ingest', method: 'POST', ip: '127.0.0.1', headers: { authorization: 'Bearer ' + token },
    userContext: { username: 'Anonymous', roles: [], isAuthenticated: false }
  } as unknown as Request;
  const res = { status: () => res, json: () => res, setHeader: () => res } as unknown as Response;
  await bearerAuth(engine, pip as never)(req, res, () => undefined);
  const seen: unknown = req.userContext;
  return seen as { username: string; roles: string[] };
}

const signIn = (aal: 1 | 2) => ({ aal, factors: [] });

describe('#3323 rolesFor gives the roles app.ts gives a session today', () => {
  const store = { gus: ['admin', 'editor'], ann: ['admin', 'editor', 'vault-owner'] };

  test('an AAL1 sign-in holding an AAL2 role acts without it, and step-up reads every role', async () => {
    const { rolesFor } = build(store);
    const subject = { username: 'gus', roles: ['admin', 'editor'], isAuthenticated: true, signIn: signIn(1) };
    expect(await rolesFor(subject)).toEqual({ roles: ['editor'], stepUpRoles: ['admin', 'editor'] });
    const today = subjectRoles(store.gus, 1);
    expect(await rolesFor(subject)).toEqual({ roles: today.roles, stepUpRoles: today.stepUpRoles ?? today.roles });
  });

  test('an AAL2 sign-in keeps the AAL2 role', async () => {
    const { rolesFor } = build(store);
    expect(await rolesFor({ username: 'gus', roles: [], isAuthenticated: true, signIn: signIn(2) })).toEqual({ roles: ['admin', 'editor'], stepUpRoles: ['admin', 'editor'] });
  });

  test('a session from before sign-ins were recorded counts as AAL1', async () => {
    const { rolesFor } = build(store);
    expect(await rolesFor({ username: 'gus', roles: ['admin', 'editor'], isAuthenticated: true })).toEqual({ roles: ['editor'], stepUpRoles: ['admin', 'editor'] });
  });

  test('aalCap 1: an account with no way to AAL2 holds its AAL2 role at AAL1', async () => {
    const { rolesFor } = build(store);
    const subject = { username: 'gus', roles: ['admin', 'editor'], isAuthenticated: true, signIn: signIn(1), aalCap: 1 };
    expect(await rolesFor(subject)).toEqual({ roles: ['admin', 'editor'], stepUpRoles: ['admin', 'editor'] });
  });

  test('a proxy acts with the represented person\'s roles, held at the actor\'s sign-in', async () => {
    const { rolesFor } = build(store);
    const subject = {
      username: 'ann', roles: ['editor', 'vault-owner'], stepUpRoles: ['admin', 'editor', 'vault-owner'], isAuthenticated: true, signIn: signIn(1),
      viaProxy: { kind: 'proxy', grantId: 'g1', actor: 'gus', scopes: SCOPES }
    };
    const today = subjectRoles(store.ann, 1);
    expect(await rolesFor(subject)).toEqual({ roles: today.roles, stepUpRoles: today.stepUpRoles });
    expect(today.roles).toEqual(['editor', 'vault-owner']);
  });

  test('the roles come from the store, not from the subject', async () => {
    const { rolesFor } = build({ reader: ['reader'] });
    expect(await rolesFor({ username: 'reader', roles: ['admin'], isAuthenticated: true, signIn: signIn(2) })).toEqual({ roles: ['reader'], stepUpRoles: ['reader'] });
  });

  test('nobody, a visitor and a share visitor hold the anonymous roles', async () => {
    const { rolesFor } = build(store);
    const anonymous = { roles: ['anonymous'], stepUpRoles: ['anonymous'] };
    expect(await rolesFor(null)).toEqual(anonymous);
    expect(await rolesFor({ username: 'Anonymous', roles: ['anonymous'], isAuthenticated: false })).toEqual(anonymous);
    expect(await rolesFor({ username: 'Anonymous', roles: ['anonymous'], isAuthenticated: false, viaShare: { shareId: 's1' } })).toEqual(anonymous);
  });

  test('an account that is gone holds the anonymous roles', async () => {
    const { rolesFor } = build(store);
    expect(await rolesFor({ username: 'left', roles: ['admin'], isAuthenticated: true, signIn: signIn(2) })).toEqual({ roles: ['anonymous'], stepUpRoles: ['anonymous'] });
  });

  test('a job resolves the roles its account holds now', async () => {
    const { rolesFor } = build(store);
    expect(await rolesFor({ username: 'gus', isAuthenticated: true, resolveRolesNow: true })).toEqual({ roles: ['admin', 'editor'], stepUpRoles: ['admin', 'editor'] });
  });
});

describe('#3323 rolesFor gives the roles bearerAuth gives a credential today', () => {
  const store = { gus: ['admin', 'user-admin', 'editor', 'vault-owner'] };
  const cases: Array<[string, string, string[]]> = [
    ['a bearer JWT with no level (#3035)', 'authentik-admin', ['editor', 'vault-owner']],
    ['an agent token made at AAL2', 'ngdp_at_aal2', ['editor', 'vault-owner']],
    ['an agent token made before its level was stored', 'ngdp_at_noaal', ['editor', 'vault-owner']],
    ['an OIDC access token at AAL2', 'oidc-aal2', ['editor', 'vault-owner']],
    ['a bearer JWT that carries AAL2 and no agent token', 'jwt-aal2', ['admin', 'user-admin', 'editor', 'vault-owner']]
  ];
  test.each(cases)('%s', async (_name, token, expected) => {
    const { engine, pip, rolesFor } = build(store);
    const subject = await bearerSubject(engine, pip, token);
    expect(subject.roles).toEqual(expected);
    expect(await rolesFor(subject)).toEqual({ roles: expected, stepUpRoles: expected });
  });
});

describe('#3323 rolesFor reads the store once per subject object', () => {
  test('a second call for the same subject object does not read the role store again', async () => {
    const { rolesFor, reads } = build({ gus: ['admin', 'editor'] });
    const subject = { username: 'gus', roles: [], isAuthenticated: true, signIn: signIn(2) };
    await rolesFor(subject);
    await rolesFor(subject);
    expect(reads).toEqual(['gus']);
  });

  test('a read that fails is not kept: the next call for the same subject object reads again', async () => {
    const { rolesFor, reads } = build({ gus: ['admin', 'editor'] }, 1);
    const subject = { username: 'gus', roles: [], isAuthenticated: true, signIn: signIn(2) };
    await expect(rolesFor(subject)).rejects.toThrow('role store unavailable');
    expect((await rolesFor(subject)).roles).toEqual(['admin', 'editor']);
    expect(reads).toEqual(['gus', 'gus']);
  });

  test('a new subject object after the role is removed reads the store again and loses the role', async () => {
    const store: Record<string, string[]> = { gus: ['admin', 'editor'] };
    const { rolesFor, reads } = build(store);
    const first = { username: 'gus', roles: [], isAuthenticated: true, signIn: signIn(2) };
    expect((await rolesFor(first)).roles).toEqual(['admin', 'editor']);
    store.gus = ['editor'];
    expect((await rolesFor(first)).roles).toEqual(['admin', 'editor']);
    const next = { username: 'gus', roles: [], isAuthenticated: true, signIn: signIn(2) };
    expect((await rolesFor(next)).roles).toEqual(['editor']);
    expect(reads).toEqual(['gus', 'gus']);
  });
});
