/**
 * #1766 — GET /profile/sign-in-activity over a real file audit provider in a
 * temp directory: the signed-in person is listed, never another; nothing in the
 * query names whose rows to read; the page says what happened on each path
 * (viewed, refused, failed) in a log line with a stable name. Only the temp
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
import { AuditQueryForbiddenError } from '../../managers/AuditManager';
import logger from '../../utils/logger';

describe('/profile/sign-in-activity (#1766)', () => {
  let dir: string;
  let provider: FileAuditProvider;
  let app: express.Application;
  let askedAs: Array<{ person: string; caller: { username?: string } }>;
  let audit: { signInActivity: (person: string, caller: { username?: string }) => Promise<unknown> };
  let renderError: ReturnType<typeof vi.fn>;

  const log = (extra: Record<string, unknown>) =>
    provider.logAuditEvent({ eventType: 'authentication-success', action: 'login', result: 'success', severity: 'low', ...extra });

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ngdp-profile-signin-'));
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
    audit = {
      signInActivity: (person, caller) => {
        askedAs.push({ person, caller });
        return provider.signInActivityRead(person);
      }
    };
    const managers: Record<string, unknown> = { get AuditManager() { return audit; } };
    const routes = new WikiRoutes({ getManager: (n: string) => managers[n] ?? null });
    vi.spyOn(routes, 'createWikiContext').mockImplementation((req: Request) => {
      const userContext = req.userContext as unknown as { username: string };
      return { userContext, hasPermission: (p: string) => Promise.resolve(p === 'profile-manage'), holdsPermission: () => Promise.resolve(false) } as never;
    });
    vi.spyOn(routes, 'getCommonTemplateData').mockResolvedValue({});
    renderError = vi.fn(async (_req: Request, res: Response, status: number) => { res.status(status).json({ error: status }); });
    (routes as unknown as { renderError: unknown }).renderError = renderError;

    app = express();
    app.use((req: Request, res: Response, next: NextFunction) => {
      (req as unknown as { userContext: unknown }).userContext = { username: req.get('x-test-user') ?? 'ann', isAuthenticated: true, roles: ['reader'] };
      // The page's locals as JSON: the test reads what a person would be shown.
      res.render = ((view: string, locals: Record<string, unknown>) => { res.json({ ...locals, template: view, cacheControl: res.get('Cache-Control') }); }) as never;
      next();
    });
    app.get('/profile/sign-in-activity', (req, res) => { void routes.profileSignInActivityPage(req, res); });
    vi.mocked(logger.info).mockClear();
    vi.mocked(logger.warn).mockClear();
    vi.mocked(logger.error).mockClear();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await provider.close();
    await fs.remove(dir);
  });

  const seed = async () => {
    await log({ user: 'ann', ipAddress: '203.0.113.5', context: { loginMethod: 'passkey' } });
    await log({ eventType: 'authentication-failed', user: 'ann', result: 'failure', ipAddress: '203.0.113.9' });
    await log({ eventType: 'authentication-failed', user: 'ann', result: 'failure', ipAddress: '203.0.113.9' });
    await log({ user: 'bob', ipAddress: '198.51.100.7' });
    await log({ eventType: 'authentication-failed', user: 'bob', result: 'failure', ipAddress: '198.51.100.8' });
    await log({ eventType: 'user-edit', action: 'credential-add', user: 'bob', resource: 'bob', metadata: { kind: 'passkey' } });
    await log({ eventType: 'page-edit', user: 'jim', actor: 'bob', resource: 'Jims page' });
    await provider.flush();
  };

  test('lists the signed-in person\'s sign-ins and grouped failures, with no cache', async () => {
    await seed();
    const res = await request(app).get('/profile/sign-in-activity').expect(200);
    expect(res.body.template).toBe('profile-sign-in-activity');
    expect(res.body.cacheControl).toBe('no-store');
    expect(res.body.rows.map((r: { what: string }) => r.what).sort()).toEqual(['2 failed attempts from 203.0.113.9 on ' + res.body.rows[0].what.split(' on ')[1], 'Signed in'].sort());
    expect(res.body.total).toBe(2);
    expect(askedAs).toEqual([{ person: 'ann', caller: expect.objectContaining({ username: 'ann' }) }]);
  });

  test('another signed-in person reads only their own, and never sees the first person\'s rows', async () => {
    await seed();
    const res = await request(app).get('/profile/sign-in-activity').set('x-test-user', 'bob').expect(200);
    expect(askedAs[0].person).toBe('bob');
    const text = JSON.stringify(res.body.rows);
    expect(text).toContain('198.51.100.7');
    expect(text).toContain('198.51.100.8');
    expect(text).not.toContain('203.0.113');
    expect(res.body.total).toBe(3);
  });

  test('nothing in the query names whose rows are read', async () => {
    await seed();
    const res = await request(app).get('/profile/sign-in-activity?user=bob&person=bob&username=bob&owner=bob&actor=bob').expect(200);
    expect(askedAs.map((a) => a.person)).toEqual(['ann']);
    expect(JSON.stringify(res.body.rows)).not.toContain('198.51.100');
  });

  test('a page that is viewed is logged with who and how many', async () => {
    await seed();
    await request(app).get('/profile/sign-in-activity').expect(200);
    expect(vi.mocked(logger.info).mock.calls.map(([m]) => String(m))).toContain('[profile] sign-in-activity.viewed user=ann rows=2 total=2 truncated=false');
  });

  test('a refusal by the audit door is a 403 and is logged as refused, with no rows rendered', async () => {
    audit.signInActivity = () => Promise.reject(new AuditQueryForbiddenError('no'));
    await request(app).get('/profile/sign-in-activity').expect(403);
    expect(renderError).toHaveBeenCalledWith(expect.anything(), expect.anything(), 403, expect.any(String), expect.any(String));
    expect(vi.mocked(logger.warn).mock.calls.map(([m]) => String(m))).toContain('[profile] sign-in-activity.refused user=ann');
  });

  test('a log that cannot be read is a 500 and is logged as failed, never an empty list', async () => {
    audit.signInActivity = () => Promise.reject(new Error('disk gone'));
    await request(app).get('/profile/sign-in-activity').expect(500);
    expect(vi.mocked(logger.error).mock.calls.some(([m]) => String(m).startsWith('[profile] sign-in-activity.failed user=ann'))).toBe(true);
  });
});
