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
 * - `InformAction` — request escalated (flag + event, status unchanged)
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
  | 'InformAction';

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
}

/** The two answers a reviewer gives on `/reviews`. */
export type ReviewDecision = 'approve' | 'reject';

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
}
