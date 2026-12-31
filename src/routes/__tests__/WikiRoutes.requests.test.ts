/** #3450: the core request page shows, replies to and withdraws one request. */
import fs from 'node:fs';
import path from 'node:path';
import ejs from 'ejs';
import WikiRoutes from '../WikiRoutes';
import { ReviewInputError, ReviewRefusedError } from '../../managers/RequestManager';

const ID = '0b6f5d3e-1c2a-4f6b-9a7e-2d4c8e1f0a9b';

function makeView(over: Record<string, unknown> = {}) {
  return {
    request: {
      id: ID,
      kind: 'maintenance.repair',
      subject: '<script>x</script>',
      summary: 'Fix the tap',
      details: { Room: 'Kitchen' },
      status: 'new',
      priority: 'routine',
      escalated: false,
      filedAt: '2027-01-08T10:00:00.000Z',
      filedBy: 'pat',
      outcome: null,
      failure: null,
      routedTo: { kind: 'permission', target: 'maintenance-handle' },
      history: [{ actionType: 'CommentAction', sharedReply: true, fromStatus: 'new', toStatus: 'new', actor: 'pat', at: '2027-01-08T10:00:00.000Z', note: '<img src=x>' }]
    },
    dueAt: null,
    isRequester: true,
    isDecider: false,
    canReply: true,
    canWithdraw: true,
    canDecide: false,
    canRetry: false,
    ...over
  };
}

function setup(manager: Record<string, unknown> = {}, allowed = true) {
  const m = {
    getUnavailableReason: () => null,
    viewPersonal: vi.fn().mockResolvedValue(makeView()),
    reply: vi.fn().mockResolvedValue({}),
    withdrawPersonal: vi.fn().mockResolvedValue({}),
    ...manager
  };
  const routes = new WikiRoutes({ getManager: (n: string) => (n === 'RequestManager' || n === 'ReviewManager' ? m : null) });
  const viewer = { username: 'pat', roles: ['reader'], isAuthenticated: true, signIn: { aal: 2 } };
  vi.spyOn(routes as never, 'createWikiContext').mockReturnValue({ userContext: viewer, holdsPermission: () => Promise.resolve(false) });
  vi.spyOn(routes as never, 'permitted').mockResolvedValue(allowed);
  vi.spyOn(routes, 'getCommonTemplateData').mockResolvedValue({});
  const renderError = vi.spyOn(routes, 'renderError').mockResolvedValue(undefined);
  const res = { redirect: vi.fn(), render: vi.fn(), set: vi.fn() };
  return { routes, res, viewer, m, renderError };
}

const req = (body: Record<string, unknown> = {}, query: Record<string, unknown> = {}) => ({ params: { id: ID }, body, query, session: { csrfToken: 'csrf-value' } }) as never;

describe('core request routes (#3450)', () => {
  test('renders the request with escaped content and CSRF-protected forms', async () => {
    const s = setup();
    await s.routes.personalRequestPage(req(), s.res);
    expect(s.m.viewPersonal).toHaveBeenCalledWith(s.viewer, ID);
    expect(s.res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
    const [name, data] = s.res.render.mock.calls[0];
    expect(name).toBe('request-detail');
    const source = fs
      .readFileSync(path.join(process.cwd(), 'views', 'request-detail.ejs'), 'utf8')
      .replace("<%- include('header', { pageName: '' }) %>", '')
      .replace("<%- include('footer') %>", '');
    const html = ejs.render(source, data);
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x&gt;');
    expect(html).toContain('/requests/' + ID + '/reply');
    expect(html).toContain('/requests/' + ID + '/withdraw');
    expect(html).toContain('csrf-value');
    expect(html).not.toContain('/reviews/' + ID + '/decide');
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    const decider = ejs.render(source, { ...data, view: makeView({ isDecider: true, canDecide: true }) });
    expect(decider).toContain('/reviews/' + ID + '/decide');
  });

  test('replies and withdraws, redirecting with a code only', async () => {
    const s = setup();
    await s.routes.replyPersonalRequest(req({ note: 'Private reply' }), s.res);
    expect(s.m.reply).toHaveBeenCalledWith(s.viewer, ID, 'Private reply');
    expect(s.res.redirect).toHaveBeenLastCalledWith('/requests/' + ID + '?done=replied');
    await s.routes.withdrawPersonalRequest(req({ note: 'No longer needed' }), s.res);
    expect(s.m.withdrawPersonal).toHaveBeenCalledWith(s.viewer, ID, 'No longer needed');
    expect(s.res.redirect).toHaveBeenLastCalledWith('/requests/' + ID + '?done=withdrawn');

    s.m.reply.mockRejectedValueOnce(new ReviewInputError('empty'));
    await s.routes.replyPersonalRequest(req({ note: '' }), s.res);
    expect(s.res.redirect).toHaveBeenLastCalledWith('/requests/' + ID + '?done=invalid-reply');
  });

  test('a request the viewer may not read is not found and is not written', async () => {
    const refused = new ReviewRefusedError('maintenance-handle', { permit: false, applicable: true, reason: 'no_policy', policyIds: [] });
    const s = setup({ viewPersonal: vi.fn().mockRejectedValue(refused) });
    await s.routes.personalRequestPage(req(), s.res);
    expect(s.renderError.mock.calls[0][2]).toBe(404);
    await s.routes.replyPersonalRequest(req({ note: 'Hello' }), s.res);
    await s.routes.withdrawPersonalRequest(req(), s.res);
    expect(s.m.reply).not.toHaveBeenCalled();
    expect(s.m.withdrawPersonal).not.toHaveBeenCalled();

    const denied = setup({}, false);
    await denied.routes.personalRequestPage(req(), denied.res);
    expect(denied.m.viewPersonal).not.toHaveBeenCalled();
  });

  test('a decision made on the request page returns to it', async () => {
    const decide = vi.fn().mockResolvedValue({ status: 'closed' });
    const s = setup({ decide });
    await s.routes.decideReview(req({ decision: 'approve', return: 'request' }), s.res);
    expect(s.res.redirect).toHaveBeenCalledWith('/requests/' + ID + '?done=decided');
  });
});
