/**
 * The /metrics route (#3558): raw Prometheus text for an admin, localhost or a
 * non-browser client; a browser signed in without admin rights is sent to the
 * wiki "metrics" page when the site has one, else answers 403.
 */

import type { Request, Response } from 'express';
import type { WikiEngine } from '../types/WikiEngine.js';
import type PageManager from '../managers/PageManager.js';
import { ANONYMOUS_SUBJECT } from '../managers/UserManager.js';
import { subjectMayDo } from '../utils/subjectMayDo.js';

/** The part of MetricsManager the route reads. */
export interface MetricsSource {
  isEnabled(): boolean;
  getMetricsHandler(): ((req: Request, res: Response) => void) | null;
}

export function createMetricsHandler(
  engine: WikiEngine,
  metricsManager: MetricsSource | null
): (req: Request, res: Response) => Promise<void> {
  return async (req: Request, res: Response): Promise<void> => {
    // #1198: policy, not a role name.
    const isAdmin = await subjectMayDo(engine, req.userContext, 'admin-system');
    const ip = req.ip ?? '';
    const isLocalhost = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
    // Prometheus sends Accept headers that don't include text/html
    const wantsBrowserPage = !!req.accepts('html');

    const serveRaw = isAdmin || isLocalhost || !wantsBrowserPage;

    if (serveRaw) {
      if (!metricsManager?.isEnabled()) {
        res.status(503).send('Metrics not enabled'); return;
      }
      const metricsHandler = metricsManager.getMetricsHandler();
      if (!metricsHandler) {
        res.status(503).send('Metrics handler unavailable'); return;
      }
      metricsHandler(req, res);
      return;
    }

    // Browser request from non-admin: redirect to wiki Metrics page if one exists
    try {
      const pageManager = engine.getManager<PageManager>('PageManager');
      if (pageManager) {
        const metricsPage = await pageManager.getPageBySlug('metrics', req.userContext ?? ANONYMOUS_SUBJECT);
        if (metricsPage?.title) {
          res.redirect(`/view/${encodeURIComponent(metricsPage.title)}`);
          return;
        }
      }
    } catch { /* fall through to 403 */ }
    res.status(403).send('Admin access required');
  };
}
