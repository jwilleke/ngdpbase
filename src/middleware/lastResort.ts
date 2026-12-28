/**
 * Last-resort 404 and error handlers (#2494). Stub: the behaviour comes in the next commit.
 */
import type { ErrorRequestHandler, Request, RequestHandler, Response } from 'express';

export type RenderErrorPage = (req: Request, res: Response, status: number, title: string, message: string) => unknown;

export function lastResortHandlers(_renderError: RenderErrorPage): { notFound: RequestHandler; errorHandler: ErrorRequestHandler } {
  return {
    notFound: (_req, _res, next) => next(),
    errorHandler: (err, _req, _res, next) => next(err)
  };
}
