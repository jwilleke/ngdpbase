
import type { Router, Request, Response } from 'express';
import type { AddonHost } from '../../../dist/src/utils/addonHost.js';
import type { WikiEngine } from '../../../dist/src/types/WikiEngine.js';
import type CalendarDataManager from '../managers/CalendarDataManager.js';
import type { CalendarConfig } from '../managers/CalendarConfig.js';
import { currentCalendarConfig, isDisabled, unsetVisibilityCalendars } from '../managers/calendarVisibility.js';

/**
 * Admin routes for the calendar add-on.
 * Mounted at /addons/calendar in register().
 *
 * Endpoints:
 *   GET  /addons/calendar      — calendar management dashboard
 */
export default function adminRoutes(
  engine: WikiEngine,
  config: Record<string, unknown>,
  host: AddonHost
): Router {
  const { ApiContext, ApiError, sendApiError, plainRouteError } = host;
  const router = engine.createRouter();

  function mgr(): CalendarDataManager | undefined {
    return engine.getManager<CalendarDataManager>('CalendarDataManager');
  }

  /** Read the calendars config map out of the configuration. */
  function calendarsConfig(current: Record<string, unknown>): Record<string, CalendarConfig> {
    const raw = current['calendars'];
    if (!raw || typeof raw !== 'object') return {};
    return raw as Record<string, CalendarConfig>;
  }

  // ── GET /addons/calendar ─────────────────────────────────────────────────
  router.get('/', async (req: Request, res: Response) => {
    try {
      const ctx = ApiContext.from(req, engine);
      await ctx.requirePermission('calendar-manage'); // #1198/#1220: policy, not a role name

      const m = mgr();
      // The configuration as it is now, so a changed setting shows on the next load.
      const current = currentCalendarConfig(engine, config);
      const cfgs = calendarsConfig(current);

      // Build per-calendar sections
      const calendarSections = Object.entries(cfgs)
        .filter(([calendarId]) => !isDisabled(current, calendarId))
        .map(([calendarId, cfg]) => {
          const events = m ? m.query({ calendarId }) : [];
          return {
            calendarId,
            workflow:   cfg.workflow,
            visibility: cfg.visibility,
            eventCount: events.length,
            events
          };
        });

      res.render('admin-calendar', { ...(await engine.templateData?.(req)),
        currentUser:      req.userContext,
        calendarSections,
        unsetVisibility:  unsetVisibilityCalendars(current),
        successMessage:   req.query['success'] ?? null,
        errorMessage:     req.query['error']   ?? null
      });
    } catch (err) {
      if (err instanceof ApiError) {
        sendApiError(res, err, 'text');
        return;
      }
      res.status(500).send(plainRouteError(req, err, 'The calendar page could not be shown. Try again in a moment.'));
    }
  });

  return router;
}

