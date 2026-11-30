import type { FormHandler, HandlerResult } from '../../forms/index.js';
import type FormsDataManager from '../../forms/managers/FormsDataManager.js';
import type CalendarDataManager from './CalendarDataManager.js';
import { entryOf } from './calendarVisibility.js';
import { resolveManagePermission } from './calendarManage.js';
import { readWritableDate } from './eventDates.js';

/**
 * The "Add an event" form of a managed calendar (#2567): one form per calendar, so
 * the form id fixes the calendar and a page cannot point it at another one. Its
 * `submitPermission` is the calendar's manage permission as resolved at start; the
 * handler asks it again, from the configuration as it is now, with the submitter's
 * context, so a changed setting applies before the next start.
 */

const FORM_PREFIX = 'calendar-add-event-';

/** The add-event form's id for `calendarId`, or null when the id cannot be a form id. */
export function addEventFormId(calendarId: string): string | null {
  return /^[a-z0-9-]+$/.test(calendarId) ? `${FORM_PREFIX}${calendarId}` : null;
}

/** The ids of the calendars whose `workflow` is `managed`, in the order the configuration lists them. */
export function managedCalendarIds(config: Record<string, unknown>): string[] {
  const calendars = config['calendars'];
  if (!calendars || typeof calendars !== 'object' || Array.isArray(calendars)) return [];
  return Object.keys(calendars).filter(id => entryOf(config, id)?.['workflow'] === 'managed');
}

/** The form's definition, as the calendar add-on ships it. */
export function addEventFormDefinition(formId: string, calendarId: string, permission: string): Parameters<FormsDataManager['registerShippedForm']>[1] {
  return {
    id: formId,
    title: 'Add an event',
    description: `Adds an event to the ${calendarId} calendar.`,
    submitPermission: permission,
    // The event is the record; nobody needs a notice of each one.
    store: false,
    notify: false,
    fields: [
      { name: 'title',       type: 'text',     label: 'Title',       required: true },
      { name: 'date',        type: 'date',     label: 'Date',        required: true },
      { name: 'startTime',   type: 'time',     label: 'Start',       required: true },
      { name: 'endTime',     type: 'time',     label: 'End',         required: true },
      { name: 'location',    type: 'text',     label: 'Place',       required: false },
      { name: 'description', type: 'textarea', label: 'Description', required: false }
    ]
  };
}

/** What the handler needs: the configuration as it is now, the declared permissions, and the submitter's permission answers. */
export interface AddEventDeps {
  data: CalendarDataManager;
  config: () => Record<string, unknown>;
  declared: () => ReadonlySet<string> | null;
  holds: (req: unknown, permission: string) => Promise<boolean>;
}

const REFUSED: HandlerResult = { ok: false, error: 'You may not add events to this calendar.' };

/** The handler of `calendarId`'s add-event form. */
export function addEventHandler(calendarId: string, deps: AddEventDeps): FormHandler {
  return async (submission, context) => {
    // Only a submitter's own request carries it out: the form keeps no submission for a reviewer.
    if (!context.req) return REFUSED;
    const body = (context.req as { body?: unknown }).body;
    if (body && typeof body === 'object' && Object.hasOwn(body, 'calendarId')) {
      return { ok: false, error: 'This form adds events to one calendar; it does not take a calendar id.' };
    }
    const config = deps.config();
    if (entryOf(config, calendarId)?.['workflow'] !== 'managed') return REFUSED;
    const permission = resolveManagePermission(config, calendarId, deps.declared());
    if (permission === null || !(await deps.holds(context.req, permission))) return REFUSED;

    const text = (name: string): string => {
      const value = submission.data[name];
      return typeof value === 'string' ? value.trim() : '';
    };
    const title = text('title');
    if (title === '') return { ok: false, error: 'Please correct the marked fields', fields: { title: 'Title is required' } };
    const start = `${text('date')}T${text('startTime')}`;
    const end = `${text('date')}T${text('endTime')}`;
    const startDate = readWritableDate(start);
    const endDate = readWritableDate(end);
    if (!startDate || !endDate) {
      return { ok: false, error: 'Please correct the marked fields', fields: { date: 'Enter a date and times, such as 2026-12-05, 19:00 and 21:00' } };
    }
    if (endDate.getTime() <= startDate.getTime()) {
      return { ok: false, error: 'End time must be later than start time', fields: { endTime: 'End time must be later than start time' } };
    }

    const event = await deps.data.create({
      calendarId,
      title,
      start,
      end,
      location: text('location') || undefined,
      description: text('description') || undefined,
      createdBy: submission.submittedBy
    });
    return { ok: true, calendarEventId: event.id };
  };
}
