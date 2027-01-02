/**
 * GET /api/journal/new for a person whose journal vault is encrypted and not
 * set up answers 409 with a plain sentence and the link that sets it up, not
 * 500 with the error's own text (#3566).
 */
import { describe, test, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

const refused = Object.assign(
  new Error('The journal vault is encrypted and is not set up yet, so nothing was saved. Set it up at /stores/journal.'),
  { code: 'sealed-vault-refused', fixUrl: '/stores/journal' }
);

vi.mock('../helpers.js', () => ({
  findJournalEntryName: vi.fn(async () => null),
  createJournalEntry: vi.fn(async () => { throw refused; }),
  entryUrl: vi.fn(() => '/unused')
}));

const routeFile = (name: string): string => `../${name}.js`;
const { default: apiRoutes } = await import(routeFile('api')) as {
  default: (engine: never, config: Record<string, unknown>, host: never) => express.Router;
};

class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function makeApp(): express.Express {
  const engine = { createRouter: () => express.Router(), getManager: () => undefined };
  const ctx = { requirePermission: async () => undefined, actingUsername: () => 'molly', username: 'molly' };
  const host = {
    ApiContext: { from: () => ctx },
    ApiError,
    sendApiError: (res: express.Response, err: ApiError) => res.status(err.status).json({ error: err.message })
  };
  const app = express();
  app.use((req, _res, next) => { (req as unknown as Record<string, unknown>).userContext = { username: 'molly' }; next(); });
  app.use('/api/journal', apiRoutes(engine as never, {}, host as never));
  return app;
}

describe('GET /api/journal/new when the journal vault is not set up (#3566)', () => {
  test('answers 409 with the sentence and the link, and no issue number', async () => {
    const res = await request(makeApp()).get('/api/journal/new');
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: 'The journal vault is encrypted and is not set up yet, so nothing was saved. Set it up at /stores/journal.',
      fixUrl: '/stores/journal'
    });
    expect(JSON.stringify(res.body)).not.toMatch(/#\d+/);
  });
});
