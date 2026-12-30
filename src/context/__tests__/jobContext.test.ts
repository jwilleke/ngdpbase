/**
 * #631 — a background job now says who asked for it, and from where.
 *
 * `BackgroundJobManager.enqueue(jobId)` took a job id and nothing else, so the
 * identity of whoever triggered the work was discarded at the call site:
 * `WikiRoutes` logged `Page reindex requested by: jim` on one line and threw
 * the name away on the next. All three jobs reached the audit log with nobody
 * attached, while `Security-auditing.md` marked Attribution "already met".
 *
 * The contract these tests hold is narrow and deliberate:
 *
 * - identity and provenance TRAVEL — who, from where, and via which token;
 * - authority does NOT — resolved roles are absent, because a job runs later
 *   and must not authorise against roles as they were when the button was
 *   pressed (the same reasoning `app.ts` gives for agent tokens).
 *
 * The system principal is a NAME from `.env` (`NGDPBASE_SYSTEM_USER`), passed
 * in by whoever builds a boot or schedule context. This module never knows the
 * name itself — a hardcoded `'System'` would be a second source of truth for a
 * value the environment owns.
 */
import {
  jobContextFromRequest,
  jobContextFromSystem,
  jobContextFromSchedule,
  jobContextFromOperator,
  jobContextForOwner,
  jobContextFromRequestWithReason,
  toPermissionSubject,
  describeJobContext,
  withoutKeyHandle,
  withReason,
  ANONYMOUS_USERNAME
} from '../JobContext';
import { actorOf, isJobContext } from '../ActorContext';
import { markJobContext } from '../coreMint';

const at = new Date('2026-09-02T10:00:00.000Z');
const token = { id: 'tok-1', name: 'reader', scopes: ['page-read'] };
const SYSTEM = 'svc-ngdpbase';

describe('#631 — derived from the request that triggered the work', () => {
  test('carries the username and marks the origin', () => {
    const ctx = jobContextFromRequest({ username: 'jim' }, at);
    expect(ctx.username).toBe('jim');
    expect(ctx.origin).toBe('request');
    expect(ctx.requestedAt).toBe('2026-09-02T10:00:00.000Z');
  });

  test('viaToken SURVIVES the reduction', () => {
    // The load-bearing assertion. A job enqueued by a token-bearing request
    // would otherwise escape the agent-token ceiling simply by becoming
    // asynchronous — the token is gone the moment the request returns.
    // Dropping roles here is the point; dropping this is the #1164 defect.
    const ctx = jobContextFromRequest({ username: 'jim', viaToken: token }, at);
    expect(ctx.viaToken).toEqual(token);
  });

  test('the add-on stamp SURVIVES the reduction (#2259)', () => {
    // ImportManager derives its job context from the one it is handed. A stamped
    // system context that lost its stamp here would come back as the system job.
    const stamped = { ...jobContextFromSystem(SYSTEM, 'x', at), addon: 'ledger' };
    expect(jobContextFromRequest(stamped, at).addon).toBe('ledger');
  });

  test('a request that no add-on touched carries no stamp (#2259)', () => {
    expect('addon' in jobContextFromRequest({ username: 'jim' }, at)).toBe(false);
  });

  test('a request without a token carries none, rather than an empty one', () => {
    const ctx = jobContextFromRequest({ username: 'jim' }, at);
    expect('viaToken' in ctx).toBe(false);
  });

  test('resolved roles do NOT travel', () => {
    // A reindex enqueued at 09:00 and running at 09:12 must not authorise
    // against 09:00's roles. Demote the user in between and the job would keep
    // rights they no longer hold.
    const ctx = jobContextFromRequest(
      { username: 'jim', roles: ['admin'] }, at
    ) as Record<string, unknown>;
    expect('roles' in ctx).toBe(false);
  });

  test('an absent identity becomes Anonymous — NEVER the system principal', () => {
    // This used to default to 'System'. Harmless while 'System' named nobody;
    // under #631 the principal is a configured name that resolves to admin, so
    // a route that enqueued work without a userContext would have run it as
    // the system principal — a bypass reached by forgetting an argument.
    expect(jobContextFromRequest(null, at).username).toBe(ANONYMOUS_USERNAME);
    expect(jobContextFromRequest(undefined, at).username).toBe(ANONYMOUS_USERNAME);
    expect(ANONYMOUS_USERNAME).toBe('Anonymous');
  });
});

describe('#631 — standing on its own, with no request', () => {
  test('a system context names the configured principal and says why', () => {
    // This is the constructor #1173 needs: once it exists, EVERY caller has a
    // context to pass, so `hasPermission`'s username-string overload has no
    // remaining justification.
    const ctx = jobContextFromSystem(SYSTEM, 'nightly retention', at);
    expect(ctx.username).toBe(SYSTEM);
    expect(ctx.origin).toBe('boot');
    expect(ctx.reason).toBe('nightly retention');
  });

  test('a scheduled context differs only in origin', () => {
    const ctx = jobContextFromSchedule(SYSTEM, 'hourly reindex', at);
    expect(ctx.username).toBe(SYSTEM);
    expect(ctx.origin).toBe('schedule');
    expect(ctx.reason).toBe('hourly reindex');
  });

  test('the name is whatever the caller was given — nothing here invents one', () => {
    // No default: a hardcoded name would be a second source of truth for a
    // value .env owns, and would silently name nobody once an operator picked
    // a different one.
    expect(jobContextFromSystem('other-name', 'because').username).toBe('other-name');
  });

  test('reason is required by the signature, not optional', () => {
    // An ownerless action that cannot say why it happened is what an assessor
    // asks about. Compile-time, so this asserts the runtime half only.
    expect(jobContextFromSystem(SYSTEM, 'because').reason).toBeTruthy();
  });
});

describe('#631 — asking a permission question later', () => {
  test('the subject omits roles so they are resolved fresh', () => {
    const subject = toPermissionSubject(jobContextFromRequest({ username: 'jim' }, at));
    expect(subject.username).toBe('jim');
    expect('roles' in subject).toBe(false);
    expect(subject.resolveRolesNow).toBe(true);   // #1212: said on purpose, not implied by absence
    expect(subject.isAuthenticated).toBe(true);
  });

  test('the subject still carries the token, so the ceiling applies', () => {
    // Without this a token-triggered job would ask permission questions as its
    // owner, unrestricted — exactly the #1164 vulnerability, reached by a
    // different route.
    const subject = toPermissionSubject(
      jobContextFromRequest({ username: 'jim', viaToken: token }, at)
    );
    expect(subject.viaToken).toEqual(token);
  });

  test('a system subject carries the name and NO roles — authority is resolved at the decision', () => {
    // The principal's roles live in the catalog (ngdpbase.system.roles) and are
    // read by UserManager when the question is asked. Nothing rides along in
    // the context for a caller to widen, and a person who registered the same
    // name cannot exist (the name is reserved in createUser).
    for (const ctx of [jobContextFromSystem(SYSTEM, 'boot', at), jobContextFromSchedule(SYSTEM, 'retention', at)]) {
      const subject = toPermissionSubject(ctx);
      expect(subject.username).toBe(SYSTEM);
      expect('roles' in subject).toBe(false);
      expect(subject.resolveRolesNow).toBe(true);   // #1212: said on purpose, not implied by absence
      expect(subject.isAuthenticated).toBe(true);
      expect('viaToken' in subject).toBe(false);
    }
  });
});

describe('#631 — the audit line', () => {
  test('names who, from where, and how', () => {
    expect(describeJobContext(jobContextFromRequest({ username: 'jim', viaToken: token }, at)))
      .toBe('jim (request) via token tok-1 ("reader")');
  });

  test('a system job says why instead', () => {
    expect(describeJobContext(jobContextFromSystem(SYSTEM, 'retention pass', at)))
      .toBe('svc-ngdpbase (boot) — retention pass');
  });
});

/**
 * #2047 — a job carries no key handle. A proxy's claim keeps who acted, the
 * grant and its scopes, for the ceiling and the record; its `keyHandle` (where
 * the session's key copy is held) never reaches the job.
 *
 * Sabotaged once each (then restored): `jobContextFromRequest` copying
 * `viaProxy` whole — the first test went red; `withoutKeyHandle` returning
 * its input — the second went red.
 */
describe('#2047 — a proxy-enqueued job carries no key handle', () => {
  const claim = { kind: 'proxy' as const, grantId: 'grant-1', actor: 'jim', scopes: ['page-read', 'vault-proxy'], keyHandle: 'h-jim' };

  test('jobContextFromRequest drops the handle and keeps the rest of the claim', () => {
    const ctx = jobContextFromRequest({ username: 'mom', viaProxy: claim, ipAddress: '192.0.2.1' });
    expect(ctx.viaProxy).toEqual({ kind: 'proxy', grantId: 'grant-1', actor: 'jim', scopes: ['page-read', 'vault-proxy'] });
    expect(JSON.stringify(ctx)).not.toContain('h-jim');
    // The source claim is not changed: the request still holds its copy.
    expect(claim.keyHandle).toBe('h-jim');
    // The record still names both users.
    const who = actorOf(ctx);
    expect(who.user).toBe('mom');
    expect(who.actor).toBe('jim');
    expect(who.metadata).toEqual(expect.objectContaining({ delegated: 'proxy', proxyGrantId: 'grant-1' }));
  });

  test('withoutKeyHandle strips a handle from a context built by hand, and leaves others as they are', () => {
    const byHand = { username: 'mom', origin: 'request' as const, requestedAt: new Date(0).toISOString(), viaProxy: claim };
    expect(withoutKeyHandle(byHand).viaProxy).not.toHaveProperty('keyHandle');
    expect(withoutKeyHandle(byHand).viaProxy?.actor).toBe('jim');
    const plain = jobContextFromRequest({ username: 'jim' });
    expect(withoutKeyHandle(plain)).toBe(plain);
  });
});

describe('#2738 a job context is one core made', () => {
  const keyed = { keyHandle: 'h', actor: 'a', grantId: 'g', scopes: [] } as never;

  test('a literal with origin and requestedAt is not a job context', () => {
    expect(isJobContext({ username: 'alice', origin: 'request', requestedAt: new Date().toISOString() })).toBe(false);
  });

  test('every constructor core has makes one', () => {
    expect(isJobContext(jobContextFromRequest({ username: 'jim', isAuthenticated: true }))).toBe(true);
    expect(isJobContext(jobContextFromSystem('svc', 'a reason'))).toBe(true);
    expect(isJobContext(jobContextFromSchedule('svc', 'a reason'))).toBe(true);
    expect(isJobContext(jobContextFromOperator('jim', 'a reason'))).toBe(true);
    expect(isJobContext(jobContextForOwner('jim', 'a reason'))).toBe(true);
    expect(isJobContext(jobContextFromRequestWithReason({ username: 'jim' }, 'a reason'))).toBe(true);
  });

  test('a spread copy by someone else is not one: the mark does not travel with the fields', () => {
    expect(isJobContext({ ...jobContextFromRequest({ username: 'jim' }), username: 'alice' } as never)).toBe(false);
  });

  test('withoutKeyHandle on one core made strips the handle and stays one core made', () => {
    const real = markJobContext({ ...jobContextFromRequest({ username: 'jim' }), viaProxy: keyed });
    const stripped = withoutKeyHandle(real);
    expect(stripped.viaProxy?.keyHandle).toBeUndefined();
    expect(isJobContext(stripped)).toBe(true);
  });

  test('withoutKeyHandle does not make one of a literal: it cannot launder a forgery', () => {
    const literal = { username: 'alice', origin: 'request' as const, requestedAt: new Date().toISOString(), viaProxy: keyed };
    expect(isJobContext(withoutKeyHandle(literal))).toBe(false);
  });

  test('withReason on one core made sets the reason and stays one core made (#3382)', () => {
    const real = { ...jobContextFromSchedule('svc', 'the poll'), job: 'feeds.poll' };
    markJobContext(real);
    const reasoned = withReason(real, "fetch feed 'a'");
    expect(reasoned).toMatchObject({ username: 'svc', origin: 'schedule', job: 'feeds.poll', reason: "fetch feed 'a'" });
    expect(reasoned).not.toBe(real);
    expect(isJobContext(reasoned)).toBe(true);
    expect(real.reason).toBe('the poll');
  });

  test('withReason does not make one of a literal: it cannot launder a forgery (#3382)', () => {
    const literal = { username: 'alice', origin: 'request' as const, requestedAt: new Date().toISOString() };
    const reasoned = withReason(literal, 'looks legitimate');
    expect(reasoned.reason).toBe('looks legitimate');
    expect(isJobContext(reasoned)).toBe(false);
  });
});
