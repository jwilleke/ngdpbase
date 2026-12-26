/**
 * /my/notifications (#1557): a person sees their own open notices, newest
 * first, and dismisses them one at a time. Before this, nothing called
 * `getUserNotifications`, so a notice sent to a person reached nobody.
 *
 * What these hold: the list is asked for the requester's own context and no
 * name from the request; dismissing touches only a notice in that person's own
 * list; a signed-out visitor is sent to sign in and nothing is read; the count
 * the header shows is the same list, and 0 when the lookup fails.
 */

import fs from 'fs';
import path from 'path';
import ejs from 'ejs';
import { ANONYMOUS_SUBJECT } from '../../managers/UserManager';
import WikiRoutes from '../WikiRoutes';
import { TEST_PLUGIN_MANAGER } from '../../test-support/plugins';

const MOLLY = { username: 'molly', isAuthenticated: true, roles: ['reader'] };

const notice = (id: string, createdAt: string, over: Record<string, unknown> = {}) => ({
  id,
  type: 'system',
  title: `Title ${id}`,
  message: `Message ${id}`,
  level: 'info',
  targetUsers: [],
  createdAt: new Date(createdAt),
  expiresAt: null,
  dismissedBy: [],
  ...over
});

const OLD = notice('n-old', '2026-12-01T00:00:00.000Z');
const NEW = notice('n-new', '2026-12-20T00:00:00.000Z');

const createReq = (userContext: unknown, over: Record<string, unknown> = {}) => ({
  params: {},
  query: {},
  body: {},
  session: { csrfToken: 'tok' },
  path: '/my/notifications',
  originalUrl: '/my/notifications',
  protocol: 'http',
  get: vi.fn().mockReturnValue('localhost:3000'),
  userContext,
  ...over
});

const createRes = () => ({
  status: vi.fn().mockReturnThis(),
  json: vi.fn().mockReturnThis(),
  send: vi.fn().mockReturnThis(),
  redirect: vi.fn().mockReturnThis(),
  render: vi.fn().mockReturnThis(),
  setHeader: vi.fn().mockReturnThis()
});

function makeRoutes(opts: { open?: Array<Record<string, unknown>>; dismissed?: boolean; throws?: boolean; permits?: boolean } = {}) {
  const notificationManager = {
    getUserNotifications: vi.fn(async () => {
      if (opts.throws) throw new Error('boom');
      return opts.open ?? [];
    }),
    dismissNotification: vi.fn(async () => opts.dismissed ?? true),
    dismissNotifications: vi.fn(async (ids: string[]) => ids.length)
  };
  // #3059: the page renders the Notifications plugin, which has its own tests.
  const pluginManager = { ...TEST_PLUGIN_MANAGER, execute: vi.fn(async () => '<div data-notifications-stub></div>') };
  const engine = {
    getManager: vi.fn((name: string) => {
      if (name === 'PluginManager') return pluginManager;
      if (name === 'NotificationManager') return notificationManager;
      if (name === 'PolicyDecisionPoint') return { permits: vi.fn().mockResolvedValue(opts.permits ?? true) };
      return null;
    })
  };
  const routes = new WikiRoutes(engine);
  vi.spyOn(routes, 'getCommonTemplateData').mockResolvedValue({});
  return { routes, notificationManager, pluginManager };
}

describe('GET /my/notifications (#1557)', () => {
  test('a signed-out visitor is refused and nothing is read', async () => {
    const res = createRes();
    const { routes, notificationManager } = makeRoutes({ permits: false });
    await routes.myNotificationsPage(createReq(ANONYMOUS_SUBJECT), res);
    expect(notificationManager.getUserNotifications).not.toHaveBeenCalled();
    expect(res.render).not.toHaveBeenCalledWith('my-notifications', expect.anything());
  });

  test('renders the Notifications plugin for the requester\'s own list, with the CSRF token', async () => {
    const res = createRes();
    const { routes, pluginManager } = makeRoutes({ open: [OLD, NEW] });
    await routes.myNotificationsPage(createReq(MOLLY, { query: { user: 'someone-else', scope: 'all', status: 'all' } }), res);

    // The requester's own context, scope fixed to their own list; the query's name and scope are never the route's to widen.
    const [name, , params, ctx] = pluginManager.execute.mock.calls[0];
    expect(name).toBe('Notifications');
    expect(params).toMatchObject({ scope: 'mine', showStats: true });
    expect(params.showClearAll).toBeFalsy();
    expect(ctx).toMatchObject({ basePath: '/my/notifications', csrfToken: 'tok', query: { status: 'all' } });
    expect(ctx.userContext).toMatchObject({ username: 'molly' });
    expect(res.render.mock.calls[0][0]).toBe('my-notifications');
    const view = res.render.mock.calls[0][1] as { notificationsHtml: string; csrfToken: string };
    expect(view.notificationsHtml).toBe('<div data-notifications-stub></div>');
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
  });
});

describe('POST /my/notifications/:id/dismiss (#1557)', () => {
  test('a signed-out visitor dismisses nothing', async () => {
    const res = createRes();
    const { routes, notificationManager } = makeRoutes({ open: [NEW], permits: false });
    await routes.myNotificationDismiss(createReq(ANONYMOUS_SUBJECT, { params: { id: 'n-new' } }), res);
    expect(notificationManager.dismissNotification).not.toHaveBeenCalled();
    expect(res.redirect).not.toHaveBeenCalledWith('/my/notifications?notice=dismissed');
  });

  test('dismisses a notice in the requester\'s own list, for the requester', async () => {
    const res = createRes();
    const { routes, notificationManager } = makeRoutes({ open: [NEW] });
    await routes.myNotificationDismiss(createReq(MOLLY, { params: { id: 'n-new' } }), res);
    expect(notificationManager.dismissNotification).toHaveBeenCalledWith('n-new', expect.objectContaining({ username: 'molly' }));
    expect(res.redirect).toHaveBeenCalledWith('/my/notifications?notice=dismissed');
  });

  test('a notice that is not in the requester\'s list is not dismissed', async () => {
    const res = createRes();
    const { routes, notificationManager } = makeRoutes({ open: [NEW] });
    await routes.myNotificationDismiss(createReq(MOLLY, { params: { id: 'someone-elses' } }), res);
    expect(notificationManager.dismissNotification).not.toHaveBeenCalled();
    expect(res.redirect).toHaveBeenCalledWith('/my/notifications?notice=not-found');
  });
});

describe('#3059 dismissing returns to the page it came from', () => {
  test('one notice: a valid returnTo is kept and the notice flag added; an off-site one falls back to the list', async () => {
    const { routes } = makeRoutes({ open: [NEW] });
    const ok = createRes();
    await routes.myNotificationDismiss(createReq(MOLLY, { params: { id: 'n-new' }, body: { returnTo: '/my/notifications?status=all&page=2' } }), ok);
    const url = new URL(ok.redirect.mock.calls[0][0], 'http://x');
    expect([url.pathname, url.searchParams.get('status'), url.searchParams.get('page'), url.searchParams.get('notice')]).toEqual(['/my/notifications', 'all', '2', 'dismissed']);
    const off = createRes();
    await routes.myNotificationDismiss(createReq(MOLLY, { params: { id: 'n-new' }, body: { returnTo: 'https://evil.example/' } }), off);
    expect(off.redirect).toHaveBeenCalledWith('/my/notifications?notice=dismissed');
  });
});

describe('POST /my/notifications/dismiss-selected (#3059)', () => {
  const OTHER = notice('theirs', '2026-12-10T00:00:00.000Z', { targetUsers: ['someone-else'] });

  test('a signed-out visitor is refused and nothing is read', async () => {
    const res = createRes();
    const { routes, notificationManager } = makeRoutes({ open: [NEW], permits: false });
    await routes.myNotificationDismissSelected(createReq(ANONYMOUS_SUBJECT, { body: { ids: ['n-new'] } }), res);
    expect(notificationManager.getUserNotifications).not.toHaveBeenCalled();
    expect(notificationManager.dismissNotifications).not.toHaveBeenCalled();
  });

  test('dismisses only the ticked notices that are in the requester\'s own list', async () => {
    const res = createRes();
    const { routes, notificationManager } = makeRoutes({ open: [NEW, OLD] });
    await routes.myNotificationDismissSelected(createReq(MOLLY, { body: { ids: ['n-new', 'theirs'] } }), res);
    expect(notificationManager.dismissNotifications).toHaveBeenCalledWith(['n-new'], expect.objectContaining({ username: 'molly' }));
    expect(res.redirect).toHaveBeenCalledWith('/my/notifications?notice=dismissed');
  });

  test('one ticked box arrives as a string and is accepted', async () => {
    const res = createRes();
    const { routes, notificationManager } = makeRoutes({ open: [NEW] });
    await routes.myNotificationDismissSelected(createReq(MOLLY, { body: { ids: 'n-new' } }), res);
    expect(notificationManager.dismissNotifications).toHaveBeenCalledWith(['n-new'], expect.anything());
  });

  test('a notice outside the requester\'s list is left untouched and nothing is dismissed', async () => {
    const res = createRes();
    const { routes, notificationManager } = makeRoutes({ open: [NEW] });
    await routes.myNotificationDismissSelected(createReq(MOLLY, { body: { ids: ['theirs'] } }), res);
    expect(notificationManager.dismissNotifications).not.toHaveBeenCalled();
    expect(res.redirect).toHaveBeenCalledWith('/my/notifications?notice=not-found');
    void OTHER;
  });

  test('no box ticked dismisses nothing; more than a page of ids is refused whole', async () => {
    const { routes, notificationManager } = makeRoutes({ open: [NEW] });
    const none = createRes();
    await routes.myNotificationDismissSelected(createReq(MOLLY, { body: {} }), none);
    const many = createRes();
    await routes.myNotificationDismissSelected(createReq(MOLLY, { body: { ids: Array.from({ length: 101 }, (_v, i) => `n${i}`) } }), many);
    expect(notificationManager.dismissNotifications).not.toHaveBeenCalled();
    expect(none.redirect).toHaveBeenCalledWith('/my/notifications?notice=not-found');
    expect(many.redirect).toHaveBeenCalledWith('/my/notifications?notice=error');
  });

  test('returns to returnTo', async () => {
    const res = createRes();
    const { routes } = makeRoutes({ open: [NEW] });
    await routes.myNotificationDismissSelected(createReq(MOLLY, { body: { ids: ['n-new'], returnTo: '/my/notifications?status=all&page=3' } }), res);
    const url = new URL(res.redirect.mock.calls[0][0], 'http://x');
    expect([url.pathname, url.searchParams.get('page'), url.searchParams.get('notice')]).toEqual(['/my/notifications', '3', 'dismissed']);
  });
});

describe('the header count (#1557)', () => {
  test('is the length of the requester\'s open list', async () => {
    const { routes } = makeRoutes({ open: [OLD, NEW] });
    expect(await routes.openNotificationCount(createReq(MOLLY))).toBe(2);
  });

  test('is 0 with no one to count for, without reading the list', async () => {
    const { routes, notificationManager } = makeRoutes({ open: [OLD] });
    expect(await routes.openNotificationCount(createReq(null))).toBe(0);
    expect(notificationManager.getUserNotifications).not.toHaveBeenCalled();
  });

  test('is 0 when the lookup fails, so the page it decorates still renders', async () => {
    const { routes } = makeRoutes({ throws: true });
    expect(await routes.openNotificationCount(createReq(MOLLY))).toBe(0);
  });
});

describe('the views (#1557)', () => {
  const views = path.resolve(__dirname, '../../../views');
  const render = (file: string, data: Record<string, unknown>) =>
    ejs.renderFile(path.join(views, file), data, { views: [views] });

  test('my-notifications.ejs shows the plugin\'s list and the dismissed notice flag (#3059)', async () => {
    const html = await fs.promises.access(path.join(views, 'my-notifications.ejs')).then(
      () => render('my-notifications.ejs', {
        title: 'Notifications',
        notificationsHtml: '<div data-notifications-stub>Title n-new</div>',
        notice: '',
        csrfToken: 'tok',
        currentUser: MOLLY,
        notificationCount: 1,
        // The helpers the app registers on every render.
        jsonForScript: (v: unknown) => JSON.stringify(v),
        pageUrl: (n: string) => `/view/${n}`,
        cspNonce: 'n'
      }),
      () => ''
    );
    expect(html).toContain('Title n-new');
    const flagged = await render('my-notifications.ejs', {
      title: 'Notifications', notificationsHtml: '', notice: 'dismissed', csrfToken: 'tok', currentUser: MOLLY, notificationCount: 0,
      jsonForScript: (v: unknown) => JSON.stringify(v), pageUrl: (n: string) => `/view/${n}`, cspNonce: 'n'
    });
    expect(flagged).toContain('Dismissed.');
  });

  const headerOf = (data: Record<string, unknown>) => render('my-notifications.ejs', {
    title: 'Notifications',
    notificationsHtml: '',
    notice: '',
    csrfToken: 'tok',
    currentUser: MOLLY,
    jsonForScript: (v: unknown) => JSON.stringify(v),
    pageUrl: (n: string) => `/view/${n}`,
    cspNonce: 'n',
    ...data
  });

  test('the banner shows with the count on another page, and not on the list itself or at 0', async () => {
    const elsewhere = await headerOf({ notificationCount: 2, currentUrl: '/profile' });
    expect(elsewhere).toContain('You have 2 open notifications.');
    expect(await headerOf({ notificationCount: 1, currentUrl: '/profile' })).toContain('You have 1 open notification.');
    expect(await headerOf({ notificationCount: 2, currentUrl: '/my/notifications?notice=dismissed' })).not.toContain('data-notification-banner');
    // #3059: nor on the administrators' list of the same notices
    expect(await headerOf({ notificationCount: 2, currentUrl: '/admin/notifications?status=all&page=2' })).not.toContain('data-notification-banner');
    expect(await headerOf({ notificationCount: 2, currentUrl: '/admin' })).toContain('data-notification-banner');
    expect(await headerOf({ notificationCount: 0, currentUrl: '/profile' })).not.toContain('data-notification-banner');
  });

  test('header.ejs shows the count and a banner linking to the page while notices are open', () => {
    const src = fs.readFileSync(path.join(views, 'header.ejs'), 'utf8');
    expect(src).toContain('data-notification-count');
    expect(src).toContain('data-notification-banner');
    expect(src).toContain('/my/notifications');
  });
});

describe('POST /admin/notifications/dismiss-selected (#3103)', () => {
  const JIM_ADMIN = { username: 'jim', isAuthenticated: true, roles: ['admin'] };

  function adminRoutes(open: Array<Record<string, unknown>>) {
    const { routes, notificationManager } = makeRoutes({ open });
    vi.spyOn(routes, 'createWikiContext').mockReturnValue({ userContext: JIM_ADMIN, hasPermission: async () => true } as never);
    return { routes, notificationManager };
  }

  test('dismisses only the ticked notices that are in the caller\'s own open list', async () => {
    const res = createRes();
    const { routes, notificationManager } = adminRoutes([NEW, OLD]);
    await routes.adminDismissSelectedNotifications(createReq(JIM_ADMIN, { body: { ids: ['n-new', 'theirs'] } }), res);
    expect(notificationManager.getUserNotifications).toHaveBeenCalledWith(expect.objectContaining({ username: 'jim' }));
    expect(notificationManager.dismissNotifications).toHaveBeenCalledWith(['n-new'], expect.objectContaining({ username: 'jim' }));
  });

  test('ids that are all outside the caller\'s list dismiss nothing and say so', async () => {
    const res = createRes();
    const { routes, notificationManager } = adminRoutes([NEW]);
    await routes.adminDismissSelectedNotifications(createReq(JIM_ADMIN, { body: { ids: ['theirs'] } }), res);
    expect(notificationManager.dismissNotifications).not.toHaveBeenCalled();
    expect(res.redirect).toHaveBeenCalledTimes(1);
    expect(decodeURIComponent(res.redirect.mock.calls[0][0] as string)).toContain('error');
  });
});
