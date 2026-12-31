/**
 * A calendar route that fails shows a plain sentence, never the error's own
 * text (#3282, follow-up to #2494). The failure carries Node error text and a
 * stack; the response holds neither, and the server log holds both, once. What
 * the manager refuses on purpose (a missing title, an unknown event) keeps its
 * own words and status.
 */
import os from 'os';
import path from 'path';
import { promises as fsp } from 'fs';
import express from 'express';
import request from 'supertest';
import apiRoutes from '../routes/api';
import reservationRoutes from '../routes/reservations';
import adminRoutes from '../routes/admin';
import CalendarDataManager from '../managers/CalendarDataManager';
import logger from '../../../dist/src/utils/logger.js';
import { buildAddonHost } from '../../../dist/src/utils/addonHost.js';
import { sessionStub } from '../../../dist/src/test-support/sessionStub.js';

const NODE_ERROR_TEXT = /ENOENT|EACCES|no such file|\/data\//i;
const STACK_LINE = /\s{2,}at\s/;

const failure = () => Object.assign(
  new Error("ENOENT: no such file or directory, open '/data/calendar/clubhouse.json'"),
  { code: 'ENOENT' }
);

const who = vi.hoisted(() => ({ failing: false }));
vi.mock('../../../dist/src/context/ApiContext', async () => {
  const real = await vi.importActual<typeof import('../../../dist/src/context/ApiContext.js')>('../../../dist/src/context/ApiContext.js');
  return {
    ...real,
    ApiContext: {
      from: () => {
        if (who.failing) throw failure();
        return {
          username: 'ann',
          isAuthenticated: true,
          actingUsername: () => 'ann',
          getActor: () => ({ username: 'ann', roles: ['admin'], isAuthenticated: true }),
          hasPermission: async () => true,
          requirePermission: async () => undefined
        };
      }
    }
  };
});

const CONFIG = { calendars: { clubhouse: { workflow: 'reservation', visibility: 'authenticated', enabled: true } } };

let dir: string;
let app: express.Application;
let manager: CalendarDataManager;
let errorLog: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  who.failing = false;
  errorLog = vi.spyOn(logger, 'error').mockImplementation(() => logger);
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cal-plain-'));
  manager = new CalendarDataManager(dir);
  await manager.load();
  const engine = {
    getManager: (name: string) => (name === 'CalendarDataManager' ? manager
      : name === 'AddonsManager' ? { getAddonConfig: () => CONFIG }
        : undefined),
    createRouter: () => express.Router()
  };
  const host = buildAddonHost('calendar', {});
  app = express();
  app.use(sessionStub());
  app.use(express.json());
  app.use('/api/calendar', apiRoutes(engine, CONFIG, host));
  app.use('/api/calendar', reservationRoutes(engine, CONFIG, host));
  app.use('/addons/calendar', adminRoutes(engine, CONFIG, host));
});

afterEach(async () => { await fsp.rm(dir, { recursive: true, force: true }); });

function expectPlain(res: { status: number; text: string }, status: number, sentence: string) {
  expect(res.status).toBe(status);
  expect(res.text).toContain(sentence);
  expect(res.text).not.toMatch(NODE_ERROR_TEXT);
  expect(res.text).not.toMatch(STACK_LINE);
  expect(errorLog).toHaveBeenCalledTimes(1);
  const logged = JSON.stringify(errorLog.mock.calls);
  expect(logged).toContain('ENOENT: no such file or directory');
  expect(logged).toContain('    at ');
}

describe('a failing calendar route shows a plain sentence (#3282)', () => {
  const API = 'The calendar could not do that. Try again in a moment.';

  test.each([
    ['get', '/api/calendar/events', API],
    ['get', '/api/calendar/events/search?q=x', API],
    ['post', '/api/calendar/events', API],
    ['get', '/api/calendar/events/e1', API],
    ['put', '/api/calendar/events/e1', API],
    ['delete', '/api/calendar/events/e1', API],
    ['get', '/api/calendar/clubhouse/feed.ics', API],
    ['post', '/api/calendar/reservations', 'The reservation could not be made. Try again in a moment.'],
    ['delete', '/api/calendar/reservations/e1', 'The reservation could not be cancelled. Try again in a moment.'],
    ['get', '/addons/calendar', 'The calendar page could not be shown. Try again in a moment.']
  ] as const)('%s %s', async (method, url, sentence) => {
    who.failing = true;
    const res = await request(app)[method](url).send({});
    expectPlain(res, 500, sentence);
  });

  test('a write the data folder refuses is a plain sentence, not the folder error', async () => {
    await fsp.rm(dir, { recursive: true, force: true });
    const res = await request(app).post('/api/calendar/events').send({ title: 'Picnic', start: '2026-12-02T10:00:00' });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: API });
    expect(res.text).not.toMatch(NODE_ERROR_TEXT);
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(errorLog.mock.calls)).toMatch(/ENOENT|no such file/);
  });
});

describe('what the calendar refuses on purpose keeps its words and status (#3282)', () => {
  test('an event with no title is a 400 that says so', async () => {
    const res = await request(app).post('/api/calendar/events').send({ start: '2026-12-02T10:00:00' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'title is required' });
    expect(errorLog).not.toHaveBeenCalled();
  });

  test('changing an event that is not there is a 404 that names it', async () => {
    const res = await request(app).put('/api/calendar/events/nope').send({ title: 'x' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Event not found: nope' });
    expect(errorLog).not.toHaveBeenCalled();
  });

  test('cancelling a reservation that is not there is the same 404 as one the caller may not cancel', async () => {
    const res = await request(app).delete('/api/calendar/reservations/nope');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Reservation not found' });
    expect(errorLog).not.toHaveBeenCalled();
  });
});
