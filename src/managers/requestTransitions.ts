/**
 * RequestManager lifecycle table, HL7 FHIR RequestPriority and schema.org Action
 * names (#2799, slice 2 of #2227).
 *
 * All allowed status steps live here, in one table, in one file.
 */
import type {
  RequestActionType,
  RequestPriority,
  RequestStatus,
  ReviewStatus
} from '../types/Request.js';

/** Canonical engine statuses. `escalated` is a flag and history event, never a status. */
export const REQUEST_STATUSES: readonly RequestStatus[] = Object.freeze([
  'new',
  'assigned',
  'in-progress',
  'waiting-on-requester',
  'resolved',
  'closed',
  'approved',
  'rejected',
  'withdrawn'
]);

/** Non-terminal statuses that remain open in queues and are protected from retention purge. */
export const OPEN_REQUEST_STATUSES: readonly RequestStatus[] = Object.freeze([
  'new',
  'assigned',
  'in-progress',
  'waiting-on-requester',
  'resolved',
  'approved'
]);

/** Terminal statuses: once reached, no further transitions are allowed. */
export const TERMINAL_REQUEST_STATUSES: readonly RequestStatus[] = Object.freeze([
  'closed',
  'rejected',
  'withdrawn'
]);

const STATUS_SET: ReadonlySet<string> = new Set(REQUEST_STATUSES);
const TERMINAL_SET: ReadonlySet<string> = new Set(TERMINAL_REQUEST_STATUSES);

/**
 * The one table of allowed status transitions.
 *
 * Locked lifecycle rule (#2799): `approved` means the decision is made, not
 * that the work is done. It stays open until execution confirms `closed` (or
 * the reviewer rejects/withdraws an unfulfillable request).
 */
export const ALLOWED_TRANSITIONS: Readonly<Record<RequestStatus, readonly RequestStatus[]>> = Object.freeze({
  'new': Object.freeze(['assigned', 'in-progress', 'waiting-on-requester', 'resolved', 'approved', 'rejected', 'withdrawn'] as const),
  'assigned': Object.freeze(['in-progress', 'waiting-on-requester', 'resolved', 'approved', 'rejected', 'withdrawn'] as const),
  'in-progress': Object.freeze(['assigned', 'waiting-on-requester', 'resolved', 'approved', 'rejected', 'withdrawn'] as const),
  'waiting-on-requester': Object.freeze(['in-progress', 'assigned', 'resolved', 'approved', 'rejected', 'withdrawn'] as const),
  'resolved': Object.freeze(['closed', 'in-progress'] as const),
  'approved': Object.freeze(['closed', 'rejected', 'withdrawn'] as const),
  'closed': Object.freeze([] as const),
  'rejected': Object.freeze([] as const),
  'withdrawn': Object.freeze([] as const)
});

/** HL7 FHIR RequestPriority CodeSystem URI. */
export const REQUEST_PRIORITY_SYSTEM = 'http://hl7.org/fhir/request-priority';

/** HL7 FHIR RequestPriority values, ordered from lowest to highest urgency. */
export const REQUEST_PRIORITIES: readonly RequestPriority[] = Object.freeze([
  'routine',
  'urgent',
  'asap',
  'stat'
]);

export const DEFAULT_REQUEST_PRIORITY: RequestPriority = 'routine';

const PRIORITY_SET: ReadonlySet<string> = new Set(REQUEST_PRIORITIES);

/** schema.org Action subtypes used on request history rows. */
export const REQUEST_ACTION_TYPES: readonly RequestActionType[] = Object.freeze([
  'CreateAction',
  'AssignAction',
  'TransferAction',
  'AssessAction',
  'AcceptAction',
  'RejectAction',
  'CancelAction',
  'ConfirmAction',
  'CommentAction',
  'InformAction',
  'SendAction'
]);

export function isRequestStatus(value: unknown): value is RequestStatus {
  return typeof value === 'string' && STATUS_SET.has(value);
}

/** Map legacy `open` (slice 1 / #2072) to `new`; pass canonical statuses through. */
export function normalizeStatus(value: string): RequestStatus {
  if (value === 'open') return 'new';
  if (isRequestStatus(value)) return value;
  throw new Error(`Unknown request status '${value}'`);
}

export function isTerminalStatus(status: ReviewStatus): boolean {
  return TERMINAL_SET.has(normalizeStatus(status));
}

export function isOpenStatus(status: ReviewStatus): boolean {
  return !isTerminalStatus(status);
}

export function canTransition(from: ReviewStatus, to: RequestStatus): boolean {
  const current = normalizeStatus(from);
  return ALLOWED_TRANSITIONS[current].includes(to);
}

export function isRequestPriority(value: unknown): value is RequestPriority {
  return typeof value === 'string' && PRIORITY_SET.has(value);
}

/** Default schema.org Action subtype for a status transition. */
export function actionTypeForTransition(to: RequestStatus, from?: RequestStatus): RequestActionType {
  if (to === 'assigned') return 'AssignAction';
  if (to === 'approved') return 'AcceptAction';
  if (to === 'rejected') return 'RejectAction';
  if (to === 'withdrawn') return 'CancelAction';
  if (to === 'closed' && from === 'approved') return 'ConfirmAction';
  return 'AssessAction';
}
