/**
 * A stand-in for the session middleware, for tests that build an Express app
 * by hand (#2738).
 *
 * `host.ApiContext.from(req)` takes only a request whose `userContext` core's
 * middleware wrote and marked (`markRequestSubject`). A test that sets
 * `req.userContext` itself, or sets none, is refused as an add-on forging a
 * request. This marks the subject with core's own mark, from the same module
 * the host checks, so a test app gets what a real request gets.
 */
import type { RequestHandler } from 'express';
import { markRequestSubject } from '../context/coreMint.js';

/** A request subject core would have minted: a fresh, frozen, marked copy of `subject`. */
export function mintedSubject<T extends object>(subject: T = {} as T): T {
  return markRequestSubject({ ...subject });
}

/** Middleware that writes a minted `userContext` on every request, as the session middleware does. */
export function sessionStub(subject: object = { username: 'anonymous', isAuthenticated: false, roles: [] }): RequestHandler {
  return (req, _res, next) => {
    (req as unknown as { userContext: unknown }).userContext = mintedSubject(subject);
    next();
  };
}
