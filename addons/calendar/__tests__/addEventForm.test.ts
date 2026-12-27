/**
 * #2567 (slice 9 of #2391): an "Add an event" form for each managed calendar.
 *
 * At each start the add-on ships `calendar-add-event-<calendarId>` for every calendar
 * whose `workflow` is `managed` and whose manage permission resolves, with that
 * permission as the form's `submitPermission`. The form id fixes the calendar: a
 * `calendarId` in the request is refused, and the handler asks the calendar's manage
 * permission again, from the configuration as it is now, with the submitter's context.
 */
import os from 'os';
import path from 'path';
import { promises as fsp } from 'fs';
import express from 'express';
import request from 'supertest';
import calendarAddon from '../index';
import apiRoutes from '../routes/api';
import type CalendarDataManager from '../managers/CalendarDataManager';
import FormsDataManager from '../../forms/managers/FormsDataManager';
import { buildAddonHost } from '../../../dist/src/utils/addonHost.js';
import { mintedSubject, sessionStub } from '../../../dist/src/test-support/sessionStub.js';

const who = vi.hoisted(() => ({ permissions: new Set<string>() }));
vi.mock('../../../dist/src/context/ApiContext', async () => {
  const real = await vi.importActual<typeof import('../../../dist/src/context/ApiContext.js')>('../../../dist/src/context/ApiContext.js');
  return {
    ...real,
    ApiContext: {
      from: () => ({
        username: 'ann',
        isAuthenticated: true,
        hasPermission: async (p: string) => who.permissions.has(p),
        requirePermission: async (p: string) => {
          if (!who.permissions.has(p)) throw new real.ApiError(403, 'Forbidden');
        }
      })
    }
  };
});

type Result = { ok: boolean; error?: string; calendarEventId?: string };
type Handler = (submission: unknown, context: unknown) => Promise<Result>;
interface Shipped { addon: string; definition: { id: string; submitPermission?: string; fields: { name: string; type: string; required?: boolean }[] } }

const CALENDARS = {
  clubhouse:            { workflow: 'reservation', visibility: 'authenticated', enabled: true },
  'association-events': { workflow: 'managed', visibility: 'authenticated', enabled: true, 'manage-permission': 'association-event-post' },
  plain:                { workflow: 'managed', visibility: 'authenticated', enabled: true },
  'ghost-events':       { workflow: 'managed', visibility: 'authenticated', enabled: true, 'manage-permission': 'never-declared' },
  'Odd_Id':             { workflow: 'managed', visibility: 'authenticated', enabled: true }
};
const DECLARED = { 'calendar-manage': {}, 'calendar-read': {}, 'calendar-reserve': {}, 'association-event-post': {}, 'other-post': {} };

let dir: string;
let live: Record<string, unknown>;
let handlers: Map<string, Handler>;
let shipped: Shipped[];
let refuseToShip: Set<string>;
let engine: { getManager: (name: string) => unknown };
let host: never;
let hostError: ReturnType<typeof vi.spyOn>;
let manager: CalendarDataManager;

const FORM = 'calendar-add-event-association-events';
const data = (extra: Record<string, string> = {}) => ({
  title: 'Annual meeting', date: '2026-12-05', startTime: '19:00', endTime: '21:00',
  location: 'Clubhouse', description: 'Budget and elections', ...extra
});
const submit = (formId: string, fields: Record<string, string> = data(), body: Record<string, unknown> = fields) =>
  handlers.get(formId)({ submittedBy: 'ann', submitterName: 'Ann', data: fields }, { engine: {}, req: { body, userContext: mintedSubject() }, decider: null });
const stored = (calendarId: string) => manager.query({ calendarId });

/** A start of the add-on; `forms` stands in for the forms add-on's manager, `managePermission` for association-events' setting. */
async function start(options: { forms?: FormsDataManager; managePermission?: string } = {}): Promise<void> {
  live = { calendars: structuredClone(CALENDARS) };
  if (options.managePermission !== undefined) {
    (live['calendars'] as Record<string, Record<string, unknown>>)['association-events']['manage-permission'] = options.managePermission;
  }
  handlers = new Map();
  shipped = [];
  const managers: Record<string, unknown> = {
    AddonsManager: { getAddonConfig: () => live, registerStylesheet: () => undefined, registerDashboardCard: () => undefined },
    ConfigurationManager: { getProperty: (key: string, fallback: unknown) => (key === 'ngdpbase.permissions.definitions' ? DECLARED : fallback) },
    FormsAddon: { registerHandler: (id: string, h: Handler) => { handlers.set(id, h); } },
    FormsDataManager: options.forms ?? {
      registerShippedForm: async (addon: string, definition: Shipped['definition']) => {
        if (!/^[a-z0-9-]+$/.test(definition.id)) throw new Error('Form id must be lowercase alphanumeric with hyphens');
        if (refuseToShip.has(definition.id)) throw new Error('add-on version unknown');
        shipped.push({ addon, definition });
        return 'saved';
      }
    }
  };
  engine = {
    getManager: (name: string) => managers[name],
    registerManager: (name: string, m: unknown) => { managers[name] = m; },
    setCapability: () => undefined,
    createRouter: () => express.Router(),
    serveStatic: () => (_req: unknown, _res: unknown, next: () => void) => next()
  } as never;
  const built = buildAddonHost('calendar', {});
  hostError = vi.spyOn(built.logger, 'error').mockImplementation(() => undefined);
  host = { ...built, systemContext: () => ({}) } as never;
  await calendarAddon.register(engine, { dataPath: dir }, host);
  manager = managers['CalendarDataManager'] as CalendarDataManager;
}

beforeEach(async () => {
  who.permissions = new Set(['association-event-post', 'calendar-read']);
  refuseToShip = new Set();
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cal-add-event-'));
  await start();
});
afterEach(async () => { await fsp.rm(dir, { recursive: true, force: true }); });

describe('the add-event forms the calendar ships', () => {
  test('one per managed calendar whose manage permission resolves, asking that permission', () => {
    expect(shipped.map(s => [s.addon, s.definition.id, s.definition.submitPermission])).toEqual([
      ['calendar', 'calendar-add-event-association-events', 'association-event-post'],
      ['calendar', 'calendar-add-event-plain', 'calendar-manage']
    ]);
    expect([...handlers.keys()].filter(id => id.startsWith('calendar-add-event-')).sort())
      .toEqual(['calendar-add-event-association-events', 'calendar-add-event-plain']);
  });

  test('a form that fails to register is logged and skipped; the others are registered and the add-on starts', async () => {
    refuseToShip = new Set([FORM]);
    await start();
    expect(shipped.map(s => s.definition.id)).toEqual(['calendar-add-event-plain']);
    expect(handlers.has(FORM)).toBe(false);
    expect(handlers.has('calendar-add-event-plain')).toBe(true);
    expect(hostError).toHaveBeenCalledWith(expect.stringContaining(FORM), expect.any(Error));
  });

  test('through the forms add-on, a manage-permission changed between two starts is the stored form\'s submitPermission', async () => {
    const formsDir = path.join(dir, 'forms');
    const formsEngine = { getManager: (name: string) => (name === 'AddonsManager' ? { getAddonVersion: () => '1.0.0' } : undefined) };
    const realForms = async (): Promise<FormsDataManager> => {
      const m = new FormsDataManager(formsEngine, formsDir, buildAddonHost('forms', {}, undefined, formsEngine));
      await m.initialize();
      return m;
    };
    const storedPermission = async () =>
      (JSON.parse(await fsp.readFile(path.join(formsDir, 'definitions', `${FORM}.json`), 'utf8')) as { submitPermission?: string }).submitPermission;
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      await start({ forms: await realForms() });
      expect(await storedPermission()).toBe('association-event-post');

      await start({ forms: await realForms(), managePermission: 'other-post' });
      expect(await storedPermission()).toBe('other-post');
      expect((await realForms()).getDefinition(FORM)?.submitPermission).toBe('other-post');
    } finally {
      vi.restoreAllMocks();
    }
  });

  test('the fields are title, date, start, end, place and description, and none names a calendar', () => {
    const fields = shipped[0].definition.fields;
    expect(fields.map(f => [f.name, f.type, f.required])).toEqual([
      ['title', 'text', true],
      ['date', 'date', true],
      ['startTime', 'time', true],
      ['endTime', 'time', true],
      ['location', 'text', false],
      ['description', 'textarea', false]
    ]);
  });
});

describe('the add-event form handler', () => {
  test('adds the event to the calendar the form names', async () => {
    const result = await submit(FORM);
    expect(result).toMatchObject({ ok: true });
    const [event] = stored('association-events');
    expect(event).toMatchObject({
      id: result.calendarEventId, calendarId: 'association-events', title: 'Annual meeting',
      location: 'Clubhouse', description: 'Budget and elections', createdBy: 'ann'
    });
    expect(new Date(event.start).getTime()).toBe(new Date('2026-12-05T19:00').getTime());
    expect(new Date(event.end).getTime()).toBe(new Date('2026-12-05T21:00').getTime());
  });

  test('refused without the calendar\'s manage permission; nothing created', async () => {
    who.permissions = new Set(['calendar-read', 'calendar-manage']);
    expect(await submit(FORM)).toMatchObject({ ok: false });
    expect(stored('association-events')).toHaveLength(0);
  });

  test('a calendarId in the request is refused, whichever calendar it names; nothing created', async () => {
    who.permissions = new Set(['association-event-post', 'calendar-manage', 'calendar-read']);
    for (const calendarId of ['clubhouse', 'association-events']) {
      expect(await submit(FORM, data(), { ...data(), calendarId })).toMatchObject({ ok: false });
    }
    expect(stored('association-events')).toHaveLength(0);
    expect(stored('clubhouse')).toHaveLength(0);
  });

  test('an end before the start, or at it, is refused; nothing created', async () => {
    for (const endTime of ['18:00', '19:00']) {
      expect(await submit(FORM, data({ endTime }))).toMatchObject({ ok: false });
    }
    expect(stored('association-events')).toHaveLength(0);
  });

  test('a date that is not one is refused; nothing created', async () => {
    expect(await submit(FORM, data({ date: 'not-a-date' }))).toMatchObject({ ok: false });
    expect(stored('association-events')).toHaveLength(0);
  });

  test('the calendar\'s permission is read as it is now: a changed setting refuses the old holder', async () => {
    (live['calendars'] as Record<string, Record<string, unknown>>)['association-events']['manage-permission'] = 'other-post';
    expect(await submit(FORM)).toMatchObject({ ok: false });
    (live['calendars'] as Record<string, Record<string, unknown>>)['association-events']['manage-permission'] = 'never-declared';
    who.permissions.add('never-declared');
    expect(await submit(FORM)).toMatchObject({ ok: false });
    expect(stored('association-events')).toHaveLength(0);
  });

  test('a calendar no longer managed refuses its form', async () => {
    (live['calendars'] as Record<string, Record<string, unknown>>)['association-events']['workflow'] = 'reservation';
    who.permissions.add('calendar-manage');
    expect(await submit(FORM)).toMatchObject({ ok: false });
    expect(stored('association-events')).toHaveLength(0);
  });

  test('with no submitting request (a reviewer carrying it out) it is refused', async () => {
    const result = await handlers.get(FORM)({ submittedBy: 'ann', data: data() }, { engine: {}, req: null, decider: {} });
    expect(result).toMatchObject({ ok: false });
    expect(stored('association-events')).toHaveLength(0);
  });

  test('a new event shows in the calendar\'s list route', async () => {
    await submit(FORM);
    const app = express();
    app.use(sessionStub());
    app.use(express.json());
    app.use('/api/calendar', apiRoutes(engine as never, { calendars: CALENDARS }, buildAddonHost('calendar', {})));
    const res = await request(app).get('/api/calendar/events').query({ calendarId: 'association-events' });
    expect(res.status).toBe(200);
    expect(res.body.map((e: { title: string }) => e.title)).toEqual(['Annual meeting']);
  });
});
