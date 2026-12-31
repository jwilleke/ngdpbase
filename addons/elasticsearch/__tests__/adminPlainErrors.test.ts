/**
 * The Elasticsearch admin page that fails shows a plain sentence, never the
 * error's own text (#3282, follow-up to #2494). The response holds neither the
 * Node error text nor a stack; the server log holds both, once.
 */
import express from 'express';
import request from 'supertest';
import adminRoutes from '../routes/admin';
import logger from '../../../dist/src/utils/logger.js';
import { buildAddonHost } from '../../../dist/src/utils/addonHost.js';
import type { AddonHost } from '../../../dist/src/utils/addonHost.js';

const failure = () => Object.assign(
  new Error("ENOENT: no such file or directory, open '/data/config/elasticsearch.json'"),
  { code: 'ENOENT' }
);

const host = {
  ...buildAddonHost('elasticsearch', {}),
  ApiContext: { from: () => { throw failure(); } }
} as unknown as AddonHost;

describe('a failing Elasticsearch admin page shows a plain sentence (#3282)', () => {
  test('GET /addons/elasticsearch', async () => {
    const errorLog = vi.spyOn(logger, 'error').mockImplementation(() => logger);
    const engine = { getManager: () => undefined, createRouter: () => express.Router() };
    const app = express();
    app.use('/addons/elasticsearch', adminRoutes(engine, () => null, {
      esUrl: '', esIndex: '', sist2Url: null, indexIds: [], hiddenPaths: null
    }, host));

    const res = await request(app).get('/addons/elasticsearch');

    expect(res.status).toBe(500);
    expect(res.text).toBe('The Elasticsearch page could not be shown. Try again in a moment.');
    expect(res.text).not.toMatch(/ENOENT|EACCES|no such file|\/data\//i);
    expect(res.text).not.toMatch(/\s{2,}at\s/);
    expect(errorLog).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(errorLog.mock.calls);
    expect(logged).toContain('ENOENT: no such file or directory');
    expect(logged).toContain('    at ');
  });
});
