/**
 * Who asked for a background job, and from where (#631).
 *
 * A job runs after its request has returned, so nothing about the request
 * survives unless it is carried deliberately. `BackgroundJobManager.enqueue()`
 * took a job id and nothing else, so the identity of whoever pressed the button
 * was discarded at the call site — `WikiRoutes` logged
 * `Page reindex requested by: jim` on one line and threw the name away on the
 * next. The audit log, which #1148/#1149/#1150/#1156/#1158/#1138 exist to make
 * trustworthy, could not say who reindexed anything.
 *
 * __Identity and provenance travel; authority does not.__ This carries who
 * asked, from what origin, and whether a delegated token was involved. It
 * deliberately does NOT carry resolved roles. A reindex enqueued at 09:00 and
 * running at 09:12 must not authorise against 09:00's roles — demote or delete
 * the user in between and the job would keep rights they no longer hold. That
 * is the same reasoning `app.ts` gives for agent tokens: *"roles are resolved
 * live per request — a token never carries a snapshot."*
 *
 * So a job that needs to make a permission decision asks for the permission at
 * the moment of the decision, from `username`, via {@link toPermissionSubject}.
 * The question is always a permission (P2); roles are lists policy refers to,
 * carried by nothing and gating nothing.
 *
 * __This is a deliberate reduction, which is the thing #1164 punished.__ The
 * difference is that there it was accidental: `AttachmentManager` rebuilt a
 * subject from three fields and silently dropped `viaToken` while believing it
 * forwarded everything. Here the reduction happens in exactly one place, losing
 * roles is the point, and __`viaToken` must survive it__ — otherwise a job
 * enqueued by a token-bearing request escapes the agent-token ceiling simply by
 * becoming asynchronous.
 */

import type { JobSubject, AgentTokenGrant, ProxyClaim } from '../managers/UserManager.js';
import type { ShareGrant } from '../types/Share.js';
import { effectiveAal, toAal } from '../utils/policyAttributes.js';
import { carryMark, isCoreMinted, markJobContext } from './coreMint.js';

/**
 * Where the work came from.
 *
 * Every origin is a caller; none of them is "a person" as far as this type is
 * concerned. `request` acts for an identity the session authenticated — which
 * may itself be an agent token acting under a delegation. The rest are the
 * server acting for itself, and they are named for that reason rather than
 * defaulting to anonymous: `schedule` and `boot` run as the system principal
 * (#631, env-owned identity, authority resolved through policy like any other
 * caller), and `operator` is a command line.
 */
export type JobOrigin = 'request' | 'schedule' | 'boot' | 'operator';

/** The identity a background job runs under. Flat, and serialisable by construction. */
export interface JobContext {
  /** Who asked. The system principal for the origins where the server acts for itself. */
  username: string;
  /** From what context the work was requested. */
  origin: JobOrigin;
  /**
   * The agent token the requesting call arrived with, when it did.
   *
   * Carried so a job cannot outrun the ceiling that capped the request. Whether
   * a token-triggered job may run at all is #1173's decision — this makes the
   * question answerable rather than invisible.
   */
  viaToken?: AgentTokenGrant;
  /** The share the requesting call presented, when it did (#1222). Carried for the same reason. */
  viaShare?: ShareGrant;
  /**
   * The proxy grant the requesting call acted under, when it did (#1762). Carried for the same reason: a job never runs as the represented user unbounded.
   * Never with its `keyHandle` (#2047): a job carries no key of any kind, so it reaches no key copy and none is written to a run record ({@link withoutKeyHandle}).
   */
  viaProxy?: ProxyClaim;
  /** The address the requesting call came from (#1179), when there was one. Provenance for the record. */
  ipAddress?: string;
  /**
   * The assurance level (1 to 3) of the requester's session when the work was
   * requested (#2261), which is the job's `subject:aal` whenever it runs. Taken
   * from the requester's own session or token, never from an argument, so it
   * cannot exceed it. Absent for work no session asked for (boot, a schedule,
   * the command line) and for a job requested before it was stored: its
   * `subject:aal` is missing and a condition on it fails closed.
   */
  aal?: 1 | 2 | 3;
  /** ISO 8601. When the work was requested, not when it ran. */
  requestedAt: string;
  /** Why, for origins with no person to ask. Free text, for the audit record. */
  reason?: string;
  /**
   * The scheduled job this run acts as (#1999): its id. Set by
   * BackgroundJobManager on a scheduled slot's context, never on a run
   * started by hand. When a policy names the job (`{ "type": "job", "value":
   * "<id>" }`), its decisions are made as `job:<id>`, holding only what such
   * policies grant; when none does, as the system principal, as before. Only
   * the system principal's context can act as a job.
   */
  job?: string;
  /**
   * The run this context is handed to (#1920), set by the job manager on the
   * context a run receives and never by a caller: it names the run whose pass
   * to its owner's sealed vault `dekFor` looks up. An id, not a key.
   * `jobContextFromRequest` never copies it from a request.
   */
  runId?: string;
  /**
   * The add-on whose host minted this context (#2259): `host.systemContext` and
   * `host.jobContextFromSystem` set it, nothing in core does. It is the system
   * principal for lookups, but the page door lets it change only a page the
   * add-on authors, never create one or act for a user, and a vault never admits
   * it. A context carrying it is never a system job.
   */
  addon?: string;
}

/** The shape a request-bound context exposes; both WikiContext and ApiContext satisfy it. */
export interface RequestIdentity {
  username?: string | null;
  /** With `signIn`, `aalCap` and `viaToken`, what the level the job stores is read from (#2261). */
  isAuthenticated?: boolean;
  signIn?: { aal?: unknown } | null;
  aalCap?: number;
  viaToken?: AgentTokenGrant;
  viaShare?: ShareGrant;
  viaProxy?: ProxyClaim;
  ipAddress?: string;
  /** An `ApiContext` holds the request's subject here, a `WikiContext` as `userContext`: the level is read from that, not from the wrapper (#2287). */
  subject?: object | null;
  userContext?: object | null;
  /** A `JobContext` handed back in: it already holds the level its requester's session had. */
  origin?: unknown;
  requestedAt?: unknown;
  aal?: unknown;
  /** The add-on stamp of a `JobContext` handed back in: it stays on the context derived from it (#2259). */
  addon?: unknown;
}

/**
 * The username a request-origin job carries when the request had no identity.
 *
 * Anonymous, and deliberately NOT the system principal. This used to default
 * to `'System'`, which was harmless while `'System'` named nobody. Under #631
 * the principal is a configured name that resolves to the `admin` role, so a
 * route that enqueued work without a `userContext` would have run that work
 * as the system principal — a bypass reached by forgetting an argument. A
 * missing identity is a visitor; nothing more.
 */
export const ANONYMOUS_USERNAME = 'Anonymous';

/**
 * Derive a job context from the request that triggered the work.
 *
 * Takes the identity a route already holds — `req.userContext`, an
 * `ApiContext`, or a `WikiContext`'s `userContext` — rather than a username
 * string, so `viaToken` comes along instead of being dropped.
 */
export function jobContextFromRequest(
  identity: RequestIdentity | null | undefined,
  now: Date = new Date()
): JobContext {
  return markJobContext({
    username: identity?.username ?? ANONYMOUS_USERNAME,
    origin: 'request' as const,
    ...aalOf(identity),
    ...(identity?.viaToken ? { viaToken: identity.viaToken } : {}),
    ...(identity?.viaShare ? { viaShare: identity.viaShare } : {}),
    ...(identity?.viaProxy ? { viaProxy: proxyClaimForJob(identity.viaProxy) } : {}),
    ...(identity?.ipAddress ? { ipAddress: identity.ipAddress } : {}),
    // A context an add-on's host minted stays the add-on's when work is derived from it (#2259).
    ...(typeof identity?.addon === 'string' ? { addon: identity.addon } : {}),
    requestedAt: now.toISOString()
  });
}

/**
 * The level the requester's session or token has right now (#2261), as a field
 * to store with the job; nothing when it has none. Read from the granting
 * session's own subject whatever the caller passed (#2287): a request's subject
 * as is, an `ApiContext`'s `subject`, a `WikiContext`'s `userContext`, or a
 * `JobContext` handed back in, whose stored level is kept as it is.
 */
function aalOf(identity: RequestIdentity | null | undefined): { aal?: 1 | 2 | 3 } {
  if (!identity) return {};
  if (typeof identity.origin === 'string' && typeof identity.requestedAt === 'string') {
    const kept = toAal(identity.aal);
    return kept ? { aal: kept } : {};
  }
  const wrapped = identity.subject ?? identity.userContext;
  const aal = effectiveAal(wrapped && typeof wrapped === 'object' ? (wrapped) : identity);
  return aal ? { aal } : {};
}

/** The proxy claim without its key handle (#2047): the actor, grant and scopes stay for the ceiling and the record. */
function proxyClaimForJob(claim: ProxyClaim): ProxyClaim {
  const { keyHandle: _dropped, ...kept } = claim;
  return kept;
}

/**
 * A job context with no key handle in it (#2047). `jobContextFromRequest`
 * already leaves the handle out; the job manager also passes every context it
 * stores through this, so a context built by hand cannot carry a key copy's
 * handle into a job or onto disk.
 */
export function withoutKeyHandle(ctx: JobContext): JobContext {
  if (ctx.viaProxy?.keyHandle === undefined) return ctx;
  const copy = { ...ctx, viaProxy: proxyClaimForJob(ctx.viaProxy) };
  // The copy is core's own only when what it was copied from was (#2738): stripping a handle must not turn a literal into a context.
  return isCoreMinted(ctx) ? markJobContext(copy) : copy;
}

/**
 * The same context with another stated reason, for work a job does one piece at
 * a time and wants each piece on the record (#3382): the feeds poll fetches
 * many sources under one job context and names the source in each.
 *
 * A copy is a new object, and core's mark does not copy (#2738), so the copy is
 * core's own only when what it was copied from was: a literal stays a literal
 * with a reason, and no call turns one into a context core made.
 */
export function withReason(ctx: JobContext, reason: string): JobContext {
  const copy = { ...ctx, reason };
  return isCoreMinted(ctx) ? markJobContext(copy) : copy;
}

/**
 * A request-origin context that also says why (#1179).
 *
 * For an act inside a request that has no subject of its own yet, or acts for
 * someone other than the caller: self-registration (the new account is the
 * identity, the reason says so), an identity provider provisioning an account
 * (the system principal is the identity, the reason names the provider), a
 * sign-in refreshing login statistics. The reason is mandatory for the same
 * cause as in `jobContextFromSystem`: an act that cannot say why is the one an
 * assessor asks about.
 */
export function jobContextFromRequestWithReason(
  identity: RequestIdentity | null | undefined,
  reason: string,
  now: Date = new Date()
): JobContext {
  return markJobContext({ ...jobContextFromRequest(identity, now), reason });
}

/**
 * An operator acting from the command line (#1179) — `scripts/restart-audit-chain.ts`
 * and its kind. There is a person, named on the command, and no request; the
 * origin says so, and the reason is the command's own.
 */
export function jobContextFromOperator(username: string, reason: string, now: Date = new Date()): JobContext {
  return markJobContext({ username, origin: 'operator', reason, requestedAt: now.toISOString() });
}

/**
 * A job with no person behind it — boot, a schedule, a retention pass.
 *
 * `systemPrincipal` is the name configured in `.env` as `NGDPBASE_SYSTEM_USER`
 * (#631), read through `PolicyInformationPoint.systemPrincipalName()`. It is a mandatory
 * positional argument rather than a constant here because this module is flat
 * and engine-free by design, and a hardcoded `'System'` would be a second
 * source of truth for a value the environment owns — one that silently names
 * nobody the moment an operator picks a different name.
 *
 * `reason` is required rather than optional. An ownerless action that cannot
 * say why it happened is the thing an assessor asks about, and a default would
 * be filled in by nobody. This is the constructor #1173 needs in order to
 * delete the `hasPermission` string overload: once it exists, every caller has
 * a context to pass, including code that runs with no request at all.
 */
export function jobContextFromSystem(systemPrincipal: string, reason: string, now: Date = new Date()): JobContext {
  return markJobContext({
    username: systemPrincipal,
    origin: 'boot' as const,
    requestedAt: now.toISOString(),
    reason
  });
}

/**
 * Boot work done in one user's own vaults, on that user's behalf (#1815) —
 * the start-up vault upgrades. The job carries the owner's username, so the
 * vault container rule admits it as it admits any job carrying who asked, and
 * what it may do there is the owner's own rights, resolved by policy when
 * each write is decided. Never the system principal, which no vault admits.
 * Like every job it carries no key, so an encrypted vault stays closed to it.
 */
export function jobContextForOwner(owner: string, reason: string, now: Date = new Date()): JobContext {
  return markJobContext({ username: owner, origin: 'boot', requestedAt: now.toISOString(), reason });
}

/** As {@link jobContextFromSystem}, for work started by a timer rather than at boot. */
export function jobContextFromSchedule(systemPrincipal: string, reason: string, now: Date = new Date()): JobContext {
  return markJobContext({ ...jobContextFromSystem(systemPrincipal, reason, now), origin: 'schedule' });
}

/**
 * The subject for a permission check made *by* this job.
 *
 * `roles` is deliberately absent for EVERY origin, and the PDP (`permits`)
 * resolves them from the username at decision time — which is what makes the
 * answer current rather than a replay of enqueue time. For a request-origin
 * job that is the requester's current roles. For a boot or schedule job the
 * username is the system principal named in `.env` (#631), and it resolves to
 * the roles `ngdpbase.system.roles` declares for it — `admin` by default —
 * through the same policy door as everyone else (P2). No roles ride along in
 * the context, so there is nothing here for a caller to widen.
 *
 * `viaToken` IS carried, so a job triggered through a delegated token is still
 * held to that token's scopes.
 */
export function toPermissionSubject(ctx: JobContext): JobSubject {
  // The subject is core's own only when the context it came from was (#3116).
  return carryMark(ctx, {
    username: ctx.username,
    isAuthenticated: true,
    // #1212: said on purpose. "Roles absent" used to be the signal, and the
    // type could not tell that from a caller that forgot them.
    resolveRolesNow: true,
    ...(ctx.viaToken ? { viaToken: ctx.viaToken } : {}),
    ...(ctx.viaShare ? { viaShare: ctx.viaShare } : {}),
    ...(ctx.viaProxy ? { viaProxy: ctx.viaProxy } : {}),
    // #1999: the job a scheduled run acts as, for the PIP to resolve.
    ...(ctx.job ? { job: ctx.job } : {}),
    // #2261: the level stored when it was requested, for `subject:aal`.
    ...(ctx.aal ? { grantedAal: ctx.aal } : {})
  });
}

/** One line for a log or an audit record: who, from where, and how. */
export function describeJobContext(ctx: JobContext): string {
  const via = ctx.viaToken ? ` via token ${ctx.viaToken.id} ("${ctx.viaToken.name}")` : '';
  const why = ctx.reason ? ` — ${ctx.reason}` : '';
  return `${ctx.username} (${ctx.origin})${via}${why}`;
}
