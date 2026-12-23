/**
 * Unit tests for the CSRF middleware (#663).
 */
import { describe, it, expect, vi } from 'vitest';
import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';
import session from 'express-session';
import { csrfMiddleware, csrfTokenRoute, generateCsrfToken } from '../csrf';
import { stampSessionIp } from '../stampSessionIp';
import {
  TEST_CSRF_TOKEN,
  csrfTestSessionFields,
  csrfTestHeaders,
  csrfTestBodyField
} from './__fixtures__/csrfTestHelpers';

vi.mock('../../utils/logger.js', () => ({
  default: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

interface FakeSession extends Record<string, unknown> {
  csrfToken?: string;
}

function buildApp(initialSession: FakeSession, signedIn = false): {
  app: express.Application;
  session: FakeSession;
} {
  const session = initialSession;
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as unknown as { session: FakeSession }).session = session;
    (req as unknown as { userContext: unknown }).userContext = signedIn
      ? { username: 'ed', isAuthenticated: true }
      : { username: 'Anonymous', isAuthenticated: false };
    next();
  });
  app.use(csrfMiddleware);
  app.get('/probe', (req: Request, res: Response) => {
    res.json({
      token:
        (req as unknown as { session: FakeSession }).session.csrfToken ?? null
    });
  });
  app.post('/save', (_req: Request, res: Response) => {
    res.json({ saved: true });
  });
  app.put('/update', (_req: Request, res: Response) => {
    res.json({ updated: true });
  });
  app.delete('/remove', (_req: Request, res: Response) => {
    res.json({ removed: true });
  });
  return { app, session };
}

describe('csrfMiddleware', () => {
  describe('token issuance', () => {
    it('populates session.csrfToken on a GET that carries a session cookie and no token yet', async () => {
      const { app, session } = buildApp({});
      const res = await request(app).get('/probe').set('Cookie', 'connect.sid=s%3Aexisting').expect(200);
      expect(typeof res.body.token).toBe('string');
      expect((res.body.token as string).length).toBeGreaterThan(0);
      expect(session.csrfToken).toBe(res.body.token);
    });

    it('does not overwrite an existing session.csrfToken', async () => {
      const { app } = buildApp(csrfTestSessionFields());
      const res = await request(app).get('/probe').expect(200);
      expect(res.body.token).toBe(TEST_CSRF_TOKEN);
    });
  });

  describe('safe methods pass through', () => {
    it.each(['get'] as const)('%s succeeds without a token', async method => {
      const { app } = buildApp({});
      await request(app)[method]('/probe').expect(200);
    });
  });

  describe('state-changing methods enforce the token', () => {
    it('POST without token → 403', async () => {
      const { app } = buildApp(csrfTestSessionFields());
      await request(app).post('/save').send({ foo: 'bar' }).expect(403);
    });

    it('POST with header token → 200', async () => {
      const { app } = buildApp(csrfTestSessionFields());
      await request(app)
        .post('/save')
        .set(csrfTestHeaders())
        .send({ foo: 'bar' })
        .expect(200);
    });

    it('POST with body token → 200', async () => {
      const { app } = buildApp(csrfTestSessionFields());
      await request(app)
        .post('/save')
        .send({ ...csrfTestBodyField(), foo: 'bar' })
        .expect(200);
    });

    it('POST with mismatched token → 403', async () => {
      const { app } = buildApp(csrfTestSessionFields());
      await request(app)
        .post('/save')
        .set('X-CSRF-Token', 'wrong-token-of-the-same-character-class')
        .send({ foo: 'bar' })
        .expect(403);
    });

    it('POST with same-length-but-different token → 403', async () => {
      // timingSafeEqual returns false even when lengths match.
      const sameLen = TEST_CSRF_TOKEN.split('').reverse().join('');
      const { app } = buildApp(csrfTestSessionFields());
      await request(app)
        .post('/save')
        .set('X-CSRF-Token', sameLen)
        .send({ foo: 'bar' })
        .expect(403);
    });

    it('PUT without token → 403', async () => {
      const { app } = buildApp(csrfTestSessionFields());
      await request(app).put('/update').send({ foo: 'bar' }).expect(403);
    });

    it('DELETE without token → 403', async () => {
      const { app } = buildApp(csrfTestSessionFields());
      await request(app).delete('/remove').expect(403);
    });

    it('POST when session has no token at all → 403', async () => {
      // Edge: middleware ran on a fresh session (which would issue a token),
      // but we simulate a posted request hitting before any GET. The token
      // is auto-issued — but the submitted token is missing → 403.
      const { app } = buildApp({});
      await request(app).post('/save').expect(403);
    });
  });

  // #2071: a secure session cookie on a plain-http request never reached the
  // browser, so the refusal names that cause instead of only "invalid".
  describe('refusal when the session cookie was withheld', () => {
    const fresh = (): FakeSession => ({ cookie: { secure: true } });

    it('plain http with a secure cookie → 403 that says why and what to do', async () => {
      const { app } = buildApp(fresh());
      const res = await request(app).post('/save').set(csrfTestHeaders()).expect(403);
      expect(res.text).toContain('Forbidden — invalid CSRF token');
      expect(res.text).toContain('session cookie only over https');
      expect(res.text).toContain('ngdpbase.session.secure to false');
    });

    it('behind a trusted proxy that says https → the plain refusal only', async () => {
      const { app } = buildApp(fresh());
      app.set('trust proxy', true);
      const res = await request(app).post('/save').set(csrfTestHeaders()).set('X-Forwarded-Proto', 'https').expect(403);
      expect(res.text).toBe('Forbidden — invalid CSRF token');
    });

    it('a cookie that is not secure → the plain refusal only', async () => {
      const { app } = buildApp({ cookie: { secure: false } });
      const res = await request(app).post('/save').set(csrfTestHeaders()).expect(403);
      expect(res.text).toBe('Forbidden — invalid CSRF token');
    });
  });

  // A lost session (cookie cleared, or the session pruned from the store) has no token and no sign-in.
  // A page form from a browser goes to sign-in and back; anything else keeps the plain 403.
  describe('a page form with no signed-in session goes to sign-in', () => {
    const form = (app: express.Application, referer = 'http://localhost/view/Main') =>
      request(app)
        .post('/save')
        .set('Accept', 'text/html')
        .set('Content-Type', 'application/x-www-form-urlencoded')
        .set('Host', 'localhost')
        .set('Referer', referer)
        .send('content=x');

    it('a form POST with no session token is sent to sign-in and back to the page', async () => {
      const { app } = buildApp({});
      const res = await form(app).expect(302);
      expect(res.headers.location).toBe('/login?redirect=' + encodeURIComponent('/view/Main'));
    });

    it('a form POST with a token the store no longer holds is sent to sign-in', async () => {
      const { app } = buildApp(csrfTestSessionFields());
      const res = await form(app).send('_csrf=stale-token').expect(302);
      expect(res.headers.location).toMatch(/^\/login\?redirect=/);
    });

    it('a Referer on another site goes back to the home page, not off site', async () => {
      const { app } = buildApp({});
      const res = await form(app, 'https://evil.example/view/Main').expect(302);
      expect(res.headers.location).toBe('/login?redirect=' + encodeURIComponent('/'));
    });

    // The gate answers an unlisted route before CSRF runs, so a lost session reaches this check only on a
    // route the signed-out write list names (sign-in, password reset): that is where the redirect applies.
    it('a form POST to a signed-out write route with a lost session is sent to sign-in', async () => {
      const { app } = buildApp({});
      const res = await request(app)
        .post('/recover-password')
        .set('Accept', 'text/html')
        .set('Content-Type', 'application/x-www-form-urlencoded')
        .set('Host', 'localhost')
        .set('Referer', 'http://localhost/recover-password')
        .send('_csrf=stale-token')
        .expect(302);
      expect(res.headers.location).toBe('/login?redirect=' + encodeURIComponent('/recover-password'));
    });

    it('a JSON caller keeps the plain 403', async () => {
      const { app } = buildApp({});
      await request(app).post('/save').set('Accept', 'application/json').send({ foo: 'bar' }).expect(403);
    });

    it('a signed-in caller with a bad token keeps the plain 403', async () => {
      const { app } = buildApp(csrfTestSessionFields(), true);
      await form(app).send('_csrf=wrong').expect(403);
    });

    it('a withheld secure cookie keeps the 403 that explains it', async () => {
      const { app } = buildApp({ cookie: { secure: true } });
      const res = await form(app).expect(403);
      expect(res.text).toContain('session cookie only over https');
    });
  });

  describe('generateCsrfToken', () => {
    it('returns a 64-char hex string (32 bytes)', () => {
      const token = generateCsrfToken();
      expect(token).toMatch(/^[0-9a-f]{64}$/);
    });

    it('returns a unique value on repeated calls', () => {
      const a = generateCsrfToken();
      const b = generateCsrfToken();
      expect(a).not.toBe(b);
    });
  });
});

// #2993: a request with no session cookie gets no session, so crawlers, HEAD probes, 404s and
// discovery files stop leaving a session file and a connect.sid each. The token is issued only
// when a rendered page holds a form, or when a script asks for it.
describe('#2993 cookie-less safe requests get no session', () => {
  function buildSessionApp(): { app: express.Application; store: session.MemoryStore } {
    const store = new session.MemoryStore();
    const app = express();
    // A stand-in view class: Express asks it for the page text, so no template files are needed.
    class TestView {
      path: string;
      constructor(public name: string) { this.path = name; }
      render(options: object, cb: (e: Error | null, out?: string) => void): void {
        const token = (options as { csrfToken?: string }).csrfToken ?? '';
        const form = this.name === 'form' ? `<form method="post"><input type="hidden" name="_csrf" value="${token}"></form>` : '';
        cb(null, `<html><meta name="csrf-token" content="${token}">${form}</html>`);
      }
    }
    app.set('view', TestView);
    app.use(express.urlencoded({ extended: false }));
    app.use(session({ store, secret: 'test-secret-2993', resave: false, saveUninitialized: false, cookie: { secure: 'auto', httpOnly: true, sameSite: 'lax' } }));
    app.use(stampSessionIp);
    app.use(csrfMiddleware);
    app.get('/csrf-token', csrfTokenRoute);
    app.get('/', (req, res) => res.render('page', { csrfToken: (req.session as { csrfToken?: string }).csrfToken ?? '' }));
    app.get('/login', (req, res) => res.render('form', { csrfToken: (req.session as { csrfToken?: string }).csrfToken ?? '' }));
    app.post('/login', (_req, res) => { res.json({ ok: true }); });
    app.post('/save', (_req, res) => { res.json({ saved: true }); });
    app.get('/robots.txt', (_req, res) => { res.type('text/plain').send('User-agent: *'); });
    return { app, store };
  }

  const storedCount = (store: session.MemoryStore): Promise<number> =>
    new Promise((resolve, reject) => store.length((err, n) => (err ? reject(err instanceof Error ? err : new Error(String(err))) : resolve(n))));

  it.each(['get', 'head', 'options'] as const)('a cookie-less %s / sets no cookie and stores no session', async (method) => {
    const { app, store } = buildSessionApp();
    const res = await request(app)[method]('/');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(await storedCount(store)).toBe(0);
  });

  it('a cookie-less GET of a 404 sets no cookie and stores no session', async () => {
    const { app, store } = buildSessionApp();
    const res = await request(app).get('/no-such-page').expect(404);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(await storedCount(store)).toBe(0);
  });

  it('a cookie-less GET of a file route sets no cookie and stores no session', async () => {
    const { app, store } = buildSessionApp();
    const res = await request(app).get('/robots.txt').expect(200);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(await storedCount(store)).toBe(0);
  });

  it('a session that a cookie-less form page starts holds the client address', async () => {
    const { app, store } = buildSessionApp();
    await request(app).get('/login').expect(200);
    const sessions = await new Promise<Record<string, { ip?: string }>>((resolve) => store.all((_e, all) => resolve(all as Record<string, { ip?: string }>)));
    expect(Object.values(sessions)[0].ip).toBeTruthy();
  });

  it('a cookie-less page with no form leaves the csrf meta tag empty', async () => {
    const { app } = buildSessionApp();
    const res = await request(app).get('/').expect(200);
    expect(res.text).toContain('<meta name="csrf-token" content="">');
  });

  it('a cookie-less GET of a page with a form sets a session cookie and renders a token in the form and meta', async () => {
    const { app, store } = buildSessionApp();
    const res = await request(app).get('/login').expect(200);
    expect(res.headers['set-cookie']?.join(';')).toMatch(/connect\.sid=/);
    expect(await storedCount(store)).toBe(1);
    const token = /name="_csrf" value="([0-9a-f]{64})"/.exec(res.text)?.[1];
    expect(token).toBeDefined();
    expect(res.text).toContain(`<meta name="csrf-token" content="${token}">`);
  });

  it('the POST that follows the form page passes with the rendered token', async () => {
    const { app } = buildSessionApp();
    const page = await request(app).get('/login').expect(200);
    const token = /name="_csrf" value="([0-9a-f]{64})"/.exec(page.text)[1];
    const cookie = (page.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]).join('; ');
    await request(app).post('/login').set('Cookie', cookie).type('form').send({ _csrf: token }).expect(200);
  });

  it('a POST with no token is refused with 403 as before', async () => {
    const { app } = buildSessionApp();
    const page = await request(app).get('/login').expect(200);
    const cookie = (page.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]).join('; ');
    await request(app).post('/save').set('Cookie', cookie).set('Accept', 'application/json').send({}).expect(403);
  });

  it('a cookie-less POST is refused with 403 as before', async () => {
    const { app } = buildSessionApp();
    await request(app).post('/save').set('Accept', 'application/json').send({}).expect(403);
  });

  it('GET /csrf-token issues a token with a session cookie for a script that has none', async () => {
    const { app } = buildSessionApp();
    const res = await request(app).get('/csrf-token').expect(200);
    expect(res.headers['cache-control']).toMatch(/no-store/);
    expect(res.body.token).toMatch(/^[0-9a-f]{64}$/);
    const cookie = (res.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]).join('; ');
    await request(app).post('/save').set('Cookie', cookie).set('X-CSRF-Token', res.body.token).send({}).expect(200);
  });

  it('GET /csrf-token returns the token the session already holds', async () => {
    const { app } = buildSessionApp();
    const page = await request(app).get('/login').expect(200);
    const cookie = (page.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]).join('; ');
    const token = /name="_csrf" value="([0-9a-f]{64})"/.exec(page.text)[1];
    const res = await request(app).get('/csrf-token').set('Cookie', cookie).expect(200);
    expect(res.body.token).toBe(token);
  });

  it('a client that already has a session cookie gets its token on any page as before', async () => {
    const { app, store } = buildSessionApp();
    const first = await request(app).get('/login').expect(200);
    const cookie = (first.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]).join('; ');
    const second = await request(app).get('/').set('Cookie', cookie).expect(200);
    expect(second.text).toMatch(/<meta name="csrf-token" content="[0-9a-f]{64}">/);
    expect(await storedCount(store)).toBe(1);
  });
});
