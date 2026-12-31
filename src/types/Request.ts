/**
 * Requests for review (#2072, #2799): what an add-on files, what a reviewer
 * sees, its lifecycle statuses, history rows, priority, and the handler that
 * carries out an approved request. RequestManager is the door; these are its
 * shapes, declared once.
 */
import type { ActorContext } from '../context/ActorContext.js';

/**
 * Canonical engine statuses (#2799).
 * `escalated` is a flag and history event, never a status.
 * `approved` stays open until execution confirms `closed`.
 */
export type RequestStatus =
  | 'new'
  | 'assigned'
  | 'in-progress'
  | 'waiting-on-requester'
  | 'resolved'
  | 'closed'
  | 'approved'
  | 'rejected'
  | 'withdrawn';

/**
 * Where a request is. Includes legacy `'open'` for callers written against
 * slice 1 (#2072); RequestManager normalizes `'open'` to `'new'`.
 */
export type ReviewStatus = RequestStatus | 'open';

/**
 * HL7 FHIR RequestPriority (`http://hl7.org/fhir/request-priority`), #2799.
 * Default is `'routine'`. Each request type may map these to requester-facing labels.
 */
export type RequestPriority = 'routine' | 'urgent' | 'asap' | 'stat';

/**
 * schema.org `Action` subtype names for request history rows (#2799).
 * - `CreateAction` — request filed
 * - `AssignAction` — request assigned
 * - `TransferAction` — request forwarded
 * - `AssessAction` — status changed (triage, work, waiting, resolved, closed)
 * - `AcceptAction` — request approved
 * - `RejectAction` — request rejected
 * - `CancelAction` — request withdrawn
 * - `ConfirmAction` — execution confirmed (or failed) after approval
 * - `CommentAction` — note or response added without changing status
 * - `SendAction` — email notice sent or resent (or failed to send)
 * - `InformAction` — request escalated (flag + event, status unchanged), or a status-change callback failed or was retried
 */
export type RequestActionType =
  | 'CreateAction'
  | 'AssignAction'
  | 'TransferAction'
  | 'AssessAction'
  | 'AcceptAction'
  | 'RejectAction'
  | 'CancelAction'
  | 'ConfirmAction'
  | 'CommentAction'
  | 'InformAction'
  | 'SendAction';

/** schema.org `ActionStatusType` recorded on each history row (#2799). */
export type RequestActionStatus = 'CompletedActionStatus' | 'FailedActionStatus';

/** One append-only history row on a request, named with schema.org `Action` types (#2799). */
export interface RequestHistoryEntry {
  id: string;
  requestId: string;
  /** schema.org `Action` subtype (e.g. `CreateAction`, `AssignAction`, `AcceptAction`). */
  actionType: RequestActionType;
  /** schema.org `ActionStatusType` (`CompletedActionStatus` or `FailedActionStatus`). */
  actionStatus: RequestActionStatus;
  fromStatus: RequestStatus | null;
  toStatus: RequestStatus | null;
  /** Username of whoever performed the step (`anonymous` for a public form). */
  actor: string;
  /** ISO 8601, UTC. */
  at: string;
  /** Optional note, response, outcome, or failure reason; kept only in the encrypted database. */
  note: string | null;
  /** The handler before this step (#3029): set on `AssignAction` and `TransferAction` rows, otherwise null. */
  fromHandler: RequestRoute | null;
  /** The handler after this step (#3029): set on `CreateAction`, `AssignAction` and `TransferAction` rows, and on an escalation that names its target (#3030); otherwise null. */
  toHandler: RequestRoute | null;
  /** A reply the requester and the handlers both see (#3030). Other history notes are the handlers' own. */
  sharedReply?: boolean;
}

/**
 * The three kinds of request handler (#3029):
 * - `permission`: the holders of a grantable permission (a group), found with `PolicyDecisionPoint.usersHolding()`;
 * - `email-group`: an email address named in the add-on's routing configuration, the only way to route to one person;
 * - `code`: a route handler an add-on registered with `host.registerRouteHandler` (`<slug>.<name>`).
 */
export type RequestRouteKind = 'permission' | 'email-group' | 'code';

/** Where a request is routed now (#3029): a handler kind and its permission, address or handler id. */
export interface RequestRoute {
  kind: RequestRouteKind;
  target: string;
}

/**
 * How a routing entry, `assign` or `forward` names a handler (#3029), one key each:
 * `{ permission: 'maintenance-handle' }`, `{ 'email-group': 'board@example.org' }` or `{ code: 'maintenance.pest' }`.
 */
export type RequestHandlerRef = { permission: string } | { 'email-group': string } | { code: string };

/**
 * Code an add-on registers to take requests routed to it (#3029). Called with
 * the request and the context of whoever routed it (the filer, or the person
 * who assigned or forwarded it). It may act through `host.reviews`. A throw
 * is logged; the request stays routed to it.
 */
export type RequestRouteHandler = (request: ReviewRequest, ctx: ActorContext) => Promise<void> | void;

/** The two answers a reviewer gives on `/reviews`. */
export type ReviewDecision = 'approve' | 'reject';

/** One escalation step (#3032): after counts from filing on the request's SLA clock. */
export interface RequestEscalationStep {
  after: string;
  to: { permission: string } | { 'email-group': string };
  /** Email addresses already named in the add-on's routing or SLA configuration. */
  cc?: string[];
}

/** SLA settings one request may set when filed; each field replaces the same field of the configured rule (#3032). */
export interface RequestSlaOverride {
  'respond-within'?: string;
  'resolve-within'?: string;
  'pause-while'?: RequestStatus[];
  escalate?: RequestEscalationStep[];
}

/** What an add-on files: `fileRequest(ctx, input)`. */
export interface ReviewRequestInput {
  /** What kind of request this is, `<slug>.<kind>` (`accommodation.new-owner`). Starts with the filing add-on's slug. */
  kind: string;
  /** What the request is about, in a few words a reviewer recognises (`Unit 12B`). */
  subject: string;
  /** One line saying what approving it does (`Add Pat Lee as an owner of unit 12B`). */
  summary: string;
  /** What the reviewer needs to decide, shown as label and value pairs; may be personal, so it is kept only in the encrypted database. */
  details?: Record<string, string | number | boolean | null>;
  /** The permission whose holders may decide it. Declared in `ngdpbase.permissions.definitions` and grantable; never a role name. */
  decidePermission: string;
  /** The handler that carries it out once approved, as registered with `host.registerReviewHandler` (`<slug>.<name>`). */
  handlerId: string;
  /** HL7 FHIR RequestPriority (`http://hl7.org/fhir/request-priority`). Defaults to `'routine'`. */
  priority?: RequestPriority;
  /** SLA settings for this request only (#3032). Omitted fields keep the add-on's configured rule. */
  sla?: RequestSlaOverride;
  /** For a request filed by someone without an account (#3451): the address its private link is emailed to. */
  outsiderEmail?: string;
}

/** A request as the door hands it out. */
export interface ReviewRequest {
  id: string;
  kind: string;
  subject: string;
  summary: string;
  details: Record<string, string | number | boolean | null>;
  decidePermission: string;
  handlerId: string;
  status: RequestStatus;
  /** HL7 FHIR RequestPriority (`http://hl7.org/fhir/request-priority`). */
  priority: RequestPriority;
  /** True once escalated; escalation is a flag and history event, never a status. */
  escalated: boolean;
  /** Its current handler (#3029). Unrouted requests are routed to the holders of `decidePermission`. */
  routedTo: RequestRoute;
  /** ISO 8601, UTC. A screen shows it in the viewer's local time. */
  filedAt: string;
  /** The username of whoever filed it (`anonymous` for a public form). */
  filedBy: string;
  decidedAt: string | null;
  decidedBy: string | null;
  /** The reviewer's note, if they wrote one. */
  note: string | null;
  /** On approval: what the handler said it did. */
  outcome: string | null;
  /** The last time the handler failed, and why, while the request stays open in `approved`. */
  failedAt: string | null;
  failure: string | null;
  /** Append-only history rows when loaded by `get(ctx, id)`. */
  history?: RequestHistoryEntry[];
}

/** Filters for RequestManager.listPersonal (#3030). Each list-valued filter keeps a request matching any of its values. */
export interface PersonalRequestFilter {
  status?: string[];
  priority?: string[];
  kind?: string[];
  sla?: string;
  sort?: string;
  /** 0 or absent: no limit. */
  max?: number;
}

/** One line of the viewer's requests or queue. */
export interface PersonalRequest {
  id: string;
  kind: string;
  subject: string;
  summary: string;
  status: RequestStatus;
  priority: RequestPriority;
  escalated: boolean;
  filedAt: string;
  /** ISO 8601, UTC; null when no SLA rule applies or the work is done. */
  dueAt: string | null;
  overdue: boolean;
  dueSoon: boolean;
}

export interface PersonalRequestList {
  /** False when the viewer may not see personal requests at all (a signed-out visitor). */
  allowed: boolean;
  items: PersonalRequest[];
  /** Matches before `max`. */
  total: number;
  /** Open requests of the viewer, within the priority and kind filters. */
  summary: { open: number; overdue: number; dueSoon: number; escalated: number };
}

/** The core request page's answer (#3030). */
export interface PersonalRequestView {
  request: ReviewRequest;
  dueAt: string | null;
  isRequester: boolean;
  isDecider: boolean;
  canReply: boolean;
  canWithdraw: boolean;
  canDecide: boolean;
  canRetry: boolean;
  /** A handler may send this open request's outsider a new private link (#3451). */
  canResendLink?: boolean;
}

/** What a handler answers when it has carried out the request. */
export interface ReviewHandlerResult {
  /** What was done, in plain words, shown to reviewers (`Account created for Pat Lee and invitation sent`). */
  summary: string;
}

/**
 * Carries out an approved request, with the decider's context. Throw to say it
 * was not done: the request stays open in `approved` and the error's message is
 * shown to reviewers as the reason, so write it for them.
 */
export type ReviewHandler = (request: ReviewRequest, ctx: ActorContext) => Promise<ReviewHandlerResult>;

/** What the filing add-on hears after a status change is saved (#3031): ids and statuses only. */
export interface RequestStatusChange {
  readonly requestId: string;
  readonly handlerId: string;
  /** The change's history row; the same when a failed callback is retried, so the add-on can ignore a repeat. */
  readonly changeId: string;
  readonly fromStatus: RequestStatus;
  readonly toStatus: RequestStatus;
}

/** Called on every status change of a request (#3031). A throw leaves the change saved and is retried in the background. */
export type RequestStatusChangeCallback = (change: RequestStatusChange) => Promise<void> | void;

/** Options for `transitionStatus(ctx, id, toStatus, options)`. */
export interface RequestTransitionOptions {
  note?: string;
  /** Override the default schema.org Action subtype (e.g. `TransferAction` when forwarding). */
  actionType?: RequestActionType;
}

/** The door as `host.reviews` hands it to an add-on: the same calls, with `fileRequest` held to the add-on's own prefix. */
export interface AddonReviews {
  fileRequest(ctx: ActorContext, input: ReviewRequestInput): Promise<ReviewRequest>;
  listOpen(ctx: ActorContext): Promise<ReviewRequest[]>;
  get(ctx: ActorContext, id: string): Promise<ReviewRequest | null>;
  getHistory(ctx: ActorContext, id: string): Promise<RequestHistoryEntry[]>;
  decide(ctx: ActorContext, id: string, decision: ReviewDecision, note?: string): Promise<ReviewRequest>;
  transitionStatus(ctx: ActorContext, id: string, toStatus: RequestStatus, options?: RequestTransitionOptions): Promise<ReviewRequest>;
  addNote(ctx: ActorContext, id: string, note: string, actionType?: 'CommentAction' | 'AssignAction' | 'TransferAction'): Promise<RequestHistoryEntry>;
  escalate(ctx: ActorContext, id: string, note?: string): Promise<ReviewRequest>;
  withdraw(ctx: ActorContext, id: string, note?: string): Promise<ReviewRequest>;
  /** The open requests routed to `ctx` that `ctx` may act on (#3029). */
  listQueue(ctx: ActorContext): Promise<ReviewRequest[]>;
  /** Move a request to `assigned`, to `to` or its current handler (#3029). */
  assign(ctx: ActorContext, id: string, to?: RequestHandlerRef): Promise<ReviewRequest>;
  /** Hand an open request to another handler without changing its status (#3029). */
  forward(ctx: ActorContext, id: string, to: RequestHandlerRef, note?: string): Promise<ReviewRequest>;
}
