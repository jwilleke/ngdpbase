/**
 * #1704 slice 3: the admin dashboard, audit log and required-pages screens run
 * their buttons through one delegated listener (public/js/admin-actions.js),
 * and ask before a form submits through `data-confirm` (confirm-submit.js),
 * not through inline `onclick=`, `onchange=` or `onsubmit=` handlers, which a
 * strict script-src blocks (#1489).
 *
 * Three groups: the listener on its own (a per-page action table, lazy
 * lookup, nothing runs for an unknown, undefined or other page's name), the
 * three real views rendered and every control clicked (the right function
 * runs with the right argument, the dashboard buttons still find their button
 * and show busy/disabled), and the confirm prompts on the dashboard,
 * including a button inserted after load.
 *
 * Sabotage, once each, then restored: the `<script src="/js/admin-actions.js">`
 * tag removed from admin-audit.ejs (the audit "works" tests went red);
 * `onclick=` put back on one migrated view (the ratchet in
 * viewsScriptNonce.test.ts went red).
 */
import ejs from 'ejs';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM, VirtualConsole } from 'jsdom';
import WikiRoutes from '../routes/WikiRoutes';
import { inlineHandlers } from './__fixtures__/viewCspContract';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '../..');
const VIEWS = path.join(ROOT, 'views');

const readPublic = (src: string): string => {
  const file = path.join(ROOT, 'public', src);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
};

interface W {
  document: Document;
  MouseEvent: typeof MouseEvent;
  Event: typeof Event;
  SubmitEvent: typeof SubmitEvent;
  eval(code: string): unknown;
  [name: string]: unknown;
}

type Calls = Array<[string, unknown[]]>;

/**
 * A page from html, with the same-origin scripts it asks for run as a browser
 * would run them (after the page's own scripts, as `defer` does), keeping the
 * attributes of their tag. `stubs` names the functions to replace with
 * recorders once the page has defined its own.
 */
function load(html: string, opts: { stubs?: string[]; answer?: boolean; files?: string[] } = {}) {
  const errors: unknown[] = [];
  const asked: string[] = [];
  const calls: Calls = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => errors.push(e));
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost/admin',
    virtualConsole: vc,
    beforeParse(win: unknown) {
      const w = win as W;
      w.confirm = (message?: string) => { asked.push(String(message)); return opts.answer ?? true; };
      w.alert = () => undefined;
      w.$ = () => ({ ready() { /* page start-up is not under test */ }, val: () => '', modal() { /* no dialog */ } });
    }
  });
  const w = dom.window as unknown as W;
  const wanted = opts.files ?? ['/js/admin-actions.js'];
  for (const src of wanted) {
    // A script the rendered page names runs with its tag's attributes. One the
    // page gets from the layout (header.ejs, stubbed here) is added bare.
    const named = w.document.querySelector(`script[src="${src}"]`);
    const el = w.document.createElement('script');
    if (named) for (const attr of Array.from(named.attributes)) if (attr.name !== 'src') el.setAttribute(attr.name, attr.value);
    el.textContent = readPublic(src);
    w.document.body.appendChild(el);
  }
  for (const name of opts.stubs ?? []) {
    w[name] = (...args: unknown[]) => { calls.push([name, args]); };
  }
  return { dom, w, calls, asked, errors };
}

function click(w: W, selector: string): MouseEvent {
  const el = w.document.querySelector(selector) as HTMLElement;
  const event = new w.MouseEvent('click', { bubbles: true, cancelable: true });
  el.dispatchEvent(event);
  return event;
}

/** Tick a checkbox as a person does: set it, then fire change on it. */
function tick(w: W, selector: string, checked: boolean) {
  const el = w.document.querySelector(selector) as HTMLInputElement;
  el.checked = checked;
  el.dispatchEvent(new w.Event('change', { bubbles: true }));
}

function submit(w: W, form: object, submitter?: object | null): boolean {
  const event = new w.SubmitEvent('submit', { bubbles: true, cancelable: true, submitter: submitter ?? null });
  form.dispatchEvent(event);
  return !event.defaultPrevented;
}

const tag = (page: string) => `<script src="/js/admin-actions.js" data-page="${page}" defer></script>`;

describe('admin-actions.js (#1704)', () => {
  test('a control runs the function of its data-action name, with no arguments, on its own page', () => {
    const { w, calls } = load(`<button id="b" data-action="clearCache">x</button>${tag('dashboard')}`, { stubs: ['clearCache'] });
    click(w, '#b');
    expect(calls).toEqual([['clearCache', []]]);
  });

  test('a click on an icon inside the control still runs it, and a control added after load works', () => {
    const { w, calls } = load(`<div id="host"></div>${tag('dashboard')}`, { stubs: ['reindexPages'] });
    (w.document.getElementById('host') as HTMLElement).innerHTML = '<button data-action="reindexPages"><i id="i"></i></button>';
    click(w, '#i');
    expect(calls).toEqual([['reindexPages', []]]);
  });

  test('a name that is not in the table does nothing, and does not throw', () => {
    const { w, calls, errors } = load(`<button id="a" data-action="evil">x</button><button id="b" data-action="constructor">x</button>
      <button id="c" data-action="__proto__">x</button><button id="d" data-action="toString">x</button>${tag('dashboard')}`, { stubs: ['evil', 'toString'] });
    for (const id of ['#a', '#b', '#c', '#d']) click(w, id);
    expect(calls).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('a name in the table that the page has not defined does nothing, and does not throw', () => {
    const { w, calls, errors } = load(`<button id="b" data-action="clearCache">x</button>${tag('dashboard')}`);
    click(w, '#b');
    expect(calls).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('the function is looked up when the click happens, not when the script loads', () => {
    const { w, calls } = load(`<button id="b" data-action="clearCache">x</button>${tag('dashboard')}`);
    w.clearCache = () => { calls.push(['clearCache', []]); };
    click(w, '#b');
    expect(calls).toEqual([['clearCache', []]]);
  });

  test('each page runs only its own names: a name another admin page owns is refused', () => {
    const body = (name: string) => `<button id="b" data-action="${name}">x</button>`;
    const cases: Array<[string, string]> = [
      ['audit', 'syncByStatus'], ['audit', 'clearCache'], ['audit', 'selectAll'],
      ['dashboard', 'applyFilters'], ['dashboard', 'viewLogDetails'], ['dashboard', 'syncSelected'],
      ['requiredPages', 'clearCache'], ['requiredPages', 'confirmRestart'], ['requiredPages', 'exportAuditLogs']
    ];
    for (const [page, name] of cases) {
      const { w, calls } = load(`${body(name)}${tag(page)}`, { stubs: [name] });
      click(w, '#b');
      expect(calls, `${page} must not run ${name}`).toEqual([]);
    }
  });

  test('a page the script does not know, or none, runs nothing', () => {
    for (const markup of [tag('unknown'), '<script src="/js/admin-actions.js" defer></script>']) {
      const { w, calls } = load(`<button id="b" data-action="clearCache">x</button>${markup}`, { stubs: ['clearCache'] });
      click(w, '#b');
      expect(calls).toEqual([]);
    }
  });

  test('a disabled control runs nothing', () => {
    const { w, calls } = load(`<button id="b" data-action="clearCache" disabled>x</button>${tag('dashboard')}`, { stubs: ['clearCache'] });
    click(w, '#b');
    expect(calls).toEqual([]);
  });

  test('preventDefault runs only where the control asks for it', () => {
    const { w } = load(`<a id="a" href="#x" data-action="clearCache" data-prevent-default>x</a><a id="b" href="#x" data-action="clearCache">x</a>${tag('dashboard')}`, { stubs: ['clearCache'] });
    expect(click(w, '#a').defaultPrevented).toBe(true);
    expect(click(w, '#b').defaultPrevented).toBe(false);
  });

  test('data-arg reaches the function as a string, and a boolean argument is true only for "true"', () => {
    const body = `<button id="a" data-action="syncByStatus" data-arg="new">x</button>
      <button id="b" data-action="selectAll" data-arg="true">x</button>
      <button id="c" data-action="selectAll" data-arg="false">x</button>
      <button id="d" data-action="renderModalDiff" data-arg="side-by-side">x</button>
      <button id="e" data-action="syncByStatus" data-arg="&quot;);alert(1);(&quot;">x</button>`;
    const { w, calls } = load(`${body}${tag('requiredPages')}`, { stubs: ['syncByStatus', 'selectAll', 'renderModalDiff'] });
    for (const id of ['#a', '#b', '#c', '#d', '#e']) click(w, id);
    expect(calls).toEqual([
      ['syncByStatus', ['new']], ['selectAll', [true]], ['selectAll', [false]],
      ['renderModalDiff', ['side-by-side']], ['syncByStatus', ['");alert(1);("']]
    ]);
  });

  test('viewLogDetails gets the control\'s data-log-id', () => {
    const { w, calls } = load(`<button id="b" data-action="viewLogDetails" data-log-id="a&quot;b'c">x</button>${tag('audit')}`, { stubs: ['viewLogDetails'] });
    click(w, '#b');
    expect(calls).toEqual([['viewLogDetails', ['a"b\'c']]]);
  });

  test('a change reads the state of the control that fired, so two select-all boxes do not cross', () => {
    const body = `<input type="checkbox" id="table" data-change-action="selectAll">
      <input type="checkbox" id="modal" data-change-action="selectAll">
      <input type="checkbox" id="addon" data-change-action="selectAllAddon">`;
    const { w, calls } = load(`${body}${tag('requiredPages')}`, { stubs: ['selectAll', 'selectAllAddon'] });
    tick(w, '#table', true);
    tick(w, '#modal', false);
    tick(w, '#addon', true);
    // A box ticked earlier stays ticked; the next one reports only its own state.
    tick(w, '#modal', true);
    tick(w, '#table', false);
    expect(calls).toEqual([
      ['selectAll', [true]], ['selectAll', [false]], ['selectAllAddon', [true]],
      ['selectAll', [true]], ['selectAll', [false]]
    ]);
  });

  test('a change on a select runs its action with no arguments, and a click does not run a change action', () => {
    const { w, calls } = load(`<select id="s" data-change-action="applyFilters"><option>1</option></select><button id="b" data-change-action="applyFilters">x</button>${tag('audit')}`, { stubs: ['applyFilters'] });
    (w.document.getElementById('s') as HTMLElement).dispatchEvent(new w.Event('change', { bubbles: true }));
    click(w, '#b');
    expect(calls).toEqual([['applyFilters', []]]);
  });

  test('an unknown or other-page change action does nothing', () => {
    const { w, calls } = load(`<input type="checkbox" id="a" data-change-action="evil"><input type="checkbox" id="b" data-change-action="selectAll">${tag('audit')}`, { stubs: ['evil', 'selectAll'] });
    tick(w, '#a', true);
    tick(w, '#b', true);
    expect(calls).toEqual([]);
  });
});

/* -------------------------------------------------------------------------
 * The real views
 * ---------------------------------------------------------------------- */

const includer = (original: string): { template: string } | undefined =>
  original === 'header' || original === 'footer' ? { template: '<!-- stub -->' } : undefined;

const admin = { username: 'admin', isAuthenticated: true, roles: ['admin'] };

async function dashboardLocals(): Promise<Record<string, unknown>> {
  const engine = {
    maintenance: { has: () => false, reasons: () => [] },
    getManager: vi.fn((name: string) => {
      if (name === 'UserManager') return { getUsers: async () => [], hasPermission: async () => true };
      if (name === 'ConfigurationManager') return { getProperty: vi.fn((_k: string, def: unknown) => def), getResolvedDataPath: vi.fn(() => os.tmpdir()) };
      if (name === 'PageManager') return { getAllPages: async () => [] };
      return null;
    })
  };
  const routes = new WikiRoutes(engine) as unknown as Record<string, unknown> & { adminDashboard(req: unknown, res: unknown): Promise<void> };
  routes.createWikiContext = () => ({ userContext: admin, hasPermission: async () => true });
  routes.hasAdminViewAccess = async () => true;
  routes.getCommonTemplateData = async () => ({});
  const res = {
    status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis(),
    render: vi.fn().mockReturnThis(), redirect: vi.fn().mockReturnThis(), setHeader: vi.fn().mockReturnThis()
  };
  await routes.adminDashboard({ session: { csrfToken: 't' }, userContext: admin, query: {}, path: '/admin', originalUrl: '/admin', get: () => 'localhost' }, res);
  return res.render.mock.calls[0][1] as Record<string, unknown>;
}

async function dashboardHtml(opts: { maintenanceMode?: boolean; locked?: string[] } = {}): Promise<string> {
  const data = await dashboardLocals();
  const locked = opts.locked ?? [];
  return ejs.renderFile(path.join(VIEWS, 'admin-dashboard.ejs'), {
    pageName: '', title: 'Admin', csrfToken: 't', currentUser: { displayName: 'Admin', username: 'admin' }, capabilities: { media: true }, cspNonce: 'n',
    jsonForScript: (v: unknown) => JSON.stringify(v), pageUrl: (n: string) => `/view/${n}`,
    ...data,
    maintenanceMode: opts.maintenanceMode ?? false,
    lockedUnless: (permission: string) => (locked.includes(permission) ? ' disabled aria-disabled="true"' : ''),
    can: () => true
  }, { includer });
}

/** A fetch the test settles by hand, so the in-flight state can be read. */
function pendingFetch() {
  const pending: Array<(value: unknown) => void> = [];
  const fn = vi.fn(() => new Promise((resolve) => { pending.push(resolve); }));
  return { fn, settle: (value: unknown) => pending.shift()?.(value) };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('admin-dashboard.ejs (#1704)', () => {
  test('has no inline handler, and loads admin-actions.js as a same-origin deferred src for its page', async () => {
    const html = await dashboardHtml();
    expect(inlineHandlers(html)).toEqual([]);
    const { w } = load(html, { files: [] });
    const tags = Array.from(w.document.querySelectorAll('script[src="/js/admin-actions.js"]'));
    expect(tags).toHaveLength(1);
    expect(tags[0].hasAttribute('defer')).toBe(true);
    expect(tags[0].getAttribute('data-page')).toBe('dashboard');
  });

  test.each([
    ['reindexPages'], ['rebuildPages'], ['dashboardMediaRescan'], ['dashboardMediaRebuild'], ['confirmRestart'], ['clearCache']
  ])('the %s button runs its page function', async (name) => {
    const { w, calls } = load(await dashboardHtml(), { stubs: [name] });
    click(w, `button[data-action="${name}"]`);
    expect(calls).toEqual([[name, []]]);
  });

  test('Clear Cache finds its button by the new selector and shows busy, then done', async () => {
    const { w, asked } = load(await dashboardHtml());
    const net = pendingFetch();
    w.csrfFetch = net.fn;
    const button = w.document.querySelector('button[data-action="clearCache"]') as HTMLButtonElement;
    click(w, 'button[data-action="clearCache"]');
    await flush();
    expect(asked).toEqual(['Are you sure you want to clear all cache data? This action cannot be undone.']);
    expect(net.fn).toHaveBeenCalledWith('/api/admin/cache/clear', expect.anything());
    expect(button.disabled).toBe(true);
    expect(button.textContent).toBe('Clearing...');
    net.settle({ ok: true, json: async () => ({ success: true }) });
    await flush();
    expect(button.textContent).toBe('✓ Cache Cleared');
    expect(button.classList.contains('btn-success')).toBe(true);
    expect(button.disabled).toBe(true);
  });

  test('Clear Cache re-enables its button when the request fails', async () => {
    const { w } = load(await dashboardHtml());
    const net = pendingFetch();
    w.csrfFetch = net.fn;
    const button = w.document.querySelector('button[data-action="clearCache"]') as HTMLButtonElement;
    const before = button.innerHTML;
    click(w, 'button[data-action="clearCache"]');
    await flush();
    net.settle({ ok: false, json: async () => ({ error: 'nope' }) });
    await flush();
    expect(button.disabled).toBe(false);
    expect(button.innerHTML).toBe(before);
  });

  test.each([
    ['reindexPages', '/api/admin/jobs/pages.reindex/enqueue'],
    ['rebuildPages', '/api/admin/jobs/pages.rebuild/enqueue']
  ])('%s finds its button by the new selector and shows it busy while the job starts', async (name, url) => {
    const { w } = load(await dashboardHtml());
    const net = pendingFetch();
    w.csrfFetch = net.fn;
    const button = w.document.querySelector(`button[data-action="${name}"]`) as HTMLButtonElement;
    click(w, `button[data-action="${name}"]`);
    await flush();
    expect(net.fn).toHaveBeenCalledWith(url, expect.anything());
    expect(button.disabled).toBe(true);
    expect(button.innerHTML).toContain('fa-spinner');
    net.settle({ ok: true, json: async () => ({ runId: 'r1' }) });
    await flush();
    expect(button.disabled).toBe(true);
    expect(button.textContent).toMatch(/Reindexing…|Rebuilding…/);
  });

  test('answering No to Clear Cache, Reindex or Rebuild asks first and sends nothing', async () => {
    const { w, asked } = load(await dashboardHtml(), { answer: false });
    const net = pendingFetch();
    w.csrfFetch = net.fn;
    for (const name of ['clearCache', 'reindexPages', 'rebuildPages']) click(w, `button[data-action="${name}"]`);
    await flush();
    expect(asked).toHaveLength(3);
    expect(net.fn).not.toHaveBeenCalled();
    expect((w.document.querySelector('button[data-action="clearCache"]') as HTMLButtonElement).disabled).toBe(false);
  });

  describe.each([
    [true, 'Disable maintenance mode? Users will be able to access the system again.'],
    [false, 'Enable maintenance mode? This will restrict access for regular users.']
  ])('the maintenance button, maintenance on = %s', (maintenanceMode, text) => {
    test('asks its text through data-confirm, and No leaves the form unsubmitted', async () => {
      const { w, asked } = load(await dashboardHtml({ maintenanceMode }), { files: ['/js/confirm-submit.js'], answer: false });
      const form = w.document.querySelector('form[action="/admin/maintenance/toggle"]') as HTMLFormElement;
      const button = form.querySelector('button[type="submit"]') as HTMLButtonElement;
      expect(button.getAttribute('data-confirm')).toBe(text);
      expect(submit(w, form, button)).toBe(false);
      expect(asked).toEqual([text]);
    });

    test('and Yes lets the form submit', async () => {
      const { w, asked } = load(await dashboardHtml({ maintenanceMode }), { files: ['/js/confirm-submit.js'], answer: true });
      const form = w.document.querySelector('form[action="/admin/maintenance/toggle"]') as HTMLFormElement;
      expect(submit(w, form, form.querySelector('button[type="submit"]'))).toBe(true);
      expect(asked).toEqual([text]);
    });
  });

  test('Clear All notifications asks, and No leaves the form unsubmitted', async () => {
    const { w, asked } = load(await dashboardHtml(), { files: ['/js/confirm-submit.js'], answer: false });
    const form = w.document.querySelector('form[action="/admin/notifications/clear-all"]') as HTMLFormElement;
    expect(submit(w, form, form.querySelector('button[type="submit"]'))).toBe(false);
    expect(asked).toEqual(['Clear all notifications? This action cannot be undone.']);
  });

  test('a confirm button inserted after the page loaded is asked about too', async () => {
    const { w, asked } = load(await dashboardHtml(), { files: ['/js/confirm-submit.js'], answer: false });
    const host = w.document.createElement('div');
    w.document.body.appendChild(host);
    host.innerHTML = '<form id="late" method="post" action="/admin/notifications/clear-all"><button id="lateBtn" type="submit" data-confirm="Clear all notifications? This action cannot be undone.">Clear All</button></form>';
    const form = w.document.getElementById('late') as HTMLFormElement;
    expect(submit(w, form, w.document.getElementById('lateBtn'))).toBe(false);
    expect(asked).toEqual(['Clear all notifications? This action cannot be undone.']);
  });

  test('a button the account may not use is disabled and asks nothing', async () => {
    const { w, asked } = load(await dashboardHtml({ locked: ['config-manage', 'admin-system'] }), { files: ['/js/confirm-submit.js'] });
    for (const action of ['/admin/maintenance/toggle', '/admin/notifications/clear-all']) {
      const button = w.document.querySelector(`form[action="${action}"] button[type="submit"]`) as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      button.click();
    }
    expect(asked).toEqual([]);
  });
});

function auditHtml(logs: Array<Record<string, unknown>> = [{ id: 'log-1', timestamp: '2026-11-10T08:00:00.000Z', user: 'u', eventType: 'x', severity: 'low', resource: 'r', action: 'a', result: 'allow' }]): string {
  const template = fs.readFileSync(path.join(VIEWS, 'admin-audit.ejs'), 'utf8').replace(/<%- include\('header'[^%]*%>/g, '');
  return ejs.render(template, {
    cspNonce: 'n', statFiltersHtml: '', paginationHtml: '', auditAvailable: true,
    auditLogs: { results: logs, offset: 0, total: logs.length }, filters: {}, limit: 50,
    eventTypeOptions: [], resultOptions: []
  }, { filename: path.join(VIEWS, 'admin-audit.ejs') });
}

describe('admin-audit.ejs (#1704)', () => {
  test('has no inline handler, and loads admin-actions.js as a same-origin deferred src for its page', () => {
    const html = auditHtml();
    expect(inlineHandlers(html)).toEqual([]);
    const { w } = load(html, { files: [] });
    const tags = Array.from(w.document.querySelectorAll('script[src="/js/admin-actions.js"]'));
    expect(tags).toHaveLength(1);
    expect(tags[0].hasAttribute('defer')).toBe(true);
    expect(tags[0].getAttribute('data-page')).toBe('audit');
  });

  test.each([
    ['refreshAuditLogs', '[data-action="refreshAuditLogs"]'],
    ['exportAuditLogs', '[data-action="exportAuditLogs"]'],
    ['applyFilters', 'button[data-action="applyFilters"]'],
    ['clearFilters', '[data-action="clearFilters"]']
  ])('%s runs from its button', (name, selector) => {
    const { w, calls } = load(auditHtml(), { stubs: [name] });
    click(w, selector);
    expect(calls).toEqual([[name, []]]);
  });

  test('both Export buttons run exportAuditLogs', () => {
    const { w, calls } = load(auditHtml(), { stubs: ['exportAuditLogs'] });
    const buttons = Array.from(w.document.querySelectorAll('[data-action="exportAuditLogs"]'));
    expect(buttons).toHaveLength(2);
    for (const b of buttons) (b as HTMLElement).click();
    expect(calls).toHaveLength(2);
  });

  test('changing the page size applies the filters', () => {
    const { w, calls } = load(auditHtml(), { stubs: ['applyFilters'] });
    (w.document.getElementById('filterLimit') as HTMLElement).dispatchEvent(new w.Event('change', { bubbles: true }));
    expect(calls).toEqual([['applyFilters', []]]);
  });

  test('a row\'s Details button passes the log id from its data-log-id', () => {
    const { w, calls } = load(auditHtml([
      { id: 'a"b', eventType: 'x', severity: 'low', result: 'allow' },
      { id: 'log-2', eventType: 'x', severity: 'low', result: 'deny' }
    ]), { stubs: ['viewLogDetails'] });
    const rows = Array.from(w.document.querySelectorAll<HTMLElement>('button[data-log-id]'));
    expect(rows).toHaveLength(2);
    rows[0].click();
    rows[1].click();
    expect(calls).toEqual([['viewLogDetails', ['a"b']], ['viewLogDetails', ['log-2']]]);
  });
});

const REQUIRED = {
  comparison: [
    { source: 'required-pages', uuid: 'u-new', title: 'New page', slug: 'new-page', lastModified: '2026-12-01', status: 'new', userModified: false },
    { source: 'required-pages', uuid: 'u-old', title: 'Old page', slug: 'old-page', lastModified: '2026-12-01', status: 'modified', userModified: false, syncState: 'update-ready', bulkOutdated: true },
    { source: 'required-pages', uuid: 'u-mm', title: 'Clash', slug: 'clash', lastModified: '2026-12-01', status: 'uuid-mismatch', userModified: false, liveUuid: 'live-1' }
  ],
  counts: { uuidMismatch: 1, new: 1, modified: 1, current: 0, titleDrift: 0, kept: 0, outdatedSyncable: 1, outdatedUserEdited: 0 },
  addonComparison: [
    { source: 'addon', addonName: 'demo', uuid: 'a-old', title: 'Addon page', slug: 'addon-page', lastModified: '2026-12-01', status: 'modified', userModified: false, syncState: 'update-ready', bulkOutdated: true }
  ],
  addonCounts: { uuidMismatch: 0, new: 0, modified: 1, current: 0, titleDrift: 0, kept: 0, outdatedSyncable: 1, outdatedUserEdited: 0 },
  thisRelease: '5.68.0', addonReleases: [], orphanedAddonPages: [], declined: [], notInSource: [], canPushToSource: false,
  csrfToken: 't', successMessage: null, errorMessage: null, cspNonce: 'n', pageName: '', title: 'Required Pages Sync'
};

async function requiredHtml(): Promise<string> {
  return ejs.renderFile(path.join(VIEWS, 'admin-required-pages.ejs'), { ...REQUIRED }, { includer });
}

describe('admin-required-pages.ejs (#1704)', () => {
  test('has no inline handler, and loads admin-actions.js as a same-origin deferred src for its page', async () => {
    const html = await requiredHtml();
    expect(inlineHandlers(html)).toEqual([]);
    const { w } = load(html, { files: [] });
    const tags = Array.from(w.document.querySelectorAll('script[src="/js/admin-actions.js"]'));
    expect(tags).toHaveLength(1);
    expect(tags[0].hasAttribute('defer')).toBe(true);
    expect(tags[0].getAttribute('data-page')).toBe('requiredPages');
  });

  test('every bulk button runs its function with its argument', async () => {
    const { w, calls } = load(await requiredHtml(), {
      stubs: ['adoptUuidAll', 'reconcileAllMismatches', 'syncByStatus', 'syncSelected', 'selectAll', 'syncAddonOutdated']
    });
    click(w, '[data-action="adoptUuidAll"]');
    click(w, '[data-action="reconcileAllMismatches"]');
    click(w, '[data-testid="sync-all-new"]');
    click(w, '[data-action="syncSelected"]');
    click(w, '[data-testid="sync-all-outdated"]');
    click(w, '[data-testid="sync-addon-outdated"]');
    const selectButtons = Array.from(w.document.querySelectorAll<HTMLElement>('button[data-action="selectAll"]'));
    expect(selectButtons.map((b) => b.textContent?.trim())).toEqual(['Select All', 'Deselect All']);
    for (const b of selectButtons) b.click();
    expect(calls).toEqual([
      ['adoptUuidAll', []], ['reconcileAllMismatches', []], ['syncByStatus', ['new']], ['syncSelected', []],
      ['syncByStatus', ['outdated']], ['syncAddonOutdated', []], ['selectAll', [true]], ['selectAll', [false]]
    ]);
  });

  test('the two diff-format buttons pass their format', async () => {
    const { w, calls } = load(await requiredHtml(), { stubs: ['renderModalDiff'] });
    click(w, '#modalBtnUnified');
    click(w, '#modalBtnSideBySide');
    expect(calls).toEqual([['renderModalDiff', ['line-by-line']], ['renderModalDiff', ['side-by-side']]]);
  });

  test('the two select-all boxes each pass their own state to their own function', async () => {
    const { w, calls } = load(await requiredHtml(), { stubs: ['selectAll', 'selectAllAddon'] });
    tick(w, '#selectAllCheck', true);
    tick(w, '#selectAllAddonCheck', true);
    tick(w, '#selectAllCheck', false);
    expect(calls).toEqual([['selectAll', [true]], ['selectAllAddon', [true]], ['selectAll', [false]]]);
  });

  test('with the page\'s own functions, the table box and the Select All button tick the row boxes', async () => {
    const { w } = load(await requiredHtml());
    const rows = () => Array.from(w.document.querySelectorAll<HTMLInputElement>('.page-checkbox'));
    const addonRows = () => Array.from(w.document.querySelectorAll<HTMLInputElement>('.addon-checkbox'));
    tick(w, '#selectAllCheck', true);
    expect(rows().length).toBeGreaterThan(0);
    expect(rows().every((cb) => cb.checked)).toBe(true);
    expect(addonRows().some((cb) => cb.checked)).toBe(false);
    tick(w, '#selectAllAddonCheck', true);
    expect(addonRows().every((cb) => cb.checked)).toBe(true);
    click(w, 'button[data-action="selectAll"][data-arg="false"]');
    expect(rows().some((cb) => cb.checked)).toBe(false);
    expect(addonRows().every((cb) => cb.checked)).toBe(true);
  });
});
