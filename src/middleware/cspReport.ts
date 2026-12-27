/**
 * POST /csp-report (#1705, first step): collects what a browser would have
 * blocked under the report-only script policy.
 *
 * Anyone can post to it and a browser sends no CSRF token or cookie, so it is
 * mounted ahead of the session, CSRF and the global body parser. It takes
 * only `application/csp-report` (what `report-uri` sends) and
 * `application/reports+json`, reads at most 16 KB with a parser of its own
 * (the global one is unchanged), answers 204, and stores nothing: one log
 * line per report with the blocked URI, the violated directive and the source
 * file, each cut to one short line without its query string. A cap on log
 * lines a minute stops a page that loops from flooding the log.
 */
import express, { type ErrorRequestHandler, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import logger from '../utils/logger.js';
import { CSP_REPORT_PATH } from '../utils/securityHeaders.js';
import { SimpleRateLimiter } from '../utils/SimpleRateLimiter.js';

export { CSP_REPORT_PATH };

const REPORT_TYPES = ['application/csp-report', 'application/reports+json'];
const MAX_FIELD_LENGTH = 256;
/** Reports read from one request: `reports+json` batches, and 16 KB holds far more than a page produces. */
const MAX_REPORTS_PER_REQUEST = 20;

/** Log lines a minute, for the whole process. Exported so tests can call `.reset()`. */
export const cspReportRateLimiter = new SimpleRateLimiter({ max: 60, windowMs: 60 * 1000 });

/**
 * A field of a report as one short log value: not a string is empty, the query
 * string and fragment are dropped, control characters (line breaks included)
 * are removed and the rest is cut to 256 characters.
 */
function logValue(value: unknown): string {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex -- control characters are what is being removed
  return value.split(/[?#]/)[0].replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, MAX_FIELD_LENGTH);
}

/** The report objects in a parsed body, in either format. */
function reportsIn(body: unknown): Record<string, unknown>[] {
  const found: unknown[] = Array.isArray(body)
    ? body.map(entry => (entry && typeof entry === 'object' ? (entry as Record<string, unknown>).body : undefined))
    : [body && typeof body === 'object' ? (body as Record<string, unknown>)['csp-report'] : undefined];
  return found.filter((r): r is Record<string, unknown> => !!r && typeof r === 'object');
}

function logReports(body: unknown): void {
  for (const report of reportsIn(body).slice(0, MAX_REPORTS_PER_REQUEST)) {
    if (!cspReportRateLimiter.consume('csp-report').allowed) return;
    const blocked = logValue(report['blocked-uri'] ?? report.blockedURL);
    const directive = logValue(report['violated-directive'] ?? report.effectiveDirective);
    const source = logValue(report['source-file'] ?? report.sourceFile);
    logger.info(`[CSP-REPORT] blocked-uri="${blocked}" violated-directive="${directive}" source-file="${source}"`);
  }
}

/**
 * The handlers of the report route, in order: content-type gate, the route's
 * own parser, the logger, and an error answer. `app.ts` registers them with
 * `app.post(CSP_REPORT_PATH, ...cspReportHandlers)` before the global parsers.
 */
export const cspReportHandlers: (RequestHandler | ErrorRequestHandler)[] = [
  (req: Request, res: Response, next: NextFunction): void => {
    if (!req.is(REPORT_TYPES)) {
      res.status(415).end();
      return;
    }
    next();
  },
  express.json({ type: REPORT_TYPES, limit: '16kb' }),
  (req: Request, res: Response): void => {
    logReports(req.body);
    res.status(204).end();
  },
  (err: { status?: number }, _req: Request, res: Response, next: NextFunction): void => {
    // A body over the cap (413) or not JSON (400) is the sender's fault: answer it, log nothing.
    if (err.status && err.status >= 400 && err.status < 500) {
      res.status(err.status).end();
      return;
    }
    next(err);
  }
];
