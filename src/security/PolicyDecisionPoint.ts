'use strict';

/**
 * The Policy Decision Point (#1431, step 6).
 *
 * One component answers "may this subject perform this action", and the
 * delegation ceilings run here, once. Before this, the capability path ran the
 * agent-token and share ceilings in `UserManager.hasPermission` and the page
 * path ran its own copies in `PolicyInformationPoint` — the same protection implemented
 * twice, with nothing keeping the two in step.
 *
 * __This step moves no behaviour.__ The ordering below is exactly what
 * `UserManager.hasPermission` did, comments and all, so the decision is
 * identical and only its address changes. The page path joins in step 7, which
 * is where orderings actually have to be reconciled.
 *
 * The roles the PEP is playing, for anyone reading this later:
 *
 * - __PEP__ — routes, manager doors, the availability gate. They ask and
 *   enforce (401 vs 403); they never decide.
 * - __PDP__ — this. Takes a subject and an action, returns permit or deny.
 * - __PIP__ — `PolicyInformationPoint`: the subject's attributes and the
 *   page's own rules (#1431 step 13).
 * - __PAP__ — `ConfigurationManager` and the admin screens, where policy is
 *   written.
 */

import BaseManager from '../managers/BaseManager.js';
import logger from '../utils/logger.js';
import type { PermissionSubject, JobSubject } from '../managers/UserManager.js';
import { ANONYMOUS_SUBJECT } from '../managers/UserManager.js';
import type { WikiEngine } from '../types/WikiEngine.js';
import type { Decision, DecisionRequest, Policy } from '../types/Policy.js';
import { STEP_UP_REASON } from '../types/Policy.js';
import type ConfigurationManager from '../managers/ConfigurationManager.js';
import { normalizeUsername } from '../utils/username.js';
import { roleGrants, type RoleGrant } from '../utils/roleGrants.js';
import { vaultOfShare } from '../types/Share.js';

/** The AuthManager questions the PDP asks; AuthManager owns the freshness rule (#1635) and the proxy grants (#1762). */
interface StepUpDecider {
  stepUpNeeded?(permission: string, signIn: PermissionSubject['signIn'], roles: readonly string[], delegated: boolean, now?: number, cap?: number): boolean;
  liveProxyGrant?(grantId: string): { owner: string; proxy: string; permissions: string[] } | null;
}
import { permitsInVault } from '../utils/privateStoreAccess.js';
import { formatPrivatePageName, parsePrivatePageName } from '../utils/privateStorePath.js';
import { RETIRED_PERMISSIONS, withRetiredExpanded } from '../utils/permissionCatalog.js';
import { mixesProxyWithDelegation } from '../utils/proxyClaim.js';
import { actorOf, decisionSubject, isJobContext, type ActorContext } from '../context/ActorContext.js';
import { systemContext } from '../context/bootActions.js';
import { RESOURCE_MATCHERS } from '../managers/PolicyEvaluator.js';
import { OwnedRecordError, ownerDeclarationProblem, type OwnedListAsk, type OwnedListDecision, type OwnedRecordAsk, type OwnedRecordFilter } from './ownedRecords.js';
import { pageWriteAlternatives } from '../utils/permissionCatalog.js';
import type { PageAttributes, SubjectFacts } from './PolicyInformationPoint.js';
import { aalFactsOf } from '../utils/policyAttributes.js';
import micromatch from 'micromatch';
import { AUDIT_EVENT } from '../utils/auditEventNames.js';
import { recordAuditEvent } from '../utils/auditEvents.js';
import { auditOwnerOf } from '../utils/auditOwner.js';

export const POLICIES_KEY = 'ngdpbase.access.policies';
export const POLICIES_ENABLED_KEY = 'ngdpbase.access.policies.enabled';
/** Who may read a `Profile:` page (#2996): `anonymous` (shipped) or `private`, signed-in users only. */
export const USER_PROFILE_KEY = 'ngdpbase.user-profile';

/**
 * The rule `ngdpbase.user-profile: private` stands for, added to the policies in force and never written to
 * the site's list, so changing the key changes every profile page, existing and new, with no backfill (#2996).
 * Only `anonymous` is refused: a signed-in user is let in by the grants they already hold.
 */
const PRIVATE_PROFILES: Policy = {
  id: 'user-profile-signed-in-only',
  name: 'Profile pages for signed-in users only',
  description: 'ngdpbase.user-profile is private: an anonymous visitor cannot read a page whose system-category is user-profile',
  effect: 'deny',
  subjects: [{ type: 'role', value: 'anonymous' }],
  resources: [{ type: 'system-category', pattern: 'user-profile' }],
  actions: ['page-read', 'asset-read']
};
/** Whether an administrator may enter another person's unencrypted vault (#2255). */
export const VAULTS_ADMIN_ACCESS_KEY = 'ngdpbase.vaults.admin-access';

/**
 * What `decide`, `permits` and `holds` take (#2022): the caller's own context
 * — a request's `PermissionSubject` or a job's `JobContext` — or a subject
 * already in decision form (`JobSubject`). A caller passes what it was given.
 */
type DecisionInput = ActorContext | JobSubject | null | undefined;

/**
 * Whether a policy is in force (#1640): everything but `"enabled": false`. The one reading of the
 * flag, so the evaluator and every display that lists policies cannot disagree. Only the boolean
 * `false` switches a policy off; `PolicyValidator` refuses any other value of `enabled`.
 */
export function isEnabledPolicy(policy: unknown): boolean {
  return (policy as { enabled?: unknown } | null)?.enabled !== false;
}

/** The entries of a stored list that are in force (#1640). A value that is not a list is no policies. */
export function policiesInForce<T>(list: unknown): T[] {
  return Array.isArray(list) ? list.filter(isEnabledPolicy) as T[] : [];
}

function isPolicy(obj: unknown): obj is Policy {
  return typeof obj === 'object' && obj !== null && 'id' in obj && typeof (obj as Policy).id === 'string';
}

/** The subject's current attributes are the PIP's (#1431 step 13), and so are a page's (#2255). */
interface SubjectSourceLike {
  resolveSubjectNow(username: string, job?: string): Promise<{ username: string; roles: string[]; isAuthenticated: boolean }>;
  subjectFor(username: string): Promise<{ username: string; roles: string[]; isAuthenticated: boolean } | null>;
  pageAttributes?(caller: unknown, pageName: string, knownMetadata?: Record<string, unknown> | null): Promise<PageAttributes>;
  subjectAttribute?(subject: SubjectFacts, name: string): unknown;
  environmentReader?(): (name: string) => unknown;
}

interface EvaluationLike { allowed: boolean; hasDecision?: boolean; reason?: string; policyName?: string | null; policyIds?: string[]; conditionNotMet?: string[] }

interface PolicyEvaluatorLike {
  evaluateAccess(request: {
    pageName: string;
    action: string;
    actions?: readonly string[];
    userContext: { username: string; roles: string[]; isAuthenticated: boolean };
    attributes?: Record<string, unknown>;
    readAttribute?: (name: string) => unknown;
  }): Promise<EvaluationLike>;
  evaluateDeclaredResource?(request: {
    resourceType: string;
    id: string;
    action: string;
    userContext?: { username: string; roles: string[]; isAuthenticated: boolean; job?: string };
    readAttribute?: (name: string) => unknown;
  }): Promise<EvaluationLike>;
}

/** Whether a policy applies to an anonymous visitor: no subjects, `anyone`, or the `anonymous` role. */
export function deniesAnonymous(policy: Policy): boolean {
  const subjects = policy.subjects ?? [];
  return subjects.length === 0 || subjects.some((s) => s.type === 'anyone' || (s.type === 'role' && String(s.value).toLowerCase() === 'anonymous'));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export class PolicyDecisionPoint extends BaseManager {
  /**
   * A manager so every PEP can reach it through `engine.getManager`, the same
   * way it reaches anything else. It holds no state of its own: a decision is
   * derived, never stored.
   */
  constructor(engine: WikiEngine) {
    super(engine);
  }

  // ── The policies (#1431 step 14b) ────────────────────────────────────────
  //
  // Only the PDP interprets the policies (operator, 2026-09-21). They are
  // DECLARED in configuration — `ngdpbase.access.policies`, owned by
  // ConfigurationManager, the merger of the shipped defaults, each addon's
  // defaults and the operator's overrides — and read here, at the moment they
  // are asked for, keeping nothing. What they MEAN — whether they are on,
  // what counts as one, what order they are tried in, what a role is given —
  // is decided here and nowhere else, so enforcement and the admin summary
  // cannot disagree. (This was `readPolicies` in src/security/policies.ts and
  // src/utils/rolePermissions.ts; before step 10, a PolicyManager that copied
  // the policies at boot, so an edit was not enforced until a restart.)

  /** Each `<policy id> <retired name>` already warned about (#2038): said once per process. */
  private readonly warnedRetired = new Set<string>();

  /** Warn, once per policy and name, that a policy names a retired permission and what it is read as (#2038). */
  private warnRetiredOnce(policy: Policy): void {
    for (const name of policy.actions ?? []) {
      const now = RETIRED_PERMISSIONS.get(name);
      const key = `${policy.id} ${name}`;
      if (!now || this.warnedRetired.has(key)) continue;
      this.warnedRetired.add(key);
      logger.warn(`[PDP] Policy '${policy.id}' names the retired permission '${name}'; it is read as ${now.map((n) => `'${n}'`).join(', ')}. Name ${now.length > 1 ? 'those' : 'that'} instead (#2038).`);
    }
  }

  /**
   * The policies in force right now, in configuration order. Order carries no
   * meaning: the rule-combining algorithm is `deny-overrides` (#2330).
   *
   * - `ngdpbase.access.policies.enabled` false — its default when unset —
   *   means none;
   * - an entry without a string `id` is not a policy, and is skipped;
   * - an entry with `"enabled": false` is a disabled policy, and is skipped (#1640). It stays in the
   *   stored list, so `PolicyValidator` still reports it, and clearing the flag brings it back on the
   *   next read. This is not `ngdpbase.access.policies.enabled`, the switch for the whole engine;
   * - two entries with the same `id` are both kept. Merging `id` arrays by id
   *   is the configuration merge's rule (between the layers), and within one
   *   layer a duplicate is an authoring error that `PolicyValidator` reports —
   *   not something to resolve silently here.
   */
  policies(): Policy[] {
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    if (!configManager || configManager.getProperty(POLICIES_ENABLED_KEY, false) !== true) return [];
    const raw = configManager.getProperty(POLICIES_KEY, []);
    if (!Array.isArray(raw)) return [];
    const derived = configManager.getProperty(USER_PROFILE_KEY, 'anonymous') === 'private' ? [PRIVATE_PROFILES] : [];
    return [...raw.filter(isPolicy).filter(isEnabledPolicy), ...derived]
      // #1638: a policy written before a permission was split still grants
      // what the old name stood for; #2038: or renamed, said once per policy and name.
      .map((p) => {
        if (!p.actions?.some((a) => RETIRED_PERMISSIONS.has(a))) return p;
        this.warnRetiredOnce(p);
        return { ...p, actions: withRetiredExpanded(p.actions) };
      });
  }

  /**
   * Whether a policy in force names the scheduled job `jobId` as a subject
   * (`{ "type": "job", "value": jobId }`, #1999), allow or deny. When one
   * does, the job's runs act as the job itself; when none does, as the system
   * principal. Read live, so a site that removes the policy gives the job the
   * system roles back at its next decision.
   */
  namesJob(jobId: string): boolean {
    return this.policies().some((p) => (p.subjects ?? []).some((s) => s.type === 'job' && s.value === jobId));
  }

  /**
   * What each role permits: role name → the actions its holders are granted.
   *
   * It mirrors the evaluator's ROLE matching — an allow policy naming a role
   * grants its actions, a deny policy naming it takes them away, whatever the
   * order (deny-overrides, #2330). It does not
   * evaluate resource patterns or the ceilings, so it is a summary for a human
   * reading a table (the admin Security Policy Summary, a profile), never an
   * authorisation answer — that is {@link permits} with the caller's subject.
   *
   * Each role used to carry an inline `permissions[]` display copy kept
   * matched by hand (#713); this derives the table from the policies instead.
   */
  rolePermissions(): Map<string, Set<string>> {
    // #1539: read through roleGrants, the one reading of what a role grants.
    const granted = new Map<string, Set<string>>();
    for (const [role, g] of Object.entries(roleGrants(this.policies()))) {
      granted.set(role, new Set(g.allows.map((a) => a.action)));
    }
    return granted;
  }

  /**
   * What the given roles grant together, each with where it applies (#1539):
   * an action is limited only when every role granting it is limited, and
   * `where` collects the places those limited grants name — so `vault-owner`'s
   * actions read "in your own vaults". A summary, never an answer.
   */
  grantsForRoles(roles: readonly string[]): RoleGrant[] {
    const all = roleGrants(this.policies());
    const merged = new Map<string, RoleGrant>();
    for (const role of roles) {
      for (const g of all[role]?.allows ?? []) {
        const seen = merged.get(g.action);
        merged.set(g.action, seen
          ? { action: g.action, limited: seen.limited && g.limited, where: seen.limited && g.limited ? [...new Set([...seen.where, ...g.where])].sort() : [] }
          : { ...g });
      }
    }
    return [...merged.values()].sort((a, b) => a.action.localeCompare(b.action));
  }

  /** {@link rolePermissions} as plain sorted arrays — for template data and JSON. */
  rolePermissionLists(): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const [role, actions] of this.rolePermissions()) out[role] = [...actions].sort();
    return out;
  }

  /**
   * Everything the given roles permit together, sorted: the union of their
   * rows in {@link rolePermissions}, so a user's own list is exactly what the
   * admin summary shows for the roles they hold. A summary, never an answer.
   */
  permissionsForRoles(roles: readonly string[]): string[] {
    const byRole = this.rolePermissions();
    const out = new Set<string>();
    for (const role of roles) {
      for (const action of byRole.get(role) ?? []) out.add(action);
    }
    return [...out].sort();
  }

  /** Where a subject's attributes come from (#1431 step 13). */
  private informationPoint(): SubjectSourceLike | null | undefined {
    return this.engine?.getManager<SubjectSourceLike>('PolicyInformationPoint');
  }

  /**
   * Authorise a request: may THIS subject perform `action`? The boolean form
   * of {@link decide} for a capability. It was `UserManager.hasPermission`
   * until #1431 step 14; the decision was already here, only the door moved.
   *
   * Takes the caller's context as it was given (#2022): a `PermissionSubject`
   * — the request's own identity, forwarded from `req.userContext`
   * (WikiContext, ApiContext, ParseContext), roles already resolved by the
   * session middleware — or a `JobContext` for work with no request (#631),
   * which the PDP turns into a subject itself. Never convert one first.
   *
   * #1173 Part B: the username-string overload this method once accepted is
   * gone. A string cannot carry `viaToken`, so the agent-token ceiling below
   * had nothing to read and every string-form call resolved against the
   * owner's full roles. There is one path now, and the type makes the other
   * impossible. Callers with no subject to hand over have one of two
   * legitimate shapes: `ANONYMOUS_SUBJECT`, or the
   * separate question {@link userHoldsPermission} — "does the named user hold
   * this?" — which is a lookup about somebody else, not an authorisation.
   *
   * @param subject - The caller's context: the request's subject, with
   *                  `viaToken` present when a bearer token authenticated it,
   *                  or a job's context.
   * @param action - Action/permission to check (e.g., 'page-create', 'user-read')
   * @returns True if the subject may perform the action under current policy
   */
  async permits(subject: DecisionInput, action: string): Promise<boolean> {
    return (await this.decide(subject, { action })).permit;
  }

  /**
   * Does the subject HOLD this permission (#1635)? Policy alone — the
   * step-up freshness rule is not applied. A different question from
   * {@link permits}, which is "may it act now", and named so: an affordance
   * (show the reveal button, show the sign-in methods section) asks this, so a
   * person whose sign-in is not fresh still sees the way to the prompt that
   * makes it fresh. A door never asks this. `on` asks it about a resource,
   * as {@link decide} does (#2120: a vault page's export).
   */
  async holds(subject: DecisionInput, action: string, on: Omit<DecisionRequest, 'action'> = {}): Promise<boolean> {
    return (await this.evaluate(subject, { ...on, action }, false)).permit;
  }

  /**
   * Step-up (#1525, #1635), decided here — in the one place every door asks —
   * rather than by routes in front of the doors. A permission marked
   * `step-up: true` needs a factor satisfied within
   * `ngdpbase.auth.step-up.max-age-minutes` that reaches the level the
   * subject's roles require. A request subject carries its `signIn`; a
   * delegated credential (agent token, share) never satisfies it. Work with no
   * request (a JobSubject: timers, operator commands) has no sign-in to be
   * fresh and is not asked.
   *
   * A proxy (`viaProxy`, #1762) is NOT delegated here: a person is at the
   * keyboard, and their own fresh sign-in counts (operator, 2026-10-12). The
   * subject's `signIn` and `aalCap` are the actor's — the session's — so the
   * actor's sign-in must reach the level the represented person's roles
   * require, capped at what the actor's account can reach.
   */
  private stepUpRefuses(subject: PermissionSubject | JobSubject | null | undefined, action: string): boolean {
    if (!subject || typeof subject !== 'object' || 'resolveRolesNow' in subject) return false;
    const auth = this.engine.getManager<StepUpDecider>('AuthManager');
    if (!auth?.stepUpNeeded) return false;
    return auth.stepUpNeeded(action, subject.signIn, subject.stepUpRoles ?? subject.roles ?? [], Boolean(subject.viaToken || subject.viaShare), undefined, subject.aalCap);
  }

  /** Does the named issuer of a vault link still hold `action` inside that vault (#1539)? The vault rule, resolved live. */
  private async issuerHoldsInVault(issuer: string, action: string, where: { owner: string; vault: string }): Promise<boolean> {
    const subject = await this.informationPoint()?.subjectFor(issuer);
    if (!subject) return false;
    return permitsInVault(this, subject, action, { owner: where.owner, vault: where.vault, resource: formatPrivatePageName(where.owner, where.vault, 'share') });
  }

  /**
   * Does this NAMED USER hold a permission? (#1173)
   *
   * A different question from {@link permits}, and that is why it has a
   * different name. This one __inspects a user__ — "does bob hold
   * `admin-system`?" — where there is no request, no token, and nothing to cap.
   * `permits` __authorises a request__, so it must be handed the subject the
   * request carries or an agent token's scope ceiling has nothing to read.
   *
   * They shared a name and one of them took a bare string, which is how #1164
   * happened seventeen times. Splitting them means the dangerous question
   * cannot be asked by accident. The subject is the PIP's, resolved live.
   */
  async userHoldsPermission(username: string, action: string): Promise<boolean> {
    if (!username || normalizeUsername(username) === 'anonymous') {
      // The named constant, not a copy of it (#1164); normalized because the
      // constant spells it 'Anonymous' (#1436).
      return this.permits(ANONYMOUS_SUBJECT, action);
    }
    const subject = await this.informationPoint()?.subjectFor(username);
    if (!subject) return false;
    return this.permits(subject, action);
  }

  /**
   * The usernames of every account that holds a permission, each asked through
   * {@link userHoldsPermission} (#1813; was `utils/administrators.ts`). With
   * `admin-system` this is "who are the administrators": the people an
   * operator problem is reported to (#1431 7b, #1916), never a role name.
   *
   * An empty answer means "nobody to tell", and a caller sending a
   * notification must then only log it: an empty `targetUsers` list means
   * every user in NotificationManager.
   *
   * @returns The usernames, or null when there is no UserManager to list
   *   accounts from (tests, a half-booted engine); treat that like nobody
   */
  async usersHolding(action: string): Promise<string[] | null> {
    const users = this.engine?.getManager<{ getUsers(): Promise<Array<{ username: string }>> }>('UserManager');
    if (!users) return null;
    const holders: string[] = [];
    for (const { username } of await users.getUsers()) {
      if (await this.userHoldsPermission(username, action)) holders.push(username);
    }
    return holders;
  }

  /**
   * The permissions a user's roles give them, for display (#1431 step 10).
   *
   * The union of their roles' rows in the admin Security Policy Summary, read
   * live from the policies — so the profile page and the admin page can never
   * disagree. A summary for a human, not an authorisation answer: that is
   * always {@link permits} with the subject.
   */
  async getUserPermissions(username: string): Promise<string[]> {
    return this.permissionsForRoles(await this.rolesForSummary(username));
  }

  /** {@link getUserPermissions} with where each applies (#1539) — for the profile. */
  async getUserGrants(username: string): Promise<RoleGrant[]> {
    return this.grantsForRoles(await this.rolesForSummary(username));
  }

  /** The roles a user's summary is drawn from: theirs, live, or anonymous's. */
  private async rolesForSummary(username: string): Promise<string[]> {
    if (!username || normalizeUsername(username) === 'anonymous') return ['anonymous'];
    return (await this.informationPoint()?.subjectFor(username))?.roles ?? [];
  }

  /**
   * Decide. The order is load-bearing:
   *
   * 1. __The agent-token ceiling__, before anything else. A delegated token may
   *    only ever exercise a subset of its owner's rights, so a scope it does
   *    not carry is refused whatever policy says (#946).
   * 2. __A share IS the policy__ for a capability check (#1222). The subject is
   *    anonymous; what it may do is what the issuer delegated, bounded by what
   *    the issuer holds NOW — so this returns rather than falling through to
   *    the evaluator, and a share works on an instance whose policy grants
   *    anonymous nothing.
   * 3. __Roles resolved live__ when the subject asks for it (`resolveRolesNow`),
   *    so a job authorises against the roles its principal holds at decision
   *    time, not at enqueue time (#631, #1212).
   * 4. __The policies__, through `PolicyEvaluator`.
   */
  /**
   * The delegation ceilings alone: does the token's scope, the share's grant,
   * or the proxy grant (#1762, {@link proxyCeiling}) permit this at all?
   *
   * Returns `null` when the caller carries no delegation — there is nothing to
   * bound, and the answer is whatever policy says.
   *
   * The refusal reasons are the vocabulary already recorded by
   * `PolicyInformationPoint.logAccessDecision` — `token_scope_deny`, `share_action_deny`,
   * `share_expired`, `share_resource_deny`, `share_issuer_deny`, and for a
   * proxy `proxy_combined_deny`, `proxy_kind_deny`, `proxy_revoked`,
   * `proxy_scope_deny`, `proxy_actor_deny` — because they
   * land in the audit trail, and renaming one silently changes what an
   * assessor reads.
   *
   * Separate from {@link decide} because a caller sometimes needs ONLY this.
   * `filterAccessiblePages` bounds the subject once and then applies each
   * page's own rules; running a full decision there would refuse the whole
   * list on a global policy that the page's frontmatter or ACL markup would
   * have overridden.
   */
  async ceiling(
    subject: PermissionSubject | JobSubject | null | undefined,
    request: DecisionRequest
  ): Promise<Decision | null> {
    const { action } = request;

    // #1762: a proxy claim is bounded first, and alone — never together with
    // a token or a share, which no legitimate request carries.
    if (subject?.viaProxy) return this.proxyCeiling(subject, request);

    const viaToken = subject?.viaToken;
    if (viaToken && !withRetiredExpanded(viaToken.scopes).includes(action)) {
      logger.info(
        `[PDP] token ${viaToken.id} ("${viaToken.name}") lacks scope '${action}' ` +
        `(has: ${viaToken.scopes.join(',') || 'none'}) — denied`
      );
      return { permit: false, applicable: true, reason: 'token_scope_deny', policyIds: [] };
    }

    const viaShare = subject?.viaShare;
    if (viaShare) {
      // #1431: when the question names a resource, the share must COVER it.
      // The page door checked this and the capability door did not, because a
      // capability question has no resource to cover — so this runs only when
      // one is supplied, and the two ceilings become the same code.
      const coverage = request.resourceCoverage;
      if (coverage && !coverage(viaShare.resources)) {
        logger.info(`[PDP] share ${viaShare.id} does not cover ${request.resource?.type ?? 'resource'} '${request.resource?.id ?? ''}' — denied`);
        return { permit: false, applicable: true, reason: 'share_resource_deny', policyIds: [] };
      }
      if (!viaShare.actions.includes(action)) {
        logger.info(`[PDP] share ${viaShare.id} does not delegate '${action}' (has: ${viaShare.actions.join(',') || 'none'}) — denied`);
        return { permit: false, applicable: true, reason: 'share_action_deny', policyIds: [] };
      }
      if (viaShare.expiresAt && Date.now() > Date.parse(viaShare.expiresAt)) {
        logger.info(`[PDP] share ${viaShare.id} expired ${viaShare.expiresAt} — denied`);
        return { permit: false, applicable: true, reason: 'share_expired', policyIds: [] };
      }
      // #1539: a vault link delegates what its issuer holds IN that vault.
      const sharedVault = vaultOfShare(viaShare.resources);
      const issuerHolds = sharedVault
        ? await this.issuerHoldsInVault(viaShare.issuer, action, sharedVault)
        : await this.userHoldsPermission(viaShare.issuer, action);
      if (!issuerHolds) {
        logger.info(`[PDP] share ${viaShare.id}: issuer ${viaShare.issuer} no longer holds '${action}' — denied`);
        return { permit: false, applicable: true, reason: 'share_issuer_deny', policyIds: [] };
      }
      // #1222: for a capability question the share IS the policy, and this is
      // an allow. A page question keeps going — a share visitor is an
      // anonymous visitor, and the page's own rules still have their say.
      return { permit: true, applicable: true, reason: 'share', policyIds: [] };
    }

    return viaToken ? { permit: true, applicable: true, reason: 'token_scope_ok', policyIds: [] } : null;
  }

  /**
   * The proxy ceiling (#1762 slice 2): someone acting for the subject's person
   * under a proxy grant. Refused unless ALL hold, in this order:
   *
   * - the subject carries no token or share as well (`proxy_combined_deny`),
   *   and the claim is a proxy — `impersonation` (#1763) admits nothing yet
   *   (`proxy_kind_deny`);
   * - the grant is still in force, re-read live on every decision: not
   *   revoked, not past its end date, proxy access still on, and naming this
   *   person and this actor, with every permission the subject was built with,
   *   and the person represented still an active account (`proxy_revoked`);
   * - the action is one the grant carries — the claim's scopes, each still in
   *   the live grant (`proxy_scope_deny`);
   * - the actor holds the action themselves, live — an inactive actor holds
   *   nothing (`proxy_actor_deny`).
   *
   * Passing is not an allow: policy then runs against the represented person
   * (`decide` falls through, as for a token), so the result is grant ∩
   * represented ∩ actor. The actor is asked whether they HOLD the action —
   * policy alone — because step-up is asked of this subject, with the actor's
   * own sign-in, once policy has said yes.
   */
  private async proxyCeiling(subject: PermissionSubject | JobSubject, request: DecisionRequest): Promise<Decision> {
    const { action } = request;
    const claim = subject.viaProxy;
    const refuse = (reason: string, why: string): Decision => {
      logger.info(`[PDP] proxy grant ${claim?.grantId ?? '?'} (${claim?.actor ?? '?'} for ${subject.username}): ${why} — denied`);
      return { permit: false, applicable: true, reason, policyIds: [] };
    };
    if (!claim) return refuse('proxy_revoked', 'no claim');
    if (mixesProxyWithDelegation(subject)) return refuse('proxy_combined_deny', 'carries a token or share as well');
    if (claim.kind !== 'proxy') return refuse('proxy_kind_deny', `'${String(claim.kind)}' is not admitted`);

    const grant = this.engine.getManager<StepUpDecider>('AuthManager')?.liveProxyGrant?.(claim.grantId) ?? null;
    const carried = Array.isArray(claim.scopes) ? claim.scopes : [];
    if (!grant || grant.owner !== subject.username || grant.proxy !== claim.actor ||
      !carried.every(p => grant.permissions.includes(p))) {
      return refuse('proxy_revoked', 'the grant is not in force for this person and actor');
    }
    // Disabling the represented person's account stops every proxy for them
    // at once, as it stops their own sessions. (An inactive actor holds
    // nothing, so the actor check below refuses them.)
    if (!(await this.informationPoint()?.subjectFor(subject.username))) {
      return refuse('proxy_revoked', `${subject.username} is not an active account`);
    }
    // The claim's scopes are within the live grant (checked above), so an
    // action they carry is one the grant carries now.
    if (!withRetiredExpanded(carried).includes(action)) {
      return refuse('proxy_scope_deny', `the grant does not carry '${action}'`);
    }
    if (!(await this.actorHolds(claim.actor, request))) {
      return refuse('proxy_actor_deny', `${claim.actor} does not hold '${action}'`);
    }
    return { permit: true, applicable: true, reason: 'proxy_scope_ok', policyIds: [] };
  }

  /**
   * Does the named actor HOLD the action (policy alone, live)? Step-up is the
   * proxy subject's question, not theirs. Asked about the same page when the
   * request names one (#2255), so an actor who may edit only some categories
   * is asked about this page's.
   *
   * Inside a vault or a shared folder the actor is asked the bare capability,
   * as before #2255 (#2267): the `vault` and `shared-folder` matchers assume
   * the container rule proved the subject may be there, and for the actor it
   * did not — the person represented passed it. Asked with the container, a
   * reader actor would hold everything `vault-owner` holds in someone else's
   * vault. The door (`permitsInVault`), the page door and the list filter all
   * come through here, so they agree.
   */
  private async actorHolds(actor: string, request: DecisionRequest): Promise<boolean> {
    if (!actor || normalizeUsername(actor) === 'anonymous') return false;
    const subject = await this.informationPoint()?.subjectFor(actor);
    if (!subject) return false;
    const { action, resource, attributes, pageMetadata } = request;
    const inContainer = attributes?.vault !== undefined || attributes?.['shared-folder'] !== undefined ||
      (resource?.type === 'page' && parsePrivatePageName(resource.id) !== null);
    return inContainer ? this.holds(subject, action) : this.holds(subject, action, { resource, attributes, pageMetadata });
  }

  /**
   * Decide. The order is load-bearing:
   *
   * 1. __The ceilings__ (see {@link ceiling}), before anything else. A
   *    delegated credential may only ever exercise a subset of what was
   *    delegated, whatever policy says (#946, #1222); a proxy only what its
   *    grant carries and its actor holds, and then policy for the person
   *    represented (#1762).
   * 2. __A share IS the policy__ for a capability check, so a passing share
   *    returns an allow rather than falling through to the evaluator — a share
   *    must work on an instance whose policy grants anonymous nothing.
   * 3. __Roles resolved live__ when the subject asks for it (`resolveRolesNow`),
   *    so a job authorises against the roles its principal holds at decision
   *    time, not at enqueue time (#631, #1212).
   * 4. __The policies__, through `PolicyEvaluator`.
   */
  async decide(
    subject: DecisionInput,
    request: DecisionRequest
  ): Promise<Decision> {
    return this.evaluate(subject, request, true);
  }

  /** `decide`, with the step-up rule applied or not — {@link holds} is the only caller that leaves it out. */
  private async evaluate(
    input: DecisionInput,
    request: DecisionRequest,
    applyStepUp: boolean
  ): Promise<Decision> {
    const { action } = request;
    const subject = decisionSubject(input);

    const ceiling = await this.ceiling(subject, request);
    if (ceiling && !ceiling.permit) return ceiling;
    if (ceiling && ceiling.reason === 'share') {
      // #1635: a share is delegated, so it never satisfies a step-up permission.
      return applyStepUp && this.stepUpRefuses(subject, action) ? { permit: false, applicable: true, reason: STEP_UP_REASON, policyIds: [] } : ceiling;
    }

    const policyEvaluator = this.engine.getManager<PolicyEvaluatorLike>('PolicyEvaluator');
    if (!policyEvaluator) {
      logger.warn('[PDP] PolicyEvaluator not available, denying');
      return { permit: false, applicable: false, reason: 'no_evaluator', policyIds: [] };
    }

    let userContext: { username: string; roles: string[]; isAuthenticated: boolean };
    // #1173: the `typeof subject === 'object'` guard is load-bearing. A caller
    // passing a username STRING is the shape that loses the agent token, and
    // `'x' in 'jim'` throws rather than returning false.
    if (typeof subject === 'object' && subject !== null && 'resolveRolesNow' in subject) {
      const pip = this.informationPoint();
      if (!pip) {
        logger.warn('[PDP] PolicyInformationPoint not available to resolve roles, denying');
        return { permit: false, applicable: false, reason: 'no_information_point', policyIds: [] };
      }
      // #1999: a scheduled run names the job it acts as; the PIP decides who that is now.
      userContext = await (subject.job ? pip.resolveSubjectNow(subject.username, subject.job) : pip.resolveSubjectNow(subject.username));
    } else if (subject) {
      userContext = {
        username: subject.username,
        roles: subject.roles,
        isAuthenticated: subject.isAuthenticated
      };
    } else {
      // #1212: the named constant for nobody, never an inline literal.
      userContext = { ...ANONYMOUS_SUBJECT };
    }

    // The PDP speaks resources; PolicyEvaluator still speaks page names. The
    // translation lives here, in one line, until the evaluator moves to
    // resources — which is what lets assets and media stop inventing their own
    // paths. '*' is the capability form: the question is about the subject.
    const pageName = request.resource?.id ?? '*';
    // #2255: a page write is granted as `page-<verb>` on the user categories
    // and as `pushed-pages-<verb>` on the pushed ones; either is the right.
    const actions = pageWriteAlternatives(action);
    const pip = this.informationPoint();
    // #2261: the resolved identity, and what bears on `subject:aal` copied from the subject asked about
    // (a session's sign-in, a token's or a job's stored level), which the resolved context drops.
    const facts = { ...aalFactsOf(subject), username: userContext.username, isAuthenticated: userContext.isAuthenticated };
    // A subject attribute is read once per decision, however many policies name it.
    const reads = new Map<string, unknown>();
    const readSubject = (name: string): unknown => {
      if (!reads.has(name)) reads.set(name, pip?.subjectAttribute?.(facts, name));
      return reads.get(name);
    };
    // #2261: and the moment, read once per decision and shared by the page, the capability and the per-category asks.
    const environment = pip?.environmentReader?.();
    const readFacts = (name: string): unknown => (name.startsWith('environment:') ? environment?.(name) : readSubject(name));
    let result: EvaluationLike;
    if (request.resource?.type === 'page' && pageName !== '*') {
      // #2255 (XACML): the PEP names the page; the PIP supplies what the
      // policies read about it — its system-category and owner — from its id.
      const page = await pip?.pageAttributes?.(input, pageName, request.pageMetadata);
      result = await policyEvaluator.evaluateAccess({
        pageName,
        action,
        actions,
        userContext,
        attributes: { ...request.attributes, ...page?.attributes },
        readAttribute: (name) => (name.startsWith('resource:') ? page?.read(name.slice('resource:'.length)) : readFacts(name))
      });
    } else {
      result = await policyEvaluator.evaluateAccess({ pageName, action, actions, userContext, attributes: request.attributes, readAttribute: readFacts });
      // #2255: a page write asked with no page — a token's scope, a proxy
      // grant, an affordance — holds when some category grants it.
      if (!result.allowed && actions.length > 1 && !request.attributes) {
        result = await this.onSomeCategory(policyEvaluator, userContext, action, actions, readFacts) ?? result;
      }
    }
    // `hasDecision` false means no policy spoke — NotApplicable, not a deny.
    // The page door has further tiers to try; a capability check has none, and
    // treats silence as a refusal, which is what `permit: false` says here.
    if (result.allowed && applyStepUp && this.stepUpRefuses(subject, action)) {
      // #1635: granted, but not fresh enough to act. Routes turn this reason
      // into the /auth/reauth prompt; a door just sees a refusal.
      return { permit: false, applicable: true, reason: STEP_UP_REASON, policyIds: [] };
    }
    return {
      permit: result.allowed,
      applicable: result.hasDecision !== false,
      reason: result.policyName ?? result.reason ?? (result.allowed ? 'policy_allow' : 'policy_deny'),
      policyIds: result.policyIds ?? [],
      ...(result.conditionNotMet?.length ? { conditionNotMet: result.conditionNotMet } : {})
    };
  }

  /**
   * The first declared system category on which the policies permit a page
   * write (#2255, decision 10), or null. Asked once per category, so a deny
   * on one still wins there. Owner conditions are unknown here (no page), so
   * a grant that needs the author does not count. Only enabled categories
   * that are not bound to a location count (#2268): `shared` is a shared
   * folder's, decided with the folder, and every account holds `vault-owner`,
   * so counting it would give a reader every page write as a capability.
   */
  private async onSomeCategory(
    evaluator: PolicyEvaluatorLike,
    userContext: { username: string; roles: string[]; isAuthenticated: boolean },
    action: string,
    actions: readonly string[],
    readFacts: (name: string) => unknown
  ): Promise<EvaluationLike | null> {
    for (const category of this.declaredCategories(true)) {
      const r = await evaluator.evaluateAccess({
        pageName: '*', action, actions, userContext,
        attributes: { 'system-category': category },
        readAttribute: (name) => (name.startsWith('resource:') ? undefined : readFacts(name))
      });
      if (r.allowed) return r;
    }
    return null;
  }

  /**
   * Every system category the catalogue declares, core and add-ons, enabled
   * or not, lowercased; with `inUse`, only those enabled and not bound to a
   * shared folder (`storageLocation.sharedfolder`).
   */
  private declaredCategories(inUse = false): string[] {
    const catalogue = this.engine.getManager<ConfigurationManager>('ConfigurationManager')?.getProperty('ngdpbase.system-category', {});
    if (!catalogue || typeof catalogue !== 'object') return [];
    return Object.entries(catalogue as Record<string, { label?: unknown; enabled?: unknown; storageLocation?: { sharedfolder?: unknown } }>)
      .filter(([, entry]) => !inUse || (entry?.enabled !== false && entry?.storageLocation?.sharedfolder !== true))
      .map(([key, entry]) => (typeof entry?.label === 'string' && entry.label ? entry.label : key).toLowerCase());
  }

  /**
   * May an administrator enter `owner`'s vault (#2255,
   * `ngdpbase.vaults.admin-access`)? Asked only after the container rule has
   * refused someone who is not the owner. Yes when all hold:
   *
   * - the key is true, read now, on every request (shipped true);
   * - the caller is a signed-in session or a job, not a share link, a proxy
   *   or an agent token;
   * - the caller holds `admin-system`;
   * - the vault is not encrypted: an encrypted vault always needs its key,
   *   whatever the key says, so it is not entered at all.
   *
   * `record` true (a door) writes `vault-admin-access` with the administrator
   * as the actor and the owner, vault and page named; an affordance passes
   * false and records nothing. Lists and search never ask this, so an
   * administrator does not see other people's vault pages listed.
   */
  async adminMayEnterVault(ctx: ActorContext | null | undefined, owner: string, vault: string, resource: string, record = true): Promise<boolean> {
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    if (!ctx || configManager?.getProperty(VAULTS_ADMIN_ACCESS_KEY, false) !== true) return false;
    if (!isJobContext(ctx) && (ctx.viaShare || ctx.viaProxy || ctx.viaToken)) return false;
    if (!(await this.permits(ctx, 'admin-system'))) return false;
    const shares = this.engine.getManager<{ isEncryptedVault?(owner: string, vault: string): Promise<boolean> }>('ShareManager');
    // Not knowing is not unencrypted: without the answer, stay out.
    const encrypted = shares?.isEncryptedVault ? await shares.isEncryptedVault(owner, vault).catch(() => true) : true;
    if (encrypted) return false;
    if (record) {
      const who = actorOf(ctx);
      // #1825: the vault's owner by identity @id, the username beside it, so the owner's access view lists who entered.
      const vaultOwner = await auditOwnerOf(this.engine, owner);
      await recordAuditEvent(
        this.engine.getManager('AuditManager'),
        {
          eventType: AUDIT_EVENT.VAULT_ADMIN_ACCESS,
          ...who,
          action: 'vault-admin-access',
          resource,
          resourceType: 'page',
          result: 'allow',
          reason: `administrator inside ${owner}'s vault '${vault}' (ngdpbase.vaults.admin-access)`,
          severity: 'medium',
          metadata: { ...who.metadata, owner, ...vaultOwner, vault }
        },
        (err) => logger.warn(`[PDP] audit of an administrator in ${owner}'s vault failed: ${err instanceof Error ? err.message : String(err)}`)
      );
    }
    return true;
  }

  /**
   * The declared system categories on which an allow policy grants `action`
   * through the `system-category` resource type (#2255). The sitemap asks it
   * with `pushed-pages-edit` to leave pushed pages out. A summary of the
   * policies, never an answer to "may this subject".
   */
  /**
   * May this subject act on one stored add-on record (#1823)?
   *
   * The manager passes attributes it read from the row. `owner` is the
   * identity @id. A type that declares `owner` is allowed only when that @id
   * is the subject's (the person a proxy grant represents, not the actor),
   * and policy also allows the action. A role does not bypass the owner. A
   * type with no `owner` is policy alone. A core type (`page`, `vault`, …)
   * is not decided here. Missing data throws {@link OwnedRecordError}; the
   * caller fails closed. This records nothing.
   */
  async decideOwnedRecord(input: DecisionInput, request: OwnedRecordAsk): Promise<Decision> {
    // A policy glob cannot cover an id its own matcher rejects (empty, '.', '..', a line
    // break), nor one with a path separator, so a deny on the type would not reach it. Test with
    // the matcher and options PolicyEvaluator.namesDeclaredType uses (PR #2324 review, M2).
    const id = request.resource.id;
    if (typeof id !== 'string' || id.includes('/') || !micromatch.isMatch(id, '*', { dot: true }) || !micromatch.isMatch(id, '**', { dot: true })) throw new OwnedRecordError(`record id '${String(id)}' cannot be decided: it must be non-empty, contain no '/', no line break, and not be '.' or '..'`);
    const prepared = await this.prepareOwned(input, request.action, request.resource.type);
    if ('decision' in prepared) return prepared.decision;
    const { subject, userContext } = prepared;
    const entry = prepared.entry;
    if (this.typeDeclaresOwner(entry)) {
      const owner = this.storedOwner(request.resource.type, request.resource.attributes);
      const mismatch = await this.ownerMismatch(userContext, owner);
      if (mismatch) return mismatch;
    }
    const typeResult = await this.ownedTypeResult(request.resource.type, id, request.action, userContext, subject, request.resource.attributes ?? {});
    if (typeResult.hasDecision && !typeResult.allowed) return this.decisionFrom(typeResult, false);
    // Deny overrides allow across both forms: a deny written on `page *` or
    // with no resources refuses a type allow too (PR #2324 review, M1).
    const capability = await this.decide(input, { action: request.action });
    if (!capability.permit && capability.applicable) return capability;
    if (typeResult.hasDecision && typeResult.allowed) {
      if (this.stepUpRefuses(subject, request.action)) return { permit: false, applicable: true, reason: STEP_UP_REASON, policyIds: [] };
      return this.decisionFrom(typeResult, true);
    }
    return capability;
  }

  /**
   * May this subject list a type, and which rows (#1823)?
   *
   * An allow for a type that declares `owner` carries one filter, `owner`
   * equals the subject's identity @id. The manager binds that value; it is
   * not SQL. An allow for a type with no owner carries an empty filter: policy
   * alone, no row constraint. A refusal is `{ decision: 'deny' }`, never an
   * empty filter and never an empty row set from this method. Missing data
   * throws {@link OwnedRecordError}. This records nothing: the list is logged
   * once by the manager that applies it.
   */
  async decideOwnedList(input: DecisionInput, request: OwnedListAsk): Promise<OwnedListDecision> {
    const prepared = await this.prepareOwned(input, request.action, request.resource.type);
    if ('decision' in prepared) return { decision: 'deny', reason: prepared.decision.reason, policyIds: prepared.decision.policyIds };
    const { subject, userContext, entry } = prepared;
    let ownerFilter: readonly OwnedRecordFilter[] = [];
    if (this.typeDeclaresOwner(entry)) {
      const who = await this.subjectOwnerId(userContext);
      if (who.deny) return { decision: 'deny', reason: who.deny.reason, policyIds: who.deny.policyIds };
      ownerFilter = [{ attribute: 'owner', operator: 'equals', values: [who.id] }];
    }
    const typeResult = await this.ownedTypeResult(request.resource.type, '*', request.action, userContext, subject, {});
    if (typeResult.hasDecision && !typeResult.allowed) {
      return { decision: 'deny', reason: typeResult.policyName ?? typeResult.reason ?? 'policy_deny', policyIds: typeResult.policyIds ?? [] };
    }
    // Deny overrides allow across both forms (PR #2324 review, M1).
    const typeAllows = typeResult.hasDecision && typeResult.allowed;
    const capability = await this.decide(input, { action: request.action });
    if (!capability.permit && (capability.applicable || !typeAllows)) {
      return { decision: 'deny', reason: capability.reason, policyIds: capability.policyIds };
    }
    if (typeAllows && this.stepUpRefuses(subject, request.action)) {
      return { decision: 'deny', reason: STEP_UP_REASON, policyIds: [] };
    }
    return { decision: 'allow', filter: ownerFilter };
  }

  /**
   * The ceilings, the declared type, and a reader for conditions. A ceiling
   * denial is the whole answer. Anything that cannot be decided throws.
   */
  private async prepareOwned(
    input: DecisionInput,
    action: string,
    type: string
  ): Promise<{ subject: PermissionSubject | JobSubject | null; userContext: { username: string; roles: string[]; isAuthenticated: boolean; job?: string }; entry: { attributes?: Record<string, { type?: string }> } } | { decision: Decision }> {
    if (typeof type !== 'string' || type === '') throw new OwnedRecordError('a record decision needs a resource type');
    if (Object.hasOwn(RESOURCE_MATCHERS, type)) throw new OwnedRecordError(`resource type '${type}' is decided by its own door`);
    const entry = this.ownedTypeEntry(type);
    const subject = decisionSubject(input) ?? null;
    // A share delegates pages and assets, never an add-on's records, and its
    // resources say nothing about them (PR #2324 review, M4).
    if (subject?.viaShare) return { decision: { permit: false, applicable: true, reason: 'share_resource_deny', policyIds: [] } };
    const ceiling = await this.ceiling(subject, { action, resource: { type, id: '*' } });
    if (ceiling && !ceiling.permit) return { decision: ceiling };
    const userContext = await this.ownedUserContext(subject);
    if ('decision' in userContext) return userContext;
    return { subject, userContext: userContext.userContext, entry };
  }

  private ownedTypeEntry(type: string): { attributes?: Record<string, { type?: string }> } {
    const types = this.engine.getManager<ConfigurationManager>('ConfigurationManager')?.getProperty('ngdpbase.access.resource-types', null);
    const map = asRecord(types);
    const entry = map ? asRecord(map[type]) : null;
    if (!map || !Object.hasOwn(map, type) || !entry) {
      throw new OwnedRecordError(`resource type '${type}' is not declared in ngdpbase.access.resource-types`);
    }
    if (entry.attributes === undefined) return {};
    // A malformed owner declaration must not make an owner type policy-alone (PR #2324 review, M3).
    const ownerProblem = ownerDeclarationProblem(type, entry);
    if (ownerProblem) throw new OwnedRecordError(ownerProblem);
    const declared = asRecord(entry.attributes);
    if (!declared) throw new OwnedRecordError(`resource type '${type}' has attributes that cannot be read`);
    const attributes: Record<string, { type?: string }> = {};
    for (const name of Object.keys(declared)) {
      const decl = asRecord(declared[name]);
      if (decl && typeof decl.type === 'string') attributes[name] = { type: decl.type };
    }
    return { attributes };
  }

  private typeDeclaresOwner(entry: { attributes?: Record<string, { type?: string }> }): boolean {
    const owner = entry.attributes?.owner;
    if (!owner) return false;
    if (owner.type !== 'identity') throw new OwnedRecordError('owner is declared but not as an identity @id');
    return true;
  }

  /** The owner the manager read. Missing on an owner-typed record cannot be decided. */
  private storedOwner(type: string, attributes: Record<string, unknown> | undefined): string {
    const owner = attributes?.owner;
    if (typeof owner !== 'string' || owner === '') {
      throw new OwnedRecordError(`resource type '${type}' declares owner, and the stored row has none`);
    }
    return owner;
  }

  private async ownerMismatch(
    userContext: { username: string; roles: string[]; isAuthenticated: boolean; job?: string },
    owner: string
  ): Promise<Decision | null> {
    const who = await this.subjectOwnerId(userContext);
    if (who.deny) return who.deny;
    if (who.id === owner) return null;
    return { permit: false, applicable: true, reason: 'not-the-owner', policyIds: [] };
  }

  /** The subject's identity @id, or a denial when nobody is signed in. A signed-in subject with no identity cannot be decided. */
  private async subjectOwnerId(
    userContext: { username: string; roles: string[]; isAuthenticated: boolean; job?: string }
  ): Promise<{ id: string; deny?: undefined } | { id?: undefined; deny: Decision }> {
    if (userContext.isAuthenticated !== true || typeof userContext.job === 'string' || userContext.username === '' || userContext.username === 'anonymous') {
      return { deny: { permit: false, applicable: true, reason: 'not-the-owner', policyIds: [] } };
    }
    const identities = this.engine.getManager<{ identityIdOf?(ctx: ActorContext, username: string): Promise<string | null> }>('IdentityManager');
    if (typeof identities?.identityIdOf !== 'function') {
      throw new OwnedRecordError('IdentityManager is not available, so the owner cannot be decided');
    }
    const id = await identities.identityIdOf(systemContext(this.engine, 'decide an add-on record: the subject identity @id (#1823)'), userContext.username);
    if (typeof id !== 'string' || id === '') {
      throw new OwnedRecordError(`no identity @id for '${userContext.username}', so the owner cannot be decided`);
    }
    return { id };
  }

  private async ownedUserContext(
    subject: PermissionSubject | JobSubject | null
  ): Promise<{ userContext: { username: string; roles: string[]; isAuthenticated: boolean; job?: string } } | { decision: Decision }> {
    if (typeof subject === 'object' && subject !== null && 'resolveRolesNow' in subject) {
      const pip = this.informationPoint();
      if (!pip) return { decision: { permit: false, applicable: false, reason: 'no_information_point', policyIds: [] } };
      const resolved = await (subject.job ? pip.resolveSubjectNow(subject.username, subject.job) : pip.resolveSubjectNow(subject.username));
      return { userContext: resolved };
    }
    if (subject) return { userContext: { username: subject.username, roles: subject.roles, isAuthenticated: subject.isAuthenticated } };
    return { userContext: { ...ANONYMOUS_SUBJECT } };
  }

  /**
   * Condition values (#1823). A `resource:` attribute is the value the manager
   * read from the stored row, never a request field. Subject and environment
   * attributes come from the PIP.
   */
  private ownedReader(
    subject: PermissionSubject | JobSubject | null,
    userContext: { username: string; roles: string[]; isAuthenticated: boolean },
    stored: Record<string, unknown>
  ): (name: string) => unknown {
    const pip = this.informationPoint();
    const facts = { ...aalFactsOf(subject), username: userContext.username, isAuthenticated: userContext.isAuthenticated };
    const reads = new Map<string, unknown>();
    const environment = pip?.environmentReader?.();
    return (name: string): unknown => {
      if (name.startsWith('resource:')) {
        const key = name.slice('resource:'.length);
        return Object.hasOwn(stored, key) ? stored[key] : undefined;
      }
      if (name.startsWith('environment:')) return environment?.(name);
      if (!reads.has(name)) reads.set(name, pip?.subjectAttribute?.(facts, name));
      return reads.get(name);
    };
  }

  private async ownedTypeResult(
    type: string,
    id: string,
    action: string,
    userContext: { username: string; roles: string[]; isAuthenticated: boolean; job?: string },
    subject: PermissionSubject | JobSubject | null,
    stored: Record<string, unknown>
  ): Promise<EvaluationLike> {
    const evaluator = this.engine.getManager<PolicyEvaluatorLike>('PolicyEvaluator');
    if (!evaluator?.evaluateDeclaredResource) throw new OwnedRecordError('PolicyEvaluator is not available, so the record cannot be decided');
    return evaluator.evaluateDeclaredResource({
      resourceType: type,
      id,
      action,
      userContext,
      readAttribute: this.ownedReader(subject, userContext, stored)
    });
  }

  private decisionFrom(result: EvaluationLike, allowed: boolean): Decision {
    return {
      permit: allowed,
      applicable: result.hasDecision !== false,
      reason: result.policyName ?? result.reason ?? (allowed ? 'policy_allow' : 'policy_deny'),
      policyIds: result.policyIds ?? [],
      ...(result.conditionNotMet?.length ? { conditionNotMet: result.conditionNotMet } : {})
    };
  }

  /**
   * The system-categories whose pages an anonymous visitor may not read, by a deny of `action` that names
   * only categories (#2996): the shipped `ngdpbase.user-profile: private` rule or one a site wrote. A deny
   * with a condition counts, since leaving a page out is the safe error. The sitemap leaves these out and
   * keeps the rest, as `categoriesGranting` does for pushed pages (#2255).
   */
  categoriesDenying(action: string): string[] {
    const policies = this.policies().filter((p) => p.effect === 'deny' && (p.actions ?? []).some((a) => a === action || a === '*') && deniesAnonymous(p));
    return this.declaredCategories().filter((category) => policies.some((p) =>
      (p.resources ?? []).some((r) => r.type === 'system-category' && micromatch.isMatch(category, r.pattern))));
  }

  categoriesGranting(action: string): string[] {
    const policies = this.policies().filter((p) => p.effect !== 'deny' && (p.actions ?? []).some((a) => a === action || a === '*'));
    return this.declaredCategories().filter((category) => policies.some((p) =>
      (p.resources ?? []).some((r) => r.type === 'system-category' && micromatch.isMatch(category, r.pattern))));
  }
}

export default PolicyDecisionPoint;
