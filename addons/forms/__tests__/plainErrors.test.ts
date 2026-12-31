/**
 * A forms admin or builder route that fails shows a plain sentence, never the
 * error's own text (#3282, follow-up to #2494). The failure carries Node error
 * text and a stack; the response holds neither, and the server log holds both, once.
 */
import express from 'express';
import request from 'supertest';
import adminRoutes from '../routes/admin';
import builderRoutes from '../routes/builder';
import logger from '../../../dist/src/utils/logger.js';
import { buildAddonHost } from '../../../dist/src/utils/addonHost.js';
import type { AddonHost } from '../../../dist/src/utils/addonHost.js';

const NODE_ERROR_TEXT = /ENOENT|EACCES|no such file|\/data\//i;
const STACK_LINE = /\s{2,}at\s/;

const failure = () => Object.assign(
  new Error("ENOENT: no such file or directory, open '/data/forms/forms.json'"),
  { code: 'ENOENT' }
);

/** A host whose request context fails the way a broken data folder does. */
const host = {
  ...buildAddonHost('forms', {}),
  ApiContext: { from: () => { throw failure(); } }
} as unknown as AddonHost;

function makeApp(): express.Express {
  const engine = { getManager: () => undefined, createRouter: () => express.Router() };
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use('/addons/forms', adminRoutes(engine, {}, host));
  app.use('/addons/forms/builder', builderRoutes(engine, host));
  return app;
}

describe('a failing forms route shows a plain sentence (#3282)', () => {
  let errorLog: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    errorLog = vi.spyOn(logger, 'error').mockImplementation(() => logger);
  });

  test.each([
    ['get', '/addons/forms', 'The list of forms could not be shown. Try again in a moment.'],
    ['get', '/addons/forms/contact/submissions', 'The submissions could not be shown. Try again in a moment.'],
    ['get', '/addons/forms/contact/submissions/abc', 'That submission could not be shown. Try again in a moment.'],
    ['get', '/addons/forms/contact/export.csv', 'The submissions could not be exported. Try again in a moment.'],
    ['post', '/addons/forms/contact/submissions/clear', 'The submissions could not be cleared. Try again in a moment.'],
    ['get', '/addons/forms/builder/new', 'The form builder could not be shown. Try again in a moment.'],
    ['get', '/addons/forms/builder/contact', 'The form builder could not be shown. Try again in a moment.'],
    ['post', '/addons/forms/builder', 'The form could not be saved. Try again in a moment.'],
    ['post', '/addons/forms/builder/contact', 'The form could not be saved. Try again in a moment.'],
    ['post', '/addons/forms/builder/contact/delete', 'The form could not be deleted. Try again in a moment.']
  ] as const)('%s %s', async (method, path, sentence) => {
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

  test('changing a submission status answers in the same JSON shape, with a sentence', async () => {
    const res = await request(makeApp()).post('/addons/forms/contact/submissions/abc/status').type('form').send({ status: 'processed' });

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ ok: false, error: 'The status could not be changed. Try again in a moment.' });
    expect(res.text).not.toMatch(NODE_ERROR_TEXT);
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(errorLog.mock.calls)).toContain('ENOENT: no such file or directory');
  });
});
