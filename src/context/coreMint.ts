/**
 * Which request subjects and job contexts core itself made (#2738).
 *
 * `host.ApiContext.from(req)` and a `JobContext` literal both build an
 * identity out of whatever fields they are handed, so an add-on that writes
 * `{ username: 'alice', origin: 'request', requestedAt }` by hand looked, to
 * everything downstream, like a request alice made. The shape cannot tell
 * the two apart; where the object came from can.
 *
 * Core marks what it makes in a `WeakSet` held in this module. The mark is
 * not a property, so it cannot be copied: `{ ...ctx }` is a new object and
 * is unmarked, and an add-on cannot add itself to a set it cannot reach.
 * Whoever copies a marked context on purpose (the add-on stamp, the key
 * handle strip, a context read back from disk) marks the copy again.
 *
 * Not part of the add-on API: `host` exposes none of this.
 *
 * What this does not close: a plain `{ username, isAuthenticated }` handed
 * straight to a core manager is still a `PermissionSubject` by shape, which
 * is the structural boundary `docs/security-developer-guide.md` states.
 * (#3116 marks the subjects core builds, and a later step makes
 * `decisionSubject` refuse one that is not marked.)
 */

const minted = new WeakSet<object>();

/**
 * Mark a request's subject as written by core's session, bearer or share
 * middleware, and freeze it. The freeze is part of the mark: an add-on route
 * holds the real `req.userContext`, and a writable one would let it set
 * `username` on an object that still passes the check.
 */
export function markRequestSubject<T extends object>(subject: T): T {
  minted.add(subject);
  return Object.freeze(subject);
}

/**
 * Mark a subject core built (the PolicyInformationPoint's, a share's, the
 * anonymous constant) and leave it writable, which `markRequestSubject` does
 * not: core and its tests still extend these (#3116).
 */
export function markSubject<T extends object>(subject: T): T {
  minted.add(subject);
  return subject;
}

/**
 * Mark `copy` when it is a copy of a subject core made. A spread is a new
 * object, so the mark does not follow it; the places that copy a subject on
 * purpose (adding a private-store handle, an identity @id, a username) call
 * this so the copy is as core's own as what it was copied from. A copy of
 * something unmarked stays unmarked: this never turns a literal into a
 * subject core made (#3116).
 */
export function carryMark<T extends object>(from: unknown, copy: T): T {
  return isCoreMinted(from) ? markSubject(copy) : copy;
}

/** Mark a job context core made, or a copy of one it made. Not frozen: core and the job manager still fill fields in. */
export function markJobContext<T extends object>(ctx: T): T {
  minted.add(ctx);
  return ctx;
}

/** Whether core made this object (or a copy it re-marked). */
export function isCoreMinted(value: unknown): boolean {
  return typeof value === 'object' && value !== null && minted.has(value);
}
