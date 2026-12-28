/**
 * Last-resort 404 and error handlers (#2494).
 *
 * Without them Express answers a request no route claimed with `Cannot GET /x`, and an error no
 * route caught with its stack trace outside production. "I should never see an error expressed in
 * the browser" (Jim, 2026-11-23), so these sit after every route and answer both in the site's own
 * words: its error page, or `{ error }` JSON for a request that asks for JSON.
 *
 * They change only the text of responses that are already errors. They sit after every route, so
 * no sign-in, permission or CSRF check moves.
 */

import type { ErrorRequestHandler, Request, RequestHandler, Response } from 'express';
import logger from '../utils/logger.js';
import { plainRouteError, refusedOnPurpose } from '../utils/plainRouteError.js';

/** Render the site's error page with this status; `WikiRoutes.renderError` is the one in use. */
export type RenderErrorPage = (req: Request, res: Response, status: number, title: string, message: string) => unknown;

interface Wording { title: string; message: string }

const NOT_FOUND: Wording = {
  title: 'Page not found',
  message: 'That page was not found. Check the address, or go to the home page.'
};

const SERVER_FAILED: Wording = {
  title: 'Something went wrong',
  message: 'Something went wrong on the server and the request was not completed. Try again in a moment. If it keeps happening, ask an administrator to check the server log.'
};

/** A sentence for the client errors a middleware raises with its own status (body-parser, multer, CSRF). */
function clientErrorWording(status: number): Wording {
  switch (status) {
  case 400:
    return { title: 'Request not understood', message: 'That request could not be understood. Check what was sent and try again.' };
  case 401:
    return { title: 'Sign in needed', message: 'Sign in to continue, then try again.' };
  case 403:
    return { title: 'Not allowed', message: 'That was refused. Reload the page and try again. If it keeps happening, sign in again or ask an administrator.' };
  case 404:
    return NOT_FOUND;
  case 413:
    return { title: 'Too large', message: 'That is too large to send. Send less, or a smaller file, and try again.' };
  default:
    return { title: 'Request not completed', message: 'That request could not be completed. Check what was sent and try again.' };
  }
}

/**
 * The status an error asks for when it is a client error (4xx), as body-parser (413, 400), the
 * CSRF check (403) and multer set it; 500 for no status, a 5xx or anything else.
 */
function statusOf(err: unknown): number {
  const carrier = err as { status?: unknown; statusCode?: unknown } | null | undefined;
  for (const candidate of [carrier?.status, carrier?.statusCode]) {
    if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 400 && candidate < 500) return candidate;
  }
  return 500;
}

/**
 * Whether the caller wants JSON, decided as the existing routes decide it: an `/api/` path, an
 * XMLHttpRequest, or an Accept header that prefers JSON over HTML.
 */
function wantsJson(req: Request): boolean {
  return req.path.startsWith('/api/') || Boolean(req.xhr) || req.accepts(['html', 'json']) === 'json';
}

type RenderCallback = (err: Error | null, html: string) => void;

/**
 * Run `render`, rejecting when the page fails to render. Express 5 reports a failed `res.render`
 * through `req.next(err)`, not a throw, so for this call `res.render` always gets a callback: the
 * caller's own if it passed one, else one that sends the page or rejects.
 */
async function renderPage(req: Request, res: Response, status: number, wording: Wording, render: RenderErrorPage): Promise<void> {
  const original: Response['render'] = res.render.bind(res);
  const renderWith = original as (view: string, options: object | undefined, callback: RenderCallback) => void;
  let rendering: Promise<void> | undefined;
  res.render = ((view: string, options?: object | RenderCallback, callback?: RenderCallback) => {
    const own = (typeof options === 'function' ? options : callback) as RenderCallback | undefined;
    rendering = new Promise<void>((resolve, reject) => {
      renderWith(view, typeof options === 'function' ? {} : options, (err: Error | null, html: string) => {
        if (own) {
          try {
            own(err, html);
            resolve();
          } catch (ownErr) {
            reject(ownErr instanceof Error ? ownErr : new Error(String(ownErr)));
          }
        } else if (err) {
          reject(err);
        } else {
          res.send(html);
          resolve();
        }
      });
    });
    // Awaited below; this keeps a rejection after a throw from `render` from going unhandled.
    rendering.catch(() => undefined);
  }) as Response['render'];
  try {
    await Promise.resolve(render(req, res, status, wording.title, wording.message));
  } finally {
    res.render = original;
  }
  await rendering;
}

/**
 * Answer with `wording`: the site's page, JSON for a caller that wants it, and a fixed plain-text
 * line when the page cannot be rendered (a missing view, a failing template-data read).
 * Never throws.
 */
async function answer(req: Request, res: Response, status: number, wording: Wording, render: RenderErrorPage, log: () => void): Promise<void> {
  try {
    log();
    if (wantsJson(req)) {
      res.status(status).json({ error: wording.message });
      return;
    }
    await renderPage(req, res, status, wording, render);
  } catch (renderErr) {
    logger.error(`[route] ${req.method} ${(req.originalUrl ?? '').split('?')[0]}: the error page could not be rendered, sending plain text.`, {
      error: renderErr instanceof Error ? renderErr.message : String(renderErr),
      stack: renderErr instanceof Error ? renderErr.stack : undefined
    });
    try {
      if (!res.headersSent) res.status(status).type('text/plain').send(wording.message);
    } catch {
      // Nothing more can be sent; the connection closes when the request ends.
    }
  }
}

/**
 * The two handlers, to register in this order after every route.
 *
 * @param renderError - draws the site's error page; passed in so this file holds no route code
 */
export function lastResortHandlers(renderError: RenderErrorPage): { notFound: RequestHandler; errorHandler: ErrorRequestHandler } {
  const notFound: RequestHandler = async (req, res) => {
    await answer(req, res, 404, NOT_FOUND, renderError, () => {
      logger.debug(`[route] ${req.method} ${(req.originalUrl ?? '').split('?')[0]}: no route matches`);
    });
  };

  const errorHandler: ErrorRequestHandler = async (err, req, res, next) => {
    // Part of the response is already sent: Express closes the connection; a page cannot start now.
    if (res.headersSent) {
      next(err);
      return;
    }
    const status = statusOf(err);
    const wording = status === 500 ? SERVER_FAILED : clientErrorWording(status);
    await answer(req, res, status, wording, renderError, () => {
      if (status === 500) {
        plainRouteError(req, err, wording.message);
      } else {
        refusedOnPurpose(req, `status ${status}: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  };

  return { notFound, errorHandler };
}
