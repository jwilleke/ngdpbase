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
import { randomUUID } from 'node:crypto';
import BaseManager from './BaseManager.js';
import logger from '../utils/logger.js';
import type { WikiEngine } from '../types/WikiEngine.js';
import type { ActorContext } from '../context/ActorContext.js';
import { actorOf } from '../context/ActorContext.js';
import { effectiveAal } from '../utils/policyAttributes.js';
import { recordAuditEvent, type AuditEventSink } from '../utils/auditEvents.js';
import { AUDIT_EVENT, type AuditEventName } from '../utils/auditEventNames.js';
import { isGrantable } from '../utils/permissionCatalog.js';
import { KeyedSerial } from '../utils/keyedSerial.js';
import type { Decision } from '../types/Policy.js';
import type {
  RequestActionStatus,
  RequestActionType,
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
  RequestActionStatus,
  RequestActionType,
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
    note: row.note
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
  private readonly handlers = new Map<string, { owner: string; run: ReviewHandler }>();
  private readonly serial = new KeyedSerial();
  /** Non-null when requests cannot be kept on this site; shown on the admin dashboard and thrown by every door call. */
  private unavailable: string | null = 'RequestManager has not started';

  constructor(engine: WikiEngine) {
    super(engine);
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
  registerHandler(owner: string, handlerId: string, run: ReviewHandler): void {
    const match = PREFIXED_ID.exec(String(handlerId));
    if (!match || match[1] !== owner) {
      throw new Error(`Add-on '${owner}' may register only its own review handlers ('${owner}.<name>'); '${String(handlerId)}' is not one of them`);
    }
    if (typeof run !== 'function') throw new Error(`Review handler '${handlerId}' is not a function`);
    this.handlers.set(handlerId, { owner, run });
    logger.info(`[RequestManager] handler registered: ${handlerId}`);
  }

  /** Drop every handler belonging to `owner` (called when an add-on unloads). */
  unregisterHandlers(owner: string): void {
    for (const [id, entry] of this.handlers) {
      if (entry.owner === owner) this.handlers.delete(id);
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
      filedAt: new Date().toISOString(),
      // The anonymous subject is spelt 'Anonymous' (#1436): one spelling here, for the screen.
      filedBy: actorName(ctx),
      decidedAt: null, decidedBy: null, note: null, outcome: null, failedAt: null, failure: null
    };
    this.removeExpired();
    db.prepare(`INSERT INTO review_requests
      (id, kind, handler_id, decide_permission, subject, summary, details, status, priority, escalated, filed_at, filed_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'new', ?, 0, ?, ?)`)
      .run(request.id, request.kind, request.handlerId, permission, request.subject, request.summary, detailsJson, request.priority, request.filedAt, request.filedBy);
    this.appendHistory(db, {
      requestId: request.id,
      actionType: 'CreateAction',
      actionStatus: 'CompletedActionStatus',
      fromStatus: null,
      toStatus: 'new',
      actor: request.filedBy,
      at: request.filedAt,
      note: null
    });
    await this.record(AUDIT_EVENT.REVIEW_FILED, ctx, request, 'review-file');
    void this.notifyDeciders(request);
    return request;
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
    return this.serial.run(String(id), async () => {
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
  async escalate(ctx: ActorContext, id: string, note?: string): Promise<ReviewRequest> {
    const db = this.open();
    const cleanNote = cleanOptionalNote(note);
    return this.serial.run(String(id), async () => {
      const row = db.prepare('SELECT * FROM review_requests WHERE id = ?').get(String(id)) as Row | undefined;
      if (!row) throw new ReviewNotOpenError('There is no such request');
      await this.requireDecider(ctx, row.decide_permission);
      const current = normalizeStatus(row.status);
      if (isTerminalStatus(current)) throw new ReviewNotOpenError(`This request was ${current} already`);
      db.prepare('UPDATE review_requests SET escalated = 1 WHERE id = ?').run(row.id);
      this.appendHistory(db, {
        requestId: row.id,
        actionType: 'InformAction',
        actionStatus: 'CompletedActionStatus',
        fromStatus: current,
        toStatus: current,
        actor: actorName(ctx),
        at: new Date().toISOString(),
        note: cleanNote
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
    const db = this.open();
    const cleanNote = cleanOptionalNote(note);
    return this.serial.run(String(id), async () => {
      const row = db.prepare('SELECT * FROM review_requests WHERE id = ?').get(String(id)) as Row | undefined;
      if (!row) throw new ReviewNotOpenError('There is no such request');
      const actor = actorName(ctx);
      const isRequester = actor !== 'anonymous' && actor === row.filed_by;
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
      return fromRow({
        ...row,
        status: 'withdrawn',
        decided_at: now,
        decided_by: actor,
        note: cleanNote ?? row.note
      });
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
    return this.serial.run(String(id), async () => {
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
    entry: Omit<RequestHistoryEntry, 'id'>
  ): RequestHistoryEntry {
    const full: RequestHistoryEntry = { id: randomUUID(), ...entry };
    db.prepare(`INSERT INTO review_request_history
      (id, request_id, action_type, action_status, from_status, to_status, actor, at, note)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(full.id, full.requestId, full.actionType, full.actionStatus, full.fromStatus, full.toStatus, full.actor, full.at, full.note);
    return full;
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
    return expired.length;
  }

  /** Tell the holders of the request's permission. Never throws: a notice that cannot be sent is logged. */
  private async notifyDeciders(request: ReviewRequest): Promise<void> {
    try {
      const holders = (await this.decider()?.usersHolding(request.decidePermission)) ?? [];
      if (holders.length === 0) {
        // An empty target list means every user, so nobody to tell is log-only.
        logger.warn(`[RequestManager] nobody holds '${request.decidePermission}', so nobody was told about request ${request.id} (${request.kind})`);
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
      logger.warn(`[RequestManager] could not notify the holders of '${request.decidePermission}' about request ${request.id}: ${messageOf(err)}`);
    }
  }

  /** The audit record: who, which request, its kind, handler and permission — names, never the summary, details or note. */
  private async record(
    eventType: AuditEventName, ctx: ActorContext, request: ReviewRequest, action: string,
    result: 'success' | 'failure' = 'success'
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
      metadata: { ...who.metadata, kind: request.kind, handlerId: request.handlerId, decidePermission: request.decidePermission, status: request.status }
    });
  }
}

export default RequestManager;
