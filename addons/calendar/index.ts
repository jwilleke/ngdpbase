
/**
 * Calendar Add-on for ngdpbase
 *
 * Provides event/calendar management with a FullCalendar UI.
 *
 * Configuration keys (in app-custom-config.json):
 *   ngdpbase.addons.calendar.enabled                        — true/false
 *   ngdpbase.addons.calendar.dataPath                       — JSON store root (default: ./data/calendar)
 *   ngdpbase.addons.calendar.clubhouse-manager-email        — email for reservation notifications
 *   ngdpbase.addons.calendar.calendars.<id>.workflow        — reservation | managed
 *   ngdpbase.addons.calendar.calendars.<id>.visibility      — public | authenticated | private (honoured by the API, the .ics feed and the marquee text; read live)
 *   ngdpbase.addons.calendar.calendars.<id>.enabled         — true/false (false: left out of the API, feed and marquee text)
 *
 * API routes (mounted at /api/calendar):
 *   GET    /api/calendar/events                  — FullCalendar event feed (stripPrivate applied)
 *   POST   /api/calendar/events                  — create event (admin/clubhouse-manager)
 *   GET    /api/calendar/events/search            — keyword search
 *   GET    /api/calendar/events/:id               — single event
 *   PUT    /api/calendar/events/:id               — update (admin/clubhouse-manager)
 *   DELETE /api/calendar/events/:id               — delete (admin/clubhouse-manager)
 *   GET    /api/calendar/:calendarId/feed.ics     — RFC 5545 .ics subscription feed
 *   POST   /api/calendar/reservations             — submit reservation (authenticated)
 *   DELETE /api/calendar/reservations/:id         — cancel reservation (owner/manager/admin)
 *
 * Admin route:
 *   GET    /addons/calendar                       — management dashboard (admin/clubhouse-manager)
 *
 * Forms (with the forms add-on):
 *   calendar-add-event-<calendarId>             — add an event to a managed calendar; one per calendar whose manage permission resolves (#2567)
 *
 * Markup directives:
 *   [{Calendar}]
 *   [{Form id='calendar-add-event-association-events'}]
 *   [{Calendar view='timeGridWeek'}]
 *   [{Calendar calendarId='events' height='500' modal='true'}]
 *   [{MarqueePlugin fetch='CalendarDataManager.toMarqueeText(calendarId=events,days=30)'}]
 */

import path from 'path';
import type { WikiEngine } from '../../dist/src/types/WikiEngine.js';
import type { AddonStatusDetails } from '../../dist/src/managers/AddonsManager.js';
import type PluginManager from '../../dist/src/managers/PluginManager.js';
import type AddonsManager from '../../dist/src/managers/AddonsManager.js';
import type { default as FormsAddon } from '../forms/index.js';
import type { AddonHost } from '../../dist/src/utils/addonHost.js';
import type IdentityManager from '../../dist/src/managers/IdentityManager.js';
import CalendarDataManager, { CALENDAR_DATA_TOPIC } from './managers/CalendarDataManager.js';
import CalendarPlugin from './plugins/CalendarPlugin.js';
import CalendarAgendaPlugin from './plugins/CalendarAgendaPlugin.js';
import { calendarGate, currentCalendarConfig, entryOf } from './managers/calendarVisibility.js';
import { declaredPermissionNames, resolveManagePermission } from './managers/calendarManage.js';
import { addEventFormDefinition, addEventFormId, addEventHandler, managedCalendarIds } from './managers/addEventForm.js';
import type FormsDataManager from '../forms/managers/FormsDataManager.js';
import apiRoutes from './routes/api.js';
import reservationRoutes from './routes/reservations.js';
import adminRoutes from './routes/admin.js';

import { fileURLToPath } from 'url';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let dataManager: CalendarDataManager | null = null;

const calendarAddon = {
  name: 'calendar',
  version: '2.0.0',
  description: 'Event calendar with FullCalendar UI and RFC 5545 support',
  author: 'Jim Willeke',
  dependencies: ['forms'] as string[],

  /**
   * Called at startup when the add-on is enabled.
   */
  async register(engine: WikiEngine, config: Record<string, unknown>, host: AddonHost): Promise<void> {
    // ── 1. Initialize data manager ───────────────────────────────────────────
    const cm = engine.getManager<{ resolveDataPath(name: string): string }>('ConfigurationManager');
    const dataPath = typeof config['dataPath'] === 'string' && config['dataPath'] !== ''
      ? config['dataPath']
      : (cm?.resolveDataPath('calendar') ?? './data/calendar');
    dataManager = new CalendarDataManager(dataPath);
    await dataManager.load();
    await dataManager.convertPeopleToIdentityIds(
      engine.getManager<IdentityManager>('IdentityManager'),
      host.systemContext('calendar: convert people from username to identity @id (#2041)')
    );
    // The marquee text asks the same question the API does, for the viewer MarqueePlugin
    // passes, over the configuration as it is now.
    dataManager.setReadGate((viewer) => {
      const pdp = engine.getManager<{ permits(subject: unknown, action: string): Promise<boolean> }>('PolicyDecisionPoint');
      return calendarGate(
        permission => (viewer && pdp ? pdp.permits(viewer, permission) : Promise.resolve(false)),
        currentCalendarConfig(engine, config)
      );
    });
    // A cached page that lists events re-renders once an event is saved (#2568).
    dataManager.setOnChange(async () => {
      await engine.getManager<{ bump(topic: string): Promise<string> }>('CacheManager')?.bump(CALENDAR_DATA_TOPIC);
    });
    engine.registerManager('CalendarDataManager', dataManager);

    // ── 2. Register markup plugin ────────────────────────────────────────────
    const pluginManager = engine.getManager<PluginManager>('PluginManager');
    if (pluginManager) {
      await pluginManager.registerPlugin('Calendar', CalendarPlugin);
      await pluginManager.registerPlugin('CalendarAgenda', CalendarAgendaPlugin);
    }

    // ── 3. Serve static assets ───────────────────────────────────────────────
    engine.app?.use(
      '/addons/calendar',
      engine.serveStatic(path.join(__dirname, 'public'))
    );

    // ── 4. Register stylesheet + dashboard card ──────────────────────────────
    const addonsManager = engine.getManager<AddonsManager>('AddonsManager');
    if (addonsManager) {
      addonsManager.registerStylesheet('/addons/calendar/css/calendar.css', 'calendar');
      addonsManager.registerDashboardCard({
        addonName: 'calendar',
        title: 'Calendar',
        icon: 'fas fa-calendar-alt',
        adminUrl: '/addons/calendar'
      });
    }

    // ── 5. Mount API routes ──────────────────────────────────────────────────
    engine.app?.use('/api/calendar', apiRoutes(engine, config, host));
    engine.app?.use('/api/calendar', reservationRoutes(engine, config, host));
    engine.app?.use('/addons/calendar', adminRoutes(engine, config, host));

    // ── 6. Announce capability ───────────────────────────────────────────────
    engine.setCapability('calendar', true);

    // ── 7. Register forms handler for clubhouse reservation ─────────────────
    const formsAddon = engine.getManager<typeof FormsAddon>('FormsAddon');
    if (formsAddon && dataManager) {
      const dm = dataManager;
      formsAddon.registerHandler('clubhouse-reservation', async (submission, context) => {
        // The calendar's visibility, enabled and workflow settings apply here as they do to
        // POST /api/calendar/reservations, before the conflict check. A calendar the submitter
        // may not see, a disabled one and one the configuration does not name all get the same
        // refusal, whether the slot is booked or free.
        const current = currentCalendarConfig(engine, config);
        const holds = async (permission: string): Promise<boolean> => {
          // The reviewer's context when a reviewer carries the submission out; otherwise the submitter's request.
          if (context.decider) {
            const pdp = engine.getManager<{ permits(subject: unknown, action: string): Promise<boolean> }>('PolicyDecisionPoint');
            return pdp ? pdp.permits(context.decider, permission) : false;
          }
          return context.req ? host.ApiContext.from(context.req as never, engine).hasPermission(permission) : false;
        };
        const mayUse = await calendarGate(holds, current)('clubhouse');
        if (!mayUse || entryOf(current, 'clubhouse')?.['workflow'] !== 'reservation') {
          return { ok: false, error: 'This calendar does not accept reservations.' };
        }

        const data = submission.data as Record<string, string>;
        const person = submission.onBehalfOf?.name
          ? submission.onBehalfOf
          : { name: data['name'], email: data['email'] };

        const start = `${data['date']}T${data['startTime']}`;
        const end   = `${data['date']}T${data['endTime']}`;

        if (dm.checkConflict('clubhouse', start, end)) {
          return { ok: false, error: 'That time slot is already reserved — please choose another time.' };
        }

        const event = await dm.create({
          calendarId:  'clubhouse',
          title:       `Reservation — ${person.name ?? 'Unknown'}`,
          start,
          end,
          description: data['description'] ?? '',
          createdBy:   submission.submittedBy,
          _private: {
            requester:      person.name,
            requesterEmail: person.email,
            address:        submission.onBehalfOf?.address ?? data['address'],
            phone:          submission.onBehalfOf?.phone   ?? data['phone'],
            submittedBy:    submission.submittedBy
          }
        });

        return { ok: true, calendarEventId: event.id };
      });

      // ── 8. An "Add an event" form for each managed calendar (#2567) ────────
      // The form id fixes the calendar, and its submitPermission is the calendar's
      // manage permission as it resolves now; a calendar whose permission does not
      // resolve gets no form. The handler asks the permission again on each submission.
      const forms = engine.getManager<FormsDataManager>('FormsDataManager');
      const atStart = currentCalendarConfig(engine, config);
      for (const calendarId of forms ? managedCalendarIds(atStart) : []) {
        const formId = addEventFormId(calendarId);
        const permission = resolveManagePermission(atStart, calendarId, declaredPermissionNames(engine));
        if (!forms || formId === null || permission === null) continue;
        // The routes are already mounted: a form that cannot be registered is skipped, not a failed add-on.
        let done: Awaited<ReturnType<FormsDataManager['registerShippedForm']>>;
        try {
          done = await forms.registerShippedForm(
            'calendar',
            addEventFormDefinition(formId, calendarId, permission),
            host.systemContext('calendar: register its add-event forms (#2567)')
          );
        } catch (err) {
          host.logger.error(`[CalendarAddon] form ${formId} was not registered:`, err);
          continue;
        }
        if (done === 'refused') continue;
        formsAddon.registerHandler(formId, addEventHandler(calendarId, {
          data: dm,
          config: () => currentCalendarConfig(engine, config),
          declared: () => declaredPermissionNames(engine),
          holds: (req, p) => host.ApiContext.from(req as never, engine).hasPermission(p)
        }));
      }
    }
  },

  /** Health check — shown in /admin add-ons panel. */
   
  async status(): Promise<AddonStatusDetails> {
    const count = dataManager ? dataManager.count() : 0;
    return {
      healthy: true,
      records: count,
      message: `${count} event(s) loaded`
    };
  },

  /** Cleanup on graceful shutdown. */
   
  async shutdown(): Promise<void> {
    dataManager = null;
  }
};

export default calendarAddon;
