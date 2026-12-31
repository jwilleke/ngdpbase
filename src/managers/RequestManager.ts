/**
 * RequestManager — the one core way to review and track requests (#2072, #2799).
 *
 * An add-on (or a form set to need review) files a request through this door,
 * naming the permission whose holders may decide it and the handler that
 * carries it out. The holders are notified, see their open requests on one
 * screen (`/reviews`), and approve or reject.
 *
 * Lifecycle (#2799, slice 2 of #2227):
 * - Canonical statuses: `new`, `assigned`, `in-progress`, `waiting-on-requester`,
 *   `resolved`, `closed`, `approved`, `rejected`, `withdrawn`. Allowed steps live
 *   in one table in `requestTransitions.ts`. Legacy `open` maps to `new`.
 * - `escalated` is a flag and history event (`InformAction`), never a status.
 * - Every step appends a `schema.org` `Action` row to `review_request_history`.
 * - Priority uses HL7 FHIR RequestPriority (`routine`, `urgent`, `asap`, `stat`),
 *   defaulting to `routine`.
 *
 * Routing (#3029, slice 3 of #2227):
 * - A request type's handler is set in its add-on's `ngdpbase.addons.<slug>.routing`
 *   (`{ "<kind>": { "handler": { "permission" | "email-group" | "code": "..." } }, "default": ... }`).
 *   No entry routes it to the holders of its `decidePermission`, as before.
 * - `assign` moves it to `assigned` (`AssignAction`), `forward` hands it to another
 *   handler (`TransferAction`); each writes one history row with from, to and time.
 *   Both are asked of the PDP by the request's `decidePermission`.
 * - `listQueue` follows the current handler, so a forwarded request leaves the
 *   previous handler's queue. Notices stay generic.
 * - `approved` means the decision is made, not that the work is done: it stays
 *   open until the handler confirms execution and transitions to `closed`. A
 *   handler failure leaves the request open in `approved` with the reason
 *   recorded on the request and in history so it stays visible and retryable.
 *
 * Requests and their history are kept in core's application database
 * (`review_requests`, `review_request_history`), and only while it is
 * encrypted: a request's summary, details and history notes can be personal.
 * What leaves it is names only: the notice to deciders names the request's
 * kind, the audit records and the log carry its id, kind and handler.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { SimpleRateLimiter } from '../utils/SimpleRateLimiter.js';
import BaseManager from './BaseManager.js';
import logger from '../utils/logger.js';
import type { WikiEngine } from '../types/WikiEngine.js';
import type BackgroundJobManager from './BackgroundJobManager.js';
import { systemContext, systemPrincipalOf } from '../context/bootActions.js';
import type { ActorContext } from '../context/ActorContext.js';
import { actorOf } from '../context/ActorContext.js';
import { effectiveAal } from '../utils/policyAttributes.js';
import { recordAuditEvent, type AuditEventSink } from '../utils/auditEvents.js';
import { AUDIT_EVENT, type AuditEventName } from '../utils/auditEventNames.js';
import { isGrantable } from '../utils/permissionCatalog.js';
import { KeyedSerial } from '../utils/keyedSerial.js';
import { parseSlaDuration, requestActiveMs, requestDueAt, type RequestSlaRule } from '../utils/requestSla.js';
import type { Decision } from '../types/Policy.js';
import type {
  RequestActionStatus,
  RequestActionType,
  RequestHandlerRef,
  RequestHistoryEntry,
  RequestPriority,
  RequestRoute,
  RequestRouteHandler,
  RequestStatus,
  RequestStatusChange,
  RequestStatusChangeCallback,
  RequestTransitionOptions,
  ReviewDecision,
  ReviewHandler,
  ReviewHandlerResult,
  ReviewRequest,
  ReviewRequestInput,
  ReviewStatus,
  PersonalRequest,
  PersonalRequestFilter,
  PersonalRequestList,
  PersonalRequestView
} from '../types/Request.js';
import {
  ALLOWED_TRANSITIONS,
  DEFAULT_REQUEST_PRIORITY,
  OPEN_REQUEST_STATUSES,
  REQUEST_ACTION_TYPES,
  REQUEST_PRIORITIES,
  REQUEST_PRIORITY_SYSTEM,
  REQUEST_STATUSES,
  TERMINAL_REQUEST_STATUSES,
  actionTypeForTransition,
  canTransition,
  isOpenStatus,
  isRequestPriority,
  isRequestStatus,
  isTerminalStatus,
  normalizeStatus
} from './requestTransitions.js';

export type {
  RequestStatusChange,
  RequestStatusChangeCallback,
  RequestActionStatus,
  RequestActionType,
  RequestHandlerRef,
  RequestRoute,
  RequestRouteHandler,
  RequestHistoryEntry,
  RequestPriority,
  RequestStatus,
  RequestTransitionOptions,
  ReviewDecision,
  ReviewHandler,
  ReviewHandlerResult,
  ReviewRequest,
  ReviewRequestInput,
  ReviewStatus
};

export {
  ALLOWED_TRANSITIONS,
  DEFAULT_REQUEST_PRIORITY,
  OPEN_REQUEST_STATUSES,
  REQUEST_ACTION_TYPES,
  REQUEST_PRIORITIES,
  REQUEST_PRIORITY_SYSTEM,
  REQUEST_STATUSES,
  TERMINAL_REQUEST_STATUSES,
  actionTypeForTransition,
  canTransition,
  isOpenStatus,
  isRequestPriority,
  isRequestStatus,
  isTerminalStatus,
  normalizeStatus
};

/** Defaults for the `ngdpbase.reviews.*` keys, stated once (the shipped config carries the same). */
const DEFAULT_RETENTION_DAYS = 365;
const DEFAULT_LIST_LIMIT = 200;
const DEFAULT_DETAILS_MAX_BYTES = 65536;

/** `<slug>.<name>`: an add-on's own prefix, then a name. */
const PREFIXED_ID = /^([a-z0-9][a-z0-9-]*)\.([a-z0-9][a-z0-9.-]*)$/;

/** The longest subject, summary and note kept, in characters. Fixed: they are labels, not content. */
const SUBJECT_MAX = 200;
const SUMMARY_MAX = 500;
const NOTE_MAX = 2000;

/** BackgroundJobManager job that retries failed status-change callbacks (#3031). */
const CALLBACK_RETRY_JOB = 'core.request-status-callback-retry';
const CALLBACK_MAX_RETRIES = 3;
/** `sla=due-soon`: due within the next 24 hours and not yet overdue (#3030). */
const DUE_SOON_MS = 24 * 60 * 60 * 1000;

/** BackgroundJobManager job that escalates requests by their SLA (#3032). */
const SLA_JOB = 'core.request-sla-escalation';
const SLA_STEP_NOTE = 'Automatic SLA escalation ';
const SLA_DONE: readonly RequestStatus[] = ['closed', 'rejected', 'withdrawn', 'resolved'];

function isSlaObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

interface EscalationStep {
  to: RequestRoute;
  cc: string[];
}

interface PendingCallbackRetry {
  change: RequestStatusChange;
  retries: number;
}
interface CallbackTask {
  change: RequestStatusChange;
  retry?: PendingCallbackRetry;
  finish?: (delivered: boolean) => void;
}
interface CallbackDelivery {
  tasks: CallbackTask[];
  started: boolean;
  done: Promise<void>;
  finish: () => void;
}
const NOTE_ACTION_TYPES: ReadonlySet<string> = new Set(['CommentAction', 'AssignAction', 'TransferAction']);
const ALL_ACTION_TYPES: ReadonlySet<string> = new Set(REQUEST_ACTION_TYPES);

/** The door said no: the caller may not decide (or see) this request. `decision` is the PDP's answer. */
/**
 * #3035: deciding a request needs a live AAL2 browser session (a passkey or a
 * second factor). A bearer credential (an agent token, an OIDC access token, an
 * Authentik JWT) never qualifies, even one minted at AAL2, because its level
 * records who minted it, not who holds it. A share link and a missing level
 * are refused too. Asked here, not only in the HTTP route, so the add-on door
 * (reviews.decide) is covered as well.
 */
function requireLiveAal2(ctx: ActorContext, permission: string): void {
  const facts = (ctx ?? {}) as { viaToken?: unknown; bearerWithoutLevel?: unknown; viaShare?: unknown };
  const level = effectiveAal(ctx);
  if (facts.viaToken || facts.bearerWithoutLevel || facts.viaShare || level === undefined || level < 2) {
    throw new ReviewRefusedError(permission, { permit: false, applicable: true, reason: 'aal2_required', policyIds: [] });
  }
}

export class ReviewRefusedError extends Error {
  override readonly name = 'ReviewRefusedError';
  constructor(public readonly permission: string, public readonly decision: Decision) {
    super(`Refused: '${permission}' is required to decide this request`);
  }
}

/** Too many attempts to use or resend a private request link (#3451). */
export class ReviewLinkRateLimitError extends Error {
  override readonly name = 'ReviewLinkRateLimitError';
  constructor(readonly retryAfterMs: number) {
    super('Too many attempts. Try again later.');
  }
}

const linkHash = (token: string): string => createHash('sha256').update(token).digest('hex');
const newLinkToken = (): string => randomBytes(32).toString('base64url');
const isLinkEmail = (value: string): boolean => value.length <= 254 && /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(value);

/** Requests cannot be kept on this site right now; the message says why and how to fix it. */
export class ReviewsUnavailableError extends Error {
  override readonly name = 'ReviewsUnavailableError';
}

/** A request that is not open any more (closed, rejected or withdrawn, or does not exist). */
export class ReviewNotOpenError extends Error {
  override readonly name = 'ReviewNotOpenError';
}

/** What was filed is not a valid request; the message says what is wrong. */
export class ReviewInputError extends Error {
  override readonly name = 'ReviewInputError';
}

/** A status transition that is not permitted by ALLOWED_TRANSITIONS (#2799). */
export class ReviewTransitionError extends Error {
  override readonly name = 'ReviewTransitionError';
  constructor(public readonly from: RequestStatus, public readonly to: RequestStatus) {
    super(`Cannot move request from '${from}' to '${to}'`);
  }
}

/** The handler did not carry out an approved request; it stays open in `approved` with `reason`. */
export class ReviewHandlerFailedError extends Error {
  override readonly name = 'ReviewHandlerFailedError';
  constructor(public readonly request: ReviewRequest, public readonly reason: string) {
    super(`The request was not carried out: ${reason}`);
  }
}

interface Statement {
  run(...params: unknown[]): { changes: number };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}
interface Handle {
  prepare(sql: string): Statement;
  exec(sql: string): unknown;
}

interface DatabaseDoor {
  isEnabled(): boolean;
  isEncrypted(): boolean;
  getHandle<H>(): H;
  getUnavailableReason?(): string | null;
}

interface Decider {
  decide(subject: ActorContext, request: { action: string }): Promise<Decision>;
  permits(subject: ActorContext, action: string): Promise<boolean>;
  usersHolding(action: string): Promise<string[] | null>;
}

interface ConfigReader {
  getProperty(key: string, fallback: unknown): unknown;
}

interface Mailer {
  sendTo(ctx: ActorContext, to: string, subject: string, text: string): Promise<void>;
}

interface UserLookup {
  getUser(username: string): Promise<{ email?: string } | undefined>;
}

interface Notifier {
  createNotification(n: { type: 'system'; level: 'info' | 'warning'; title: string; message: string; targetUsers: string[] }): Promise<unknown>;
}

interface Row {
  id: string;
  kind: string;
  handler_id: string;
  decide_permission: string;
  subject: string;
  summary: string;
  details: string;
  status: string;
  priority?: string | null;
  escalated?: number | null;
  filed_at: string;
  filed_by: string;
  decided_at: string | null;
  decided_by: string | null;
  note: string | null;
  outcome: string | null;
  failed_at: string | null;
  failure: string | null;
  routed_to?: string | null;
  outsider_email?: string | null;
  outsider_token_hash?: string | null;
  sla?: string | null;
}

interface HistoryRow {
  id: string;
  request_id: string;
  action_type: RequestActionType;
  action_status: RequestActionStatus;
  from_status: string | null;
  to_status: string | null;
  actor: string;
  at: string;
  note: string | null;
  from_handler?: string | null;
  to_handler?: string | null;
  shared_reply?: number | null;
}

const ROUTE_KINDS: readonly RequestRoute['kind'][] = ['permission', 'email-group', 'code'];

/** `<kind>:<target>` as stored in `routed_to`, `from_handler` and `to_handler` (#3029). */
function encodeRoute(route: RequestRoute | null | undefined): string | null {
  return route ? `${route.kind}:${route.target}` : null;
}

function decodeRoute(value: string | null | undefined): RequestRoute | null {
  if (!value) return null;
  const at = value.indexOf(':');
  const kind = value.slice(0, at) as RequestRoute['kind'];
  if (at < 1 || !ROUTE_KINDS.includes(kind)) return null;
  return { kind, target: value.slice(at + 1) };
}

function sameRoute(a: RequestRoute, b: RequestRoute): boolean {
  return a.kind === b.kind && a.target === b.target;
}

function fromRow(row: Row): ReviewRequest {
  const priority = isRequestPriority(row.priority) ? row.priority : DEFAULT_REQUEST_PRIORITY;
  return {
    id: row.id,
    kind: row.kind,
    subject: row.subject,
    summary: row.summary,
    details: JSON.parse(row.details) as ReviewRequest['details'],
    decidePermission: row.decide_permission,
    handlerId: row.handler_id,
    status: normalizeStatus(row.status),
    priority,
    escalated: Boolean(row.escalated),
    routedTo: decodeRoute(row.routed_to) ?? { kind: 'permission', target: row.decide_permission },
    filedAt: row.filed_at,
    filedBy: row.filed_by,
    decidedAt: row.decided_at,
    decidedBy: row.decided_by,
    note: row.note,
    outcome: row.outcome,
    failedAt: row.failed_at,
    failure: row.failure
  };
}

function fromHistoryRow(row: HistoryRow): RequestHistoryEntry {
  return {
    id: row.id,
    requestId: row.request_id,
    actionType: row.action_type,
    actionStatus: row.action_status,
    fromStatus: row.from_status ? normalizeStatus(row.from_status) : null,
    toStatus: row.to_status ? normalizeStatus(row.to_status) : null,
    actor: row.actor,
    at: row.at,
    note: row.note,
    fromHandler: decodeRoute(row.from_handler),
    toHandler: decodeRoute(row.to_handler),
    ...(row.shared_reply ? { sharedReply: true } : {})
  };
}

/** A short, single-line text, or the reason it is not one. */
function label(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || value.trim() === '') throw new ReviewInputError(`A request needs a ${field}`);
  return value.trim().replace(/\s+/g, ' ').slice(0, max);
}

function cleanOptionalNote(note: unknown): string | null {
  return typeof note === 'string' && note.trim() ? note.trim().slice(0, NOTE_MAX) : null;
}

/** An escalation row: InformAction that leaves the status as it was (callback results record the change they report). */
function isEscalation(h: RequestHistoryEntry): boolean {
  return h.actionType === 'InformAction' && h.actionStatus === 'CompletedActionStatus' && h.fromStatus === h.toStatus;
}

function actorName(ctx: ActorContext): string {
  const who = actorOf(ctx);
  return who.user && who.user.toLowerCase() !== 'anonymous' ? who.user : 'anonymous';
}

function messageOf(err: unknown): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  if (typeof err === 'string' && err.trim()) return err.trim();
  return 'The handler failed';
}

class RequestManager extends BaseManager {
  readonly description = 'Requests for review: filed by add-ons, decided by the holders of a permission, carried out by the add-on (#2072)';

  private db: Handle | null = null;
  private readonly handlers = new Map<string, { owner: string; run: ReviewHandler; onStatusChange?: RequestStatusChangeCallback }>();
  /** Status callbacks per request, delivered in order after the request's lock is released (#3031). */
  private readonly callbackDeliveries = new Map<string, CallbackDelivery>();
  /** Changes saved by the operation holding each request's lock (#3031). */
  private readonly collectingChanges = new Map<string, RequestStatusChange[]>();
  private readonly pendingCallbackRetries = new Map<string, PendingCallbackRetry>();
  private retryingCallbacks = false;
  private runningSla = false;
  private cacheBumps: Promise<void> = Promise.resolve();
  /** Code that takes requests routed to it (#3029), by `<slug>.<name>`. */
  private readonly routeHandlers = new Map<string, { owner: string; run: RequestRouteHandler }>();
  private readonly serial = this.requestSerial();
  /** Emails per request, one after another, apart from the request's lock: a slow email holds up no other action (#3033). */
  private readonly emailSerial = this.requestSerial();
  /** Every private-link attempt, per client address (#3451). */
  private readonly linkLimiter = new SimpleRateLimiter({ max: 60, windowMs: 15 * 60 * 1000 });
  /** Resends of one request's private link (#3451). */
  private readonly linkResendLimiter = new SimpleRateLimiter({ max: 5, windowMs: 60 * 60 * 1000 });
  /** Non-null when requests cannot be kept on this site; shown on the admin dashboard and thrown by every door call. */
  private unavailable: string | null = 'RequestManager has not started';

  constructor(engine: WikiEngine) {
    super(engine);
  }

  /** A lock whose task ends only after the page cache has heard of its writes. */
  private requestSerial(): KeyedSerial {
    const flush = (): Promise<void> => this.cacheBumps;
    class RequestSerial extends KeyedSerial {
      override run<T>(key: string, task: () => Promise<T>): Promise<T> {
        return super.run(key, async () => {
          try {
            return await task();
          } finally {
            await flush();
          }
        });
      }
    }
    return new RequestSerial();
  }

  async initialize(config: Record<string, unknown> = {}): Promise<void> {
    await super.initialize(config);
    const database = this.engine.getManager<DatabaseDoor>('DatabaseManager');
    if (!database?.isEnabled()) {
      this.unavailable = 'Requests for review are kept in the application database, which is not open on this site. ' +
        "Set ngdpbase.database.provider to 'sqlite' and NGDPBASE_DATABASE_KEY in <FAST_STORAGE>/.env, then restart.";
      this.markDisabled(this.unavailable);
      logger.info(`[RequestManager] off: ${this.unavailable}`);
      return;
    }
    if (!database.isEncrypted()) {
      this.unavailable = 'Requests for review can hold personal details, and the application database is not encrypted, so none are kept. ' +
        'Set NGDPBASE_DATABASE_KEY in <FAST_STORAGE>/.env and restart; an existing unencrypted database must be moved under the key first (a backup and restore).';
      // #2354: the dashboard says it in plain words; the setting and key to change are in the log line below.
      this.markNeedsAttention('Requests for review are switched off, because they can hold personal details and the database is not encrypted. Ask whoever runs the server to set up an encryption key for the database; this is outside this page.');
      logger.warn(`[RequestManager] ${this.unavailable}`);
      return;
    }
    this.db = database.getHandle<Handle>();
    this.unavailable = null;
    const removed = this.removeExpired();
    this.ensureSlaJob();
    logger.info(`📝 RequestManager initialized (application database${removed > 0 ? `; ${removed} decided request(s) past retention removed` : ''})`);
  }

  /** Null when reviews are on; otherwise the plain-English reason they are off (for the admin dashboard and /reviews). */
  getUnavailableReason(): string | null {
    return this.unavailable;
  }

  /**
   * Register the handler that carries out an approved request. `owner` is the
   * add-on's slug (bound by `addonHost`); `handlerId` must start with
   * `<owner>.`, so one add-on cannot register or replace another's handler.
   */
  registerHandler(owner: string, handlerId: string, run: ReviewHandler, onStatusChange?: RequestStatusChangeCallback): void {
    const match = PREFIXED_ID.exec(String(handlerId));
    if (!match || match[1] !== owner) {
      throw new Error(`Add-on '${owner}' may register only its own review handlers ('${owner}.<name>'); '${String(handlerId)}' is not one of them`);
    }
    if (typeof run !== 'function') throw new Error(`Review handler '${handlerId}' is not a function`);
    if (onStatusChange !== undefined && typeof onStatusChange !== 'function') {
      throw new Error(`Status-change callback for review handler '${handlerId}' is not a function`);
    }
    this.handlers.set(handlerId, onStatusChange ? { owner, run, onStatusChange } : { owner, run });
    logger.info(`[RequestManager] handler registered: ${handlerId}`);
  }

  /**
   * Register code that takes requests routed to it (#3029), named in routing
   * configuration as `{ "code": "<owner>.<name>" }` or forwarded to. `owner` is
   * the add-on's slug (bound by `addonHost`); `handlerId` must start with `<owner>.`.
   */
  registerRouteHandler(owner: string, handlerId: string, run: RequestRouteHandler): void {
    const match = PREFIXED_ID.exec(String(handlerId));
    if (!match || match[1] !== owner) {
      throw new Error(`Add-on '${owner}' may register only its own route handlers ('${owner}.<name>'); '${String(handlerId)}' is not one of them`);
    }
    if (typeof run !== 'function') throw new Error(`Route handler '${handlerId}' is not a function`);
    this.routeHandlers.set(handlerId, { owner, run });
    logger.info(`[RequestManager] route handler registered: ${handlerId}`);
  }

  /** Drop every handler belonging to `owner` (called when an add-on unloads). */
  unregisterHandlers(owner: string): void {
    for (const [id, entry] of this.handlers) {
      if (entry.owner === owner) this.handlers.delete(id);
    }
    for (const [id, entry] of this.routeHandlers) {
      if (entry.owner === owner) this.routeHandlers.delete(id);
    }
  }

  /**
   * File a request. `ctx` is whoever the request is filed for (a public
   * form's anonymous visitor included); filing asks no permission, because
   * only add-on code reaches this, and an add-on files only for a handler it
   * registered. Holders of `decidePermission` are told, without waiting.
   *
   * @throws ReviewInputError when the request is malformed: a kind or handler
   *   outside the handler's add-on, an unknown or ungrantable permission, an
   *   unknown priority, no subject or summary, or details too large
   * @throws ReviewsUnavailableError when requests cannot be kept here
   */
  async fileRequest(ctx: ActorContext, input: ReviewRequestInput): Promise<ReviewRequest> {
    if (!ctx) throw new ReviewInputError('A request is filed with the context of whoever it is for');
    const db = this.open();
    const handler = this.handlers.get(String(input?.handlerId));
    if (!handler) throw new ReviewInputError(`No review handler '${String(input?.handlerId)}' is registered`);
    const kind = PREFIXED_ID.exec(String(input.kind));
    if (!kind || kind[1] !== handler.owner) {
      throw new ReviewInputError(`A request's kind starts with its add-on's slug ('${handler.owner}.<kind>'); '${String(input.kind)}' does not`);
    }
    const permission = String(input.decidePermission ?? '');
    const definitions = this.settings().getProperty('ngdpbase.permissions.definitions', {}) as Record<string, unknown>;
    if (!permission || !Object.prototype.hasOwnProperty.call(definitions, permission) || !isGrantable(definitions[permission])) {
      throw new ReviewInputError(`'${permission}' is not a permission this site grants, so nobody could decide the request`);
    }
    const priority = input.priority === undefined ? DEFAULT_REQUEST_PRIORITY : input.priority;
    if (!isRequestPriority(priority)) {
      throw new ReviewInputError(`A request's priority must be one of ${REQUEST_PRIORITIES.join(', ')} (${REQUEST_PRIORITY_SYSTEM}), not '${String(priority)}'`);
    }
    const details = input.details ?? {};
    if (typeof details !== 'object' || Array.isArray(details)) throw new ReviewInputError('A request\'s details are label and value pairs');
    const detailsJson = JSON.stringify(details);
    const maxBytes = this.number('ngdpbase.reviews.details-max-bytes', DEFAULT_DETAILS_MAX_BYTES);
    if (Buffer.byteLength(detailsJson, 'utf8') > maxBytes) {
      throw new ReviewInputError(`A request's details are larger than ${maxBytes} bytes (ngdpbase.reviews.details-max-bytes)`);
    }

    const request: ReviewRequest = {
      id: randomUUID(),
      kind: input.kind,
      subject: label(input.subject, 'subject', SUBJECT_MAX),
      summary: label(input.summary, 'summary', SUMMARY_MAX),
      details: JSON.parse(detailsJson) as ReviewRequest['details'],
      decidePermission: permission,
      handlerId: input.handlerId,
      status: 'new',
      priority,
      escalated: false,
      routedTo: this.routeFor(input.kind, permission),
      filedAt: new Date().toISOString(),
      // The anonymous subject is spelt 'Anonymous' (#1436): one spelling here, for the screen.
      filedBy: actorName(ctx),
      decidedAt: null, decidedBy: null, note: null, outcome: null, failedAt: null, failure: null
    };
    const sla = input.sla === undefined ? null : this.validateSlaOverride(input.sla, request.kind);
    let outsiderEmail: string | null = null;
    if (input.outsiderEmail !== undefined) {
      outsiderEmail = typeof input.outsiderEmail === 'string' ? input.outsiderEmail.trim() : '';
      if (!isLinkEmail(outsiderEmail)) throw new ReviewInputError('The email address for the private link is not valid');
    }
    const linkToken = outsiderEmail ? newLinkToken() : null;
    this.removeExpired();
    db.prepare(`INSERT INTO review_requests
      (id, kind, handler_id, decide_permission, subject, summary, details, status, priority, escalated, filed_at, filed_by, routed_to, outsider_email, outsider_token_hash, sla)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'new', ?, 0, ?, ?, ?, ?, ?, ?)`)
      .run(request.id, request.kind, request.handlerId, permission, request.subject, request.summary, detailsJson, request.priority, request.filedAt, request.filedBy,
        encodeRoute(request.routedTo), outsiderEmail, linkToken ? linkHash(linkToken) : null, sla);
    this.appendHistory(db, {
      requestId: request.id,
      actionType: 'CreateAction',
      actionStatus: 'CompletedActionStatus',
      fromStatus: null,
      toStatus: 'new',
      actor: request.filedBy,
      at: request.filedAt,
      note: null,
      toHandler: request.routedTo
    });
    await this.cacheBumps;
    await this.record(AUDIT_EVENT.REVIEW_FILED, ctx, request, 'review-file');
    void this.notifyHandler(request, ctx);
    if (linkToken) {
      void this.emailSerial.run(request.id, () => this.sendLinkEmail(request.id, linkToken, ctx)).catch(() => logger.error('[RequestManager] could not record private link email for request ' + request.id));
    }
    return request;
  }

  /**
   * The open requests routed to `ctx` that `ctx` may act on, oldest first
   * (#3029). Routed to a permission: `ctx` holds it. Routed to an email
   * group: `ctx`'s account email is that address. Routed to code: in no
   * person's queue. In every case `ctx` must also hold the request's
   * `decidePermission`, asked of the PDP. At most `ngdpbase.reviews.list-limit`.
   */
  async listQueue(ctx: ActorContext): Promise<ReviewRequest[]> {
    if (!ctx) return [];
    const db = this.open();
    const pdp = this.decider();
    if (!pdp) return [];
    const rows = db.prepare(
      "SELECT * FROM review_requests WHERE status NOT IN ('closed', 'rejected', 'withdrawn') ORDER BY filed_at ASC, id ASC"
    ).all() as Row[];
    const permits = new Map<string, boolean>();
    const mayAct = async (permission: string): Promise<boolean> => {
      let allowed = permits.get(permission);
      if (allowed === undefined) {
        allowed = await pdp.permits(ctx, permission);
        permits.set(permission, allowed);
      }
      return allowed;
    };
    let email: string | null | undefined;
    const myEmail = async (): Promise<string | null> => {
      if (email === undefined) {
        const name = actorName(ctx);
        const account = name === 'anonymous' ? undefined : await this.engine.getManager<UserLookup>('UserManager')?.getUser(name).catch(() => undefined);
        email = typeof account?.email === 'string' && account.email.trim() ? account.email.trim().toLowerCase() : null;
      }
      return email;
    };
    const limit = this.number('ngdpbase.reviews.list-limit', DEFAULT_LIST_LIMIT);
    const out: ReviewRequest[] = [];
    for (const row of rows) {
      const request = fromRow(row);
      const route = request.routedTo;
      let mine = false;
      if (route.kind === 'permission') mine = await mayAct(route.target);
      else if (route.kind === 'email-group') mine = (await myEmail()) === route.target.toLowerCase();
      if (mine && await mayAct(row.decide_permission)) out.push(request);
      if (out.length >= limit) break;
    }
    return out;
  }

  /**
   * Assign a request (#3029): move it to `assigned` (from `new`, or back from
   * `in-progress` or `waiting-on-requester`), routed to `to` or, with no
   * `to`, its current handler. Writes one `AssignAction` row with from, to and time.
   *
   * @throws ReviewRefusedError when `ctx` does not hold the request's permission
   * @throws ReviewNotOpenError when it does not exist or is already terminal
   * @throws ReviewTransitionError when it cannot move to `assigned` (already assigned: forward it)
   * @throws ReviewInputError when `to` is not a handler this site can route to
   */
  async assign(ctx: ActorContext, id: string, to?: RequestHandlerRef): Promise<ReviewRequest> {
    const db = this.open();
    return this.withStatusChanges(String(id), async () => {
      const row = db.prepare('SELECT * FROM review_requests WHERE id = ?').get(String(id)) as Row | undefined;
      if (!row) throw new ReviewNotOpenError('There is no such request');
      await this.requireDecider(ctx, row.decide_permission);
      const from = normalizeStatus(row.status);
      if (isTerminalStatus(from)) throw new ReviewNotOpenError(`This request was ${from} already`);
      if (!canTransition(from, 'assigned')) throw new ReviewTransitionError(from, 'assigned');
      const current = fromRow(row).routedTo;
      const target = to === undefined ? current : this.resolveRef(to, row.kind);
      const actor = actorName(ctx);
      db.prepare("UPDATE review_requests SET status = 'assigned', routed_to = ? WHERE id = ?").run(encodeRoute(target), row.id);
      this.appendHistory(db, {
        requestId: row.id,
        actionType: 'AssignAction',
        actionStatus: 'CompletedActionStatus',
        fromStatus: from,
        toStatus: 'assigned',
        actor,
        at: new Date().toISOString(),
        note: null,
        fromHandler: current,
        toHandler: target
      });
      const updated = fromRow({ ...row, status: 'assigned', routed_to: encodeRoute(target) });
      await this.record(AUDIT_EVENT.REVIEW_ASSIGNED, ctx, updated, 'review-assign', 'success', { routeKind: target.kind });
      if (!sameRoute(current, target)) void this.notifyHandler(updated, ctx);
      return updated;
    });
  }

  /**
   * Forward an open request to another handler (#3029), keeping its status.
   * Writes one `TransferAction` row with from, to, time and the optional note;
   * the previous handler no longer sees it in `listQueue`.
   *
   * @throws ReviewRefusedError when `ctx` does not hold the request's permission
   * @throws ReviewNotOpenError when it does not exist or is already terminal
   * @throws ReviewInputError when `to` is missing, the current handler, or not a handler this site can route to
   */
  async forward(ctx: ActorContext, id: string, to: RequestHandlerRef, note?: string): Promise<ReviewRequest> {
    const db = this.open();
    const cleanNote = cleanOptionalNote(note);
    return this.serial.run(String(id), async () => {
      const row = db.prepare('SELECT * FROM review_requests WHERE id = ?').get(String(id)) as Row | undefined;
      if (!row) throw new ReviewNotOpenError('There is no such request');
      await this.requireDecider(ctx, row.decide_permission);
      const status = normalizeStatus(row.status);
      if (isTerminalStatus(status)) throw new ReviewNotOpenError(`This request was ${status} already`);
      const current = fromRow(row).routedTo;
      const target = this.resolveRef(to, row.kind);
      if (sameRoute(current, target)) throw new ReviewInputError('The request is already routed to that handler');
      db.prepare('UPDATE review_requests SET routed_to = ? WHERE id = ?').run(encodeRoute(target), row.id);
      this.appendHistory(db, {
        requestId: row.id,
        actionType: 'TransferAction',
        actionStatus: 'CompletedActionStatus',
        fromStatus: status,
        toStatus: status,
        actor: actorName(ctx),
        at: new Date().toISOString(),
        note: cleanNote,
        fromHandler: current,
        toHandler: target
      });
      const updated = fromRow({ ...row, routed_to: encodeRoute(target) });
      await this.record(AUDIT_EVENT.REVIEW_FORWARDED, ctx, updated, 'review-forward', 'success', { routeKind: target.kind });
      void this.notifyHandler(updated, ctx);
      return updated;
    });
  }

  /**
   * The open requests `ctx` may decide, oldest first: each asked of the PDP
   * by its permission, with the caller's context, never a role. Includes
   * `approved` requests whose execution has not yet confirmed `closed`.
   * At most `ngdpbase.reviews.list-limit` of them.
   */
  async listOpen(ctx: ActorContext): Promise<ReviewRequest[]> {
    if (!ctx) return [];
    const db = this.open();
    const rows = db.prepare(
      "SELECT * FROM review_requests WHERE status NOT IN ('closed', 'rejected', 'withdrawn') ORDER BY filed_at ASC, id ASC"
    ).all() as Row[];
    const pdp = this.decider();
    if (!pdp) return [];
    const mayDecide = new Map<string, boolean>();
    const limit = this.number('ngdpbase.reviews.list-limit', DEFAULT_LIST_LIMIT);
    const out: ReviewRequest[] = [];
    for (const row of rows) {
      let allowed = mayDecide.get(row.decide_permission);
      if (allowed === undefined) {
        allowed = await pdp.permits(ctx, row.decide_permission);
        mayDecide.set(row.decide_permission, allowed);
      }
      if (allowed) out.push(fromRow(row));
      if (out.length >= limit) break;
    }
    return out;
  }

  /**
   * One request with its append-only history, when `ctx` may decide it
   * (open or terminal); null when there is no such request.
   *
   * @throws ReviewRefusedError when the caller does not hold its permission
   */
  async get(ctx: ActorContext, id: string): Promise<ReviewRequest | null> {
    const db = this.open();
    const row = db.prepare('SELECT * FROM review_requests WHERE id = ?').get(String(id)) as Row | undefined;
    if (!row) return null;
    await this.requireDecider(ctx, row.decide_permission);
    const request = fromRow(row);
    request.history = this.readHistory(db, request.id);
    return request;
  }

  /**
   * Send the generic email notice again to the open request's current email
   * group (#3033), whether the last one failed or the notice is needed again.
   * Records the new result in the request's history.
   *
   * @throws ReviewRefusedError when `ctx` does not hold the request's permission
   * @throws ReviewNotOpenError when it does not exist or is terminal
   * @throws ReviewInputError when it is not routed to an email group still in configuration
   */
  async resendEmail(ctx: ActorContext, id: string): Promise<RequestHistoryEntry> {
    const db = this.open();
    const read = (): Row => {
      const row = db.prepare('SELECT * FROM review_requests WHERE id = ?').get(String(id)) as Row | undefined;
      if (!row) throw new ReviewNotOpenError('There is no such request');
      return row;
    };
    await this.requireDecider(ctx, read().decide_permission);
    return this.emailSerial.run(String(id), async () => {
      const request = fromRow(read());
      if (isTerminalStatus(request.status)) throw new ReviewNotOpenError(`This request was ${request.status} already`);
      const route = request.routedTo;
      if (route.kind !== 'email-group') throw new ReviewInputError('This request is not routed to an email group');
      this.resolveRef({ 'email-group': route.target }, request.kind);
      const result = await this.sendEmail(request, ctx, true);
      await this.record(AUDIT_EVENT.REVIEW_EMAIL_RESENT, ctx, request, 'review-email-resend',
        result.actionStatus === 'CompletedActionStatus' ? 'success' : 'failure', { routeKind: route.kind });
      return result;
    });
  }

  /**
   * Append-only schema.org `Action` history rows for one request, oldest first.
   * Returns `[]` when there is no such request.
   *
   * @throws ReviewRefusedError when the caller does not hold its permission
   */
  async getHistory(ctx: ActorContext, id: string): Promise<RequestHistoryEntry[]> {
    const db = this.open();
    const row = db.prepare('SELECT decide_permission FROM review_requests WHERE id = ?').get(String(id)) as { decide_permission: string } | undefined;
    if (!row) return [];
    await this.requireDecider(ctx, row.decide_permission);
    return this.readHistory(db, String(id));
  }

  /**
   * Move an open request along an allowed edge in `ALLOWED_TRANSITIONS` and
   * append a schema.org `Action` history row (#2799).
   *
   * @throws ReviewRefusedError when `ctx` may not decide it
   * @throws ReviewNotOpenError when it does not exist or is already terminal
   * @throws ReviewTransitionError when the edge is not in `ALLOWED_TRANSITIONS`
   * @throws ReviewInputError when `toStatus` or `options.actionType` is unknown
   */
  async transitionStatus(
    ctx: ActorContext,
    id: string,
    toStatus: RequestStatus,
    options: RequestTransitionOptions = {}
  ): Promise<ReviewRequest> {
    if (!isRequestStatus(toStatus)) {
      throw new ReviewInputError(`Unknown request status '${String(toStatus)}'`);
    }
    if (options.actionType !== undefined && !ALL_ACTION_TYPES.has(options.actionType)) {
      throw new ReviewInputError(`Unknown request actionType '${String(options.actionType)}'`);
    }
    const db = this.open();
    const cleanNote = cleanOptionalNote(options.note);
    return this.withStatusChanges(String(id), async () => {
      const row = db.prepare('SELECT * FROM review_requests WHERE id = ?').get(String(id)) as Row | undefined;
      if (!row) throw new ReviewNotOpenError('There is no such request');
      await this.requireDecider(ctx, row.decide_permission);
      const from = normalizeStatus(row.status);
      if (isTerminalStatus(from)) throw new ReviewNotOpenError(`This request was ${from} already`);
      if (!canTransition(from, toStatus)) throw new ReviewTransitionError(from, toStatus);
      // Locked rule (#2799): only decide approves, and only a confirmed handler closes an approved request.
      if (toStatus === 'approved' || (from === 'approved' && toStatus === 'closed')) throw new ReviewTransitionError(from, toStatus);

      const now = new Date().toISOString();
      const actor = actorName(ctx);
      const actionType = options.actionType ?? actionTypeForTransition(toStatus, from);
      const setDecisionFields = isTerminalStatus(toStatus);
      const decidedAt = setDecisionFields ? (row.decided_at ?? now) : row.decided_at;
      const decidedBy = setDecisionFields ? (row.decided_by ?? actor) : row.decided_by;
      const nextNote = cleanNote ?? row.note;

      db.prepare('UPDATE review_requests SET status = ?, decided_at = ?, decided_by = ?, note = ? WHERE id = ?')
        .run(toStatus, decidedAt, decidedBy, nextNote, row.id);
      this.appendHistory(db, {
        requestId: row.id,
        actionType,
        actionStatus: 'CompletedActionStatus',
        fromStatus: from,
        toStatus,
        actor,
        at: now,
        note: cleanNote
      });
      const updated = fromRow({
        ...row,
        status: toStatus,
        decided_at: decidedAt,
        decided_by: decidedBy,
        note: nextNote
      });
      return updated;
    });
  }

  /**
   * Append a note, assignment or forward step to an open request's history
   * without changing its status (#2799). Notes stay in the encrypted database.
   *
   * @throws ReviewRefusedError when `ctx` may not decide it
   * @throws ReviewNotOpenError when it does not exist or is already terminal
   * @throws ReviewInputError when `note` is empty or `actionType` is unsupported
   */
  async addNote(
    ctx: ActorContext,
    id: string,
    note: string,
    actionType: 'CommentAction' | 'AssignAction' | 'TransferAction' = 'CommentAction'
  ): Promise<RequestHistoryEntry> {
    if (!NOTE_ACTION_TYPES.has(actionType)) {
      throw new ReviewInputError(`A note actionType must be CommentAction, AssignAction or TransferAction, not '${String(actionType)}'`);
    }
    const cleanNote = cleanOptionalNote(note);
    if (!cleanNote) throw new ReviewInputError('A request note cannot be empty');
    const db = this.open();
    return this.serial.run(String(id), async () => {
      const row = db.prepare('SELECT * FROM review_requests WHERE id = ?').get(String(id)) as Row | undefined;
      if (!row) throw new ReviewNotOpenError('There is no such request');
      await this.requireDecider(ctx, row.decide_permission);
      const current = normalizeStatus(row.status);
      if (isTerminalStatus(current)) throw new ReviewNotOpenError(`This request was ${current} already`);
      return this.appendHistory(db, {
        requestId: row.id,
        actionType,
        actionStatus: 'CompletedActionStatus',
        fromStatus: current,
        toStatus: current,
        actor: actorName(ctx),
        at: new Date().toISOString(),
        note: cleanNote
      });
    });
  }

  /**
   * Mark an open request as escalated and append an `InformAction` history
   * row without changing its status (#2799).
   *
   * @throws ReviewRefusedError when `ctx` may not decide it
   * @throws ReviewNotOpenError when it does not exist or is already terminal
   */
  async escalate(ctx: ActorContext, id: string, note?: string, target?: RequestHandlerRef): Promise<ReviewRequest> {
    const db = this.open();
    const cleanNote = cleanOptionalNote(note);
    return this.serial.run(String(id), async () => {
      const row = db.prepare('SELECT * FROM review_requests WHERE id = ?').get(String(id)) as Row | undefined;
      if (!row) throw new ReviewNotOpenError('There is no such request');
      await this.requireDecider(ctx, row.decide_permission);
      const current = normalizeStatus(row.status);
      if (isTerminalStatus(current)) throw new ReviewNotOpenError(`This request was ${current} already`);
      const to = target === undefined ? null : this.resolveRef(target, row.kind);
      if (to?.kind === 'code') throw new ReviewInputError('A request is escalated to a permission or an email group');
      db.prepare('UPDATE review_requests SET escalated = 1 WHERE id = ?').run(row.id);
      this.appendHistory(db, {
        requestId: row.id,
        actionType: 'InformAction',
        actionStatus: 'CompletedActionStatus',
        fromStatus: current,
        toStatus: current,
        actor: actorName(ctx),
        at: new Date().toISOString(),
        note: cleanNote,
        ...(to ? { toHandler: to } : {})
      });
      return fromRow({ ...row, escalated: 1 });
    });
  }

  /**
   * Withdraw an open request (moves to terminal `withdrawn` with a
   * `CancelAction` history row). Allowed for the original signed-in requester
   * or a holder of `decidePermission` (#2799).
   *
   * @throws ReviewRefusedError when `ctx` is neither the requester nor a decider
   * @throws ReviewNotOpenError when it does not exist or is already terminal
   * @throws ReviewTransitionError when the current status cannot transition to `withdrawn`
   */
  async withdraw(ctx: ActorContext, id: string, note?: string): Promise<ReviewRequest> {
    return this.withdrawAs(ctx, id, note);
  }

  private async withdrawAs(ctx: ActorContext, id: string, note?: string, linkToken?: string): Promise<ReviewRequest> {
    const db = this.open();
    const cleanNote = cleanOptionalNote(note);
    return this.withStatusChanges(String(id), async () => {
      const row = db.prepare('SELECT * FROM review_requests WHERE id = ?').get(String(id)) as Row | undefined;
      if (!row) throw new ReviewNotOpenError('There is no such request');
      const actor = linkToken !== undefined ? 'anonymous' : actorName(ctx);
      if (linkToken !== undefined) this.requireLink(row, linkToken);
      const isRequester = linkToken !== undefined || (actor !== 'anonymous' && actor === row.filed_by);
      if (!isRequester) {
        await this.requireDecider(ctx, row.decide_permission);
      }
      const from = normalizeStatus(row.status);
      if (isTerminalStatus(from)) throw new ReviewNotOpenError(`This request was ${from} already`);
      if (!canTransition(from, 'withdrawn')) throw new ReviewTransitionError(from, 'withdrawn');

      const now = new Date().toISOString();
      db.prepare("UPDATE review_requests SET status = 'withdrawn', decided_at = ?, decided_by = ?, note = ? WHERE id = ?")
        .run(now, actor, cleanNote ?? row.note, row.id);
      this.appendHistory(db, {
        requestId: row.id,
        actionType: 'CancelAction',
        actionStatus: 'CompletedActionStatus',
        fromStatus: from,
        toStatus: 'withdrawn',
        actor,
        at: now,
        note: cleanNote
      });
      const withdrawn = fromRow({
        ...row,
        status: 'withdrawn',
        decided_at: now,
        decided_by: actor,
        note: cleanNote ?? row.note
      });
      await this.record(AUDIT_EVENT.REVIEW_WITHDRAWN, ctx, withdrawn, 'review-withdraw');
      return withdrawn;
    });
  }

  /**
   * Approve or reject an open request, as `ctx`.
   *
   * - Reject: the request moves to `rejected` with a `RejectAction` history
   *   row; no handler runs.
   * - Approve: the decision moves the request to `approved` (`AcceptAction`),
   *   then the add-on's handler runs with `ctx`.
   *   - When the handler confirms completion, the request moves to `closed`
   *     (`ConfirmAction` / `CompletedActionStatus`) with the handler's summary.
   *   - When the handler throws (or is not registered), the request stays open
   *     in `approved` with the reason, time, and a failed `ConfirmAction`
   *     history row, and {@link ReviewHandlerFailedError} is thrown so the
   *     reviewer sees it and can retry.
   *
   * @throws ReviewRefusedError when `ctx` may not decide it (hand to `enforceDeny`)
   * @throws ReviewNotOpenError when it is terminal already, or does not exist
   * @throws ReviewTransitionError when the current open status cannot take that decision
   */
  async decide(ctx: ActorContext, id: string, decision: ReviewDecision, note?: string): Promise<ReviewRequest> {
    if (decision !== 'approve' && decision !== 'reject') throw new ReviewInputError(`A decision is 'approve' or 'reject', not '${String(decision)}'`);
    const db = this.open();
    const cleanNote = cleanOptionalNote(note);
    return this.withStatusChanges(String(id), async () => {
      const row = db.prepare('SELECT * FROM review_requests WHERE id = ?').get(String(id)) as Row | undefined;
      if (!row) throw new ReviewNotOpenError('There is no such request');
      requireLiveAal2(ctx, row.decide_permission);
      await this.requireDecider(ctx, row.decide_permission);
      const from = normalizeStatus(row.status);
      if (isTerminalStatus(from)) throw new ReviewNotOpenError(`This request was ${from} already`);
      const request = fromRow(row);
      const decidedBy = actorOf(ctx).user;
      const now = new Date().toISOString();

      if (decision === 'reject') {
        if (!canTransition(from, 'rejected')) throw new ReviewTransitionError(from, 'rejected');
        db.prepare("UPDATE review_requests SET status = 'rejected', decided_at = ?, decided_by = ?, note = ? WHERE id = ?")
          .run(now, decidedBy, cleanNote, request.id);
        this.appendHistory(db, {
          requestId: request.id,
          actionType: 'RejectAction',
          actionStatus: 'CompletedActionStatus',
          fromStatus: from,
          toStatus: 'rejected',
          actor: decidedBy,
          at: now,
          note: cleanNote
        });
        const rejected: ReviewRequest = { ...request, status: 'rejected', decidedAt: now, decidedBy, note: cleanNote };
        await this.record(AUDIT_EVENT.REVIEW_REJECTED, ctx, rejected, 'review-reject');
        return rejected;
      }

      // Locked lifecycle (#2799): record the approval decision first; `approved`
      // stays open until execution confirms `closed`.
      let approvedRequest = request;
      if (from !== 'approved') {
        if (!canTransition(from, 'approved')) throw new ReviewTransitionError(from, 'approved');
        db.prepare("UPDATE review_requests SET status = 'approved', decided_at = ?, decided_by = ?, note = ? WHERE id = ?")
          .run(now, decidedBy, cleanNote, request.id);
        this.appendHistory(db, {
          requestId: request.id,
          actionType: 'AcceptAction',
          actionStatus: 'CompletedActionStatus',
          fromStatus: from,
          toStatus: 'approved',
          actor: decidedBy,
          at: now,
          note: cleanNote
        });
        approvedRequest = { ...request, status: 'approved', decidedAt: now, decidedBy, note: cleanNote };
      } else if (cleanNote !== null) {
        db.prepare('UPDATE review_requests SET note = ? WHERE id = ?').run(cleanNote, request.id);
        approvedRequest = { ...request, note: cleanNote };
      }

      let result: ReviewHandlerResult;
      try {
        const handler = this.handlers.get(approvedRequest.handlerId);
        if (!handler) throw new Error('The add-on that carries out this request is not running on this site; turn it on and approve again');
        result = await handler.run(approvedRequest, ctx);
      } catch (err) {
        const reason = messageOf(err).slice(0, SUMMARY_MAX);
        const failAt = new Date().toISOString();
        db.prepare("UPDATE review_requests SET failed_at = ?, failure = ? WHERE id = ? AND status = 'approved'").run(failAt, reason, approvedRequest.id);
        this.appendHistory(db, {
          requestId: approvedRequest.id,
          actionType: 'ConfirmAction',
          actionStatus: 'FailedActionStatus',
          fromStatus: 'approved',
          toStatus: 'approved',
          actor: decidedBy,
          at: failAt,
          note: reason
        });
        const failed: ReviewRequest = { ...approvedRequest, status: 'approved', failedAt: failAt, failure: reason };
        // Ids and names only: the reason is the add-on's own words and may name someone; it is on the request (#2072).
        logger.error(`[RequestManager] request ${approvedRequest.id} (${approvedRequest.kind}) was approved, but its handler ${approvedRequest.handlerId} failed; it stays open in approved`);
        // The reason is the add-on's own words and may name someone: kept on the request, not in the audit.
        await this.record(AUDIT_EVENT.REVIEW_FAILED, ctx, failed, 'review-approve', 'failure');
        throw new ReviewHandlerFailedError(failed, reason);
      }

      const outcome = typeof result?.summary === 'string' && result.summary.trim() ? result.summary.trim().slice(0, SUMMARY_MAX) : 'Done';
      const closedAt = new Date().toISOString();
      db.prepare(`UPDATE review_requests SET status = 'closed', outcome = ?, failed_at = NULL, failure = NULL
        WHERE id = ? AND status = 'approved'`).run(outcome, approvedRequest.id);
      this.appendHistory(db, {
        requestId: approvedRequest.id,
        actionType: 'ConfirmAction',
        actionStatus: 'CompletedActionStatus',
        fromStatus: 'approved',
        toStatus: 'closed',
        actor: decidedBy,
        at: closedAt,
        note: outcome
      });
      const closed: ReviewRequest = { ...approvedRequest, status: 'closed', outcome, failedAt: null, failure: null };
      await this.record(AUDIT_EVENT.REVIEW_APPROVED, ctx, closed, 'review-approve');
      return closed;
    });
  }

  // ── The viewer's own requests and queue (#3030) ────────────────────────

  /** The signed-in viewer these personal reads are for; null when policy does not let them read their own account. */
  private async personalViewer(ctx: ActorContext): Promise<string | null> {
    if (!ctx) return null;
    if ((ctx as { viaShare?: unknown }).viaShare) return null;
    const name = actorName(ctx);
    if (name === 'anonymous') return null;
    const pdp = this.decider();
    if (!pdp) return null;
    return (await pdp.permits(ctx, 'profile-manage')) ? name : null;
  }

  /** Whether a stored route names `ctx`: a permission it holds, or its own account email. Code is in no person's queue. */
  private routeMatcher(ctx: ActorContext, mayAct: (permission: string) => Promise<boolean>): (route: RequestRoute) => Promise<boolean> {
    let email: string | null | undefined;
    return async (route: RequestRoute): Promise<boolean> => {
      if (route.kind === 'permission') return mayAct(route.target);
      if (route.kind !== 'email-group') return false;
      if (email === undefined) {
        const name = actorName(ctx);
        const account = name === 'anonymous' ? undefined : await this.engine.getManager<UserLookup>('UserManager')?.getUser(name).catch(() => undefined);
        email = typeof account?.email === 'string' && account.email.trim() ? account.email.trim().toLowerCase() : null;
      }
      return email !== null && email === route.target.toLowerCase();
    };
  }

  /** The targets a request was escalated to, from its escalation history. */
  private escalationTargets(db: Handle, row: Row): RequestRoute[] {
    if (!row.escalated) return [];
    const rows = db.prepare(
      "SELECT to_handler FROM review_request_history WHERE request_id = ? AND action_type = 'InformAction' AND to_handler IS NOT NULL"
    ).all(row.id) as Array<{ to_handler: string | null }>;
    return rows.map((r) => decodeRoute(r.to_handler)).filter((r): r is RequestRoute => r !== null);
  }

  /** The SLA rule for a request: its own kind's entry, else the add-on's `default`. */
  private slaRule(request: ReviewRequest, stored?: string | null): RequestSlaRule | null {
    const match = PREFIXED_ID.exec(request.kind);
    if (!match) return null;
    const value = this.settings().getProperty(`ngdpbase.addons.${match[1]}.sla`, {});
    const entries = isSlaObject(value) ? value : {};
    const entry = Object.prototype.hasOwnProperty.call(entries, match[2]) ? entries[match[2]] : entries.default;
    const configured = isSlaObject(entry) ? entry : null;
    if (stored) return { ...(configured ?? {}), ...(JSON.parse(stored) as Record<string, unknown>) };
    return configured;
  }

  private dueAt(db: Handle, request: ReviewRequest, now: number): string | null {
    const row = db.prepare('SELECT sla FROM review_requests WHERE id = ?').get(request.id) as { sla: string | null } | undefined;
    const rule = this.slaRule(request, row?.sla);
    if (!rule) return null;
    return requestDueAt(request, this.readHistory(db, request.id), rule, now, this.slaZone());
  }

  private slaZone(): string {
    const zone = this.settings().getProperty('ngdpbase.time-zone', 'UTC');
    return typeof zone === 'string' && zone ? zone : 'UTC';
  }

  /** An escalation email goes only to an address the site set in the add-on's routing or SLA configuration. */
  private slaEmail(value: unknown, kind: string): string {
    const address = typeof value === 'string' ? value.trim() : '';
    const wanted = address.toLowerCase();
    const allowed: unknown[] = Object.values(this.routingOf(kind).entries).map((entry) =>
      isSlaObject(entry) && isSlaObject(entry.handler) ? entry.handler['email-group'] : undefined);
    const match = PREFIXED_ID.exec(kind);
    const sla = match ? this.settings().getProperty(`ngdpbase.addons.${match[1]}.sla`, {}) : {};
    if (isSlaObject(sla)) {
      for (const rule of Object.values(sla)) {
        if (!isSlaObject(rule) || !Array.isArray(rule.escalate)) continue;
        for (const step of rule.escalate as unknown[]) {
          if (!isSlaObject(step)) continue;
          if (isSlaObject(step.to)) allowed.push(step.to['email-group']);
          if (Array.isArray(step.cc)) allowed.push(...(step.cc as unknown[]));
        }
      }
    }
    if (!isLinkEmail(address) || !allowed.some((a) => typeof a === 'string' && a.trim().toLowerCase() === wanted)) {
      throw new ReviewInputError("An escalation email address must be one set in this add-on's routing or SLA configuration");
    }
    return address;
  }

  private escalationStep(value: unknown, kind: string): EscalationStep & { after: number } {
    if (!isSlaObject(value)) throw new ReviewInputError('An escalation step needs after and to');
    const after = parseSlaDuration(value.after);
    if (after === null) throw new ReviewInputError("An escalation step's after is an ISO 8601 duration, such as P2D");
    const target = value.to;
    let to: RequestRoute;
    if (isSlaObject(target) && Object.keys(target).length === 1 && 'email-group' in target) {
      to = { kind: 'email-group', target: this.slaEmail(target['email-group'], kind) };
    } else if (isSlaObject(target) && Object.keys(target).length === 1 && 'permission' in target) {
      to = this.resolveRef(target, kind);
    } else {
      throw new ReviewInputError('A request is escalated to a permission or an email group');
    }
    const cc = value.cc ?? [];
    if (!Array.isArray(cc)) throw new ReviewInputError("An escalation step's cc is a list of email addresses");
    return { after, to, cc: cc.map((address: unknown) => this.slaEmail(address, kind)) };
  }

  private validateSlaOverride(value: unknown, kind: string): string {
    if (!isSlaObject(value)) throw new ReviewInputError("A request's SLA is an object");
    const known = ['respond-within', 'resolve-within', 'pause-while', 'escalate'];
    for (const key of Object.keys(value)) {
      if (!known.includes(key)) throw new ReviewInputError(`Unknown SLA field '${key}'. Use ${known.join(', ')}`);
    }
    for (const key of ['respond-within', 'resolve-within']) {
      if (value[key] !== undefined && parseSlaDuration(value[key]) === null) {
        throw new ReviewInputError(`${key} is an ISO 8601 duration, such as P2D`);
      }
    }
    const pause = value['pause-while'];
    if (pause !== undefined && (!Array.isArray(pause) || !pause.every(isRequestStatus))) {
      throw new ReviewInputError(`pause-while is a list of request statuses: ${REQUEST_STATUSES.join(', ')}`);
    }
    if (value.escalate !== undefined) {
      if (!Array.isArray(value.escalate)) throw new ReviewInputError('escalate is an ordered list of steps');
      for (const step of value.escalate as unknown[]) this.escalationStep(step, kind);
    }
    return JSON.stringify(value);
  }

  // ── Automatic SLA escalation (#3032) ──────────────────────────────────

  private ensureSlaJob(): void {
    try {
      const jobs = this.callbackJobs();
      if (typeof jobs?.registerMaintenance !== 'function') return;
      if (jobs.getRegisteredJobIds().includes(SLA_JOB)) return;
      jobs.registerMaintenance({
        id: SLA_JOB,
        displayName: 'Requests: escalate by time limits',
        everyMs: 5 * 60_000,
        run: async () => this.runSlaEscalations()
      });
    } catch (err) {
      logger.error(`[RequestManager] could not register the SLA job: ${messageOf(err)}`);
    }
  }

  /** Find unfinished requests whose next escalation is due and fire each step once. */
  private async runSlaEscalations(): Promise<string> {
    if (this.runningSla) return 'SLA check already running';
    if (!this.db) return 'Requests are not available';
    this.runningSla = true;
    let fired = 0;
    let failed = 0;
    try {
      const db = this.db;
      const rows = db.prepare(
        "SELECT id FROM review_requests WHERE status NOT IN ('closed', 'rejected', 'withdrawn', 'resolved') ORDER BY filed_at ASC, id ASC"
      ).all() as Array<{ id: string }>;
      for (const { id } of rows) {
        try {
          fired += await this.escalateIfDue(db, id);
        } catch (err) {
          failed += 1;
          logger.warn(`[RequestManager] SLA check failed for request ${id}: ${messageOf(err)}`);
        }
      }
    } finally {
      this.runningSla = false;
    }
    if (failed > 0) throw new Error(`${fired} escalation(s) sent; ${failed} request(s) could not be checked`);
    return `${fired} escalation(s) sent`;
  }

  private async escalateIfDue(db: Handle, id: string): Promise<number> {
    const saved = await this.serial.run(id, async () => {
      const row = db.prepare('SELECT * FROM review_requests WHERE id = ?').get(id) as Row | undefined;
      if (!row) return null;
      const request = fromRow(row);
      if (SLA_DONE.includes(request.status)) return null;
      const rule = this.slaRule(request, row.sla);
      if (!rule || !Array.isArray(rule.escalate) || rule.escalate.length === 0) return null;
      const history = this.readHistory(db, id);
      let elapsed: number | undefined;
      const steps: Array<EscalationStep & { index: number }> = [];
      for (const [index, raw] of (rule.escalate as unknown[]).entries()) {
        if (history.some((h) => isEscalation(h) && h.note?.startsWith(`${SLA_STEP_NOTE}${index + 1}:`))) continue;
        let step: EscalationStep & { after: number };
        try {
          step = this.escalationStep(raw, request.kind);
        } catch (err) {
          // Later steps keep their order behind a step the operator must fix.
          logger.warn(`[RequestManager] SLA escalation step ${index + 1} for request ${id} skipped (${messageOf(err)})`);
          break;
        }
        elapsed ??= requestActiveMs(request, history, rule, Date.now(), this.slaZone());
        if (elapsed < step.after) break;
        steps.push({ index, to: step.to, cc: step.cc });
      }
      if (steps.length === 0) return null;
      const at = new Date().toISOString();
      db.exec('SAVEPOINT request_sla');
      try {
        db.prepare('UPDATE review_requests SET escalated = 1 WHERE id = ?').run(id);
        for (const step of steps) {
          this.appendHistory(db, {
            requestId: id,
            actionType: 'InformAction',
            actionStatus: 'CompletedActionStatus',
            fromStatus: request.status,
            toStatus: request.status,
            actor: systemPrincipalOf(this.engine),
            at,
            note: `${SLA_STEP_NOTE}${step.index + 1}: escalated to ${step.to.kind} ${step.to.target}.`,
            toHandler: step.to
          }, false);
        }
        db.exec('RELEASE request_sla');
      } catch (err) {
        db.exec('ROLLBACK TO request_sla');
        db.exec('RELEASE request_sla');
        throw err;
      }
      return { row, request: { ...request, escalated: true }, steps };
    });
    if (!saved) return 0;
    for (const step of saved.steps) await this.notifySlaEscalation(saved.row, saved.request, step);
    return saved.steps.length;
  }

  /** Generic alerts only: the request's own words stay in the database. One attempt, as other request notices. */
  private async notifySlaEscalation(row: Row, request: ReviewRequest, step: EscalationStep): Promise<void> {
    const ctx = systemContext(this.engine, 'Escalate a request by its time limits') as unknown as ActorContext;
    const configuredBase = this.settings().getProperty('ngdpbase.application.base-url', 'http://localhost:3000');
    const base = typeof configuredBase === 'string' && (configuredBase.startsWith('http://') || configuredBase.startsWith('https://'))
      ? configuredBase.replace(/\/+$/, '') : '';
    const path = `/requests/${encodeURIComponent(request.id)}`;
    const targetPath = step.to.kind === 'permission' && step.to.target === 'executive-read' ? '/executive' : path;
    const notify = async (users: string[], title: string, message: string): Promise<void> => {
      try {
        if (users.length === 0) {
          // An empty target list means every user, so nobody to tell is log-only.
          logger.warn(`[RequestManager] nobody to notify about the escalation of request ${request.id} (${request.kind})`);
          return;
        }
        const notifications = this.engine.getManager<Notifier>('NotificationManager');
        if (!notifications) throw new Error('NotificationManager is not available');
        await notifications.createNotification({ type: 'system', level: 'info', title, message, targetUsers: users });
      } catch {
        logger.warn(`[RequestManager] could not send an escalation notice for request ${request.id} (${request.kind})`);
      }
    };
    const email = async (to: string, subject: string, text: string): Promise<void> => {
      try {
        const mail = this.engine.getManager<Mailer>('EmailManager');
        if (!mail) throw new Error('EmailManager is not available');
        await this.emailSerial.run(request.id, () => mail.sendTo(ctx, to, subject, text));
      } catch {
        logger.warn(`[RequestManager] could not send an escalation email for request ${request.id} (${request.kind})`);
      }
    };

    const subject = `A ${request.kind} request has been escalated`;
    if (step.to.kind === 'permission') {
      let holders: string[] = [];
      try {
        holders = (await this.decider()?.usersHolding(step.to.target)) ?? [];
      } catch {
        logger.warn(`[RequestManager] could not find the holders of '${step.to.target}' for request ${request.id}`);
      }
      await notify(holders, 'A request needs your attention', `${subject}. Open the request to review it: ${targetPath}`);
    } else {
      await email(step.to.target, subject, `${subject}. Sign in and open the request to review it: ${base}${targetPath}`);
    }
    for (const address of step.cc) {
      await email(address, subject, `${subject}. Sign in and open the request to review it: ${base}${path}`);
    }

    const generic = 'Your request is being looked at by more people.';
    if (request.filedBy && request.filedBy.toLowerCase() !== 'anonymous') {
      await notify([request.filedBy], 'Update on your request', `${generic} Open your request to see its progress: ${path}`);
    } else if (row.outsider_email) {
      await email(row.outsider_email, 'Update on your request',
        `${generic} Open the private link from your confirmation email to see its progress. To ask for a new link, open ${base}/request-link-resend and enter this request ID: ${request.id}`);
    }
  }


  /**
   * The requests `ctx` filed (`requests`) or that wait on `ctx` (`queue`),
   * filtered and sorted (#3030). Queues follow the current handler and the
   * targets of an escalation; every queued request still needs its
   * `decidePermission`. Filters apply before `max`, so a later match is not
   * cut off by earlier requests.
   *
   * @throws ReviewInputError for an unknown filter value
   */
  async listPersonal(ctx: ActorContext, view: 'requests' | 'queue', filter: PersonalRequestFilter = {}): Promise<PersonalRequestList> {
    const empty: PersonalRequestList = { allowed: false, items: [], total: 0, summary: { open: 0, overdue: 0, dueSoon: 0, escalated: 0 } };
    const statuses = filter.status?.length ? filter.status : ['open'];
    for (const s of statuses) {
      if (s !== 'open' && s !== 'all' && !isRequestStatus(s)) {
        throw new ReviewInputError(`Unknown status '${s}'. Use open, closed, all or a comma-separated list of ${REQUEST_STATUSES.join(', ')}`);
      }
    }
    for (const p of filter.priority ?? []) {
      if (!isRequestPriority(p)) throw new ReviewInputError(`Unknown priority '${p}'. Use ${REQUEST_PRIORITIES.join(', ')}`);
    }
    const sla = filter.sla ?? 'any';
    if (!['overdue', 'escalated', 'due-soon', 'any'].includes(sla)) {
      throw new ReviewInputError(`Unknown sla '${sla}'. Use overdue, escalated, due-soon or any`);
    }
    const sort = filter.sort ?? '';
    if (sort !== '' && sort !== 'due' && sort !== 'priority') throw new ReviewInputError(`Unknown sort '${sort}'. Use due or priority`);
    const max = filter.max ?? 0;
    if (!Number.isInteger(max) || max < 0) throw new ReviewInputError('max is a whole number of 0 or more');

    const viewer = await this.personalViewer(ctx);
    if (!viewer) return empty;
    const db = this.open();
    const pdp = this.decider();
    if (!pdp) return empty;
    const now = Date.now();

    const permits = new Map<string, boolean>();
    const mayAct = async (permission: string): Promise<boolean> => {
      let allowed = permits.get(permission);
      if (allowed === undefined) {
        allowed = await pdp.permits(ctx, permission);
        permits.set(permission, allowed);
      }
      return allowed;
    };
    const mine = this.routeMatcher(ctx, mayAct);
    const rows = (view === 'requests'
      ? db.prepare('SELECT * FROM review_requests WHERE filed_by = ? ORDER BY filed_at DESC, id ASC').all(viewer)
      : db.prepare('SELECT * FROM review_requests ORDER BY filed_at ASC, id ASC').all()) as Row[];

    const matchesStatus = (status: RequestStatus): boolean => statuses.some((s) =>
      s === 'all' || (s === 'open' ? isOpenStatus(status) : s === status));

    const summary = { open: 0, overdue: 0, dueSoon: 0, escalated: 0 };
    const out: PersonalRequest[] = [];
    for (const row of rows) {
      const request = fromRow(row);
      if (filter.priority?.length && !filter.priority.includes(request.priority)) continue;
      if (filter.kind?.length && !filter.kind.includes(request.kind)) continue;
      if (view === 'queue') {
        let waiting = await mine(request.routedTo);
        if (!waiting) {
          for (const target of this.escalationTargets(db, row)) {
            if (await mine(target)) { waiting = true; break; }
          }
        }
        if (!waiting || !(await mayAct(row.decide_permission))) continue;
      }
      const dueAt = this.dueAt(db, request, now);
      const due = dueAt ? Date.parse(dueAt) : null;
      const overdue = due !== null && due < now;
      const dueSoon = due !== null && !overdue && due - now <= DUE_SOON_MS;
      if (isOpenStatus(request.status)) {
        summary.open++;
        if (overdue) summary.overdue++;
        if (dueSoon) summary.dueSoon++;
        if (request.escalated) summary.escalated++;
      }
      if (!matchesStatus(request.status)) continue;
      if (sla === 'overdue' && !overdue) continue;
      if (sla === 'due-soon' && !dueSoon) continue;
      if (sla === 'escalated' && !request.escalated) continue;
      out.push({
        id: request.id, kind: request.kind, subject: request.subject, summary: request.summary,
        status: request.status, priority: request.priority, escalated: request.escalated,
        filedAt: request.filedAt, dueAt, overdue, dueSoon
      });
    }

    const byDue = (a: PersonalRequest, b: PersonalRequest): number => {
      if (a.dueAt === b.dueAt) return 0;
      if (a.dueAt === null) return 1;
      if (b.dueAt === null) return -1;
      return Date.parse(a.dueAt) - Date.parse(b.dueAt);
    };
    if (sort === 'due') out.sort(byDue);
    else if (sort === 'priority') {
      out.sort((a, b) => (REQUEST_PRIORITIES.indexOf(b.priority) - REQUEST_PRIORITIES.indexOf(a.priority)) || byDue(a, b));
    }
    return { allowed: true, items: max > 0 ? out.slice(0, max) : out, total: out.length, summary };
  }

  /**
   * Who reads a request on the core request page: its original requester, or
   * a holder of its `decidePermission` (the PDP, so step-up applies).
   */
  private async personalAccess(ctx: ActorContext, row: Row): Promise<{ requester: boolean; decider: boolean }> {
    const viewer = await this.personalViewer(ctx);
    if (!viewer) {
      throw new ReviewRefusedError('profile-manage', { permit: false, applicable: true, reason: 'no_policy', policyIds: [] });
    }
    const requester = row.filed_by !== 'anonymous' && row.filed_by === viewer;
    const pdp = this.decider();
    if (requester) {
      // A requester who also decides sees what a decider sees; anyone else sees the requester's view.
      const decider = pdp ? await pdp.permits(ctx, row.decide_permission) : false;
      return { requester: true, decider };
    }
    await this.requireDecider(ctx, row.decide_permission);
    return { requester: false, decider: true };
  }

  /**
   * One request for the core request page (#3030). The requester sees what
   * they filed, its status history and the replies shared with them; internal
   * notes, failures and routing stay with the holders of `decidePermission`.
   */
  async viewPersonal(ctx: ActorContext, id: string): Promise<PersonalRequestView | null> {
    const db = this.open();
    const row = db.prepare('SELECT * FROM review_requests WHERE id = ?').get(String(id)) as Row | undefined;
    if (!row) return null;
    const { requester, decider } = await this.personalAccess(ctx, row);
    return this.projectView(db, row, requester, decider);
  }

  private projectView(db: Handle, row: Row, requester: boolean, decider: boolean, byLink = false): PersonalRequestView {
    const full = fromRow(row);
    const history = this.readHistory(db, full.id);
    const open = isOpenStatus(full.status);
    const canDecide = decider && open && full.status !== 'resolved';
    const dueAt = this.dueAt(db, full, Date.now());
    const request: ReviewRequest = decider ? { ...full, history } : {
      ...full,
      routedTo: { kind: 'permission', target: full.decidePermission },
      decidedBy: null,
      note: null,
      outcome: null,
      failedAt: null,
      failure: null,
      history: history.flatMap((h): RequestHistoryEntry[] => {
        const own = h.actor === full.filedBy || (byLink && h.actor === 'anonymous');
        if (h.actionType === 'SendAction') return [];
        const changed = h.fromStatus !== h.toStatus || h.actionType === 'CreateAction';
        if (!changed && !h.sharedReply && h.actionType !== 'InformAction') return [];
        let note: string | null = own || h.sharedReply ? h.note : null;
        if (h.actionType === 'InformAction') {
          if (changed) return [];
          // Only an escalation is told to the requester, and in generic words.
          if (!isEscalation(h)) return [];
          note = 'This request is being looked at by more people.';
        }
        if (h.actionType === 'ConfirmAction' && h.actionStatus === 'FailedActionStatus') return [];
        return [{
          ...h,
          actor: own ? h.actor : '',
          note: h.actionType === 'ConfirmAction' ? null : note,
          fromHandler: null,
          toHandler: null
        }];
      })
    };
    return {
      request,
      dueAt,
      isRequester: requester,
      isDecider: decider,
      canReply: open,
      canWithdraw: requester && open && canTransition(full.status, 'withdrawn'),
      canDecide,
      canRetry: decider && full.status === 'approved',
      ...(decider && open && row.outsider_email ? { canResendLink: true } : {})
    };
  }

  /**
   * Reply on a request (#3030), as its requester or a holder of its
   * `decidePermission`. The reply is shared with both. A requester's reply to
   * a request waiting on them moves it back to `in-progress`.
   */
  async reply(ctx: ActorContext, id: string, text: string): Promise<ReviewRequest> {
    return this.replyAs(ctx, id, text);
  }

  private async replyAs(ctx: ActorContext, id: string, text: string, linkToken?: string): Promise<ReviewRequest> {
    if (typeof text !== 'string' || !text.trim()) throw new ReviewInputError('A reply cannot be empty');
    if (text.trim().length > NOTE_MAX) throw new ReviewInputError(`A reply is at most ${NOTE_MAX} characters`);
    const note = text.trim();
    const db = this.open();
    return this.withStatusChanges(String(id), async () => {
      const row = db.prepare('SELECT * FROM review_requests WHERE id = ?').get(String(id)) as Row | undefined;
      if (!row) throw new ReviewNotOpenError('There is no such request');
      if (linkToken !== undefined) this.requireLink(row, linkToken);
      const { requester } = linkToken !== undefined ? { requester: true } : await this.personalAccess(ctx, row);
      const from = normalizeStatus(row.status);
      if (isTerminalStatus(from)) throw new ReviewNotOpenError(`This request was ${from} already`);
      const now = new Date().toISOString();
      const actor = linkToken !== undefined ? 'anonymous' : actorName(ctx);
      const entry = this.appendHistory(db, {
        requestId: row.id,
        actionType: 'CommentAction',
        actionStatus: 'CompletedActionStatus',
        fromStatus: from,
        toStatus: from,
        actor,
        at: now,
        note
      });
      db.prepare('UPDATE review_request_history SET shared_reply = 1 WHERE id = ?').run(entry.id);
      let to: RequestStatus = from;
      if (requester && from === 'waiting-on-requester' && canTransition(from, 'in-progress')) {
        to = 'in-progress';
        db.prepare('UPDATE review_requests SET status = ? WHERE id = ?').run(to, row.id);
        this.appendHistory(db, {
          requestId: row.id,
          actionType: 'AssessAction',
          actionStatus: 'CompletedActionStatus',
          fromStatus: from,
          toStatus: to,
          actor,
          at: now,
          note: null
        });
      }
      const updated = fromRow({ ...row, status: to });
      await this.record(AUDIT_EVENT.REVIEW_REPLIED, ctx, updated, 'review-reply');
      return updated;
    });
  }

  /** The requester withdraws their own request from the core request page (#3030). */
  async withdrawPersonal(ctx: ActorContext, id: string, note?: string): Promise<ReviewRequest> {
    const db = this.open();
    const row = db.prepare('SELECT * FROM review_requests WHERE id = ?').get(String(id)) as Row | undefined;
    if (!row) throw new ReviewNotOpenError('There is no such request');
    const viewer = await this.personalViewer(ctx);
    if (!viewer || row.filed_by === 'anonymous' || row.filed_by !== viewer) {
      throw new ReviewRefusedError('profile-manage', { permit: false, applicable: true, reason: 'no_policy', policyIds: [] });
    }
    if (typeof note === 'string' && note.trim().length > NOTE_MAX) throw new ReviewInputError(`A note is at most ${NOTE_MAX} characters`);
    return this.withdraw(ctx, id, note);
  }

  // ── Outsider private links (#3451) ────────────────────────────────────

  private limitLinkClient(ctx: ActorContext): void {
    if (!ctx) throw new ReviewNotOpenError('This private link is not valid');
    const limit = this.linkLimiter.consume('client:' + (actorOf(ctx).ipAddress || 'unknown'));
    if (!limit.allowed) throw new ReviewLinkRateLimitError(limit.retryAfterMs);
  }

  private linkMatches(row: Row, token: string): boolean {
    return typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token) && Boolean(row.outsider_token_hash) && row.outsider_token_hash === linkHash(token) && !isTerminalStatus(normalizeStatus(row.status));
  }

  private requireLink(row: Row, token: string): void {
    if (!this.linkMatches(row, token)) throw new ReviewNotOpenError('This private link is not valid');
  }

  private linkedRow(token: string): Row | null {
    const db = this.open();
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const row = db.prepare('SELECT * FROM review_requests WHERE outsider_token_hash = ?').get(linkHash(token)) as Row | undefined;
    return row && this.linkMatches(row, token) ? row : null;
  }

  private writeLinkedRow(ctx: ActorContext, token: string): Row {
    this.limitLinkClient(ctx);
    const row = this.linkedRow(token);
    if (!row) throw new ReviewNotOpenError('This private link is not valid');
    return row;
  }

  /** The requester's view of the one request this private link opens; null when it opens none. */
  async viewByLink(ctx: ActorContext, token: string): Promise<PersonalRequestView | null> {
    this.limitLinkClient(ctx);
    const row = this.linkedRow(token);
    if (!row) return null;
    const view = this.projectView(this.open(), row, true, false, true);
    // The link gives the requester's view only, even to a signed-in handler opening it.
    return { ...view, request: { ...view.request, filedBy: row.filed_by === 'anonymous' ? row.filed_by : '' } };
  }

  /** Reply as the holder of the private link. The link is checked again under the request's lock. */
  async replyByLink(ctx: ActorContext, token: string, text: string): Promise<ReviewRequest> {
    const row = this.writeLinkedRow(ctx, token);
    return this.replyAs(ctx, row.id, text, token);
  }

  /** Withdraw the one request this private link opens. */
  async withdrawByLink(ctx: ActorContext, token: string, note?: string): Promise<ReviewRequest> {
    const row = this.writeLinkedRow(ctx, token);
    if (typeof note === 'string' && note.trim().length > NOTE_MAX) throw new ReviewInputError('A note is at most ' + NOTE_MAX + ' characters');
    return this.withdrawAs(ctx, row.id, note, token);
  }

  /**
   * A handler sends the outsider a new private link, to the address the
   * request was filed with. The new link replaces the old one unless the
   * email fails. Returns whether the email was sent.
   */
  async resendLink(ctx: ActorContext, id: string): Promise<boolean> {
    const db = this.open();
    const row = db.prepare('SELECT * FROM review_requests WHERE id = ?').get(String(id)) as Row | undefined;
    if (!row) throw new ReviewNotOpenError('There is no such request');
    await this.requireDecider(ctx, row.decide_permission);
    const sent = await this.rotateLink(row.id, ctx);
    await this.record(AUDIT_EVENT.REVIEW_EMAIL_RESENT, ctx, fromRow(row), 'review-link-resend', sent ? 'success' : 'failure');
    return sent;
  }

  /**
   * The outsider asks for a new link with the request's id and the address
   * they gave. Answers nothing about whether the two matched.
   */
  async requestLinkResend(ctx: ActorContext, id: string, email: string): Promise<void> {
    this.limitLinkClient(ctx);
    if (typeof id !== 'string' || typeof email !== 'string') return;
    const row = this.open().prepare('SELECT * FROM review_requests WHERE id = ?').get(id.trim()) as Row | undefined;
    if (!row?.outsider_email || row.outsider_email.toLowerCase() !== email.trim().toLowerCase()) return;
    if (isTerminalStatus(normalizeStatus(row.status))) return;
    try {
      const sent = await this.rotateLink(row.id, ctx);
      await this.record(AUDIT_EVENT.REVIEW_EMAIL_RESENT, ctx, fromRow(row), 'review-link-resend', sent ? 'success' : 'failure');
    } catch (err) {
      // The same answer to the outsider, so it does not tell whether the details matched.
      if (!(err instanceof ReviewLinkRateLimitError) && !(err instanceof ReviewNotOpenError)) throw err;
    }
  }

  private rotateLink(id: string, ctx: ActorContext): Promise<boolean> {
    return this.emailSerial.run(id, async () => {
      const db = this.open();
      const row = db.prepare('SELECT * FROM review_requests WHERE id = ?').get(id) as Row | undefined;
      if (!row) throw new ReviewNotOpenError('There is no such request');
      if (isTerminalStatus(normalizeStatus(row.status))) throw new ReviewNotOpenError('This request was ' + row.status + ' already');
      if (!row.outsider_email) throw new ReviewInputError('This request has no outsider email address');
      const limit = this.linkResendLimiter.consume('request:' + id);
      if (!limit.allowed) throw new ReviewLinkRateLimitError(limit.retryAfterMs);
      const token = newLinkToken();
      const hash = linkHash(token);
      db.prepare('UPDATE review_requests SET outsider_token_hash = ? WHERE id = ?').run(hash, id);
      const sent = await this.sendLinkEmail(id, token, ctx, true);
      if (!sent) {
        // Only if nothing ended the request meanwhile.
        db.prepare("UPDATE review_requests SET outsider_token_hash = ? WHERE id = ? AND outsider_token_hash = ? AND status NOT IN ('closed', 'rejected', 'withdrawn')").run(row.outsider_token_hash ?? null, id, hash);
      }
      return sent;
    });
  }

  /** The confirmation email. Generic words only; the link itself is never written to history or logs. */
  private async sendLinkEmail(id: string, token: string, ctx: ActorContext, resent = false): Promise<boolean> {
    const db = this.open();
    const row = db.prepare('SELECT * FROM review_requests WHERE id = ?').get(id) as Row | undefined;
    if (!row?.outsider_email || !this.linkMatches(row, token)) return false;
    const mail = this.engine.getManager<Mailer>('EmailManager');
    let sent = false;
    let note = resent ? 'Private link resend failed.' : 'Private link email failed.';
    if (mail) {
      try {
        const configuredBase = this.settings().getProperty('ngdpbase.application.base-url', 'http://localhost:3000');
        const base = typeof configuredBase === 'string' ? configuredBase.replace(/\/+$/, '') : '';
        if (!/^https?:\/\//i.test(base)) throw new Error('No site address');
        const subject = resent ? 'Your new private link to your request' : 'Your request was received';
        await mail.sendTo(ctx, row.outsider_email, subject, subject + '.\n\nOpen this private link to see your request, reply or withdraw it:\n' + base + '/request-link/' + token + '\n\nKeep this link to yourself. It stops working when the request is closed, rejected or withdrawn.' + (resent ? ' It replaces any earlier link.' : '') + '\n\nRequest ID: ' + id + '\nTo ask for a new link, open ' + base + '/request-link-resend and enter this request ID and your email address.');
        sent = true;
      } catch {
        // Mail errors can carry addresses; history keeps fixed words only.
      }
    } else {
      note = resent ? 'Private link resend failed: email is not available.' : 'Private link email failed: email is not available.';
    }
    if (sent) note = resent ? 'Private link resent.' : 'Private link sent.';
    const current = db.prepare('SELECT status FROM review_requests WHERE id = ?').get(id) as { status: string } | undefined;
    if (current) {
      const status = normalizeStatus(current.status);
      this.appendHistory(
        this.open(),
        {
          requestId: id,
          actionType: 'SendAction',
          actionStatus: sent ? 'CompletedActionStatus' : 'FailedActionStatus',
          fromStatus: status,
          toStatus: status,
          actor: resent && actorName(ctx) !== 'anonymous' ? actorName(ctx) : 'anonymous',
          at: new Date().toISOString(),
          note
        },
        false
      );
    }
    return sent;
  }

  // ── Status-change callbacks (#3031) ───────────────────────────────────

  /**
   * Run a change under the request's lock, then tell the filing add-on about
   * each saved status change after the lock is released, so the callback may
   * itself move the request on. A failure after a change was saved (an
   * approved request whose handler failed) still tells the add-on.
   */
  private async withStatusChanges(id: string, task: () => Promise<ReviewRequest>): Promise<ReviewRequest> {
    const changes: RequestStatusChange[] = [];
    let delivery: CallbackDelivery | undefined;
    let behindEarlierDelivery = false;
    const run = async (): Promise<ReviewRequest> => {
      this.collectingChanges.set(id, changes);
      try {
        return await task();
      } finally {
        this.collectingChanges.delete(id);
        if (changes.length > 0) {
          behindEarlierDelivery = this.callbackDeliveries.has(id);
          delivery = this.queueCallbackTasks(id, changes.map((change) => ({ change })));
        }
      }
    };
    const deliver = async (): Promise<void> => {
      if (!delivery) return;
      this.startCallbackDelivery(id, delivery);
      // An earlier delivery of this request is still sending callbacks and
      // sends these next. Do not wait for it: this change may have been made
      // by one of those callbacks, which would then wait for itself.
      if (!behindEarlierDelivery) await delivery.done;
    };
    let value: ReviewRequest;
    try {
      value = await this.serial.run(id, run);
    } catch (err) {
      await deliver();
      throw err;
    }
    await deliver();
    return value;
  }

  private queueCallbackTasks(requestId: string, tasks: CallbackTask[]): CallbackDelivery {
    let delivery = this.callbackDeliveries.get(requestId);
    if (!delivery) {
      let finish: () => void = () => undefined;
      const done = new Promise<void>((resolve) => { finish = resolve; });
      delivery = { tasks: [], started: false, done, finish };
      this.callbackDeliveries.set(requestId, delivery);
    }
    delivery.tasks.push(...tasks);
    return delivery;
  }

  private startCallbackDelivery(requestId: string, delivery: CallbackDelivery): void {
    if (delivery.started) return;
    delivery.started = true;
    void (async () => {
      try {
        while (delivery.tasks.length > 0) {
          const task = delivery.tasks.shift() as CallbackTask;
          let delivered = false;
          try {
            delivered = await this.deliverStatusChange(task.change, task.retry);
          } catch {
            logger.error(`[RequestManager] status callback for request ${task.change.requestId} could not be recorded`);
          } finally {
            task.finish?.(delivered);
          }
        }
      } finally {
        this.callbackDeliveries.delete(requestId);
        delivery.finish();
      }
    })();
  }

  /** One delivery attempt. Never throws; a failure is written to history and retried as a background job. */
  private async deliverStatusChange(change: RequestStatusChange, retry?: PendingCallbackRetry): Promise<boolean> {
    try {
      const db = this.open();
      if (!db.prepare('SELECT id FROM review_requests WHERE id = ?').get(change.requestId)) {
        if (retry) this.pendingCallbackRetries.delete(change.changeId);
        return false;
      }
    } catch {
      if (retry) this.pendingCallbackRetries.delete(change.changeId);
      logger.error(`[RequestManager] status callback for request ${change.requestId} dropped: requests are not available`);
      return false;
    }

    try {
      const callback = this.handlers.get(change.handlerId)?.onStatusChange;
      if (!callback) throw new Error('No status-change callback is registered');
      await callback(change);
    } catch {
      logger.warn(`[RequestManager] status callback ${change.handlerId} failed for request ${change.requestId} (${change.fromStatus} -> ${change.toStatus}); the status change stands`);
      if (!retry) {
        this.pendingCallbackRetries.set(change.changeId, { change, retries: 0 });
        this.callbackHistory(change, false, `Status callback to ${change.handlerId} failed; a background retry is queued.`);
        await this.enqueueCallbackRetry(change);
      } else {
        retry.retries += 1;
        if (retry.retries >= CALLBACK_MAX_RETRIES) {
          this.pendingCallbackRetries.delete(change.changeId);
          this.callbackHistory(change, false, `Status callback retry ${retry.retries} of ${CALLBACK_MAX_RETRIES} to ${change.handlerId} failed; no more retries.`);
        } else {
          this.callbackHistory(change, false, `Status callback retry ${retry.retries} of ${CALLBACK_MAX_RETRIES} to ${change.handlerId} failed; it will be retried again.`);
        }
      }
      return false;
    }
    if (retry) {
      this.pendingCallbackRetries.delete(change.changeId);
      this.callbackHistory(change, true, `Status callback to ${change.handlerId} delivered on retry.`);
    }
    return true;
  }

  private callbackHistory(change: RequestStatusChange, delivered: boolean, note: string): void {
    try {
      this.appendHistory(this.open(), {
        requestId: change.requestId,
        actionType: 'InformAction',
        actionStatus: delivered ? 'CompletedActionStatus' : 'FailedActionStatus',
        fromStatus: change.fromStatus,
        toStatus: change.toStatus,
        actor: systemPrincipalOf(this.engine),
        at: new Date().toISOString(),
        note
      }, false);
    } catch {
      logger.error(`[RequestManager] could not write status callback history for request ${change.requestId}`);
    }
  }

  private callbackJobs(): Pick<BackgroundJobManager, 'registerMaintenance' | 'enqueue' | 'getRegisteredJobIds' | 'getStatus'> | undefined {
    const jobs = this.engine.getManager<BackgroundJobManager>('BackgroundJobManager');
    return jobs ?? undefined;
  }

  private ensureCallbackRetryJob(): ReturnType<RequestManager['callbackJobs']> {
    const jobs = this.callbackJobs();
    if (typeof jobs?.registerMaintenance !== 'function' || typeof jobs.enqueue !== 'function') return undefined;
    if (!jobs.getRegisteredJobIds().includes(CALLBACK_RETRY_JOB)) {
      // Also runs every minute: a retry that failed again, or one queued while
      // the previous run was ending, is picked up by the next run.
      jobs.registerMaintenance({
        id: CALLBACK_RETRY_JOB,
        displayName: 'Requests: retry status callbacks',
        everyMs: 60_000,
        run: async () => this.retryStatusCallbacks()
      });
    }
    return jobs;
  }

  private async enqueueCallbackRetry(change: RequestStatusChange): Promise<void> {
    try {
      const jobs = this.ensureCallbackRetryJob();
      if (!jobs) throw new Error('BackgroundJobManager unavailable');
      const runId = await jobs.enqueue(CALLBACK_RETRY_JOB, systemContext(this.engine, 'Retry a request status-change callback'));
      const run = jobs.getStatus(runId);
      if (run?.status === 'failed') throw new Error('Retry job did not start');
    } catch {
      logger.error(`[RequestManager] could not queue the status callback retry for request ${change.requestId}`);
      this.callbackHistory(change, false, `Status callback retry for ${change.handlerId} could not be queued.`);
    }
  }

  /** Retry each pending callback at most once per run, in the order they failed. */
  private async retryStatusCallbacks(): Promise<string> {
    if (this.retryingCallbacks) return 'Status callback retries already running';
    this.retryingCallbacks = true;
    let delivered = 0;
    let failed = 0;
    const attempted = new Set<string>();
    try {
      for (;;) {
        const next = [...this.pendingCallbackRetries.values()].find((item) => !attempted.has(item.change.changeId));
        if (!next) break;
        attempted.add(next.change.changeId);
        const ok = await new Promise<boolean>((resolve) => {
          const requestId = next.change.requestId;
          const delivery = this.queueCallbackTasks(requestId, [{ change: next.change, retry: next, finish: resolve }]);
          this.startCallbackDelivery(requestId, delivery);
        });
        if (ok) delivered += 1;
        else failed += 1;
      }
    } finally {
      this.retryingCallbacks = false;
    }
    return `${delivered} status callback(s) delivered, ${failed} failed`;
  }

  // ── Inside ─────────────────────────────────────────────────────────────

  private open(): Handle {
    if (!this.db) throw new ReviewsUnavailableError(this.unavailable ?? 'Requests for review are not available on this site');
    return this.db;
  }

  private settings(): ConfigReader {
    return this.engine.getManager<ConfigReader>('ConfigurationManager') ?? { getProperty: (_k: string, d: unknown) => d };
  }

  private decider(): Decider | null {
    return this.engine.getManager<Decider>('PolicyDecisionPoint') ?? null;
  }

  /** A whole number of 0 or more from the configuration, or the default. */
  private number(key: string, fallback: number): number {
    const value = Number(this.settings().getProperty(key, fallback));
    return Number.isInteger(value) && value >= 0 ? value : fallback;
  }

  /** Throws {@link ReviewRefusedError} unless `ctx` may decide a request with this permission. No context or no PDP refuses. */
  private async requireDecider(ctx: ActorContext, permission: string): Promise<void> {
    const pdp = this.decider();
    if (!ctx || !pdp) throw new ReviewRefusedError(permission, { permit: false, applicable: false, reason: ctx ? 'no_decision_point' : 'no_context', policyIds: [] });
    const decision = await pdp.decide(ctx, { action: permission });
    if (!decision.permit) throw new ReviewRefusedError(permission, decision);
  }

  private appendHistory(
    db: Handle,
    entry: Omit<RequestHistoryEntry, 'id' | 'fromHandler' | 'toHandler'> & { fromHandler?: RequestRoute | null; toHandler?: RequestRoute | null },
    notify = true
  ): RequestHistoryEntry {
    const full: RequestHistoryEntry = { id: randomUUID(), ...entry, fromHandler: entry.fromHandler ?? null, toHandler: entry.toHandler ?? null };
    db.prepare(`INSERT INTO review_request_history
      (id, request_id, action_type, action_status, from_status, to_status, actor, at, note, from_handler, to_handler)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(full.id, full.requestId, full.actionType, full.actionStatus, full.fromStatus, full.toStatus, full.actor, full.at, full.note,
        encodeRoute(full.fromHandler), encodeRoute(full.toHandler));
    this.changed();
    const changes = notify ? this.collectingChanges.get(full.requestId) : undefined;
    if (changes && full.fromStatus !== null && full.toStatus !== null && full.fromStatus !== full.toStatus) {
      // Only requests whose handler registered a callback are collected.
      const handler = db.prepare('SELECT handler_id FROM review_requests WHERE id = ?').get(full.requestId) as { handler_id: string } | undefined;
      if (handler && this.handlers.get(handler.handler_id)?.onStatusChange) {
        changes.push(Object.freeze({
          requestId: full.requestId,
          handlerId: handler.handler_id,
          changeId: full.id,
          fromStatus: full.fromStatus,
          toStatus: full.toStatus
        }));
      }
    }
    return full;
  }

  /** The add-on's routing entries for a kind's slug: `ngdpbase.addons.<slug>.routing` (#3029). */
  private routingOf(kind: string): { entries: Record<string, unknown>; name: string } {
    const match = PREFIXED_ID.exec(String(kind));
    if (!match) return { entries: {}, name: '' };
    const value = this.settings().getProperty(`ngdpbase.addons.${match[1]}.routing`, {});
    const entries = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
    return { entries, name: match[2] };
  }

  /** The handler a new request of `kind` is routed to: its entry, else `default`, else its own permission. A bad entry is logged and ignored. */
  private routeFor(kind: string, decidePermission: string): RequestRoute {
    const fallback: RequestRoute = { kind: 'permission', target: decidePermission };
    const { entries, name } = this.routingOf(kind);
    const entry = (Object.prototype.hasOwnProperty.call(entries, name) ? entries[name] : entries.default) as { handler?: unknown } | undefined;
    if (!entry || typeof entry !== 'object' || entry.handler === undefined) return fallback;
    try {
      return this.resolveRef(entry.handler, kind);
    } catch (err) {
      logger.warn(`[RequestManager] routing for '${kind}' ignored (${messageOf(err)}); routed to the holders of '${decidePermission}'`);
      return fallback;
    }
  }

  /**
   * A handler named in configuration, `assign` or `forward`, checked (#3029):
   * a grantable permission, an email group named in the add-on's routing
   * configuration, or a registered route handler.
   *
   * @throws ReviewInputError otherwise
   */
  private resolveRef(ref: unknown, kind: string): RequestRoute {
    const keys = ref && typeof ref === 'object' && !Array.isArray(ref) ? Object.keys(ref) : [];
    const routeKind = keys[0] as RequestRoute['kind'];
    if (keys.length !== 1 || !ROUTE_KINDS.includes(routeKind)) {
      throw new ReviewInputError("A handler is one of { permission }, { 'email-group' } or { code }");
    }
    const raw = (ref as Record<string, unknown>)[routeKind];
    const target = typeof raw === 'string' ? raw.trim() : '';
    if (!target) throw new ReviewInputError(`A ${routeKind} handler needs a name`);
    if (routeKind === 'permission') {
      const definitions = this.settings().getProperty('ngdpbase.permissions.definitions', {}) as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(definitions, target) || !isGrantable(definitions[target])) {
        throw new ReviewInputError(`'${target}' is not a permission this site grants`);
      }
    } else if (routeKind === 'email-group') {
      const wanted = target.toLowerCase();
      const configured = Object.values(this.routingOf(kind).entries).some((entry) => {
        const handler = (entry as { handler?: Record<string, unknown> } | null)?.handler;
        const address = handler && typeof handler === 'object' ? handler['email-group'] : undefined;
        return typeof address === 'string' && address.trim().toLowerCase() === wanted;
      });
      if (!configured) throw new ReviewInputError('That email group is not set in this add-on\'s routing configuration');
    } else if (!this.routeHandlers.has(target)) {
      throw new ReviewInputError(`No route handler '${target}' is registered`);
    }
    return { kind: routeKind, target };
  }

  private readHistory(db: Handle, requestId: string): RequestHistoryEntry[] {
    const rows = db.prepare(
      'SELECT * FROM review_request_history WHERE request_id = ? ORDER BY at ASC, rowid ASC'
    ).all(requestId) as HistoryRow[];
    return rows.map(fromHistoryRow);
  }

  /** Remove terminal requests older than `ngdpbase.reviews.retention-days` (0 keeps them). Open requests (including `approved` awaiting execution) are kept. */
  private removeExpired(): number {
    if (!this.db) return 0;
    const days = this.number('ngdpbase.reviews.retention-days', DEFAULT_RETENTION_DAYS);
    if (days === 0) return 0;
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
    const expired = this.db.prepare(
      "SELECT id FROM review_requests WHERE status IN ('closed', 'rejected', 'withdrawn') AND decided_at < ?"
    ).all(cutoff) as Array<{ id: string }>;
    if (expired.length === 0) return 0;
    const delHist = this.db.prepare('DELETE FROM review_request_history WHERE request_id = ?');
    const delReq = this.db.prepare('DELETE FROM review_requests WHERE id = ?');
    for (const { id } of expired) {
      delHist.run(id);
      delReq.run(id);
    }
    this.changed();
    return expired.length;
  }

  /** Every write appends history (or removes it), so cached pages with request lists re-render (#3030). */
  private changed(): void {
    const cache = this.engine.getManager<{ bump(topic: string): Promise<string> }>('CacheManager');
    if (!cache) return;
    this.cacheBumps = this.cacheBumps
      .then(() => cache.bump('RequestManager'))
      .then(() => undefined)
      .catch((err: unknown) => { logger.warn('[RequestManager] could not refresh cached request lists: ' + messageOf(err)); });
  }

  /**
   * Tell the request's current handler (#3029). Code is called with the
   * request and `ctx`; an email group gets one generic email; a permission's
   * holders get a generic in-app notice. Never throws: a failure is logged.
   */
  private async notifyHandler(request: ReviewRequest, ctx: ActorContext): Promise<void> {
    const route = request.routedTo;
    if (route.kind === 'code') {
      try {
        const handler = this.routeHandlers.get(route.target);
        if (!handler) throw new Error('not registered');
        await handler.run(request, ctx);
      } catch {
        // Ids and names only: the error is the add-on's own words.
        logger.warn(`[RequestManager] route handler ${route.target} failed for request ${request.id} (${request.kind}); it stays routed to it`);
      }
      return;
    }
    if (route.kind === 'email-group') {
      try {
        await this.emailSerial.run(request.id, () => this.sendEmail(request, ctx, false));
      } catch {
        logger.error(`[RequestManager] could not write email history for request ${request.id}`);
      }
      return;
    }
    await this.notifyDeciders(request, route.target);
  }

  /**
   * One email to the request's email group, through EmailManager, and one
   * `SendAction` history row with its result (#3033). No outbox and no
   * automatic retry. Fixed notes only: an SMTP error can carry addresses.
   */
  private async sendEmail(request: ReviewRequest, ctx: ActorContext, resent: boolean): Promise<RequestHistoryEntry> {
    const mail = this.engine.getManager<Mailer>('EmailManager');
    let sent = false;
    let note: string;
    const action = resent ? 'Email notice resend' : 'Email notice';
    if (!mail) {
      logger.warn(`[RequestManager] no EmailManager; request ${request.id} (${request.kind}) is routed to an email group nobody was told about`);
      note = `${action} failed: email is not available.`;
    } else {
      try {
        // Generic on purpose, like the in-app notice: the request's words stay in the database.
        const subject = `A ${request.kind} request needs you`;
        await mail.sendTo(ctx, request.routedTo.target, subject,
          `${subject}. Sign in and open the Reviews page (/reviews) to see it.`);
        sent = true;
      } catch {
        // EmailManager reports a delivery failure (#1916); the history row says it failed.
      }
      note = sent
        ? (resent ? 'Email notice resent.' : 'Email notice sent.')
        : `${action} failed: the email could not be sent.`;
    }
    const db = this.open();
    const row = db.prepare('SELECT status FROM review_requests WHERE id = ?').get(request.id) as { status: string } | undefined;
    const status = normalizeStatus(row?.status ?? request.status);
    return this.appendHistory(db, {
      requestId: request.id,
      actionType: 'SendAction',
      actionStatus: sent ? 'CompletedActionStatus' : 'FailedActionStatus',
      fromStatus: status,
      toStatus: status,
      actor: actorName(ctx),
      at: new Date().toISOString(),
      note
    }, false);
  }

  /** Tell the holders of `permission`. Never throws: a notice that cannot be sent is logged. */
  private async notifyDeciders(request: ReviewRequest, permission: string = request.decidePermission): Promise<void> {
    try {
      const holders = (await this.decider()?.usersHolding(permission)) ?? [];
      if (holders.length === 0) {
        // An empty target list means every user, so nobody to tell is log-only.
        logger.warn(`[RequestManager] nobody holds '${permission}', so nobody was told about request ${request.id} (${request.kind})`);
        return;
      }
      const notifications = this.engine.getManager<Notifier>('NotificationManager');
      if (!notifications) {
        logger.warn(`[RequestManager] no NotificationManager; request ${request.id} (${request.kind}) is on /reviews only`);
        return;
      }
      await notifications.createNotification({
        type: 'system',
        level: 'info',
        // Generic on purpose: notifications are stored in the clear, and a
        // request's subject and summary can name someone (#2072). The
        // reviewer reads them on /reviews, from the encrypted store.
        title: 'A request is waiting for your review',
        message: `A ${request.kind} request is waiting for your review on the Reviews page (/reviews).`,
        targetUsers: holders
      });
    } catch (err) {
      logger.warn(`[RequestManager] could not notify the holders of '${permission}' about request ${request.id}: ${messageOf(err)}`);
    }
  }

  /** The audit record: who, which request, its kind, handler and permission — names, never the summary, details or note. */
  private async record(
    eventType: AuditEventName, ctx: ActorContext, request: ReviewRequest, action: string,
    result: 'success' | 'failure' = 'success', extra: Record<string, string> = {}
  ): Promise<void> {
    const who = actorOf(ctx);
    await recordAuditEvent(this.engine.getManager<AuditEventSink>('AuditManager'), {
      eventType,
      ...who,
      action,
      result,
      severity: result === 'failure' ? 'medium' : 'low',
      resource: request.id,
      resourceType: 'review-request',
      metadata: { ...who.metadata, kind: request.kind, handlerId: request.handlerId, decidePermission: request.decidePermission, status: request.status, ...extra }
    });
  }
}

export default RequestManager;
