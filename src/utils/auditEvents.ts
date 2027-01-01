/**
 * Audit event builders for content mutations (#1080).
 *
 * `AuditManager` was already mature — file provider with rotation, 90-day
 * retention, search, stats, export, and an admin UI — but almost nothing
 * called it. Outside the manager the only `logAuditEvent` call sites were
 * `page-delete`, admin raw-edit, two session operations, and share
 * issue/revoke. Ordinary page create, edit, and rename, and every attachment
 * upload and delete, produced no audit record at all.
 *
 * That left "who changed this page, when, and through what?" answerable only
 * from a version manifest: per-page, not queryable across pages, and present
 * only when the deployment runs `versioningfileprovider` (the shipped default
 * is `filesystemprovider`, which keeps no versions). There was no way to ask
 * "everything this agent token wrote last Tuesday" — which is exactly the
 * question agent tokens (#946) make worth asking, since a token writes
 * unattended and the version manifest records only a username.
 *
 * These are pure builders so the event *shape* can be tested without an
 * engine, a request, or a manager. The shape is the contract: `#1082` reads
 * `page-rename`'s `fromPageName`/`pageName` pair to resolve a link that
 * points at a page's former title, so those two fields are load-bearing
 * rather than descriptive.
 */

import logger from './logger.js';
import { auditEventDeclarations, AUDIT_EVENTS_KEY, isAuditEventEnabled, refusesOnFailure } from './auditRegistry.js';
import { AUDIT_EVENT, isCoreAuditEventName, type AuditEventName, type RecordableAuditEventName } from './auditEventNames.js';
import { proxyAttribution } from './proxyClaim.js';
import type { ProxyClaim } from '../managers/UserManager.js';

/** Agent-token identity attached to a request that authenticated with one. */
export interface AuditViaToken {
  id?: string;
  name?: string;
}

/** The subset of `AuditManager` these helpers need. */
export interface AuditEventSink {
  logAuditEvent?: (event: Record<string, unknown>) => Promise<string>;
  /**
   * Force queued records to storage (#1121).
   *
   * Named for the method AuditManager actually has. An earlier draft called it
   * `flush`, which nothing implements — so every critical event would have
   * refused in production while the tests passed. Third time this exact
   * mismatch has bitten in this issue chain.
   *
   * Optional because not every sink batches, but a sink WITHOUT it cannot
   * promise durability, so a critical event refuses rather than reporting a
   * guarantee the system does not have.
   */
  flushAuditQueue?: () => Promise<void>;
}

export type AuditSeverity = 'low' | 'medium' | 'high';

/**
 * The result vocabulary, as a runtime value (#1237).
 *
 * The type alone could not be offered as filter options, so the audit page
 * hand-kept its own list — and it offered `allow`, `deny`, `error` while the
 * log holds `success` (5,859), `deny` (896) and `failure` (79). Two of the
 * three options matched zero records and the largest value was unfilterable.
 * Exactly the #1115 failure, one field over.
 */
export const AUDIT_RESULTS = ['success', 'failure', 'allow', 'deny', 'error', 'logout'] as const;

export type AuditResult = typeof AUDIT_RESULTS[number];

export interface AuditEvent {
  /** A core name (`AUDIT_EVENT.KEY`), or an addon's name from `addonAuditEventName` (#1638). */
  eventType: RecordableAuditEventName;
  user: string;
  /**
   * Who actually did it, when that is not `user` (#1762): `user` is the
   * account acted on — the person represented — and `actor` the person
   * signed in. Absent on a row with no proxy claim, never a copy of `user`.
   * Comes from `actorOf` / `proxyAttribution` (slice 3); the proxy-grant
   * events also set it for the person who made or ended the grant (slice 1).
   * The audit search filters on it (`?actor=`).
   */
  actor?: string;
  ipAddress: string | undefined;
  action: string;
  /** How it went. Mutations record `success`; decisions record `allow` / `deny`; sign-in records `failure` / `logout`. */
  result: AuditResult;
  severity: AuditSeverity;
  metadata: Record<string, unknown>;
  /** What the action was about, where there is a single subject (a share id, a page). */
  resource?: string;
  resourceType?: string;
  /** Why, for a decision or a refusal. */
  reason?: string;
  /** The session the action ran in, where one is known. */
  sessionId?: string;
}

/**
 * `link-rewrite` is a machine write, not a human one (#1094): when a page is
 * renamed, the referring pages have their `[Old Title]` links rewritten. It is
 * a distinct op so a reader of the history can tell why a page they did not
 * edit changed, and so those writes can be excluded from "who is editing what"
 * queries without having to guess from the content.
 */
export type PageMutationOp = 'create' | 'edit' | 'rename' | 'link-rewrite';
export type AttachmentOp = 'upload' | 'delete' | 'rename';
export type TokenOp = 'mint' | 'revoke' | 'extend';

// #1201: the builders look the name up rather than interpolating it, so the
// compiler — not a grep — knows which names each family can produce.
const PAGE_EVENT: Record<PageMutationOp, AuditEventName> = {
  create: AUDIT_EVENT.PAGE_CREATE,
  edit: AUDIT_EVENT.PAGE_EDIT,
  rename: AUDIT_EVENT.PAGE_RENAME,
  'link-rewrite': AUDIT_EVENT.PAGE_LINK_REWRITE
};
const ASSET_EVENT: Record<AttachmentOp, AuditEventName> = {
  upload: AUDIT_EVENT.ASSET_UPLOAD,
  delete: AUDIT_EVENT.ASSET_DELETE,
  rename: AUDIT_EVENT.ASSET_RENAME
};
const TOKEN_EVENT: Record<TokenOp, AuditEventName> = {
  mint: AUDIT_EVENT.TOKEN_MINT,
  revoke: AUDIT_EVENT.TOKEN_REVOKE,
  extend: AUDIT_EVENT.TOKEN_EXTEND
};

interface CommonInput {
  username: string | undefined;
  ipAddress: string | undefined;
  viaToken?: AuditViaToken | null;
  /**
   * The proxy grant the request acted under (#1762 slice 3). Forwarded from the
   * caller's context beside `viaToken`, never rebuilt: the row then names the
   * represented person in `user` and the person who acted in `actor`.
   */
  viaProxy?: ProxyClaim | null;
}

/** A content row's "who" — `user`, `actor` and `ipAddress` — and the proxy grant's metadata. One place, read by every builder below. */
function whoOf(input: CommonInput): { fields: Pick<AuditEvent, 'user' | 'actor' | 'ipAddress'>; metadata: Record<string, unknown> } {
  const { metadata, ...proxy } = proxyAttribution(input.viaProxy);
  return { fields: { user: input.username ?? 'unknown', ...proxy, ipAddress: input.ipAddress }, metadata };
}

export interface PageMutationInput extends CommonInput {
  op: PageMutationOp;
  pageName: string;
  uuid: string | null | undefined;
  /** Previous title. Only meaningful for `rename`; ignored otherwise. */
  fromPageName?: string | null;
  /**
   * The rename that caused a `link-rewrite`. Ignored for every other op — the
   * page being rewritten did not itself change title, so `fromPageName` would
   * be the wrong field to carry it.
   */
  rewriteOf?: { from: string; to: string } | null;
  /** A `create` from an import whose user gave the page another title (#2130): the file's own name. */
  importedFrom?: string | null;
  /** A page copied in (#2822): the slug and the author and editor its file names, none of them the acting admin's choice of words. */
  copied?: { slug: string; author?: string | null; editor?: string | null } | null;
  /** Whose vault the page is in (#1825): their identity @id and username, so their access view lists the row whoever acted. Absent for a page that is nobody's. */
  owner?: string;
  ownerUser?: string;
}

export interface TokenInput extends CommonInput {
  op: TokenOp;
  /** Token id — the handle every later question about this credential uses. */
  id: string;
  /** Whose token it is, which is not always who acted (an admin may revoke): their identity @id (#2041), or a name with no account as given. */
  owner: string;
  /** The token owner's username, written beside `owner` (#2041) so the rows still list after the account is deleted. */
  ownerUser?: string;
  /** Operator-supplied label. Optional; a token need not be named. */
  name?: string | null;
  /** Only meaningful for `mint`; ignored otherwise. */
  scopes?: readonly string[];
  /** The expiry granted: meaningful for `mint` and `extend`; ignored otherwise. */
  expiresAt?: string;
  /** The expiry before an `extend` (#1734); ignored otherwise. */
  previousExpiresAt?: string;
  /** Only meaningful for `revoke`; ignored otherwise. */
  revokedBy?: string;
  /** Only meaningful for `mint` (#2287): the sign-in level stored with the token; absent when it stored none. */
  aal?: 1 | 2 | 3;
}

/**
 * What an attachment record says about the file. A file in an ENCRYPTED store
 * is recorded by its id and the store only (#2048): its name, its page and its
 * size are the store's to keep sealed, so the record carries none of them.
 */
export type AttachmentDetail =
  | {
    attachmentId: string; filename: string; pageName?: string | null; sizeBytes?: number | null;
    /** An import's own file name, when the user gave the file another (#2130). */
    importedFrom?: string | null;
    /**
     * `false` when the pool already held these bytes and nothing new was
     * stored (#2130): `filename` and `heldAs` are then the name it is held
     * under, and `offeredAs` the name the upload offered. Absent: stored.
     */
    stored?: false;
    heldAs?: string;
    offeredAs?: string;
    /** What vetting removed before the file was kept (#2149): one note per kind, counts only, never content. */
    cleaned?: string[];
    /** What vetting could not check, so the file was kept as it was (#2166): plain notes, never content. */
    warnings?: string[];
    /** The vault the file is in, when it is not encrypted (#1825): its owner's identity @id and username, and the store. Absent for the shared pool. */
    inStore?: { owner: string; store: string; ownerUser?: string };
  }
  /** A sealed store's file: `owner` is the store owner's identity @id in the record, `ownerUser` their username beside it (#2041). */
  | { attachmentId: string; sealedStore: { owner: string; store: string; ownerUser?: string }; cleaned?: string[]; warnings?: string[] };

/**
 * What a rename record says beyond the file (#2558). `start` is written before
 * the name changes; `outcome` after, with the counts or the failure. `from` (the
 * old name) is dropped for a sealed store's file, whose names are never recorded.
 */
export interface RenameNote {
  phase: 'start' | 'outcome';
  from?: string;
  pagesPlanned?: number;
  outcome?: 'done' | 'failed';
  pagesChanged?: number;
  pagesNotUpdated?: number;
}

export type AttachmentInput = CommonInput & { op: AttachmentOp; rename?: RenameNote } & AttachmentDetail;

/**
 * Token identity as metadata. Always present as explicit nulls for a human
 * write so a query can filter on the field existing rather than having to
 * treat "absent" and "not a token" as the same thing.
 */
function tokenMetadata(viaToken: AuditViaToken | null | undefined): Record<string, unknown> {
  return {
    viaTokenId: viaToken?.id ?? null,
    viaTokenName: viaToken?.name ?? null
  };
}

/**
 * Build the audit event for a page create, edit, rename, or link rewrite.
 *
 * `result` is always `success`: these are recorded *after* the write lands,
 * unlike `page-delete`, which logs `attempted` before unlinking so that a
 * crash mid-delete still leaves a trace. A create or edit has the page file
 * and its version history as its own record, so recording the attempt buys
 * nothing the file does not already say.
 */
export function buildPageMutationAuditEvent(input: PageMutationInput): AuditEvent {
  const { op, pageName, uuid, fromPageName, rewriteOf, importedFrom, copied, viaToken } = input;
  const who = whoOf(input);

  const metadata: Record<string, unknown> = {
    pageName,
    uuid: uuid ?? null,
    ...ownerMetadata(input),
    ...tokenMetadata(viaToken),
    ...who.metadata
  };

  // Only a rename has a previous title. Emitting `fromPageName: null` on
  // every edit would make the field useless as a filter for #1082.
  if (op === 'rename' && fromPageName) {
    metadata.fromPageName = fromPageName;
  }

  // Which rename this rewrite belongs to. Emitted only for `link-rewrite`, for
  // the same reason: a field present on every event is useless as a filter.
  if (op === 'link-rewrite' && rewriteOf) {
    metadata.rewriteFrom = rewriteOf.from;
    metadata.rewriteTo = rewriteOf.to;
  }

  // #2130: the file an imported page came from, when the user named the page otherwise.
  if (op === 'create' && importedFrom) {
    metadata.importedFrom = importedFrom;
  }

  // #2822: who the copied file says wrote it, since the actor is only who copied it in.
  if (op === 'create' && copied) {
    metadata.slug = copied.slug;
    if (copied.author) metadata.author = copied.author;
    if (copied.editor) metadata.editor = copied.editor;
  }

  return {
    eventType: PAGE_EVENT[op],
    ...who.fields,
    action: `page-${op}`,
    result: 'success',
    // A token write is worth surfacing above ordinary editing traffic, but an
    // edit is not a delete — `page-delete` reserves `high` for tokens.
    severity: viaToken ? 'medium' : 'low',
    metadata
  };
}

export interface PageViewInput extends CommonInput {
  pageName: string;
  uuid: string | null | undefined;
  /** Whose vault the page is in (#1825), as on {@link PageMutationInput}. */
  owner?: string;
  ownerUser?: string;
}

/** The owner fields a row carries, only when an owner is named (#1825): a page that is nobody's records none. */
function ownerMetadata(input: { owner?: string; ownerUser?: string }): Record<string, unknown> {
  return {
    ...(input.owner ? { owner: input.owner } : {}),
    ...(input.ownerUser ? { ownerUser: input.ownerUser } : {})
  };
}

/**
 * Build the audit event for a page view (#1129).
 *
 * Emission is a deployment posture: `page-read` ships `enabled: false` on its permission entry's
 * `audit` field (#1203, #1638), and `recordAuditEvent` honours the switch.
 * Off, a general-purpose deployment does not drown its log in reads; on, a
 * records-style deployment gets the access accounting — who looked at what —
 * that read auditing exists for.
 */
export function buildPageViewAuditEvent(input: PageViewInput): AuditEvent {
  const { pageName, uuid, viaToken } = input;
  const who = whoOf(input);
  return {
    eventType: AUDIT_EVENT.PAGE_READ,
    ...who.fields,
    action: 'page-read',
    result: 'success',
    // Same convention as the mutations: an unattended (token-driven) read is
    // the one a reviewer is scanning for.
    severity: viaToken ? 'medium' : 'low',
    metadata: {
      pageName,
      uuid: uuid ?? null,
      ...ownerMetadata(input),
      ...tokenMetadata(viaToken),
      ...who.metadata
    }
  };
}

/**
 * Build the audit event for an attachment upload or delete.
 *
 * A delete outranks an upload because it is the one that loses data, and a
 * token-driven delete matches `page-delete`'s `high` for the same reason:
 * unattended destruction is the case someone reviewing the log is looking for.
 */
export function buildAttachmentAuditEvent(input: AttachmentInput): AuditEvent {
  const { op, attachmentId, viaToken } = input;
  const who = whoOf(input);

  const metadata: Record<string, unknown> = 'sealedStore' in input
    ? { attachmentId, owner: input.sealedStore.owner, ...(input.sealedStore.ownerUser ? { ownerUser: input.sealedStore.ownerUser } : {}), store: input.sealedStore.store, sealed: true, ...tokenMetadata(viaToken), ...who.metadata }
    : { attachmentId, filename: input.filename, ...tokenMetadata(viaToken), ...who.metadata };
  if (!('sealedStore' in input)) {
    if (input.pageName) metadata.pageName = input.pageName;
    if (input.inStore) Object.assign(metadata, { owner: input.inStore.owner, ...(input.inStore.ownerUser ? { ownerUser: input.inStore.ownerUser } : {}), store: input.inStore.store });
    if (typeof input.sizeBytes === 'number') metadata.sizeBytes = input.sizeBytes;
    if (input.importedFrom) metadata.importedFrom = input.importedFrom;
    if (input.stored === false) {
      metadata.stored = false;
      if (input.heldAs) metadata.heldAs = input.heldAs;
      if (input.offeredAs) metadata.offeredAs = input.offeredAs;
    }
  }
  // #2149: what vetting removed, in either form: kinds and counts, nothing of the file.
  if (input.cleaned && input.cleaned.length > 0) metadata.cleaned = [...input.cleaned];
  // #2166: what it could not check.
  if (input.warnings && input.warnings.length > 0) metadata.warnings = [...input.warnings];
  const note = input.rename;
  if (note) {
    metadata.phase = note.phase;
    if (note.from && !('sealedStore' in input)) metadata.previousName = note.from;
    if (typeof note.pagesPlanned === 'number') metadata.pagesPlanned = note.pagesPlanned;
    if (note.outcome) metadata.outcome = note.outcome;
    if (typeof note.pagesChanged === 'number') metadata.pagesChanged = note.pagesChanged;
    if (typeof note.pagesNotUpdated === 'number') metadata.pagesNotUpdated = note.pagesNotUpdated;
  }

  const severity: AuditSeverity = op === 'delete' || op === 'rename'
    ? (viaToken ? 'high' : 'medium')
    : (viaToken ? 'medium' : 'low');

  return {
    eventType: ASSET_EVENT[op],
    ...who.fields,
    action: `asset-${op}`,
    result: note?.outcome === 'failed' ? 'failure' : 'success',
    severity,
    metadata
  };
}

/**
 * Send an event to the audit sink, best-effort.
 *
 * Never throws and never rejects. By the time this runs the mutation it
 * describes has already committed, so surfacing a logging failure would turn
 * a successful save into an error response and invite a destructive retry.
 * A missing or unconfigured `AuditManager` is a no-op for the same reason.
 */
/**
 * Audit writes that were attempted and lost (#1109).
 *
 * Every audit write here is fire-and-forget with a caught error, deliberately:
 * losing the log is bad, but refusing a page save or a token mint because the
 * log failed is worse. The consequence is that a request can land its write and
 * lose its audit entry — a page edited with no history, or a credential minted
 * with no record it exists.
 *
 * That trade is defensible. What is not is leaving its only trace in a
 * `logger.warn` nobody reads: an accepted risk nobody can see is
 * indistinguishable from an unnoticed bug. So the drops are counted, the last
 * one is described, and the count is surfaced where an operator already looks.
 */
export interface AuditDropStats {
  /** Audit writes attempted and lost since boot. */
  dropped: number;
  /** `eventType` of the most recent loss, or null. */
  lastEventType: string | null;
  /** Message of the most recent failure, or null. */
  lastError: string | null;
  /** ISO timestamp of the most recent loss, or null. */
  lastAt: string | null;
}

const dropStats: AuditDropStats = { dropped: 0, lastEventType: null, lastError: null, lastAt: null };

/** Audit writes lost since boot. Read-only snapshot. */
export function getAuditDropStats(): AuditDropStats {
  return { ...dropStats };
}

/** Reset the counter. For tests; nothing in the running app calls this. */
export function resetAuditDropStats(): void {
  dropStats.dropped = 0;
  dropStats.lastEventType = null;
  dropStats.lastError = null;
  dropStats.lastAt = null;
}

/**
 * Loud on the first loss, then at each power of ten.
 *
 * One line per dropped event would bury the signal in the noise of whatever
 * outage caused it — and the first loss is the one that matters, because it is
 * the moment the log stopped being complete.
 */
function shouldShout(count: number): boolean {
  if (count === 1) return true;
  let threshold = 10;
  while (threshold <= count) {
    if (threshold === count) return true;
    threshold *= 10;
  }
  return false;
}

/**
 * Record an audit event, honouring its on-failure rule (#1121, #1218).
 *
 * __Standard__ events are fire-and-forget with a caught error, per the #1109
 * decision: losing the log is bad, but refusing a page save because the log
 * failed is worse.
 *
 * __Critical__ events reverse that. The record IS the evidence — a credential
 * minted with nothing saying it exists is the case this exists for — so the
 * write is flushed to storage and a failure REJECTS, letting the caller
 * abandon the action. "Durable before the action completes" is not satisfied by
 * a queue that flushes on a timer, because the process can die in between.
 */
/**
 * What became of a record (#1205). Never silent: a caller can tell "recorded"
 * from "switched off in configuration" from "no sink on this instance".
 *
 * - `recorded`    — the sink accepted it (and, for a refuse-on-failure event, flushed it)
 * - `not-enabled` — `enabled: false` in the event's declaration; a decision on the record
 * - `no-sink`     — auditing is off or not yet initialised; visible through #1118's posture
 * - `dropped`     — the sink failed on a continue-on-failure event; counted in the drop statistics
 *
 * An event declared on-failure: refuse that cannot be recorded does not
 * return: it throws, so the caller abandons the action.
 */
export type AuditRecordOutcome = 'recorded' | 'not-enabled' | 'no-sink' | 'dropped';

export async function recordAuditEvent(
  sink: AuditEventSink | null | undefined,
  event: AuditEvent,
  onError?: (err: unknown) => void
): Promise<AuditRecordOutcome> {
  // #1638: an addon's name is checked here, against the merged registry, not
  // by the compiler. One nobody declares — the addon is disabled, or its
  // config/default-config.json never named it — is refused loudly rather than
  // recorded under a name with no on-failure rule. Core names are the
  // generated union and keep their existing path.
  if (!isCoreAuditEventName(event.eventType) && !auditEventDeclarations()[event.eventType]) {
    const message =
      `Audit event '${event.eventType}' is not declared (as a permission entry's audit block, or in ${AUDIT_EVENTS_KEY}). ` +
      'An addon declares its events in its config/default-config.json, and they count only while the addon is enabled.';
    logger.error(`[audit] ${message}`);
    throw new Error(message);
  }

  // #1203: `enabled: false` on the event's declaration is a
  // decision on the record. The emitter still exists and still calls this;
  // the switch is honoured here, once, rather than at every call site.
  if (!isAuditEventEnabled(event.eventType)) return 'not-enabled';

  // An absent sink is a configuration state, not a failure. Counting it would
  // make the number meaningless on any instance that never enabled auditing —
  // and it must not turn every critical action into an error either, since
  // auditing being off is already visible through #1118's posture.
  if (!sink?.logAuditEvent) return 'no-sink';

  const critical = refusesOnFailure(event.eventType);

  if (critical && !sink.flushAuditQueue) {
    const message =
      `Audit sink cannot guarantee durability for ${event.eventType}, which is declared on-failure: refuse. ` +
      'The action was refused rather than completed without a record.';
    logger.error(`[audit] ${message}`);
    throw new Error(message);
  }

  try {
    await sink.logAuditEvent(event as unknown as Record<string, unknown>);
    if (critical) await sink.flushAuditQueue?.();
    return 'recorded';
  } catch (err) {
    dropStats.dropped += 1;
    dropStats.lastEventType = event.eventType;
    dropStats.lastError = err instanceof Error ? err.message : String(err);
    dropStats.lastAt = new Date().toISOString();
    if (shouldShout(dropStats.dropped)) {
      logger.error(
        `[audit] ${dropStats.dropped} audit event(s) lost since boot — latest ${event.eventType}: ${dropStats.lastError}. ` +
        'The write itself succeeded; only its audit record was lost.'
      );
    }
    onError?.(err);

    // A critical event's failure is the caller's problem: it must be able to
    // abandon the action rather than complete it unrecorded.
    if (critical) {
      throw new Error(
        `Audit write failed for ${event.eventType}, which is declared on-failure: refuse: ${dropStats.lastError}`
        , { cause: err });
    }
    return 'dropped';
  }
}

/**
 * Build the audit event for an agent token mint, extend or revoke (#1111, #1734).
 *
 * Before this, the token store was the only record that a credential had ever
 * existed — and `purgeExpired()` claimed otherwise in a comment ("Audit is
 * unaffected") while nothing emitted anything. That made `retention-days`
 * load-bearing by accident: hash-bearing records were kept a month past
 * usefulness purely so somebody could answer "what could this token do, and
 * who stopped it?" With the lifecycle audited, the store can keep only what it
 * needs to authenticate.
 *
 * Emitted from the manager rather than the route, unlike `page.*`. A page
 * mutation logged at the HTTP layer misses an internal caller and that is
 * survivable; an unaudited mint is a credential nobody knows exists.
 *
 * `scopes` appear on a mint only, `expiresAt` on a mint and an extend (with
 * `previousExpiresAt` on an extend, #1734), and `revokedBy` on a revoke only —
 * the same rule `page-rename` follows for `fromPageName`. A field present on
 * every event is useless as a filter.
 */
export function buildTokenAuditEvent(input: TokenInput): AuditEvent {
  const { op, id, owner, ownerUser, name, scopes, expiresAt, previousExpiresAt, revokedBy, viaToken, aal } = input;
  const who = whoOf(input);

  const metadata: Record<string, unknown> = {
    id,
    owner,
    ...(ownerUser ? { ownerUser } : {}),
    name: name ?? null,
    ...tokenMetadata(viaToken),
    ...who.metadata
  };

  if (op === 'mint') {
    metadata.scopes = [...(scopes ?? [])];
    metadata.expiresAt = expiresAt;
    // #2287: the level the token holds, or null when it stored none; the record that answers "was this minted after a second factor?"
    metadata.aal = aal ?? null;
  }

  if (op === 'extend') {
    metadata.previousExpiresAt = previousExpiresAt;
    metadata.expiresAt = expiresAt;
  }

  if (op === 'revoke' && revokedBy) {
    metadata.revokedBy = revokedBy;
  }

  return {
    eventType: TOKEN_EVENT[op],
    ...who.fields,
    action: `token-${op}`,
    result: 'success',
    // Every credential event outranks ordinary content traffic: a token acts
    // unattended, so its creation and its revocation are what a reader of the
    // log is looking for. A token minted BY a token is higher still — that is
    // delegation widening on its own, and the case worth surfacing loudest.
    severity: viaToken ? 'high' : 'medium',
    metadata
  };
}
