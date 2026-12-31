
import type { Router, Request, Response } from 'express';
import type { AddonHost } from '../../../dist/src/utils/addonHost.js';
import type { WikiEngine } from '../../../dist/src/types/WikiEngine.js';
import type CalendarDataManager from '../managers/CalendarDataManager.js';
import { CalendarRefusedError } from '../managers/CalendarDataManager.js';
import type EmailManager from '../../../dist/src/managers/EmailManager.js';
import type { CalendarConfig } from '../managers/CalendarConfig.js';
import { viewerOf } from './api.js';
import { calendarGate, currentCalendarConfig, entryOf } from '../managers/calendarVisibility.js';

/**
 * Reservation routes for the calendar add-on.
 * Mounted at /api/calendar in register().
 *
 * Endpoints:
 *   POST   /api/calendar/reservations              — submit a reservation request
 *   DELETE /api/calendar/reservations/:id          — cancel a reservation
 */
export default function reservationRoutes(
  engine: WikiEngine,
  config: Record<string, unknown>,
  host: AddonHost
): Router {
  const { ApiContext, ApiError, sendApiError, plainRouteError } = host;
  const router = engine.createRouter();

  function mgr(): CalendarDataManager | undefined {
    return engine.getManager<CalendarDataManager>('CalendarDataManager');
  }

  function emailMgr(): EmailManager | undefined {
    return engine.getManager<EmailManager>('EmailManager');
  }

  /** Read the manager email from config (used for notifications). */
  function managerEmail(): string | undefined {
    const v = config['clubhouse-manager-email'];
    return typeof v === 'string' ? v : undefined;
  }

  /** The add-on's configuration as it is now, so a changed setting applies on the next request. */
  function currentConfig(): Record<string, unknown> {
    return currentCalendarConfig(engine, config);
  }

  /** The config entry for a calendar, or undefined if the configuration does not name it. */
  function calendarConfig(current: Record<string, unknown>, calendarId: string): CalendarConfig | undefined {
    return entryOf(current, calendarId) as CalendarConfig | undefined;
  }

  // ── POST /api/calendar/reservations ──────────────────────────────────────
  router.post('/reservations', async (req: Request, res: Response) => {
    try {
      const m = mgr();
      if (!m) { res.status(503).json({ error: 'CalendarDataManager not available' }); return; }

      // 1. Authentication required
      const ctx = ApiContext.from(req, engine);
      const viewer = await viewerOf(ctx, engine, host);
      await ctx.requirePermission('calendar-reserve'); // #1430: policy, not a signed-in check
      ctx.actingUsername();

      // 2. Validate body
      const body = req.body as Record<string, unknown>;
      const calendarId = typeof body['calendarId'] === 'string' ? body['calendarId'] : undefined;
      const title      = typeof body['title']      === 'string' ? body['title']      : undefined;
      const start      = typeof body['start']      === 'string' ? body['start']      : undefined;
      const end        = typeof body['end']        === 'string' ? body['end']        : undefined;

      if (!calendarId) { res.status(400).json({ error: 'calendarId is required' }); return; }
      if (!title)      { res.status(400).json({ error: 'title is required' });      return; }
      if (!start)      { res.status(400).json({ error: 'start is required' });      return; }
      if (!end)        { res.status(400).json({ error: 'end is required for reservations' }); return; }

      // 3. The calendar must be one the requester may see (its visibility and
      // enabled settings, as the read routes apply them) and have workflow:
      // reservation. A calendar the requester may not see, a disabled one and
      // one the configuration does not name all get the same answer, and this
      // comes before the conflict check.
      const current = currentConfig();
      const calCfg = calendarConfig(current, calendarId);
      const mayUse = await calendarGate(p => ctx.hasPermission(p), current)(calendarId);
      if (!mayUse || !calCfg || calCfg.workflow !== 'reservation') {
        res.status(400).json({ error: `Calendar '${calendarId}' does not accept reservations` });
        return;
      }

      // 4. Conflict check
      const hasConflict = m.checkConflict(calendarId, start, end);
      if (hasConflict) {
        res.status(409).json({ error: 'The requested time slot is already reserved' });
        return;
      }

      // 5. Create event with CLASS: CONFIDENTIAL and private metadata
      const event = await m.create({
        title,
        start,
        end,
        calendarId,
        allDay:      Boolean(body['allDay']),
        description: typeof body['description'] === 'string' ? body['description'] : undefined,
        location:    typeof body['location']    === 'string' ? body['location']    : undefined,
        class:       'CONFIDENTIAL',
        transp:      'OPAQUE',
        status:      'CONFIRMED',
        // #2041: the requester by identity @id; a name with no account as given.
        createdBy:   viewer.identityId ?? ctx.username ?? undefined,
        _private: {
          requester:      viewer.identityId ?? ctx.username,
          requesterEmail: ctx.email,
          notes:          typeof body['notes'] === 'string' ? body['notes'] : undefined
        }
      });

      // 6. Email notifications (fire-and-forget — the request does not fail if email
      // fails; EmailManager logs and reports every failure to administrators, #1916)
      const em = emailMgr();
      if (em) {
        const dateStr = `${start} – ${end}`;
        const subject = `Reservation request: ${title}`;
        const notes = typeof body['notes'] === 'string' && body['notes']
          ? `Notes    : ${body['notes']}`
          : '';
        const text = [
          'A reservation has been submitted.',
          '',
          `Calendar : ${calendarId}`,
          `Event    : ${title}`,
          `When     : ${dateStr}`,
          `Requester: ${ctx.displayName ?? ctx.username ?? 'unknown'}`,
          notes
        ].filter(Boolean).join('\n');

        const requesterEmail = ctx.email;
        const mgrEmail = managerEmail();

        if (requesterEmail) {
          em.sendInBackground(ctx.getActor(), requesterEmail, subject, text);
        }
        if (mgrEmail) {
          em.sendInBackground(ctx.getActor(), mgrEmail, `[Manager] ${subject}`, text);
        }
      }

      // 7. Return 201 with the stripped event (requester sees their own _private)
      res.status(201).json(m.toFullCalendar(event, viewer));
    } catch (err) {
      if (err instanceof ApiError) {
        sendApiError(res, err);
        return;
      }
      if (err instanceof CalendarRefusedError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: plainRouteError(req, err, 'The reservation could not be made. Try again in a moment.') });
    }
  });

  // ── DELETE /api/calendar/reservations/:id ─────────────────────────────────
  router.delete('/reservations/:id', async (req: Request, res: Response) => {
    try {
      const m = mgr();
      if (!m) { res.status(503).json({ error: 'CalendarDataManager not available' }); return; }

      const ctx = ApiContext.from(req, engine);
      await ctx.requirePermission('calendar-reserve'); // #1430: policy, not a signed-in check
      ctx.actingUsername();

      // #1198/#1220: the manager asks "may this viewer manage?" — answered by
      // policy here, never by a role name inside the manager.
      await m.cancelReservation(String(req.params['id']), await viewerOf(ctx, engine, host));

      res.status(204).end();
    } catch (err) {
      if (err instanceof ApiError) {
        sendApiError(res, err);
        return;
      }
      // A caller who may not cancel it gets the answer for a reservation that is not there,
      // so the reply does not say which ids exist.
      if (err instanceof CalendarRefusedError && (err.status === 404 || err.status === 403)) {
        res.status(404).json({ error: 'Reservation not found' });
        return;
      }
      if (err instanceof CalendarRefusedError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: plainRouteError(req, err, 'The reservation could not be cancelled. Try again in a moment.') });
    }
  });

  return router;
}

