/**
 * #3059 — one Notifications plugin for /my/notifications and /admin/notifications:
 * coloured boxes are the filters, one paginated list, a checkbox per dismissable
 * notice, Clear All Active at the top and only under the Active filter.
 */
import { JSDOM } from 'jsdom';
import NotificationsPlugin from '../NotificationsPlugin';
import { formatters } from '../../managers/PluginManager';
import type { NotificationPage, NotificationRow } from '../../managers/NotificationManager';

const JIM = { username: 'jim', roles: ['admin'], isAuthenticated: true };

function row(id: string, over: Partial<NotificationRow> = {}): NotificationRow {
  return {
    id, type: 'system', title: `Title ${id}`, message: `Message ${id}`, level: 'warning', targetUsers: [],
    createdAt: new Date('2026-12-20T10:00:00Z'), expiresAt: null, dismissedBy: [], state: 'active', dismissable: true, ...over
  };
}

function pageOf(items: NotificationRow[], over: Partial<NotificationPage> = {}): NotificationPage {
  return {
    items, scope: 'all', status: 'active', page: 1, pageSize: 25, totalPages: 1, total: items.length,
    counts: { all: 601, active: items.length, expired: 571, resolved: 3 }, ...over
  };
}

function setup(page: NotificationPage, grants: string[] = ['admin-system', 'admin-read']) {
  const queryNotifications = vi.fn().mockResolvedValue(page);
  const engine = {
    getManager: (name: string) => name === 'NotificationManager'
      ? { queryNotifications }
      : name === 'PolicyDecisionPoint' ? { permits: async (_s: unknown, a: string) => grants.includes(a) } : undefined
  };
  const markVolatile = vi.fn();
  const context = (query: Record<string, string> = {}, extra: Record<string, unknown> = {}) => ({
    engine, pageName: 'Notifications', linkGraph: {}, formatters, query, userContext: JIM, markVolatile,
    basePath: '/admin/notifications', csrfToken: 'tok', ...extra
  });
  return { queryNotifications, markVolatile, context };
}

const render = async (html: string) => new JSDOM(html).window.document;
const run = (ctx: unknown, params: Record<string, string | number | boolean> = {}) =>
  NotificationsPlugin.execute!(ctx, { scope: 'all', showStats: true, showClearAll: true, ...params }) as Promise<string>;

describe('NotificationsPlugin (#3059)', () => {
  test('a signed-out viewer on a wiki page is shown no notices and the manager is never asked', async () => {
    const { context, queryNotifications } = setup(pageOf([row('a')]));
    const html = await run(context({}, { userContext: { username: 'anonymous', roles: ['anonymous'], isAuthenticated: false } }), { scope: 'mine' });
    expect(html).toContain('Sign in to see your notifications');
    expect(html).not.toContain('Title a');
    expect(queryNotifications).not.toHaveBeenCalled();
  });

  test('the coloured boxes are links to a server-side filter, one is marked active, and there is no Types box', async () => {
    const { context } = setup(pageOf([row('a')]));
    const doc = await render(await run(context({ status: 'expired' })));
    const boxes = [...doc.querySelectorAll('a.stat-filter')];
    expect(boxes.map((b) => b.querySelector('.card-title')?.textContent)).toEqual(['All', 'Active', 'Expired', 'Resolved']);
    expect(boxes.map((b) => b.querySelector('h3')?.textContent)).toEqual(['601', '1', '571', '3']);
    expect(boxes.map((b) => b.getAttribute('href'))).toEqual([
      '/admin/notifications?status=all&page=1', '/admin/notifications?status=active&page=1',
      '/admin/notifications?status=expired&page=1', '/admin/notifications?status=resolved&page=1'
    ]);
    expect(doc.querySelectorAll('[data-stat-active]')).toHaveLength(1);
    expect(doc.body.textContent).not.toContain('Types');
  });

  test('the status and page come from the query, and an unknown status falls back to active', async () => {
    const { context, queryNotifications } = setup(pageOf([row('a')]));
    await run(context({ status: 'resolved', page: '3' }));
    expect(queryNotifications).toHaveBeenLastCalledWith(JIM, expect.objectContaining({ scope: 'all', status: 'resolved', page: 3, pageSize: 25 }));
    await run(context({ status: 'nonsense' }));
    expect(queryNotifications).toHaveBeenLastCalledWith(JIM, expect.objectContaining({ status: 'active', page: 1 }));
  });

  test('the plugin hands the manager the viewer from the context and marks the page volatile', async () => {
    const { context, queryNotifications, markVolatile } = setup(pageOf([row('a')]));
    await run(context());
    expect(queryNotifications.mock.calls[0][0]).toBe(JIM);
    expect(markVolatile).toHaveBeenCalled();
  });

  test('an active notice the viewer may dismiss has a checkbox named ids; expired, resolved and others have none', async () => {
    const { context } = setup(pageOf([
      row('a'), row('old', { state: 'expired', dismissable: false }), row('fixed', { state: 'resolved', dismissable: false }),
      row('theirs', { dismissable: false })
    ], { status: 'all' }));
    const doc = await render(await run(context({ status: 'all' })));
    const boxes = [...doc.querySelectorAll<HTMLInputElement>('input[type="checkbox"][name="ids"]')];
    expect(boxes.map((b) => b.value)).toEqual(['a']);
    expect(doc.querySelector('input[name="_csrf"]')?.getAttribute('value')).toBe('tok');
    expect(doc.querySelector('form[data-notifications-bulk]')?.getAttribute('action')).toBe('/admin/notifications/dismiss-selected');
  });

  test('bulk Dismiss says it hides for the viewer, and is disabled for a read-only admin', async () => {
    const writer = setup(pageOf([row('a')]));
    const docW = await render(await run(writer.context()));
    const bulkW = docW.querySelector<HTMLButtonElement>('button[data-notifications-dismiss-selected]')!;
    expect(bulkW.disabled).toBe(false);
    expect(docW.body.textContent).toContain('hides for you');

    const reader = setup(pageOf([row('a')]), ['admin-read']);
    const docR = await render(await run(reader.context()));
    expect(docR.querySelector<HTMLButtonElement>('button[data-notifications-dismiss-selected]')!.disabled).toBe(true);
    expect(docR.querySelector<HTMLInputElement>('input[name="ids"]')!.disabled).toBe(true);
  });

  test('on the viewer\'s own page the bulk control is enabled with no admin grant', async () => {
    const { context } = setup(pageOf([row('a')], { scope: 'mine' }), []);
    const doc = await render(await run(context({}, { basePath: '/my/notifications' }), { scope: 'mine' }));
    expect(doc.querySelector<HTMLButtonElement>('button[data-notifications-dismiss-selected]')!.disabled).toBe(false);
    expect(doc.querySelector('form[data-notifications-bulk]')?.getAttribute('action')).toBe('/my/notifications/dismiss-selected');
  });

  test('Clear All Active shows only under the Active filter with something to clear, before the first notice', async () => {
    const { context } = setup(pageOf([row('a'), row('b'), row('c')]));
    const doc = await render(await run(context({ status: 'active' })));
    const clear = doc.querySelector<HTMLButtonElement>('button[data-notifications-clear-all]')!;
    expect(clear).not.toBeNull();
    expect(clear.disabled).toBe(false);
    expect(clear.closest('form')?.getAttribute('action')).toBe('/admin/notifications/clear-all');
    expect(clear.getAttribute('data-confirm')).toContain('3 active');
    expect(clear.getAttribute('data-confirm')).toContain('everyone');
    const first = doc.querySelector('[data-notification]')!;
    expect(clear.compareDocumentPosition(first) & 4).toBeTruthy();
    const stats = doc.querySelector('[data-stat-filters]')!;
    expect(stats.compareDocumentPosition(clear) & 4).toBeTruthy();
  });

  test.each(['all', 'expired', 'resolved'])('Clear All Active is absent under status=%s', async (status) => {
    const { context } = setup(pageOf([row('a')], { status: status as never }));
    const doc = await render(await run(context({ status })));
    expect(doc.querySelector('[data-notifications-clear-all]')).toBeNull();
  });

  test('Clear All Active is absent when nothing is active, when not asked for, and on the viewer\'s own list', async () => {
    const none = setup(pageOf([], { counts: { all: 5, active: 0, expired: 5, resolved: 0 } }));
    expect((await render(await run(none.context()))).querySelector('[data-notifications-clear-all]')).toBeNull();
    const off = setup(pageOf([row('a')]));
    expect((await render(await run(off.context(), { showClearAll: false }))).querySelector('[data-notifications-clear-all]')).toBeNull();
    const mine = setup(pageOf([row('a')], { scope: 'mine' }));
    expect((await render(await run(mine.context()))).querySelector('[data-notifications-clear-all]')).toBeNull();
  });

  test('Clear All Active is disabled for a read-only admin', async () => {
    const { context } = setup(pageOf([row('a')]), ['admin-read']);
    const doc = await render(await run(context()));
    expect(doc.querySelector<HTMLButtonElement>('button[data-notifications-clear-all]')!.disabled).toBe(true);
  });

  test('scope=all asked of the plugin but answered as mine renders the viewer\'s own list with no admin controls', async () => {
    const { context } = setup(pageOf([row('a')], { scope: 'mine' }), []);
    const doc = await render(await run(context()));
    expect(doc.querySelector('[data-notifications-clear-all]')).toBeNull();
    expect(doc.querySelector<HTMLButtonElement>('button[data-notifications-dismiss-selected]')!.disabled).toBe(false);
  });

  test('pagination links keep the filter and the scope the request carried', async () => {
    const { context } = setup(pageOf([row('a')], { status: 'expired', page: 2, totalPages: 23, total: 571 }));
    const doc = await render(await run(context({ status: 'expired', page: '2', scope: 'all' })));
    const nav = doc.querySelector('nav.wiki-pagination')!;
    expect(nav.getAttribute('data-next-url')).toBe('/admin/notifications?status=expired&scope=all&page=3');
    expect(nav.getAttribute('data-prev-url')).toBe('/admin/notifications?status=expired&scope=all&page=1');
  });

  test('the stat-filter links keep the scope the request carried, as the pagination links do', async () => {
    const { context } = setup(pageOf([row('a')]));
    const doc = await render(await run(context({ scope: 'all' })));
    expect([...doc.querySelectorAll('a.stat-filter')].map((b) => b.getAttribute('href'))).toEqual([
      '/admin/notifications?status=all&scope=all&page=1', '/admin/notifications?status=active&scope=all&page=1',
      '/admin/notifications?status=expired&scope=all&page=1', '/admin/notifications?status=resolved&scope=all&page=1'
    ]);
  });

  test('a single page renders no pagination nav', async () => {
    const { context } = setup(pageOf([row('a')]));
    expect((await render(await run(context()))).querySelector('nav.wiki-pagination')).toBeNull();
  });

  test('titles and messages are escaped, and a message keeps its line breaks', async () => {
    const evil = '<a href="https://evil.example/login">x</a>.jpg';
    const { context } = setup(pageOf([row('a', { title: '<img src=x onerror=alert(1)>', message: `3 files\n\n2019/a.jpg\n${evil}\nand 1 more` })]));
    const doc = await render(await run(context()));
    expect(doc.querySelector('[data-notification] img')).toBeNull();
    const p = doc.querySelector<HTMLElement>('[data-notification] p.mb-1')!;
    expect(p.style.whiteSpace).toBe('pre-line');
    expect(p.textContent).toContain('\n2019/a.jpg\n<a href=');
    expect(p.querySelector('a')).toBeNull();
  });

  test('a notice carries its level colour, type badge and, when expired or resolved, its state', async () => {
    const { context } = setup(pageOf([
      row('e', { level: 'error' }), row('x', { state: 'expired', dismissable: false, expiresAt: new Date('2026-12-21T00:00:00Z') }),
      row('r', { state: 'resolved', dismissable: false, resolvedAt: new Date('2026-12-22T00:00:00Z'), resolvedBy: 'the backup' })
    ], { status: 'all' }));
    const doc = await render(await run(context({ status: 'all' })));
    expect(doc.querySelector('[data-notification="e"]')?.className).toContain('alert-danger');
    expect(doc.querySelector('[data-notification="e"] .badge')?.textContent).toBe('system');
    expect(doc.querySelector('[data-notification="x"]')?.textContent).toContain('Expired');
    expect(doc.querySelector('[data-notification="r"]')?.textContent).toContain('Resolved');
  });

  test('without a csrf token it renders the list and no mutating forms', async () => {
    const { context } = setup(pageOf([row('a')]));
    const doc = await render(await run(context({}, { csrfToken: undefined })));
    expect(doc.querySelector('[data-notification="a"]')).not.toBeNull();
    expect(doc.querySelector('form')).toBeNull();
  });

  test('an empty list says so', async () => {
    const { context } = setup(pageOf([]));
    expect((await render(await run(context()))).body.textContent).toContain('No notifications');
  });

  test('showStats=false leaves out the boxes', async () => {
    const { context } = setup(pageOf([row('a')]));
    expect((await render(await run(context(), { showStats: false }))).querySelector('[data-stat-filters]')).toBeNull();
  });

  test('a notice with an unreadable date renders a dash and does not throw (#3103)', async () => {
    const bad = row('bad', { createdAt: new Date('not a date'), expiresAt: new Date('also not a date') });
    const { context } = setup(pageOf([bad, row('good')]));
    const doc = await render(await run(context()));
    expect(doc.querySelector('[data-notification="bad"]')?.textContent).toContain('Title bad');
    expect(doc.querySelector('[data-notification="bad"] small')?.textContent).toContain('—');
    expect(doc.querySelector('[data-notification="good"] small')?.textContent).toContain('2026-12-20 10:00 UTC');
  });
});
