/**
 * #3035: POST /reviews/:id/decide needs AAL2. A password-only (AAL1) session, a
 * session from before sign-ins were recorded, and any credential with no
 * sign-in level are refused before RequestManager is asked; an AAL2 session decides.
 */
import WikiRoutes from '../WikiRoutes';

const ID = '0b6f5d3e-1c2a-4f6b-9a7e-2d4c8e1f0a9b';

function setup(viewer: Record<string, unknown>) {
  const decide = vi.fn(() => Promise.resolve({ id: ID, status: 'approved' }));
  const routes = new WikiRoutes({ getManager: (n: string) => (n === 'ReviewManager' ? { decide } : null) });
  vi.spyOn(routes as never, 'createWikiContext').mockReturnValue({ userContext: viewer, holdsPermission: () => Promise.resolve(true) });
  vi.spyOn(routes as never, 'permitted').mockResolvedValue(true);
  vi.spyOn(routes, 'getCommonTemplateData').mockResolvedValue({});
  const res = { redirect: vi.fn(), render: vi.fn(), set: vi.fn(), status: vi.fn(), send: vi.fn() };
  res.status.mockReturnValue(res);
  return { routes, res, decide };
}

const base = { username: 'dana', roles: ['executive', 'vault-owner'], isAuthenticated: true };

describe('#3035 deciding a request needs AAL2', () => {
  test('an AAL2 session decides', async () => {
    const { routes, res, decide } = setup({ ...base, signIn: { aal: 2 } });
    await routes.decideReview({ params: { id: ID }, body: { decision: 'approve' } }, res);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(res.redirect).toHaveBeenCalledWith('/reviews?done=approved&id=' + ID);
  });

  test('an AAL1 session (password only, an executive at required-aal 1) is refused and nothing is decided', async () => {
    const { routes, res, decide } = setup({ ...base, signIn: { aal: 1 } });
    await routes.decideReview({ params: { id: ID }, body: { decision: 'approve' } }, res);
    expect(decide).not.toHaveBeenCalled();
    expect(res.redirect).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('a session from before sign-ins were recorded counts as AAL1 and is refused', async () => {
    const { routes, res, decide } = setup({ ...base });
    await routes.decideReview({ params: { id: ID }, body: { decision: 'reject' } }, res);
    expect(decide).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('an Authentik bearer JWT (no sign-in level) is refused, even for an admin account', async () => {
    const { routes, res, decide } = setup({ username: 'gus', roles: ['admin'], isAuthenticated: true, bearerWithoutLevel: true });
    await routes.decideReview({ params: { id: ID }, body: { decision: 'approve' } }, res);
    expect(decide).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('an agent token is refused, whether it was made at AAL1 or at AAL2', async () => {
    const weak = setup({ username: 'gus', roles: ['admin'], isAuthenticated: true, viaToken: { id: 't1', name: 'a', scopes: ['profile-manage'], aal: 1 } });
    await weak.routes.decideReview({ params: { id: ID }, body: { decision: 'approve' } }, weak.res);
    expect(weak.decide).not.toHaveBeenCalled();
    const strong = setup({ username: 'gus', roles: ['admin'], isAuthenticated: true, viaToken: { id: 't2', name: 'b', scopes: ['profile-manage'], aal: 2 } });
    await strong.routes.decideReview({ params: { id: ID }, body: { decision: 'approve' } }, strong.res);
    expect(strong.decide).not.toHaveBeenCalled();
    expect(strong.res.status).toHaveBeenCalledWith(403);
  });
});
