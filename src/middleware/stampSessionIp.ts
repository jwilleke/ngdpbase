/**
 * Records the client address on a session for the admin Session Manager (#776/#777).
 *
 * Only writes when the session exists and has no ip yet, so an established session is not
 * saved again on every request. A request with no session cookie is skipped: writing to its new
 * session would store it and set a cookie for a visitor that never needed one (#2993). A session
 * that such a request starts gets its address when its token is issued.
 */
import type { Request, Response, NextFunction } from 'express';
import { isSessionlessRequest } from './csrf.js';

export function stampSessionIp(req: Request, _res: Response, next: NextFunction): void {
  if (!isSessionlessRequest(req) && req.session && !(req.session as unknown as { ip?: string }).ip && req.ip) {
    (req.session as unknown as { ip?: string }).ip = req.ip;
  }
  next();
}
