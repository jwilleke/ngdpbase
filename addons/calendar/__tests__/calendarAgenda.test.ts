/**
 * #2568 (slice 10 of #2391): `[{CalendarAgenda calendarId='a,b' days='7' max='5'}]`, the
 * next days' events from each named calendar, for a signed-in viewer.
 *
 * The add-on is registered the way the site registers it, so the plugin is the one
 * PluginManager receives, run with the context a render gives it, over the real access
 * evaluator answering `calendar-read` and `calendar-manage`.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import calendarAddon from '../index';
import type CalendarDataManager from '../managers/CalendarDataManager';
import { buildAddonHost } from '../../../dist/src/utils/addonHost.js';
import { mergeConfigWithAddons } from '../../../dist/src/utils/addonConfigLayer.js';
import { pdpOver } from '../../../dist/src/test-support/policyDecisionPoint.js';
import { markSubject } from '../../../dist/src/context/coreMint.js';

const repoRoot = path.resolve(__dirname, '../../..');
const shipped = JSON.parse(fs.readFileSync(path.join(repoRoot, 'config/app-default-config.json'), 'utf8')) as Record<string, unknown>;

const CALENDARS = {
  'association-events': { workflow: 'managed', visibility: 'authenticated', enabled: true, label: 'Events', page: 'Events', 'manage-permission': 'association-event-post' },
  clubhouse:            { workflow: 'reservation', visibility: 'authenticated', enabled: true, label: 'Clubhouse', page: 'Clubhouse' },
  staff:                { workflow: 'managed', visibility: 'private', enabled: true, label: 'Staff' },
  open:                 { workflow: 'managed', visibility: 'public', enabled: true, label: 'Open' }
};

const reader = markSubject({ username: 'ann', roles: ['reader'], isAuthenticated: true });
const poster = markSubject({ username: 'pat', roles: ['reader', 'poster'], isAuthenticated: true });
const admin = markSubject({ username: 'root', roles: ['admin'], isAuthenticated: true });
const anonymous = markSubject({ username: null, roles: ['Anonymous'], isAuthenticated: false });

type Plugin = { execute(context: unknown, params: Record<string, unknown>): Promise<string> | string };

// Local time, the way the site stores it: no zone on the string.
const at = (y: number, m: number, d: number, hh = 0, mm = 0) =>
  `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00`;

let dir: string;
let manager: CalendarDataManager;
let plugins: Map<string, Plugin>;
let dependsOn: ReturnType<typeof vi.fn>;
let bumped: string[];
let live: Record<string, unknown>;
let engineForRun: unknown;

const add = (calendarId: string, title: string, start: string, end?: string, extra: Record<string, unknown> = {}) =>
  manager.create({ calendarId, title, start, ...(end ? { end } : {}), ...extra });

const itemCount = (html: string) => (html.match(/class="calendar-agenda-item"/g) ?? []).length;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 7, 12, 0)); // Mon 7 Dec 2026, noon, local
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cal-agenda-'));
  dependsOn = vi.fn();
  bumped = [];
  plugins = new Map();

  const base = { ...shipped, 'ngdpbase.addons.calendar.enabled': true } as Record<string, unknown>;
  const { merged } = mergeConfigWithAddons(base, {}, repoRoot, path.join(dir, 'data'));
  const definitions = { ...(merged['ngdpbase.permissions.definitions'] as object), 'association-event-post': { description: 'Post events', label: 'Post events' } };
  const policies = [...(merged['ngdpbase.access.policies'] as unknown[]), {
    id: 'association-event-post-access', name: 'Post events', description: 'Post events', effect: 'allow',
    subjects: [{ type: 'role', value: 'poster' }], resources: [{ type: 'page', pattern: '*' }], actions: ['association-event-post']
  }];
  const withPost = { ...merged, 'ngdpbase.permissions.definitions': definitions, 'ngdpbase.access.policies': policies };
  const pdp = await pdpOver(withPost);
  live = { calendars: CALENDARS };
  const managers: Record<string, unknown> = {
    PolicyDecisionPoint: pdp,
    ConfigurationManager: { getProperty: (key: string, def: unknown) => (key in withPost ? withPost[key] : def), resolveDataPath: () => dir },
    CacheManager: { bump: async (topic: string) => { bumped.push(topic); return 'v'; } },
    PluginManager: { registerPlugin: async (name: string, plugin: Plugin) => { plugins.set(name, plugin); } },
    AddonsManager: { getAddonConfig: () => live, registerStylesheet: () => undefined, registerDashboardCard: () => undefined }
  };
  const engine = {
    getManager: (name: string) => managers[name],
    registerManager: (name: string, m: unknown) => { managers[name] = m; },
    setCapability: () => undefined,
    createRouter: () => express.Router(),
    serveStatic: () => (_req: unknown, _res: unknown, next: () => void) => next()
  };
  const host = { ...buildAddonHost('calendar', {}), systemContext: () => ({}) } as never;
  await calendarAddon.register(engine, { dataPath: dir, calendars: CALENDARS }, host);
  manager = managers['CalendarDataManager'] as CalendarDataManager;
  engineForRun = engine;
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the days window', () => {
  test('an event across the 7-day boundary: the last minute of day 7 is in, midnight after it is out', async () => {
    await add('association-events', 'Last minute', at(2026, 12, 13, 23, 59), at(2026, 12, 14, 0, 30));
    await add('association-events', 'Boundary', at(2026, 12, 14, 0, 0), at(2026, 12, 14, 1, 0));
    const html = await runWith(reader);
    expect(html).toContain('Last minute');
    expect(html).not.toContain('Boundary');
  });

  test('an event across midnight that is still going on is listed; one that has ended is not', async () => {
    await add('association-events', 'Night market', at(2026, 12, 6, 22, 0), at(2026, 12, 7, 23, 0));
    await add('association-events', 'Finished', at(2026, 12, 6, 22, 0), at(2026, 12, 7, 1, 0));
    const html = await runWith(reader);
    expect(html).toContain('Night market');
    expect(html).not.toContain('Finished');
  });

  test('an event today, later today, is listed', async () => {
    await add('association-events', 'Evening talk', at(2026, 12, 7, 19, 0), at(2026, 12, 7, 20, 0));
    expect(await runWith(reader)).toContain('Evening talk');
  });

  test('days sets the window', async () => {
    await add('association-events', 'Day three', at(2026, 12, 10, 9, 0), at(2026, 12, 10, 10, 0));
    expect(await runWith(reader, { calendarId: 'association-events', days: '3' })).not.toContain('Day three');
    expect(await runWith(reader, { calendarId: 'association-events', days: '4' })).toContain('Day three');
  });
});

describe('the cap', () => {
  test('lists at most 5, the earliest first, across both calendars', async () => {
    for (let i = 1; i <= 4; i++) await add('association-events', `Event ${i}`, at(2026, 12, 7 + i, 10, 0), at(2026, 12, 7 + i, 11, 0));
    for (let i = 1; i <= 4; i++) await add('clubhouse', `Booking ${i}`, at(2026, 12, 7 + i, 14, 0), at(2026, 12, 7 + i, 15, 0), { class: 'CONFIDENTIAL' });
    const html = await runWith(reader);
    expect(itemCount(html)).toBe(5);
    expect(html).toContain('Event 3');
    expect(html).not.toContain('Event 4');
    expect(html.indexOf('Event 1')).toBeLessThan(html.indexOf('Event 2'));
  });

  test('max lowers the cap, and 5 is the default', async () => {
    for (let i = 1; i <= 7; i++) await add('association-events', `Event ${i}`, at(2026, 12, 7, 12 + i, 0), at(2026, 12, 7, 12 + i, 30));
    expect(itemCount(await runWith(reader, { calendarId: 'association-events', max: '2' }))).toBe(2);
    expect(itemCount(await runWith(reader, { calendarId: 'association-events' }))).toBe(5);
  });
});

describe('the empty state', () => {
  test('is one plain line, with no list and no links', async () => {
    await add('association-events', 'Far away', at(2027, 3, 1, 10, 0), at(2027, 3, 1, 11, 0));
    const html = (await runWith(reader)).trim();
    expect(html).toMatch(/^<p [^>]*class="[^"]*calendar-agenda-empty[^"]*"[^>]*>[^<]+<\/p>$/);
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('<li');
  });
});

describe('who sees what', () => {
  beforeEach(async () => {
    await add('association-events', 'Pool party', at(2026, 12, 8, 10, 0), at(2026, 12, 8, 12, 0), { description: 'Bring towels' });
    await add('open', 'Open day', at(2026, 12, 8, 13, 0), at(2026, 12, 8, 14, 0));
    await add('staff', 'Payroll', at(2026, 12, 8, 15, 0), at(2026, 12, 8, 16, 0));
  });

  test('a signed-out viewer gets nothing, not even a public calendar', async () => {
    expect(await runWith(anonymous, { calendarId: 'association-events,open' })).toBe('');
    expect(await runWith(undefined, { calendarId: 'open' })).toBe('');
  });

  test('a calendar the viewer may not read renders nothing: no events, no source line, no link', async () => {
    const html = await runWith(reader, { calendarId: 'association-events,staff' });
    expect(html).toContain('Pool party');
    expect(html).not.toContain('Payroll');
    expect(html).not.toContain('Staff');
    expect(html).not.toContain('/view/Calendar');
  });

  test('a holder of calendar-manage reads the private calendar', async () => {
    expect(await runWith(admin, { calendarId: 'association-events,staff' })).toContain('Payroll');
  });

  test('each event has its source line, and the viewer gets "See all" links to the calendars', async () => {
    await add('clubhouse', 'Meeting', at(2026, 12, 9, 18, 0), at(2026, 12, 9, 19, 0));
    const html = await runWith(reader);
    expect(html).toContain('From the Events Calendar');
    expect(html).toContain('From the Clubhouse Calendar');
    expect(html).toContain('See all');
    expect(html).toContain('href="/view/Events"');
    expect(html).toContain('href="/view/Clubhouse"');
  });

  test('"Add an event" shows only to a holder of that calendar\'s manage permission', async () => {
    expect(await runWith(reader)).not.toContain('Add an event');
    const asPoster = await runWith(poster);
    expect(asPoster).toContain('Add an event');
    expect(asPoster).toContain('href="/view/Events#add-event"');
    expect(asPoster).not.toContain('/view/Clubhouse#add-event');
    // calendar-manage is not the events calendar's manage permission, and the clubhouse is a reservation calendar.
    expect(await runWith(admin)).not.toContain('Add an event');
  });

  test('event text is escaped', async () => {
    await add('association-events', '<script>alert(1)</script>', at(2026, 12, 9, 9, 0), at(2026, 12, 9, 10, 0));
    const html = await runWith(reader);
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });
});

describe('no private reservation detail', () => {
  beforeEach(async () => {
    await add('clubhouse', 'Reservation — Zed Zebra', at(2026, 12, 8, 18, 0), at(2026, 12, 8, 22, 0), {
      class: 'CONFIDENTIAL',
      description: 'Wedding for the Zebras',
      location: 'Main hall',
      url: 'https://example.com/zebra',
      _private: { requester: 'Zed Zebra', requesterEmail: 'zed@example.com', address: '9 Zebra Way', phone: '555-0100' }
    });
  });

  test('a non-manager sees that the time is taken, and nothing about who or why', async () => {
    const html = await runWith(reader, { calendarId: 'clubhouse' });
    expect(itemCount(html)).toBe(1);
    expect(html).toContain('From the Clubhouse Calendar');
    for (const secret of ['Zed', 'Zebra', 'zed@example.com', '9 Zebra Way', '555-0100', 'Wedding', 'Main hall', 'example.com']) {
      expect(html).not.toContain(secret);
    }
  });

  test('a manager sees the title, and still no requester contact, description or place', async () => {
    const html = await runWith(admin, { calendarId: 'clubhouse' });
    expect(html).toContain('Reservation — Zed Zebra');
    for (const secret of ['zed@example.com', '9 Zebra Way', '555-0100', 'Wedding', 'Main hall']) {
      expect(html).not.toContain(secret);
    }
  });

  test('a confidential event on a calendar that is not a reservation calendar is also shown as taken time', async () => {
    await add('association-events', 'Board vote on Zebra', at(2026, 12, 8, 9, 0), at(2026, 12, 8, 10, 0), { class: 'CONFIDENTIAL' });
    const html = await runWith(reader, { calendarId: 'association-events' });
    expect(itemCount(html)).toBe(1);
    expect(html).not.toContain('Board vote');
  });
});

describe('re-rendering', () => {
  test('the render depends on the calendar data and on the clock, before it reads', async () => {
    await runWith(reader);
    expect(dependsOn).toHaveBeenCalledWith('CalendarDataManager');
    expect(dependsOn).toHaveBeenCalledWith('Clock');
  });

  test('a signed-out render still declares its dependencies, so a later sign-in is not served it', async () => {
    await runWith(anonymous);
    expect(dependsOn).toHaveBeenCalledWith('CalendarDataManager');
  });

  test('adding, changing and deleting an event bumps the calendar data topic', async () => {
    const event = await add('association-events', 'One', at(2026, 12, 8, 9, 0), at(2026, 12, 8, 10, 0));
    expect(bumped).toEqual(['CalendarDataManager']);
    await manager.update(event.id, { title: 'Two' });
    expect(bumped).toHaveLength(2);
    await manager.delete(event.id);
    expect(bumped).toHaveLength(3);
  });

  test('an event added after a render is in the next one', async () => {
    expect(await runWith(reader)).not.toContain('Late addition');
    await add('association-events', 'Late addition', at(2026, 12, 8, 9, 0), at(2026, 12, 8, 10, 0));
    expect(await runWith(reader)).toContain('Late addition');
  });

  test('when the day changes the window moves with it', async () => {
    await add('association-events', 'Monday only', at(2026, 12, 7, 15, 0), at(2026, 12, 7, 16, 0));
    await add('association-events', 'Next Monday', at(2026, 12, 14, 9, 0), at(2026, 12, 14, 10, 0));
    const before = await runWith(reader);
    expect(before).toContain('Monday only');
    expect(before).not.toContain('Next Monday');
    vi.setSystemTime(new Date(2026, 11, 8, 0, 5));
    const after = await runWith(reader);
    expect(after).not.toContain('Monday only');
    expect(after).toContain('Next Monday');
  });
});

/** Runs the plugin with the engine the add-on was registered on. */
async function runWith(viewer: unknown, params: Record<string, unknown> = { calendarId: 'association-events,clubhouse' }): Promise<string> {
  const plugin = plugins.get('CalendarAgenda');
  if (!plugin) throw new Error('CalendarAgenda is not registered');
  return plugin.execute({
    engine: engineForRun,
    pageName: 'Home',
    userContext: viewer,
    formatters: { escapeHtml: (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') },
    dependsOn,
    markVolatile: vi.fn()
  }, params);
}
