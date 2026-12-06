import { addDays, endOfDay, format, parseISO, startOfDay } from 'date-fns';
import type { PluginContext, PluginParams } from '../../../dist/src/managers/PluginManager.js';
import type CalendarDataManager from '../managers/CalendarDataManager.js';
import type { CalendarEvent } from '../managers/CalendarDataManager.js';
import { CALENDAR_DATA_TOPIC } from '../managers/CalendarDataManager.js';
import { MANAGE_PERMISSION, currentCalendarConfig, entryOf } from '../managers/calendarVisibility.js';
import { declaredPermissionNames, resolveManagePermission } from '../managers/calendarManage.js';

/**
 * CalendarAgendaPlugin — the next days' events from the named calendars, for a
 * signed-in viewer (#2568).
 *
 *   [{CalendarAgenda calendarId='association-events,clubhouse' days='7' max='5'}]
 *
 * Parameters:
 *   calendarId — comma-separated calendar ids, in the order their links show
 *   days       — calendar days from today, today included (default: 7)
 *   max        — most events listed (default: 5)
 *
 * A calendar's optional `label` (default: its id in words) names it in "From the
 * Events Calendar"; its optional `page` (default: Calendar) is the wiki page the
 * "See all" and "Add an event" links go to. A calendar the viewer may not read
 * contributes nothing. A signed-out viewer gets nothing. A reservation is listed
 * as taken time: only a holder of calendar-manage sees its title, and nobody sees
 * its description, place, link or private block.
 */

// The clock topic of src/cache/CacheDependencies.ts (CLOCK_TOPIC): an add-on may not value-import core.
const CLOCK_TOPIC = 'Clock';
const DEFAULT_DAYS = 7;
const DEFAULT_MAX = 5;

interface Viewer { isAuthenticated?: boolean }
interface Pdp { permits(subject: unknown, action: string): Promise<boolean> }

function positiveInt(value: unknown, fallback: number, ceiling: number): number {
  const n = typeof value === 'number' || typeof value === 'string' ? parseInt(String(value), 10) : NaN;
  return Number.isFinite(n) && n >= 1 ? Math.min(n, ceiling) : fallback;
}

/** `association-events` → `Association Events`, when the calendar has no label. */
function wordsOf(id: string): string {
  return id.split(/[-_\s]+/).filter(Boolean).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

function windowOf(event: CalendarEvent): { start: Date; end: Date } {
  const start = parseISO(event.start);
  const end = event.end ? parseISO(event.end) : (event.allDay ? endOfDay(start) : start);
  return { start, end };
}

const CalendarAgendaPlugin = {
  name: 'CalendarAgenda',

  async execute(context: PluginContext, params: PluginParams): Promise<string> {
    // Declared before any read, and for a signed-out viewer too: the cache keys by viewer, but the topics must hold either way.
    context.dependsOn?.(CALENDAR_DATA_TOPIC);
    // Changes with the day, not on a write: re-rendered at most once a minute.
    context.dependsOn?.(CLOCK_TOPIC);

    const viewer = context.userContext as Viewer | undefined;
    if (!viewer || viewer.isAuthenticated !== true) return '';

    const engine = context.engine;
    const data = engine?.getManager<CalendarDataManager>('CalendarDataManager');
    if (!engine || !data) return '';
    const { escapeHtml } = context.formatters;

    const config = currentCalendarConfig(engine, {});
    const pdp = engine.getManager<Pdp>('PolicyDecisionPoint');
    const holds = async (permission: string): Promise<boolean> => (pdp ? pdp.permits(viewer, permission) : false);
    const mayRead = data.readGateFor(viewer);
    const declared = declaredPermissionNames(engine);

    const ids = [...new Set((typeof params['calendarId'] === 'string' ? params['calendarId'] : '').split(',').map(s => s.trim()).filter(Boolean))];
    const days = positiveInt(params['days'], DEFAULT_DAYS, 366);
    const max = positiveInt(params['max'], DEFAULT_MAX, 50);
    const now = new Date();
    const windowEnd = startOfDay(addDays(now, days));
    const mayManageAll = await holds(MANAGE_PERMISSION);

    const readable: string[] = [];
    const entries: Array<{ event: CalendarEvent; start: Date }> = [];
    for (const id of ids) {
      if (!await mayRead(id)) continue;
      readable.push(id);
      for (const event of data.query({ calendarId: id })) {
        const { start, end } = windowOf(event);
        if (Number.isNaN(start.getTime()) || start >= windowEnd || end < now) continue;
        entries.push({ event, start });
      }
    }
    entries.sort((a, b) => a.start.getTime() - b.start.getTime());
    const listed = entries.slice(0, max);

    if (listed.length === 0) {
      return `<p class="calendar-agenda-empty text-muted">Nothing on the calendar for the next ${days === 1 ? 'day' : `${days} days`}.</p>`;
    }

    const label = (id: string): string => {
      const named = entryOf(config, id)?.['label'];
      return `${typeof named === 'string' && named !== '' ? named : wordsOf(id)} Calendar`;
    };
    const pageOf = (id: string): string => {
      const named = entryOf(config, id)?.['page'];
      return encodeURIComponent(typeof named === 'string' && named !== '' ? named : 'Calendar');
    };

    const items = listed.map(({ event, start }) => {
      const taken = event.class === 'CONFIDENTIAL' || entryOf(config, event.calendarId)?.['workflow'] === 'reservation';
      const title = taken && !mayManageAll ? 'Reserved' : event.title;
      const when = event.allDay ? format(start, 'EEE MMM d') : format(start, 'EEE MMM d, h:mm a');
      return `<li class="calendar-agenda-item"><time datetime="${escapeHtml(event.start)}">${escapeHtml(when)}</time> `
        + `<span class="calendar-agenda-title">${escapeHtml(title)}</span><br>`
        + `<small class="calendar-agenda-source text-muted">From the ${escapeHtml(label(event.calendarId))}</small></li>`;
    });

    const seeAll = readable.map(id => `<a href="/view/${pageOf(id)}">${escapeHtml(label(id))}</a>`).join(' · ');
    const adds: string[] = [];
    for (const id of readable) {
      if (entryOf(config, id)?.['workflow'] !== 'managed') continue;
      const permission = resolveManagePermission(config, id, declared);
      if (permission !== null && await holds(permission)) {
        adds.push(`<a href="/view/${pageOf(id)}#add-event">Add an event (${escapeHtml(label(id))})</a>`);
      }
    }

    return `<div class="calendar-agenda">\n<ul class="calendar-agenda-list list-unstyled">\n${items.join('\n')}\n</ul>\n`
      + `<p class="calendar-agenda-links">See all: ${seeAll}</p>\n`
      + (adds.length ? `<p class="calendar-agenda-add">${adds.join(' · ')}</p>\n` : '')
      + '</div>';
  }
};

export default CalendarAgendaPlugin;
