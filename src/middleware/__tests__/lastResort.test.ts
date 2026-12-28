/**
 * The last-resort 404 and error handlers never show framework or Node text (#2494).
 *
 * Express answers an unmatched request with `Cannot GET /x` and an error nobody caught with its
 * stack outside production. These handlers sit after every route and answer both with the site's
 * own error page (or JSON for a request that asks for it). Each case below forces one of the
 * ways a request reaches them and checks the response and the server log.
 */

import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { lastResortHandlers } from '../lastResort';
import logger from '../../utils/logger';
import WikiRoutes from '../../routes/WikiRoutes';
import { buildTestApp } from '../../routes/__tests__/__fixtures__/buildTestApp';

const NODE_TEXT = /ENOENT|EACCES|no such file|Cannot GET|Cannot POST|at \S+ \(|at Object\.|node_modules/;

const failure = () => Object.assign(
  new Error("ENOENT: no such file or directory, open '/data/pages/x.md'"),
  { code: 'ENOENT' }
);

type Render = (req: Request, res: Response, status: number, title: string, message: string) => unknown;

/** The site's page, as a string a test can read: the status, title and message it was given. */
const pageRender = (): Render => vi.fn((_req, res, status, title, message) => res.status(status).send(`<page>${status}|${title}|${message}</page>`));

/** An app with the real last-resort handlers after the routes the test adds. */
function appWith(render: Render, routes: (app: Express) => void = () => undefined): Express {
  const app = express();
  routes(app);
  const last = lastResortHandlers(render);
  app.use(last.notFound);
  app.use(last.errorHandler);
  return app;
}

const throwing = (err: unknown) => (app: Express) => {
  app.get('/boom', (_req, _res, next) => next(err));
  app.get('/api/boom', (_req, _res, next) => next(err));
};

describe('lastResortHandlers', () => {
  let errorLog: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorLog = vi.spyOn(logger, 'error').mockImplementation(() => logger);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  describe('an unmatched request', () => {
    test('answers 404 through the site error page, with no framework text', async () => {
      const render = pageRender();
      const response = await request(appWith(render)).get('/no/such/page');

      expect(response.status).toBe(404);
      expect(response.text).toMatch(/^<page>404\|/);
      expect(response.text).not.toMatch(NODE_TEXT);
      expect(render).toHaveBeenCalledTimes(1);
    });

    test('a POST-only route asked with GET is a 404 page too', async () => {
      const response = await request(appWith(pageRender(), (app) => {
        app.post('/admin/backup/create', (_req, res) => { res.json({ ok: true }); });
      })).get('/admin/backup/create');

      expect(response.status).toBe(404);
      expect(response.text).not.toMatch(NODE_TEXT);
    });

    test('a route registered before the handlers is not hidden by it', async () => {
      const response = await request(appWith(pageRender(), (app) => {
        app.get('/there', (_req, res) => { res.send('found'); });
      })).get('/there');

      expect(response.status).toBe(200);
      expect(response.text).toBe('found');
    });

    test('the real routes, then the handlers: GET /admin/backup/create has no "Cannot GET"', async () => {
      const app = buildTestApp({ userContext: { username: 'admin', isAuthenticated: true, roles: ['admin'] } });
      const routes = new WikiRoutes({ getManager: vi.fn(() => null), logger });
      routes.registerRoutes(app);
      const last = lastResortHandlers((req, res, status, title, message) => routes.renderError(req, res, status, title, message));
      app.use(last.notFound);
      app.use(last.errorHandler);

      const response = await request(app).get('/admin/backup/create');

      expect(response.status).toBe(404);
      expect(response.text).not.toMatch(/Cannot GET/);
    });
  });

  describe('an error passed to next()', () => {
    test('answers 500 with one plain sentence, and logs the full error', async () => {
      const response = await request(appWith(pageRender(), throwing(failure()))).get('/boom');

      expect(response.status).toBe(500);
      expect(response.text).toMatch(/^<page>500\|/);
      expect(response.text).not.toMatch(NODE_TEXT);
      expect(errorLog).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(errorLog.mock.calls)).toContain('ENOENT: no such file or directory');
      expect(JSON.stringify(errorLog.mock.calls)).toMatch(/at /);
    });

    test('an error a handler throws is caught the same way', async () => {
      const response = await request(appWith(pageRender(), (app) => {
        app.get('/throws', () => { throw failure(); });
      })).get('/throws');

      expect(response.status).toBe(500);
      expect(response.text).not.toMatch(NODE_TEXT);
    });

    test('a thing that is not an Error is handled too', async () => {
      const response = await request(appWith(pageRender(), throwing('ENOENT as a string'))).get('/boom');

      expect(response.status).toBe(500);
      expect(response.text).not.toMatch(NODE_TEXT);
    });
  });

  describe("the error's own status", () => {
    test('a body over the limit keeps 413', async () => {
      const app = express();
      app.use(express.json({ limit: '1kb' }));
      app.post('/save', (_req, res) => { res.json({ ok: true }); });
      const last = lastResortHandlers(pageRender());
      app.use(last.notFound);
      app.use(last.errorHandler);

      const response = await request(app).post('/save').set('Content-Type', 'application/json').send(JSON.stringify({ text: 'x'.repeat(5000) }));

      expect(response.status).toBe(413);
      expect(response.text).not.toMatch(/entity|PayloadTooLarge|at /i);
    });

    test('malformed JSON keeps 400', async () => {
      const app = express();
      app.use(express.json());
      app.post('/save', (_req, res) => { res.json({ ok: true }); });
      const last = lastResortHandlers(pageRender());
      app.use(last.notFound);
      app.use(last.errorHandler);

      const response = await request(app).post('/save').set('Content-Type', 'application/json').send('{"half":');

      expect(response.status).toBe(400);
      expect(response.text).not.toMatch(/Unexpected|JSON|SyntaxError|at /);
    });

    test.each([
      ['status 403', { status: 403 }, 403],
      ['statusCode 403', { statusCode: 403 }, 403],
      ['status 422', { status: 422 }, 422],
      ['status 503, a server failure', { status: 503 }, 500],
      ['status 200, not an error status', { status: 200 }, 500],
      ['a status that is not a number', { status: 'teapot' }, 500],
      ['no status', {}, 500]
    ])('%s', async (_name, props, expected) => {
      const err = Object.assign(new Error('raw text ENOENT'), props);
      const response = await request(appWith(pageRender(), throwing(err))).get('/boom');

      expect(response.status).toBe(expected);
      expect(response.text).not.toMatch(NODE_TEXT);
      expect(response.text).not.toContain('raw text');
    });
  });

  describe('a response already started', () => {
    test('hands the error to Express instead of rendering', async () => {
      const render = pageRender();
      const { errorHandler } = lastResortHandlers(render);
      const next = vi.fn();
      const err = failure();
      const res = { headersSent: true, status: vi.fn(), render: vi.fn(), send: vi.fn(), json: vi.fn() } as unknown as Response;

      await errorHandler(err, { method: 'GET', originalUrl: '/x', path: '/x', headers: {} } as unknown as Request, res, next);

      expect(next).toHaveBeenCalledWith(err);
      expect(render).not.toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
      expect(res.send).not.toHaveBeenCalled();
    });

    test('over HTTP the connection ends and the stack is not sent', async () => {
      const app = express();
      app.get('/half', (_req: Request, res: Response, next: NextFunction) => {
        res.write('start of the page');
        next(failure());
      });
      const last = lastResortHandlers(pageRender());
      app.use(last.notFound);
      app.use(last.errorHandler);

      const response = await request(app).get('/half').buffer(true).catch((e: unknown) => e as { response?: { text?: string } });
      const text = 'text' in response ? response.text : (response.response?.text ?? '');

      expect(text).not.toMatch(/Cannot set headers|ENOENT|\n\s+at /);
    });
  });

  describe('the handlers do not throw', () => {
    const failingRender = (): Render => vi.fn(() => { throw new Error('view not found ENOENT /views/error.ejs'); });
    const rejectingRender = (): Render => vi.fn(() => Promise.reject(new Error('template data ENOENT')));

    test.each([
      ['throws', failingRender],
      ['rejects', rejectingRender]
    ])('a 404 whose page render %s falls back to plain text', async (_name, make) => {
      const response = await request(appWith(make())).get('/nothing');

      expect(response.status).toBe(404);
      expect(response.type).toBe('text/plain');
      expect(response.text).not.toMatch(NODE_TEXT);
      expect(response.text.length).toBeGreaterThan(10);
    });

    test.each([
      ['throws', failingRender],
      ['rejects', rejectingRender]
    ])('a 500 whose page render %s falls back to a fixed plain-text 500', async (_name, make) => {
      const response = await request(appWith(make(), throwing(failure()))).get('/boom');

      expect(response.status).toBe(500);
      expect(response.type).toBe('text/plain');
      expect(response.text).not.toMatch(NODE_TEXT);
      expect(errorLog).toHaveBeenCalled();
    });

    test('the fallback keeps a 4xx status too', async () => {
      const response = await request(appWith(failingRender(), throwing(Object.assign(new Error('x'), { status: 403 })))).get('/boom');

      expect(response.status).toBe(403);
      expect(response.type).toBe('text/plain');
    });
  });

  describe('page or JSON, chosen as the existing routes do', () => {
    const asks = [
      ['an /api/ path', 'json', (r: request.Test) => r, '/api/boom'],
      ['Accept: application/json', 'json', (r: request.Test) => r.set('Accept', 'application/json'), '/boom'],
      ['X-Requested-With: XMLHttpRequest', 'json', (r: request.Test) => r.set('X-Requested-With', 'XMLHttpRequest').set('Accept', 'text/html'), '/boom'],
      ['a browser (Accept: text/html)', 'page', (r: request.Test) => r.set('Accept', 'text/html,application/xhtml+xml'), '/boom'],
      ['no Accept header', 'page', (r: request.Test) => r, '/boom']
    ] as const;

    test.each(asks)('500 for %s answers %s', async (_name, kind, shape, path) => {
      const render = pageRender();
      const response = await shape(request(appWith(render, throwing(failure()))).get(path));

      expect(response.status).toBe(500);
      if (kind === 'json') {
        expect(response.type).toBe('application/json');
        expect(Object.keys(response.body)).toEqual(['error']);
        expect(typeof response.body.error).toBe('string');
        expect(render).not.toHaveBeenCalled();
      } else {
        expect(response.text).toMatch(/^<page>500\|/);
        expect(render).toHaveBeenCalledTimes(1);
      }
      expect(response.text).not.toMatch(NODE_TEXT);
    });

    test.each([
      ['an /api/ path', 'json', (r: request.Test) => r, '/api/nothing'],
      ['Accept: application/json', 'json', (r: request.Test) => r.set('Accept', 'application/json'), '/nothing'],
      ['X-Requested-With: XMLHttpRequest', 'json', (r: request.Test) => r.set('X-Requested-With', 'XMLHttpRequest').set('Accept', 'text/html'), '/nothing'],
      ['a browser (Accept: text/html)', 'page', (r: request.Test) => r.set('Accept', 'text/html'), '/nothing'],
      ['no Accept header', 'page', (r: request.Test) => r, '/nothing']
    ] as const)('404 for %s answers %s', async (_name, kind, shape, path) => {
      const render = pageRender();
      const response = await shape(request(appWith(render)).get(path));

      expect(response.status).toBe(404);
      if (kind === 'json') {
        expect(response.type).toBe('application/json');
        expect(Object.keys(response.body)).toEqual(['error']);
        expect(render).not.toHaveBeenCalled();
      } else {
        expect(response.text).toMatch(/^<page>404\|/);
        expect(render).toHaveBeenCalledTimes(1);
      }
      expect(response.text).not.toMatch(NODE_TEXT);
    });
  });
});
