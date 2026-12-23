/**
 * Records the client address on a session for the admin Session Manager (#776/#777).
 *
 * Only writes when the session exists and has no ip yet, so an established session is not
 * saved again on every request.
 */
import type { Request, Response, NextFunction } from 'express';

export function stampSessionIp(req: Request, _res: Response, next: NextFunction): void {
  if (req.session && !(req.session as unknown as { ip?: string }).ip && req.ip) {
    (req.session as unknown as { ip?: string }).ip = req.ip;
  }
  next();
}
