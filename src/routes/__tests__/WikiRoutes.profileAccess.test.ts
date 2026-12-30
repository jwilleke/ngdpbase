/**
 * #1825 — GET /profile/access over a real file audit provider in a temp
 * directory: the signed-in person is listed, never another; Normal (the
 * default) leaves out their own actions, ?view=all keeps them, and a page of
 * Normal is cut after the filter so the counts are right. Only the temp
 * directory is removed.
 */
vi.unmock('../../providers/FileAuditProvider');

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import WikiRoutes from '../WikiRoutes';
import FileAuditProvider from '../../providers/FileAuditProvider';
import logger from '../../utils/logger';

describe('/profile/access (#1825)', () => {
  let dir: string;
  let provider: FileAuditProvider;
  let app: express.Application;
  let managers: Record<string, unknown>;
  let askedAs: Array<{ person: string; options: Record<string, unknown>; caller: { username?: string } }>;

  const log = (extra: Record<string, unknown>) =>
    provider.logAuditEvent({ eventType: 'page-read', action: 'page-read', result: 'success', severity: 'low', ...extra });

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ngdp-profile-access-'));
    const config: Record<string, unknown> = {
      'ngdpbase.audit.provider.file.logdirectory': dir,
      'ngdpbase.audit.provider.file.auditfilename': 'audit.log',
      'ngdpbase.audit.provider.file.archivefilename': 'audit-archive.log',
      'ngdpbase.audit.provider.file.maxfilesize': '1MB',
      'ngdpbase.audit.provider.file.maxfiles': 5,
      'ngdpbase.audit.flushinterval': 100000
    };
    const engineForProvider = { getManager: (n: string) => (n === 'ConfigurationManager' ? { getProperty: (k: string, d: unknown) => (k in config ? config[k] : d), getResolvedDataPath: () => dir } : null) } as never;
    provider = new FileAuditProvider(engineForProvider);
    await provider.initialize();
    askedAs = [];
    // The manager's door is its own, tested elsewhere; this passes the provider's answer through.
    const audit = {
      searchEntriesAbout: (person: string, options: Record<string, unknown>, caller: { username?: string }) => {
        askedAs.push({ person, options, caller });
        return provider.searchEntriesAbout(person, options);
      }
    };
    managers = { AuditManager: audit };
    const routes = new WikiRoutes({ getManager: (n: string) => managers[n] ?? null });
    vi.spyOn(routes, 'createWikiContext').mockImplementation((req: Request) => {
      const userContext = req.userContext as unknown as { username: string };
      return { userContext, hasPermission: (p: string) => Promise.resolve(p === 'profile-manage'), holdsPermission: () => Promise.resolve(false) } as never;
    });
    vi.spyOn(routes, 'getCommonTemplateData').mockResolvedValue({});

    app = express();
    app.use((req: Request, res: Response, next: NextFunction) => {
      (req as unknown as { userContext: unknown }).userContext = { username: req.get('x-test-user') ?? 'jim', isAuthenticated: true, roles: ['reader'] };
      // The page's locals as JSON: the test reads what a person would be shown.
      res.render = ((view: string, locals: Record<string, unknown>) => { res.json({ ...locals, template: view }); }) as never;
      next();
    });
    app.get('/profile/access', (req, res) => { void routes.profileAccessPage(req, res); });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await provider.close();
    await fs.remove(dir);
  });

  const seed = async () => {
    await log({ user: 'jim', resource: 'my-own-read', metadata: { owner: 'jim' } });
    await log({ user: 'jim', actor: 'ann', resource: 'by-proxy', metadata: { owner: 'jim', delegated: 'proxy' } });
    await log({ user: 'Anonymous', resource: 'by-share', metadata: { owner: 'jim', delegated: 'share' } });
    await log({ user: 'bob', resource: 'bobs-page', metadata: { owner: 'bob' } });
    await provider.flush();
  };

  test('the default view is Normal: other people\'s access to the signed-in person\'s data, not their own and not another person\'s', async () => {
    await seed();
    const res = await request(app).get('/profile/access').expect(200);
    expect(res.body.template).toBe('profile-access');
    expect(res.body.view).toBe('normal');
    expect(res.body.title).toBeTruthy();
    expect(res.body.rows.map((r: { what: string }) => r.what).sort()).toEqual(['viewed by-proxy', 'viewed by-share']);
    expect(res.body.total).toBe(2);
    expect(askedAs).toEqual([expect.objectContaining({ person: 'jim', options: expect.objectContaining({ view: 'normal', offset: 0 }), caller: expect.objectContaining({ username: 'jim' }) })]);
  });

  test('?view=all adds their own actions, and still not another person\'s', async () => {
    await seed();
    const res = await request(app).get('/profile/access?view=all').expect(200);
    expect(res.body.rows.map((r: { what: string }) => r.what).sort()).toEqual(['viewed by-proxy', 'viewed by-share', 'viewed my-own-read']);
    expect(res.body.otherViewHref).toBe('/profile/access');
  });

  test('another signed-in person is listed for themselves only', async () => {
    await seed();
    const res = await request(app).get('/profile/access').set('x-test-user', 'bob').expect(200);
    expect(askedAs[0].person).toBe('bob');
    expect(res.body.total).toBe(0);
  });

  test('a page is cut after the filter: Normal page 2 holds the rest, with the right total', async () => {
    for (let i = 0; i < 60; i++) {
      await log({ user: 'jim', resource: `own-${i}`, metadata: { owner: 'jim' } });
      if (i % 2 === 0) await log({ user: 'ann', resource: `other-${i}`, metadata: { owner: 'jim' } });
    }
    await provider.flush();
    const one = await request(app).get('/profile/access').expect(200);
    expect(one.body).toMatchObject({ total: 30, from: 1, to: 25, nextHref: '/profile/access?page=2', prevHref: null });
    const two = await request(app).get('/profile/access?page=2').expect(200);
    expect(two.body).toMatchObject({ total: 30, from: 26, to: 30, nextHref: null, prevHref: '/profile/access' });
    expect(two.body.rows).toHaveLength(5);
  });

  test('a page past the last one carries a link to the first page (#3139)', async () => {
    await seed();
    const res = await request(app).get('/profile/access?page=999').expect(200);
    expect(res.body).toMatchObject({ rows: [], from: 0, firstHref: '/profile/access' });
    expect(res.body.total).toBeGreaterThan(0);
    const all = await request(app).get('/profile/access?view=all&page=999').expect(200);
    expect(all.body.firstHref).toBe('/profile/access?view=all');
  });

  describe('an add-on\'s words (#1825 slice 3)', () => {
    /** User B was refused one of jim's records; the refusal is recorded against the add-on's resource type. */
    const seedRefusal = async () => {
      await log({ eventType: 'authorization-deny', action: 'phr-read', result: 'deny', reason: 'not permitted', user: 'bob', resource: '8f3a', resourceType: 'phr-record', metadata: { owner: 'jim', ownerUser: 'jim' } });
      await provider.flush();
    };
    const whatOf = (res: request.Response): string[] => res.body.rows.map((r: { what: string }) => r.what);

    test('a running add-on\'s words are used for the row, asked for the signed-in person', async () => {
      await seedRefusal();
      const accessWordsFor = vi.fn(async () => new Map([['phr-record', 'a lab result']]));
      managers.AddonsManager = { accessWordsFor };
      const res = await request(app).get('/profile/access').expect(200);
      expect(whatOf(res)).toEqual(['tried to open a lab result']);
      expect(res.body.rows[0]).toMatchObject({ who: 'bob', refused: true, reason: 'not permitted' });
      expect(accessWordsFor).toHaveBeenCalledWith(expect.objectContaining({ username: 'jim' }));
    });

    test('with the add-on off or not loaded, the same row has core\'s generic words and the page is 200', async () => {
      await seedRefusal();
      managers.AddonsManager = { accessWordsFor: async () => new Map() };
      const res = await request(app).get('/profile/access').expect(200);
      expect(whatOf(res)).toEqual(['tried to open 8f3a']);
    });

    test('with no add-ons manager at all the page is still 200 with core\'s words', async () => {
      await seedRefusal();
      const res = await request(app).get('/profile/access').expect(200);
      expect(whatOf(res)).toEqual(['tried to open 8f3a']);
    });

    test('words that cannot be read are logged and the page is still 200 with core\'s words', async () => {
      await seedRefusal();
      managers.AddonsManager = { accessWordsFor: async () => { throw new Error('boom'); } };
      const warn = logger.warn as unknown as ReturnType<typeof vi.fn>;
      warn.mockClear();
      const res = await request(app).get('/profile/access').expect(200);
      expect(whatOf(res)).toEqual(['tried to open 8f3a']);
      expect(warn.mock.calls.map((c) => String(c[0]))).toContain('[profile] access words unavailable for jim: boom');
    });
  });
});
