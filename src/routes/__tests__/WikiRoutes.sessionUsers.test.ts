/**
 * GET /api/session-users through the registered routes (#3333): only callers
 * with user-read see who is signed in, before and after the list is cached.
 */
import request from 'supertest';
import type { Express } from 'express';
import WikiRoutes from '../WikiRoutes';
import { buildTestApp } from './__fixtures__/buildTestApp';

describe('GET /api/session-users (#3333)', () => {
  type Caller = { username: string; isAuthenticated: boolean };
  let caller: Caller | null;
  let allowed: boolean;
  let app: Express;
  let hasPermission: ReturnType<typeof vi.fn>;
  let all: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    caller = null;
    allowed = false;
    hasPermission = vi.fn(async (permission: string) => allowed && permission === 'user-read');
    all = vi.fn((cb: (err: unknown, sessions?: unknown) => void) => cb(null, [{ username: 'bob' }, { username: 'alice' }, {}]));
    app = buildTestApp({ userContext: () => caller });
    const sessionStore = { all };
    app.use((req, _res, next) => {
      Object.assign(req, { sessionStore });
      next();
    });
    const engine = {
      getManager: (name: string) => (name === 'ConfigurationManager' ? { getProperty: (_key: string, def: unknown) => def } : null)
    };
    const routes = new WikiRoutes(engine);
    vi.spyOn(routes, 'createWikiContext').mockImplementation(
      () =>
        ({
          userContext: caller,
          hasPermission,
          holdsPermission: hasPermission
        }) as never
    );
    routes.registerRoutes(app);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('refuses a signed-out caller without reading the session store', async () => {
    const res = await request(app).get('/api/session-users');
    expect(res.status).toBe(403);
    expect(res.text).not.toContain('alice');
    expect(res.body).not.toHaveProperty('users');
    expect(all).not.toHaveBeenCalled();
  });

  test('refuses a signed-in caller without user-read', async () => {
    caller = { username: 'carol', isAuthenticated: true };
    const res = await request(app).get('/api/session-users');
    expect(res.status).toBe(403);
    expect(hasPermission).toHaveBeenCalledWith('user-read');
    expect(res.body).not.toHaveProperty('users');
    expect(all).not.toHaveBeenCalled();
  });

  test('returns the session users to a caller with user-read', async () => {
    caller = { username: 'carol', isAuthenticated: true };
    allowed = true;
    const res = await request(app).get('/api/session-users');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ users: ['alice', 'bob'], anonymous: 1, total: 3 });
    expect(hasPermission).toHaveBeenCalledWith('user-read');
  });

  test('still refuses a caller whose permission was removed after the list was cached', async () => {
    caller = { username: 'carol', isAuthenticated: true };
    allowed = true;
    expect((await request(app).get('/api/session-users')).status).toBe(200);
    expect((await request(app).get('/api/session-users')).status).toBe(200);
    expect(all).toHaveBeenCalledTimes(1);
    allowed = false;
    const res = await request(app).get('/api/session-users');
    expect(res.status).toBe(403);
    expect(res.body).not.toHaveProperty('users');
    expect(all).toHaveBeenCalledTimes(1);
  });
});
