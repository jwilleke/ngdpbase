/**
 * GET /api/journal/new for a person whose journal vault is not set up answers
 * 409 with a plain sentence and the setup link, not a 500 with the server's
 * own text (#3566).
 */
import { describe, test, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { SealedVaultRefusedError } from '../../../../src/utils/privateStoreMeta.js';

type Routes = (engine: never, config: Record<string, unknown>, host: never) => express.Router;
const routeFile = (name: string): string => `../${name}.js`;
const { default: apiRoutes } = await import(routeFile('api')) as { default: Routes };

describe('GET /api/journal/new, vault not set up (#3566)', () => {
  test('answers 409 with the plain sentence and a fixUrl', async () => {
    const engine = { createRouter: () => express.Router(), getManager: () => undefined };
    const host = {
      ApiContext: { from: () => { throw new SealedVaultRefusedError('molly', 'journal', 'unopened'); } },
      ApiError: class extends Error {},
      sendApiError: vi.fn()
    };
    const app = express();
    app.use('/api/journal', apiRoutes(engine as never, {}, host as never));

    const res = await request(app).get('/api/journal/new');

    expect(res.status).toBe(409);
    const body = res.body as { error: string; fixUrl: string };
    expect(body.error).toContain('not set up yet');
    expect(body.error).not.toMatch(/#\d/);
    expect(body.fixUrl).toBe('/stores/journal');
  });
});
