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
    dismissNotification: vi.fn(async () => opts.dismissed ?? true)
  };
  const engine = {
    getManager: vi.fn((name: string) => {
      if (name === 'PluginManager') return TEST_PLUGIN_MANAGER;
      if (name === 'NotificationManager') return notificationManager;
      if (name === 'PolicyDecisionPoint') return { permits: vi.fn().mockResolvedValue(opts.permits ?? true) };
      return null;
    })
  };
  const routes = new WikiRoutes(engine);
  vi.spyOn(routes, 'getCommonTemplateData').mockResolvedValue({});
  return { routes, notificationManager };
}

describe('GET /my/notifications (#1557)', () => {
  test('a signed-out visitor is refused and nothing is read', async () => {
    const res = createRes();
    const { routes, notificationManager } = makeRoutes({ permits: false });
    await routes.myNotificationsPage(createReq(ANONYMOUS_SUBJECT), res);
    expect(notificationManager.getUserNotifications).not.toHaveBeenCalled();
    expect(res.render).not.toHaveBeenCalledWith('my-notifications', expect.anything());
  });

  test('lists the requester\'s own open notices, newest first, with the CSRF token', async () => {
    const res = createRes();
    const { routes, notificationManager } = makeRoutes({ open: [OLD, NEW] });
    await routes.myNotificationsPage(createReq(MOLLY, { query: { user: 'someone-else' } }), res);

    // The requester's own context; the query's name is never read.
    expect(notificationManager.getUserNotifications).toHaveBeenCalledWith(expect.objectContaining({ username: 'molly' }));
    expect(res.render.mock.calls[0][0]).toBe('my-notifications');
    const view = res.render.mock.calls[0][1] as { items: Array<{ id: string }>; csrfToken: string };
    expect(view.items.map((n) => n.id)).toEqual(['n-new', 'n-old']);
    expect(view.csrfToken).toBe('tok');
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
  });

  test('a person with no open notices gets an empty list, not an error', async () => {
    const res = createRes();
    const { routes } = makeRoutes({ open: [] });
    await routes.myNotificationsPage(createReq(MOLLY), res);
    expect((res.render.mock.calls[0][1] as { items: unknown[] }).items).toEqual([]);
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

  test('my-notifications.ejs lists each notice with a dismiss form that carries the CSRF token', async () => {
    const html = await fs.promises.access(path.join(views, 'my-notifications.ejs')).then(
      () => render('my-notifications.ejs', {
        title: 'Notifications',
        items: [NEW],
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
    expect(html).toContain('action="/my/notifications/n-new/dismiss"');
    expect(html).toContain('name="_csrf" value="tok"');
  });

  const headerOf = (data: Record<string, unknown>) => render('my-notifications.ejs', {
    title: 'Notifications',
    items: [],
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
    expect(await headerOf({ notificationCount: 0, currentUrl: '/profile' })).not.toContain('data-notification-banner');
  });

  test('header.ejs shows the count and a banner linking to the page while notices are open', () => {
    const src = fs.readFileSync(path.join(views, 'header.ejs'), 'utf8');
    expect(src).toContain('data-notification-count');
    expect(src).toContain('data-notification-banner');
    expect(src).toContain('/my/notifications');
  });
});
