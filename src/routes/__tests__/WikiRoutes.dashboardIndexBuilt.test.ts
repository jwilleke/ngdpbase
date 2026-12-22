/**
 * @jest-environment node
 *
 * The admin dashboard carries when the search index was last built (#2955).
 */
import { describe, test, expect, vi } from 'vitest';
import WikiRoutes from '../WikiRoutes';

const admin = { username: 'admin', isAuthenticated: true, roles: ['admin'] };
const built = { at: '2026-12-22T10:00:00.000Z', trigger: 'startup', documents: 7, path: 'saved copy' };

describe('admin dashboard: search index built (#2955)', () => {
  async function model(search: unknown): Promise<{ searchIndexBuild?: unknown }> {
    const engine = {
      maintenance: { has: () => false, reasons: () => [] },
      getManager: vi.fn((name: string) => {
        if (name === 'UserManager') return { getUsers: async () => [], hasPermission: async () => true };
        if (name === 'ConfigurationManager') return { getProperty: (_k: string, d: unknown) => d, getResolvedDataPath: () => '/nonexistent' };
        if (name === 'PageManager') return { getAllPages: async () => [] };
        if (name === 'SearchManager') return search;
        return null;
      })
    };
    const routes = new WikiRoutes(engine) as unknown as {
      adminDashboard(req: unknown, res: unknown): Promise<void>;
      createWikiContext: unknown; hasAdminViewAccess: unknown; getCommonTemplateData: unknown;
    };
    routes.createWikiContext = () => ({ userContext: admin, hasPermission: async () => true });
    routes.hasAdminViewAccess = async () => true;
    routes.getCommonTemplateData = async () => ({});
    const res = {
      status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis(),
      render: vi.fn().mockReturnThis(), redirect: vi.fn().mockReturnThis(), setHeader: vi.fn().mockReturnThis()
    };
    await routes.adminDashboard({ session: { csrfToken: 't' }, userContext: admin, query: {}, path: '/admin', originalUrl: '/admin', get: () => 'localhost' }, res);
    expect(res.render).toHaveBeenCalledWith('admin-dashboard', expect.anything());
    return res.render.mock.calls[0][1] as { searchIndexBuild?: unknown };
  }

  test('the model carries the last build', async () => {
    expect((await model({ getLastIndexBuild: () => built })).searchIndexBuild).toEqual(built);
  });

  test('the model carries null when none is recorded', async () => {
    expect((await model({ getLastIndexBuild: () => null })).searchIndexBuild).toBeNull();
  });
});
