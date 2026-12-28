/**
 * #3250 (step 5 of #1733): [{Calendar}] writes no inline script. The options go into
 * `data-` attributes on the container and one static file, `calendar-init.js`, builds
 * the FullCalendar object from them. A strict `script-src` (#1705) blocks an inline
 * body, and the cached page HTML cannot carry a nonce.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM, VirtualConsole } from 'jsdom';
import CalendarPlugin from '../plugins/CalendarPlugin';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = fs.readFileSync(path.join(__dirname, '../public/js/calendar-init.js'), 'utf8');

const context = { engine: { getManager: () => ({}) } } as never;
const render = (params: Record<string, unknown> = {}): string =>
  CalendarPlugin.execute(context, params as never);

type Options = Record<string, unknown> & {
  events: { url: string; method: string; failure: () => void };
  eventClick: (info: unknown) => void;
  dateClick?: (info: unknown) => void;
  headerToolbar: Record<string, string>;
};
interface Recorded { el: Element; options: Options; rendered: boolean }

/** A page holding `html`, with a FullCalendar stub that records every calendar built. */
function openPage(html: string, { runs = 1, calendarModal = true } = {}) {
  // jsdom does not navigate; it reports "Not implemented: navigation" here, which is how a test sees a href change.
  const navigations: string[] = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', e => { if (/navigation/i.test(e.message)) navigations.push(e.message); });
  const dom = new JSDOM(`<!doctype html><body>${html}</body>`, { runScripts: 'outside-only', url: 'http://localhost/', virtualConsole });
  const calendars: Recorded[] = [];
  const modal = { openCreate: vi.fn(), openEdit: vi.fn() };
  const w = dom.window as unknown as Record<string, unknown>;
  w.FullCalendar = {
    Calendar: class {
      rec: Recorded;
      constructor(el: Element, options: Options) { this.rec = { el, options, rendered: false }; calendars.push(this.rec); }
      render() { this.rec.rendered = true; }
    }
  };
  if (calendarModal) w.calendarModal = modal;
  for (let i = 0; i < runs; i++) dom.window.eval(SCRIPT);
  return { dom, calendars, modal, navigations };
}

const clickEvent = () => ({ jsEvent: { preventDefault: vi.fn() } });

describe('[{Calendar}] output (#1733)', () => {
  test('has no inline script body and exactly one calendar-init.js tag', () => {
    const scripts = [...new JSDOM(`<body>${render()}</body>`).window.document.querySelectorAll('script')];
    expect(scripts.filter(t => !t.hasAttribute('src'))).toEqual([]);
    expect(scripts.filter(t => /calendar-init\.js$/.test(t.getAttribute('src') ?? ''))).toHaveLength(1);
  });

  test('puts each parameter in its data attribute', () => {
    const html = render({ view: 'timeGridWeek', height: '500', editable: 'false', weekNumbers: 'true', firstDay: '1', calendarId: 'events', modal: 'true' });
    expect(html).toContain('data-calendar-view="timeGridWeek"');
    expect(html).toContain('data-calendar-height="500"');
    expect(html).toContain('data-calendar-editable="false"');
    expect(html).toContain('data-calendar-week-numbers="true"');
    expect(html).toContain('data-calendar-first-day="1"');
    expect(html).toContain('data-calendar-id="events"');
    expect(html).toContain('data-modal="true"');
  });

  test('writes the defaults when a parameter is missing', () => {
    const html = render();
    expect(html).toContain('data-calendar-view="dayGridMonth"');
    expect(html).toContain('data-calendar-height="650"');
    expect(html).toContain('data-calendar-editable="true"');
    expect(html).toContain('data-calendar-week-numbers="false"');
    expect(html).toContain('data-calendar-first-day="0"');
    expect(html).toContain('data-modal="false"');
  });

  test('a calendarId or view with a quote or "<" cannot leave its attribute', () => {
    const html = render({ calendarId: '"><img src=x onerror=alert(1)>', view: '"><b>' });
    expect(html).not.toContain('<img');
    expect(html).not.toContain('"><b>');
    const dom = new JSDOM(`<body>${html}</body>`);
    const el = dom.window.document.querySelector('.calendar-container') as Element;
    expect(el.getAttribute('data-calendar-view')).toBe('"><b>');
    expect(dom.window.document.querySelectorAll('img, b')).toHaveLength(0);
  });

  test('a non-numeric firstDay is written as 0, not NaN', () => {
    expect(render({ firstDay: 'x' })).toContain('data-calendar-first-day="0"');
  });
});

describe('calendar-init.js (#1733)', () => {
  test('builds the calendar with the options of the attributes and renders it', () => {
    const { calendars } = openPage(render({ view: 'timeGridWeek', height: '500', editable: 'false', weekNumbers: 'true', firstDay: '1', calendarId: 'events' }));
    expect(calendars).toHaveLength(1);
    const { options, rendered } = calendars[0];
    expect(rendered).toBe(true);
    expect(options.initialView).toBe('timeGridWeek');
    expect(options.height).toBe(500);
    expect(options.editable).toBe(false);
    expect(options.selectable).toBe(false);
    expect(options.weekNumbers).toBe(true);
    expect(options.firstDay).toBe(1);
    expect(options.events.url).toBe('/api/calendar/events?calendarId=events');
    expect(options.events.method).toBe('GET');
    expect(options.headerToolbar).toEqual({
      left: 'prev,next today',
      center: 'title',
      right: 'dayGridMonth,timeGridWeek,timeGridDay,listWeek'
    });
  });

  test('editable and selectable are true by default', () => {
    const { options } = openPage(render()).calendars[0];
    expect(options.editable).toBe(true);
    expect(options.selectable).toBe(true);
    expect(options.weekNumbers).toBe(false);
    expect(options.firstDay).toBe(0);
    expect(options.height).toBe(650);
  });

  test('a missing or odd attribute is never a truthy "false" or NaN', () => {
    const { options } = openPage(
      '<div class="calendar-container" data-events-url="/api/calendar/events" data-calendar-editable="nope" data-calendar-week-numbers="" data-calendar-height="x" data-calendar-first-day="x"></div>'
    ).calendars[0];
    expect(options.editable).toBe(false);
    expect(options.selectable).toBe(false);
    expect(options.weekNumbers).toBe(false);
    expect(options.height).toBe(650);
    expect(options.firstDay).toBe(0);
    expect(options.initialView).toBe('dayGridMonth');
  });

  test('events.failure adds the message to the container', () => {
    const { calendars, dom } = openPage(render());
    calendars[0].options.events.failure();
    expect(dom.window.document.querySelector('.calendar-container .plugin-error')?.textContent)
      .toBe('Calendar: could not load events.');
  });

  test('with modal, dateClick is a function that opens the create form for the calendar', () => {
    const { calendars, modal } = openPage(render({ modal: 'true', calendarId: 'events' }));
    const { dateClick } = calendars[0].options;
    expect(typeof dateClick).toBe('function');
    (dateClick as (i: unknown) => void)({ dateStr: '2026-12-30' });
    expect(modal.openCreate).toHaveBeenCalledWith('2026-12-30', 'events');
  });

  test('with modal, dateClick does nothing while calendarModal is not loaded', () => {
    const { calendars } = openPage(render({ modal: 'true' }), { calendarModal: false });
    expect(() => (calendars[0].options.dateClick as (i: unknown) => void)({ dateStr: 'd' })).not.toThrow();
  });

  test('without modal, there is no dateClick', () => {
    const { options } = openPage(render({ modal: 'false' })).calendars[0];
    expect(options.dateClick).toBeUndefined();
    expect('dateClick' in options).toBe(false);
  });

  test('eventClick with modal opens the edit form and stops the default', () => {
    const { calendars, modal } = openPage(render({ modal: 'true' }));
    const info = { ...clickEvent(), event: { url: 'http://x/', id: 'e1' } };
    calendars[0].options.eventClick(info);
    expect(info.jsEvent.preventDefault).toHaveBeenCalled();
    expect(modal.openEdit).toHaveBeenCalledWith(info.event);
  });

  test('eventClick without modal follows the event url', () => {
    const { calendars, modal, navigations } = openPage(render());
    const info = { ...clickEvent(), event: { url: '/Main' } };
    calendars[0].options.eventClick(info);
    expect(info.jsEvent.preventDefault).toHaveBeenCalled();
    expect(modal.openEdit).not.toHaveBeenCalled();
    expect(navigations).toHaveLength(1);
  });

  test('eventClick without modal and without a url does nothing', () => {
    const { calendars, modal, navigations } = openPage(render());
    const info = { ...clickEvent(), event: {} };
    calendars[0].options.eventClick(info);
    expect(info.jsEvent.preventDefault).not.toHaveBeenCalled();
    expect(modal.openEdit).not.toHaveBeenCalled();
    expect(navigations).toHaveLength(0);
  });

  test('running the file twice binds each calendar once', () => {
    const { calendars } = openPage(`${render()}${render({ view: 'listWeek' })}`, { runs: 2 });
    expect(calendars).toHaveLength(2);
    expect(calendars.map(c => c.options.initialView)).toEqual(['dayGridMonth', 'listWeek']);
  });

  test('waits for DOMContentLoaded while the page loads', () => {
    const dom = new JSDOM(`<!doctype html><body>${render()}</body>`, { runScripts: 'outside-only' });
    const calendars: unknown[] = [];
    (dom.window as unknown as Record<string, unknown>).FullCalendar = {
      Calendar: class { constructor() { calendars.push(1); } render() { /* stub */ } }
    };
    Object.defineProperty(dom.window.document, 'readyState', { configurable: true, get: () => 'loading' });
    dom.window.eval(SCRIPT);
    expect(calendars).toHaveLength(0);
    dom.window.document.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
    expect(calendars).toHaveLength(1);
  });

  test('does nothing, and does not throw, when FullCalendar did not load', () => {
    const dom = new JSDOM(`<!doctype html><body>${render()}</body>`, { runScripts: 'outside-only' });
    expect(() => dom.window.eval(SCRIPT)).not.toThrow();
  });
});
