/**
 * GET /api/admin/channels/signin-link-gap (#2723): the admin-only count that
 * checks #2720 without reading the 0700 channels and consent folders. A
 * person without admin read gets 403 and the manager is never asked.
 */
import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';
import WikiRoutes from '../WikiRoutes';

describe('GET /api/admin/channels/signin-link-gap (#2723)', () => {
  let may: Set<string>;
  let gap: ReturnType<typeof vi.fn>;
  let app: express.Application;

  beforeEach(() => {
    may = new Set(['admin-read']);
    gap = vi.fn().mockResolvedValue({ cutover: '2026-12-01T00:00:00.000Z', emailRows: 4, afterCutover: 3, afterCutoverNoRecord: 2 });
    const managers: Record<string, unknown> = { ChannelManager: { signInLinkGap: gap }, ConfigurationManager: { getProperty: (_k: string, d: unknown) => d } };
    const routes = new WikiRoutes({ getManager: (n: string) => managers[n] ?? null });
    vi.spyOn(routes, 'createWikiContext').mockImplementation(() => ({
      userContext: { username: 'adm', isAuthenticated: true },
      hasPermission: (p: string) => Promise.resolve(may.has(p))
    }) as never);
    app = express();
    app.use((req: Request, _res: Response, next: NextFunction) => { req.userContext = { username: 'adm', isAuthenticated: true } as never; next(); });
    app.get('/api/admin/channels/signin-link-gap', (req, res) => { void routes.adminChannelSignInLinkGap(req, res); });
  });

  test('an admin gets the counts', async () => {
    const res = await request(app).get('/api/admin/channels/signin-link-gap');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ cutover: '2026-12-01T00:00:00.000Z', emailRows: 4, afterCutover: 3, afterCutoverNoRecord: 2 });
  });

  test('a person without admin read gets 403 and the manager is not asked', async () => {
    may.clear();
    const res = await request(app).get('/api/admin/channels/signin-link-gap');
    expect(res.status).toBe(403);
    expect(gap).not.toHaveBeenCalled();
  });

  test('503 when the records cannot be read, never a zero', async () => {
    gap.mockResolvedValue(null);
    const res = await request(app).get('/api/admin/channels/signin-link-gap');
    expect(res.status).toBe(503);
  });
});
