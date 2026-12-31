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
 * A plain `{ username, isAuthenticated }` handed straight to a core manager is
 * refused at `decisionSubject` (#3116): it is a `PermissionSubject` by shape,
 * but core did not make it. What this does not close: the PIP's subject
 * factories (`subjectFor`, `systemSubject`, `anonymousSubject`,
 * `resolveSubjectNow`) hand any caller that can reach the engine a marked,
 * mutable subject, and a module that imports this file can call
 * `markSubject` itself. Follow-up:
 * https://github.com/jwilleke/ngdpbase/issues/3462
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
 * Mark a subject core built outside a request (the PIP's account, system,
 * job and anonymous subjects, a job's own subject), so the managers' entry
 * accepts it (#3116). Unlike `markRequestSubject` it does not freeze: some
 * callers still fill fields in afterwards. A copy is a new object and is
 * unmarked; whoever copies one on purpose marks the copy again.
 */
export function markSubject<T extends object>(subject: T): T {
  minted.add(subject);
  return subject;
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

/** A subject core did not make reached a decision (#3116). */
export class UnmarkedSubjectError extends Error {
  constructor() {
    super('This subject was not made by core. Get the caller from the request context (host.ApiContext.from) or a job context; a hand-written { username, isAuthenticated } is refused.');
    this.name = 'UnmarkedSubjectError';
  }
}
