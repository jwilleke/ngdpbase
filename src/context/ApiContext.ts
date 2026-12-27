'use strict';

/**
 * ApiContext — Lightweight request context for API route handlers.
 *
 * Parallel to WikiContext (used for page rendering), ApiContext provides a
 * clean, typed, consistent object for addon and core API routes. It replaces
 * scattered access to `req.userContext`, `req.session`, and engine managers.
 *
 * Usage:
 *   import { ApiContext, ApiError, sendApiError } from '../../../dist/src/context/ApiContext.js';
 *   import { plainRouteError } from '../../../dist/src/utils/plainRouteError.js';
 *
 *   router.post('/reservations', async (req, res) => {
 *     try {
 *       const ctx = ApiContext.from(req, engine);
 *       await ctx.requirePermission('page-edit');
 *       const username = ctx.actingUsername();
 *       // ...
 *     } catch (err) {
 *       if (err instanceof ApiError) return sendApiError(res, err);
 *       // A plain sentence for the person; the full error goes to the server log (#2494).
 *       res.status(500).json({ error: plainRouteError(req, err, 'The reservation could not be made. Try again in a moment.') });
 *     }
 *   });
 */

import type { Request, Response } from 'express';
// #1665: the Request augmentation (req.userContext, req.session). Imported here so the
// emitted ApiContext.d.ts carries it to every add-on that typechecks against dist/.
import '../types/express.js';
import { BaseContext } from './BaseContext.js';
import type { WikiEngine } from '../types/WikiEngine.js';
import type { AgentTokenGrant, PermissionSubject, ProxyClaim } from '../managers/UserManager.js';
import type { ShareGrant } from '../types/Share.js';
import { answeredWithPage, stepUpModeFor, type ReauthMode, type FreshSignInAnswer } from '../managers/AuthManager.js';
import { STEP_UP_REASON, type Decision } from '../types/Policy.js';
import { CONSENT_PATH } from '../types/Consent.js';
import { actorOf } from './ActorContext.js';
import { AUDIT_EVENT } from '../utils/auditEventNames.js';
import { recordAuditEvent, type AuditEventSink } from '../utils/auditEvents.js';
import type { OwnedAuditResource } from '../security/ownedRecords.js';

// ── ApiError ────────────────────────────────────────────────────────────────

/**
 * Thrown by ApiContext guard methods (requirePermission, actingUsername).
 * Route handlers should catch this and forward `status` to `res.status()`.
 */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /**
     * For a step-up refusal (#1745): where the person re-authenticates,
     * returning to the page they were on. Send it with the 403 so the page can
     * offer the way forward, as core routes do (`{ error, reauth }`).
     */
    public readonly reauth?: string,
    /**
     * For a refusal because the user has documents to accept (#2027): this
     * site's consent prompt, returning to the page they were on. Sent with
     * the 403 as `consent`; a page is redirected there.
     */
    public readonly consent?: string
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/**
 * Send a refusal — the one way it reaches the client, from core routes and
 * every add-on route alike (#1749). JSON is `{ success: false, error, reauth? }`;
 * text is the message, then where to sign in again for a step-up refusal.
 * `page` is for a link the user followed or a form they sent in the browser:
 * a step-up refusal redirects to the re-authenticate page, a consent refusal
 * to the consent prompt (#2027), a 401 to sign-in (returning here), anything
 * else is the message as text. `download` (a link to a file) is answered as
 * `page`, and so is `form` (#2360), which a plain form post gets and a script's request does not. JSON carries the consent link as `consent`. A route never writes its own refusal:
 * the step-up `reauth` is easy to drop. #2360: a step-up refusal of a browser's plain form
 * post is a `page` answer even where the route asked for JSON, so the person is sent to the
 * prompt, never shown the JSON; a script's request still gets it.
 */
export function sendApiError(res: Response, err: ApiError, mode: ReauthMode = 'json'): void {
  // Only this site's re-authenticate page: an add-on's ApiError cannot send the person elsewhere.
  const reauth = typeof err.reauth === 'string' && err.reauth.startsWith('/auth/reauth?') ? err.reauth : undefined;
  // Likewise only this site's consent prompt.
  const consent = typeof err.consent === 'string' && (err.consent === CONSENT_PATH || err.consent.startsWith(`${CONSENT_PATH}?`)) ? err.consent : undefined;
  // #2360: a plain form post refused for a stale sign-in is sent to the prompt, as a page is, never shown JSON.
  // The mode changes only when the error carries a `reauth` link, so a 401 or a plain 403 on a form post keeps its old answer on purpose.
  const answerMode = reauth && res.req ? stepUpModeFor(res.req, mode) : mode;
  if (answeredWithPage(answerMode)) {
    if (reauth) { res.redirect(reauth); return; }
    if (consent) { res.redirect(consent); return; }
    if (err.status === 401) { res.redirect('/login?redirect=' + encodeURIComponent(res.req?.originalUrl || '/')); return; }
    res.status(err.status).send(err.message);
    return;
  }
  if (answerMode === 'text') {
    res.status(err.status).send(reauth ? `${err.message}: ${reauth}` : consent ? `${err.message} Read and accept them at ${consent}` : err.message);
    return;
  }
  res.status(err.status).json({ success: false, error: err.message, ...(reauth ? { reauth } : {}), ...(consent ? { consent } : {}) });
}

/**
 * The subject a request carries, refused when there is none (#1399).
 *
 * The session middleware writes one on every request — the signed-in user, or
 * the anonymous PRINCIPAL it assigns when nobody has signed in — and the bearer
 * and share paths overwrite it with their own. A request reaching here without
 * one is a failure upstream, not an anonymous caller, and substituting anonymous
 * would be the default actor security-posture P1 forbids.
 */
function subjectOf(req: Request): PermissionSubject {
  const uc = req.userContext;
  if (!uc || typeof uc.username !== 'string' || !uc.username) {
    throw new Error(
      'request has no subject: the session middleware writes one on every request (security-posture P1)'
    );
  }
  return uc;
}

// ── ApiContext ───────────────────────────────────────────────────────────────

export class ApiContext extends BaseContext {
  /** Reference to the wiki engine */
  readonly engine: WikiEngine;

  /** Whether the caller has an active authenticated session */
  readonly isAuthenticated: boolean;

  /** Caller's username, or null for anonymous */
  readonly username: string | null;

  /** Caller's display name, or null */
  readonly displayName: string | null;

  /** Caller's email address, or null */
  readonly email: string | null;

  /** Caller's assigned roles (always an array, never undefined) */
  readonly roles: string[];

  /**
   * The agent token this request arrived with, when it did (#1173).
   *
   * Absent before this: `from()` copied five fields off `req.userContext` and
   * `viaToken` was not one of them, so every `ctx.hasPermission()` — including
   * every addon API route using `requirePermission()` — resolved against the
   * token OWNER's live roles with the token's scope ceiling unable to run. The
   * same defect #1164 fixed in route code, reached through a context class
   * instead, and invisible to a check that only scans `src/routes/`.
   */
  readonly viaToken?: AgentTokenGrant;

  /** The share this request presented, when it did (#1222). Carried for the same reason as `viaToken`. */
  readonly viaShare?: ShareGrant;

  /** The proxy grant this request acts under, when it does (#1762). Carried for the same reason as `viaToken`: a job started from this context keeps it. */
  readonly viaProxy?: ProxyClaim;

  /**
   * The request's subject exactly as the middleware wrote it (#1179/#1382).
   *
   * The fields above are a flattened copy for convenience; this is the context
   * itself, to forward to a manager door that takes one — never rebuilt from
   * the fields, which is the #1173 defect. `null` for a request with no subject.
   */
  readonly subject: PermissionSubject | null;

  /**
   * The address the request came from (#1179), read from the subject the
   * middleware wrote — not a copy. Forwarded with the context, so a job or a
   * record an add-on starts from it carries the provenance (#1667).
   */
  get ipAddress(): string | undefined {
    const ip = this.subject?.ipAddress;
    return typeof ip === 'string' && ip ? ip : undefined;
  }

  /**
   * Whether the caller is signed in to a test account (#1805), read from the
   * subject the middleware wrote (the account record's flag). An attribute for
   * an add-on to enforce its own rules from; no policy reads it.
   */
  get isTest(): boolean {
    return (this.subject as { isTest?: unknown } | null)?.isTest === true;
  }

  private constructor(
    engine: WikiEngine,
    isAuthenticated: boolean,
    username: string | null,
    displayName: string | null,
    email: string | null,
    roles: string[],
    viaToken?: AgentTokenGrant,
    viaShare?: ShareGrant,
    viaProxy?: ProxyClaim,
    subject: PermissionSubject | null = null,
    request: Request | null = null
  ) {
    // #1399: the subject goes to BaseContext as given. The flattened fields
    // below are a convenience copy for route code to READ; nothing may build a
    // subject back out of them.
    super(engine, subject);
    this.engine = engine;
    this.isAuthenticated = isAuthenticated;
    this.username = username;
    this.displayName = displayName;
    this.email = email;
    this.roles = roles;
    this.viaToken = viaToken;
    this.viaShare = viaShare;
    this.viaProxy = viaProxy;
    this.subject = subject;
    this.request = request;
  }

  /** The request this context was built from; the step-up answer needs its return page (#1745). */
  private readonly request: Request | null;

  /**
   * Build an ApiContext from an Express request and engine reference.
   *
   * Reads `req.userContext` (set by the session middleware in app.ts) and
   * normalises the values into a fully-typed object. Always succeeds — an
   * unauthenticated request produces a context with `isAuthenticated: false`
   * and an empty/anonymous roles array.
   */
  static from(req: Request, engine: WikiEngine): ApiContext {
    // #1212: a request with no middleware-written context is anonymous, field by field.
    const uc: Partial<NonNullable<Request['userContext']>> = req.userContext ?? {};
    const isAuthenticated = Boolean(
      (uc as Record<string, unknown>)['isAuthenticated'] ??
      req.session?.isAuthenticated ??
      false
    );

    return new ApiContext(
      engine,
      isAuthenticated,
      (uc.username) ?? null,
      (uc.displayName) ?? null,
      (uc.email) ?? null,
      Array.isArray(uc.roles) ? (uc.roles) : [],
      uc.viaToken,
      uc.viaShare,
      uc.viaProxy,
      // #1399: forward the subject the middleware wrote, as it wrote it.
      subjectOf(req),
      req
    );
  }

  // ── Guards ────────────────────────────────────────────────────────────────

  /**
   * The username this request acts as, for a feature that belongs to a
   * person (a journal, a reservation). Asked AFTER `requirePermission`: policy
   * decides whether the caller may, this only says whether there is someone
   * to act as (#1430). A permission delegated to anonymous visitors still
   * finds nobody here, so the refusal is a 401, never a crash on a missing
   * name.
   *
   * @example
   * await ctx.requirePermission('page-edit');
   * const username = ctx.actingUsername(); // → 401 if nobody is signed in
   */
  actingUsername(): string {
    // The anonymous subject carries a username ('anonymous'); it is not a
    // person a journal or a reservation can belong to.
    if (!this.isAuthenticated || !this.username) {
      throw new ApiError(401, 'Authentication required');
    }
    return this.username;
  }

  // #1198: `hasRole` / `requireRole` are gone. A role name is not authority
  // (docs/guides/security-developer-guide.md P2): it skips the policy evaluator, deny policies and
  // the agent-token scope ceiling. Ask `hasPermission` / `requirePermission`.

  /**
   * Returns true if the caller has the given permission.
   *
   * Asks the PDP (`PolicyDecisionPoint.permits`, #1431 step 14) — same canonical
   * `PolicyEvaluator`-backed path that `WikiContext.hasPermission` uses.
   * Honors anonymous/authenticated role expansion, deny policies, resource
   * patterns, and the `'All'`/`'Authenticated'` role semantics. (#630)
   *
   * @example
   * if (await ctx.hasPermission('user-read')) { // include PII fields }
   */
  /**
   * #1399: the door is BaseContext's, which asks UserManager with the subject
   * this context was handed. This method used to rebuild that subject from the
   * flattened fields above — the #1173 defect, in the class where #1173
   * happened. The rebuild listed username, roles, isAuthenticated, viaToken and
   * viaShare, so it dropped `privateStoreHandle` and an addon API route could
   * not see the caller's own sealed pages (#1382).
   *
   * @example
   * if (await ctx.hasPermission('user-read')) { // include PII fields }
   */
  // hasPermission(action) is inherited from BaseContext.

  /**
   * Throws unless policy grants the caller this permission.
   *
   * #1399: the refusal classifies itself — 401 for a caller who has not
   * signed in, 403 for one who has. That is the ONE sanctioned use of
   * `isAuthenticated` (security-posture P2): it never decides, it only says
   * which refusal to send after policy has already said no. Before this,
   * every route paired `requireAuthenticated()` with this call to get the 401,
   * which read as though authentication were half the gate.
   *
   * #1745: a refusal for someone who HOLDS the permission is the step-up one
   * (#1635) — their sign-in is not fresh enough. It carries `reauth`, built
   * where core routes build it (AuthManager.askForFreshSignIn, #1758), and the prompt is
   * audited there; a delegated credential gets no `reauth`. The refusal itself
   * is {@link enforceDeny}'s, shared with managers that ask the PDP directly.
   *
   * @example
   * await ctx.requirePermission('search-user'); // → 401 anonymous, 403 signed in
   */
  async requirePermission(permission: string): Promise<void> {
    if (await this.hasPermission(permission)) return;
    // The boolean door carries no reason, so whether this "no" is the step-up
    // one is asked as #1745 always has: holds the permission, may not act now —
    // exactly the condition under which the PDP writes STEP_UP_REASON.
    const stepUp = Boolean(this.request) && await this.holdsPermission(permission);
    await this.enforceDeny(permission, { permit: false, applicable: true, reason: stepUp ? STEP_UP_REASON : 'policy_deny', policyIds: [] });
  }

  /**
   * Turn a deny into the refusal (#1431) — the one implementation of refusal
   * shaping, shared by {@link requirePermission} and every manager that asks
   * the PDP itself. Always throws:
   *
   * - a step-up deny (`reason` {@link STEP_UP_REASON}) on a request:
   *   `AuthManager.askForFreshSignIn` answers and records the reauth prompt —
   *   `ApiError(403, …, reauth)`, or no `reauth` for a delegated credential
   *   (agent token, share), which cannot give a fresh sign-in;
   * - any other deny (policy, or a token, share or proxy ceiling): `ApiError(401)`
   *   for a caller who has not signed in, `ApiError(403)` for one who has;
   * - an allow: a programming error. A refusal never silently passes.
   *
   * @example
   * const d = await pdp.decideOwnedRecord(ctx.subject, { action: 'phr-read', resource: { type: 'phr-record', id, attributes: { owner } } });
   * if (!d.permit) await ctx.enforceDeny('phr-read', d, { type: 'phr-record', id, owner, ownerUser });
   */
  async enforceDeny(permission: string, decision: Decision, resource?: OwnedAuditResource): Promise<never> {
    if (decision.permit) {
      throw new Error(`ApiContext.enforceDeny('${permission}') was handed an allow decision: it enforces only a deny`);
    }
    if (resource) await this.recordOwnedDenial(permission, decision, resource);
    if (decision.reason === STEP_UP_REASON && this.request) {
      // #1758: step-up is AuthManager's — the answer and its reauth-prompt record.
      const authManager = this.engine.getManager<{ askForFreshSignIn(req: Request, u: unknown, p: string, m: ReauthMode): Promise<FreshSignInAnswer> }>('AuthManager');
      const answer = authManager
        ? await authManager.askForFreshSignIn(this.request, this.request.userContext, permission, 'json')
        : { permission, delegated: false, error: 'A fresh sign-in is needed' };
      throw new ApiError(403, answer.error, answer.reauth);
    }
    throw this.isAuthenticated
      ? new ApiError(403, 'Forbidden')
      : new ApiError(401, 'Authentication required');
  }

  /**
   * The refusal of one add-on record (#1823), recorded before the error is
   * thrown. `authorization-deny` is continue-on-failure, so a lost record does
   * not change the refusal. `owner` is the stored identity @id.
   */
  private async recordOwnedDenial(permission: string, decision: Decision, resource: OwnedAuditResource): Promise<void> {
    const who = this.subject
      ? actorOf(this.subject)
      : { user: 'anonymous', ipAddress: this.ipAddress, metadata: { origin: 'request' } };
    const sink = this.engine.getManager?.('AuditManager') as AuditEventSink | null;
    await recordAuditEvent(sink, {
      eventType: AUDIT_EVENT.AUTHORIZATION_DENY,
      ...who,
      action: permission,
      resource: resource.id ?? '',
      resourceType: resource.type,
      result: 'deny',
      reason: decision.reason || 'not permitted',
      severity: 'medium',
      metadata: {
        ...who.metadata,
        ...(resource.owner ? { owner: resource.owner } : {}),
        ...(resource.ownerUser ? { ownerUser: resource.ownerUser } : {}),
        ...(decision.policyIds?.length ? { policyIds: [...decision.policyIds] } : {}),
        ...(decision.conditionNotMet?.length ? { conditionNotMet: [...decision.conditionNotMet] } : {})
      }
    });
  }
}

