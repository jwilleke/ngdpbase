/**
 * PUT /api/user/search-density (#2302): the search bar's density, kept per
 * person under one preference key, `display.searchDensity`.
 *
 * It merges that one key into the account as it is now (the function form of
 * updateUser, as the theme toggle and pinned pages do), so no other
 * preference is lost. A visitor's choice stays in their browser.
 */
import WikiRoutes from '../WikiRoutes';
import logger from '../../utils/logger';
import { createMockWikiContext } from './__fixtures__/createMockWikiContext';
import type { Request } from 'express';

const MOLLY = { username: 'molly', authenticated: true, isAuthenticated: true, roles: ['reader'] };
const VISITOR = { username: 'Anonymous', authenticated: false, isAuthenticated: false, roles: ['anonymous'] };

function setup(updateUser = vi.fn(async (_u: string, _fn: unknown, _ctx: unknown) => ({}))) {
  const engine = { getManager: vi.fn((name: string) => (name === 'UserManager' ? { updateUser } : null)) };
  const routes = new WikiRoutes(engine);
  routes.createWikiContext = vi.fn((req: Request) => createMockWikiContext(
    { userContext: (req as { userContext?: unknown }).userContext as never },
    { engine, mockPolicyDecisionPoint: { permits: () => true } }
  ));
  return { routes, updateUser };
}

async function put(routes: WikiRoutes, userContext: unknown, body: unknown) {
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
  await routes.updateSearchDensity({ userContext, body, headers: {}, query: {} } as unknown as Request, res as never);
  return res;
}

describe('PUT /api/user/search-density (#2302)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('refuses a signed-out caller, stores nothing, and logs signed_out', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const { routes, updateUser } = setup();
    const res = await put(routes, VISITOR, { density: 'compact' });
    expect(res.status).toHaveBeenCalledWith(401);
    expect(updateUser).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('search.density.save_failed', { reason: 'signed_out' });
  });

  it.each([['wide'], [''], [undefined], [42]])('answers 400 to a density of %s and logs bad_value', async (density) => {
    const warn = vi.spyOn(logger, 'warn');
    const { routes, updateUser } = setup();
    const res = await put(routes, MOLLY, { density });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(updateUser).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('search.density.save_failed', { reason: 'bad_value' });
  });

  it.each([['comfortable'], ['compact']])('merges %s into the preferences without dropping any other key, and logs search.density.saved', async (density) => {
    const info = vi.spyOn(logger, 'info');
    const { routes, updateUser } = setup();
    const res = await put(routes, MOLLY, { density });
    expect(res.json).toHaveBeenCalledWith({ ok: true, density });
    expect(updateUser).toHaveBeenCalledWith('molly', expect.any(Function), expect.objectContaining({ username: 'molly' }));
    const merge = updateUser.mock.calls[0][1] as (current: { preferences?: Record<string, unknown> }) => { preferences: Record<string, unknown> };
    const pinned = [{ url: '/view/Home', title: 'Home' }];
    expect(merge({ preferences: { 'display.theme': 'dark', 'nav.pinnedPages': pinned, 'display.searchDensity': 'other' } }).preferences)
      .toEqual({ 'display.theme': 'dark', 'nav.pinnedPages': pinned, 'display.searchDensity': density });
    expect(merge({}).preferences).toEqual({ 'display.searchDensity': density });
    expect(info).toHaveBeenCalledWith('search.density.saved', { density });
  });

  it('answers 500 when the store refuses the write, and logs store_error', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const { routes } = setup(vi.fn(async () => { throw new Error('disk full'); }));
    const res = await put(routes, MOLLY, { density: 'compact' });
    expect(res.status).toHaveBeenCalledWith(500);
    expect(warn).toHaveBeenCalledWith('search.density.save_failed', { reason: 'store_error' });
  });
});
