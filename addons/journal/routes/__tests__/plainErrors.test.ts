/**
 * A journal route that fails shows a plain sentence, never the error's own
 * text (#2494). The failure carries Node error text and a stack; the response
 * holds neither, and the server log holds both, once.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { ApiError, sendApiError } from '../../../../dist/src/context/ApiContext.js';
import { plainRouteError } from '../../../../dist/src/utils/plainRouteError.js';
import logger from '../../../../dist/src/utils/logger.js';

const NODE_ERROR_TEXT = /ENOENT|EACCES|no such file|\/data\//i;
const STACK_LINE = /\s{2,}at\s/;

const failure = () => Object.assign(
  new Error("ENOENT: no such file or directory, open '/data/users/users.json'"),
  { code: 'ENOENT' }
);

type Routes = (engine: never, config: Record<string, unknown>, host: never) => express.Router;

// Not static imports: those would put the route files in the root test project, whose looser settings change their lint.
const routeFile = (name: string): string => `../${name}.js`;
const { default: editorRoutes } = await import(routeFile('editor')) as { default: Routes };
const { default: publicRoutes } = await import(routeFile('public')) as { default: Routes };
const { default: adminRoutes } = await import(routeFile('admin')) as { default: Routes };
const { default: apiRoutes } = await import(routeFile('api')) as { default: Routes };

function makeApp(): express.Express {
  const engine = { createRouter: () => express.Router(), getManager: () => undefined };
  const host = {
    ApiContext: { from: () => { throw failure(); } },
    ApiError,
    sendApiError,
    plainRouteError,
    jobContextFromRequest: () => ({})
  };
  const app = express();
  app.use('/journal', editorRoutes(engine as never, {}, host as never));
  app.use('/journal', publicRoutes(engine as never, {}, host as never));
  app.use('/addons/journal', adminRoutes(engine as never, {}, host as never));
  app.use('/api/journal', apiRoutes(engine as never, {}, host as never));
  return app;
}

describe('a failing journal route shows a plain sentence (#2494)', () => {
  let errorLog: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    errorLog = vi.spyOn(logger, 'error').mockImplementation(() => logger);
  });

  test.each([
    ['editor', 'get', '/journal/settings', 'The journal could not do that. Try again in a moment.'],
    ['editor', 'post', '/journal/settings', 'The journal could not do that. Try again in a moment.'],
    ['public', 'get', '/journal', 'The journal could not be shown. Try again in a moment.'],
    ['public', 'get', '/journal/some-entry', 'The journal could not be shown. Try again in a moment.'],
    ['admin', 'get', '/addons/journal', 'The journal settings could not be shown. Try again in a moment.'],
    ['admin', 'post', '/addons/journal/settings', 'The journal settings could not be saved. Try again in a moment.']
  ] as const)('%s: %s %s', async (_routes, method, path, sentence) => {
    const res = await request(makeApp())[method](path);

    expect(res.status).toBe(500);
    expect(res.text).toBe(sentence);
    expect(res.text).not.toMatch(NODE_ERROR_TEXT);
    expect(res.text).not.toMatch(STACK_LINE);

    expect(errorLog).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(errorLog.mock.calls);
    expect(logged).toContain('ENOENT: no such file or directory');
    expect(logged).toContain('    at ');
  });
});

describe('a failing journal API route answers with a plain sentence in its JSON (#3282)', () => {
  let errorLog: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    errorLog = vi.spyOn(logger, 'error').mockImplementation(() => logger);
  });

  test.each([
    '/api/journal/entries',
    '/api/journal/on-this-day',
    '/api/journal/streak',
    '/api/journal/export/json',
    '/api/journal/export/markdown'
  ])('GET %s', async (path) => {
    const res = await request(makeApp()).get(path);

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'The journal could not do that. Try again in a moment.' });
    expect(res.text).not.toMatch(NODE_ERROR_TEXT);
    expect(res.text).not.toMatch(STACK_LINE);

    expect(errorLog).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(errorLog.mock.calls);
    expect(logged).toContain('ENOENT: no such file or directory');
    expect(logged).toContain('    at ');
  });

  test('GET /api/journal/new', async () => {
    const res = await request(makeApp()).get('/api/journal/new');

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'The journal could not do that. Try again in a moment.' });
    expect(errorLog).toHaveBeenCalledTimes(1);
  });
});
