/**
 * #3033: POST /reviews/:id/resend sends the notice again; the reviewer screen
 * shows the recorded email results and a Resend button.
 */
import path from 'node:path';
import ejs from 'ejs';
import WikiRoutes from '../WikiRoutes';
import { ReviewInputError, ReviewNotOpenError, ReviewRefusedError } from '../../managers/RequestManager';

const ID = '0b6f5d3e-1c2a-4f6b-9a7e-2d4c8e1f0a9b';
const failed = {
  id: 'h1', requestId: ID, actionType: 'SendAction', actionStatus: 'FailedActionStatus',
  fromStatus: 'new', toStatus: 'new', actor: 'dana', at: '2026-12-30T00:00:00.000Z',
  note: 'Email notice failed: the email could not be sent.', fromHandler: null, toHandler: null
};
const sent = { ...failed, id: 'h2', actionStatus: 'CompletedActionStatus', note: 'Email notice resent.' };
const request = (over: Record<string, unknown> = {}) => ({
  id: ID, kind: 'maintenance.board', subject: 'Unit 12B', summary: 'Fix the leaking tap', details: {},
  decidePermission: 'maintenance-handle', handlerId: 'maintenance.done', status: 'new', priority: 'routine', escalated: false,
  routedTo: { kind: 'email-group', target: 'board@example.test' }, filedAt: '2026-12-30T00:00:00.000Z', filedBy: 'anonymous',
  decidedAt: null, decidedBy: null, note: null, outcome: null, failedAt: null, failure: null, ...over
});

function setup(reviews: Record<string, unknown>, denyPermissions: string[] = []) {
  const routes = new WikiRoutes({ getManager: (n: string) => (n === 'ReviewManager' ? reviews : null) });
  const viewer = { username: 'dana', roles: ['reader'], isAuthenticated: true, signIn: { aal: 2 } };
  vi.spyOn(routes as never, 'createWikiContext').mockReturnValue({ userContext: viewer, holdsPermission: () => Promise.resolve(false) });
  vi.spyOn(routes as never, 'permitted').mockImplementation((async (...args: unknown[]) => !denyPermissions.includes(String(args[1]))));
  vi.spyOn(routes, 'getCommonTemplateData').mockResolvedValue({});
  const refusal = vi.spyOn(routes as never, 'refuse').mockResolvedValue(undefined);
  const res = { redirect: vi.fn(), render: vi.fn(), set: vi.fn() };
  return { routes, res, viewer, refusal };
}

describe('#3033 POST /reviews/:id/resend', () => {
  test('sends with the viewer context and redirects with a code only', async () => {
    const resendEmail = vi.fn(() => Promise.resolve(sent));
    const { routes, res, viewer } = setup({ resendEmail });
    await routes.resendReviewEmail({ params: { id: ID }, body: { to: 'attacker@example.test' } }, res);
    expect(resendEmail).toHaveBeenCalledWith(viewer, ID);
    expect(res.redirect).toHaveBeenCalledWith('/reviews?done=email-sent&id=' + ID);
  });

  test('a failed resend returns to the Executive Hub with the failure code', async () => {
    const { routes, res } = setup({ resendEmail: () => Promise.resolve(failed) });
    await routes.resendReviewEmail({ params: { id: ID }, body: { return: 'executive' } }, res);
    expect(res.redirect).toHaveBeenCalledWith('/executive?done=email-failed&id=' + ID);
  });

  test('the route gate stops a caller without profile-manage', async () => {
    const resendEmail = vi.fn();
    const { routes, res } = setup({ resendEmail }, ['profile-manage']);
    await routes.resendReviewEmail({ params: { id: ID }, body: {} }, res);
    expect(resendEmail).not.toHaveBeenCalled();
  });

  test('a refusal by RequestManager is answered as a refusal', async () => {
    const { routes, res, refusal } = setup({ resendEmail: () => { throw new ReviewRefusedError('maintenance-handle', { permit: false, applicable: true, reason: 'no_policy', policyIds: [] }); } });
    await routes.resendReviewEmail({ params: { id: ID }, body: {} }, res);
    expect(refusal).toHaveBeenCalled();
    expect(res.redirect).not.toHaveBeenCalled();
  });

  test('closed and non-email requests redirect with fixed codes', async () => {
    const closed = setup({ resendEmail: () => { throw new ReviewNotOpenError('closed'); } });
    await closed.routes.resendReviewEmail({ params: { id: ID }, body: {} }, closed.res);
    expect(closed.res.redirect).toHaveBeenCalledWith('/reviews?done=not-open&id=' + ID);
    const other = setup({ resendEmail: () => { throw new ReviewInputError('not email'); } });
    await other.routes.resendReviewEmail({ params: { id: ID }, body: { return: 'https://example.test' } }, other.res);
    expect(other.res.redirect).toHaveBeenCalledWith('/reviews?done=email-unavailable&id=' + ID);
  });
});

describe('#3033 reviewer screen shows email results', () => {
  test.each(['reviews', 'executive'])('%s loads the email history with the viewer context', async (page) => {
    const getHistory = vi.fn(() => Promise.resolve([{ ...failed, actionType: 'CreateAction' }, failed]));
    const { routes, res, viewer } = setup({
      getUnavailableReason: () => null,
      listOpen: () => Promise.resolve([request(), request({ id: 'plain', routedTo: { kind: 'permission', target: 'maintenance-handle' } })]),
      getHistory,
      get: () => Promise.resolve(request({ history: [failed] }))
    });
    const req = { query: { done: 'email-failed', id: ID }, session: {} };
    if (page === 'reviews') await routes.reviewsPage(req, res);
    else await routes.executivePage(req, res);
    const data = res.render.mock.calls[0][1];
    expect(getHistory).toHaveBeenCalledTimes(1);
    expect(getHistory).toHaveBeenCalledWith(viewer, ID);
    expect(data.requests[0].history).toEqual([failed]);
    expect(data.error).toContain('could not be sent');
  });

  test('the card shows the history and a CSRF-protected Resend form with no inline handler', async () => {
    const filename = path.join(process.cwd(), 'views', '_review-request.ejs');
    const html = await ejs.renderFile(filename, { r: request({ history: [failed] }), csrfToken: 'csrf-test', returnTo: 'executive' });
    expect(html).toContain('Email notice failed');
    expect(html).toContain('action="/reviews/' + ID + '/resend"');
    expect(html).toContain('<details');
    expect(html).toContain('name="_csrf" value="csrf-test"');
    expect(html).toMatch(/min-height: 44px[^>]*data-testid="review-resend"/);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);

    const plain = await ejs.renderFile(filename, {
      r: request({ routedTo: { kind: 'permission', target: 'maintenance-handle' } }), csrfToken: 'csrf-test', returnTo: ''
    });
    expect(plain).not.toContain('/resend');
  });
});
