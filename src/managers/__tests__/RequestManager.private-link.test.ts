import express from 'express';
import request from 'supertest';
import ejs from 'ejs';
import WikiRoutes from '../../routes/WikiRoutes';
import { signedOutWriteGate } from '../../middleware/signedOutWriteGate';
/**
 * #3451: an outsider follows one request through a private emailed link.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import RequestManager, { ReviewInputError, ReviewLinkRateLimitError, ReviewNotOpenError, ReviewRefusedError } from '../RequestManager';
import SqliteDatabaseProvider from '../../providers/SqliteDatabaseProvider';
import DATABASE_MIGRATIONS from '../../providers/databaseMigrations';
import type { ActorContext } from '../../context/ActorContext';
import type { ReviewRequestInput } from '../../types/Request';

const user = (username: string): ActorContext => ({ username, roles: ['reader'], isAuthenticated: username !== 'anonymous', signIn: { aal: 2 }, ipAddress: '192.0.2.10' }) as never;
const pat = user('pat');
const dana = user('dana');
const other = user('other');
const anon = user('anonymous');

let sent: Array<{ to: string; subject: string; text: string }> = [];
let failMail = false;

describe.each([true, false])('RequestManager private links (#3451), database encrypted: %s', (encrypted) => {
  let dir: string;
  let provider: SqliteDatabaseProvider;
  let rm: RequestManager;
  let settings: Record<string, unknown>;
  let audited: Array<Record<string, unknown>>;
  let bumped: string[];

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // Friday 2027-01-08, 10:00 UTC.
    vi.setSystemTime(new Date('2027-01-08T10:00:00.000Z'));
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reviews-3450-'));
    provider = new SqliteDatabaseProvider(path.join(dir, 'ngdpbase.db'), encrypted ? randomBytes(16).toString('hex') : '', DATABASE_MIGRATIONS);
    sent = [];
    failMail = false;
    audited = [];
    bumped = [];
    settings = {
      'ngdpbase.application.base-url': 'https://site.example.test',
      'ngdpbase.permissions.definitions': {
        'maintenance-handle': { description: 'Handle maintenance requests' },
        'maintenance-lead': { description: 'Lead maintenance' },
        'board-decide': { description: 'Decide board requests' }
      },
      'ngdpbase.addons.maintenance.routing': {
        board: { handler: { 'email-group': 'board@example.test' } }
      }
    };
    const grants = (s: { username: string }, a: string): boolean => {
      if (s.username === 'anonymous') return false;
      if (a === 'profile-manage') return true;
      if (a === 'maintenance-handle') return ['dana', 'lead'].includes(s.username);
      if (a === 'board-decide') return ['dana', 'lead', 'boardmember'].includes(s.username);
      return a === 'maintenance-lead' && s.username === 'lead';
    };
    const all: Record<string, unknown> = {
      ConfigurationManager: { getProperty: (k: string, d: unknown) => (k in settings ? settings[k] : d) },
      DatabaseManager: {
        isEnabled: () => true,
        // RequestManager's own requirement is #3409; this slice adds none.
        isEncrypted: () => true,
        getHandle: () => (provider as unknown as { handle: unknown }).handle
      },
      PolicyDecisionPoint: {
        decide: (s: { username: string }, r: { action: string }) => Promise.resolve(grants(s, r.action) ? { permit: true, applicable: true, reason: 'policy' } : { permit: false, applicable: true, reason: 'no_policy' }),
        permits: (s: { username: string }, a: string) => Promise.resolve(grants(s, a)),
        usersHolding: () => Promise.resolve(['dana'])
      },
      UserManager: {
        getUser: (n: string) => Promise.resolve(n === 'boardmember' ? { email: 'BOARD@example.test' } : {})
      },
      CacheManager: {
        bump: (topic: string) => {
          bumped.push(topic);
          return Promise.resolve('1');
        }
      },
      EmailManager: {
        sendTo: (_ctx: unknown, to: string, subject: string, text: string) => {
          if (failMail) return Promise.reject(new Error('mail failed'));
          sent.push({ to, subject, text });
          return Promise.resolve();
        }
      },
      NotificationManager: { createNotification: () => Promise.resolve('n1') },
      AuditManager: {
        logAuditEvent: (e: Record<string, unknown>) => {
          audited.push(e);
          return Promise.resolve('evt');
        },
        flushAuditQueue: () => Promise.resolve()
      }
    };
    rm = new RequestManager({ getManager: (n: string) => all[n] ?? null });
    await rm.initialize();
    rm.registerHandler('maintenance', 'maintenance.done', () => Promise.resolve({ summary: 'Done' }));
    rm.registerHandler('other', 'other.done', () => Promise.resolve({ summary: 'Done' }));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await provider.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const file = (ctx: ActorContext = pat, over: Partial<ReviewRequestInput> = {}) =>
    rm.fileRequest(ctx, {
      kind: 'maintenance.repair',
      subject: 'Unit 12B',
      summary: 'Fix the tap',
      details: { Room: 'Kitchen' },
      decidePermission: 'maintenance-handle',
      handlerId: 'maintenance.done',
      ...over
    });
  const db = () => (provider as unknown as { handle: { prepare(sql: string): { run(...args: unknown[]): unknown; get(...args: unknown[]): unknown; all(...args: unknown[]): unknown[] } } }).handle;
  const outsider = async (over: Partial<ReviewRequestInput> = {}) => {
    const before = sent.length;
    const r = await file(anon, { outsiderEmail: 'visitor@example.test', ...over });
    await vi.waitFor(() => expect(sent.length).toBe(before + 1));
    return r;
  };
  const token = (mail = sent[sent.length - 1]): string => {
    const match = /https:\/\/site\.example\.test\/request-link\/([A-Za-z0-9_-]+)/.exec(mail?.text ?? '');
    if (!match) throw new Error('No private link in email');
    return match[1];
  };

  test('emails one long link, stores only its hash and opens only its own request', async () => {
    const a = await outsider();
    const link = token();
    expect(sent[0].to).toBe('visitor@example.test');
    expect(link.length).toBeGreaterThanOrEqual(43);
    expect(sent[0].text).not.toContain('Fix the tap');
    const b = await outsider({ subject: 'Another request', summary: 'Another summary' });
    expect(token()).not.toBe(link);

    const stored = JSON.stringify(db().prepare('SELECT * FROM review_requests').all());
    expect(stored).not.toContain(link);
    expect(stored).toContain(createHash('sha256').update(link).digest('hex'));
    expect(JSON.stringify(audited)).not.toContain(link);

    await rm.addNote(dana, a.id, 'Internal reviewer note');
    await rm.reply(dana, a.id, 'When can we come?');
    await rm.reply(dana, b.id, 'Reply on the other request');
    const view = await rm.viewByLink(anon, link);
    expect(view?.request.id).toBe(a.id);
    expect(view?.isDecider).toBe(false);
    expect(view?.canDecide).toBe(false);
    const text = JSON.stringify(view);
    expect(text).toContain('When can we come?');
    expect(text).not.toContain('Internal reviewer note');
    expect(text).not.toContain('Reply on the other request');

    expect(await rm.viewByLink(anon, 'x'.repeat(43))).toBeNull();
    expect(await rm.viewByLink(anon, a.id)).toBeNull();
  });

  test('sends no private link unless the filing add-on gives an address, and refuses a bad address', async () => {
    await file(anon);
    await rm.fileRequest(pat, {
      kind: 'maintenance.repair',
      subject: 'Signed in',
      summary: 'Signed in',
      decidePermission: 'maintenance-handle',
      handlerId: 'maintenance.done'
    });
    expect(sent).toEqual([]);
    await expect(file(anon, { outsiderEmail: 'not an address' })).rejects.toBeInstanceOf(ReviewInputError);
    expect(db().prepare('SELECT id FROM review_requests').all()).toHaveLength(2);
  });

  test('replies and withdraws through the link', async () => {
    const a = await outsider();
    const link = token();
    await rm.transitionStatus(dana, a.id, 'waiting-on-requester');
    await rm.replyByLink(anon, link, 'On Tuesday');
    const handled = await rm.viewPersonal(dana, a.id);
    expect(handled?.request.status).toBe('in-progress');
    expect(handled?.request.history?.some((h) => h.sharedReply && h.note === 'On Tuesday')).toBe(true);

    await rm.withdrawByLink(anon, link, 'No longer needed');
    expect((await rm.get(dana, a.id))?.status).toBe('withdrawn');
    expect(await rm.viewByLink(anon, link)).toBeNull();
    await expect(rm.replyByLink(anon, link, 'Too late')).rejects.toBeInstanceOf(ReviewNotOpenError);
  });

  test.each([
    ['approved', true],
    ['resolved', true],
    ['closed', false],
    ['withdrawn', false],
    ['rejected', false]
  ])('after %s the link works: %s', async (status, works) => {
    const a = await outsider();
    const link = token();
    db().prepare('UPDATE review_requests SET status = ? WHERE id = ?').run(status, a.id);
    expect((await rm.viewByLink(anon, link)) !== null).toBe(works);
    if (!works) {
      await expect(rm.replyByLink(anon, link, 'Hello')).rejects.toBeInstanceOf(ReviewNotOpenError);
      await expect(rm.withdrawByLink(anon, link)).rejects.toBeInstanceOf(ReviewNotOpenError);
      await expect(rm.resendLink(dana, a.id)).rejects.toBeInstanceOf(ReviewNotOpenError);
    }
  });

  test('resends only to the original address and replaces the old link', async () => {
    const a = await outsider();
    const first = token();
    await expect(rm.resendLink(other, a.id)).rejects.toBeInstanceOf(ReviewRefusedError);
    expect(await rm.resendLink(dana, a.id)).toBe(true);
    const second = token();
    expect(second).not.toBe(first);
    expect(sent[sent.length - 1].to).toBe('visitor@example.test');
    expect(await rm.viewByLink(anon, first)).toBeNull();
    expect((await rm.viewByLink(anon, second))?.request.id).toBe(a.id);

    await rm.requestLinkResend(anon, a.id, 'stranger@example.test');
    expect(sent).toHaveLength(2);
    await rm.requestLinkResend(anon, a.id, 'VISITOR@example.test');
    expect(sent).toHaveLength(3);
    const third = token();

    failMail = true;
    expect(await rm.resendLink(dana, a.id)).toBe(false);
    failMail = false;
    expect((await rm.viewByLink(anon, third))?.request.id).toBe(a.id);

    const history = (await rm.viewPersonal(dana, a.id))?.request.history ?? [];
    expect(history.some((h) => h.actionType === 'SendAction' && h.actionStatus === 'FailedActionStatus')).toBe(true);
    expect(JSON.stringify(history)).not.toContain(third);

    for (let i = 0; i < 3; i++) await rm.resendLink(dana, a.id).catch((err: unknown) => err);
    await expect(rm.resendLink(dana, a.id)).rejects.toBeInstanceOf(ReviewLinkRateLimitError);
  });

  test('refuses a client after too many attempts until the window ends', async () => {
    const a = await outsider();
    const link = token();
    let refused = false;
    for (let i = 0; i < 100; i++) {
      try {
        await rm.viewByLink(anon, 'y'.repeat(43));
      } catch (err) {
        expect(err).toBeInstanceOf(ReviewLinkRateLimitError);
        refused = true;
        break;
      }
    }
    expect(refused).toBe(true);
    await expect(rm.viewByLink(anon, link)).rejects.toBeInstanceOf(ReviewLinkRateLimitError);
    const elsewhere = { ...anon, ipAddress: '192.0.2.99' } as ActorContext;
    expect((await rm.viewByLink(elsewhere, link))?.request.id).toBe(a.id);
    vi.setSystemTime(new Date('2027-01-08T11:00:00.000Z'));
    expect((await rm.viewByLink(anon, link))?.request.id).toBe(a.id);
  });

  test('over HTTP, a signed-out visitor views, replies to and withdraws only the linked request', async () => {
    const a = await outsider({ subject: '<b>Unit 12B</b>' });
    const link = token();
    await rm.addNote(dana, a.id, 'Internal reviewer note');

    let current: ActorContext = anon;
    const engine = { getManager: (n: string) => (n === 'RequestManager' ? rm : null) };
    const routes = new WikiRoutes(engine);
    vi.spyOn(routes as never, 'createWikiContext').mockImplementation(() => ({ userContext: current, holdsPermission: () => Promise.resolve(false) }));
    vi.spyOn(routes as never, 'permitted').mockImplementation(async () => current === dana);
    vi.spyOn(routes, 'getCommonTemplateData').mockResolvedValue({});
    vi.spyOn(routes, 'renderError').mockImplementation(async (_req, res, status) => {
      res.status(status).send('Error');
    });

    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use((req, _res, next) => {
      Object.assign(req, { userContext: current, session: { csrfToken: 'csrf-value' } });
      next();
    });
    app.engine('ejs', (file: string, options: object, cb: (err: Error | null, html?: string) => void) => {
      try {
        const source = fs.readFileSync(file, 'utf8').replace("<%- include('header', { pageName: '' }) %>", '').replace("<%- include('footer') %>", '');
        cb(null, ejs.render(source, options));
      } catch (err) {
        cb(err as Error);
      }
    });
    app.set('views', path.join(process.cwd(), 'views'));
    app.set('view engine', 'ejs');
    app.use(signedOutWriteGate(engine));
    app.get('/request-link/:token', (q, z) => void routes.requestLinkPage(q, z));
    app.post('/request-link/:token/reply', (q, z) => void routes.changeRequestByLink(q, z, 'reply'));
    app.post('/request-link/:token/withdraw', (q, z) => void routes.changeRequestByLink(q, z, 'withdraw'));
    app.get('/request-link-resend', (q, z) => void routes.requestLinkResendPage(q, z));
    app.post('/request-link-resend', (q, z) => void routes.requestLinkResend(q, z));
    app.get('/requests/:id', (q, z) => void routes.personalRequestPage(q, z));
    app.post('/requests/:id/resend-link', (q, z) => void routes.resendRequestLink(q, z));

    const page = await request(app).get('/request-link/' + link);
    expect(page.status).toBe(200);
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.headers['referrer-policy']).toBe('no-referrer');
    expect(page.text).toContain('&lt;b&gt;Unit 12B&lt;/b&gt;');
    expect(page.text).not.toContain('Internal reviewer note');
    expect(page.text).toContain('/request-link/' + link + '/reply');
    expect(page.text).toContain('name="_csrf" value="csrf-value"');
    expect(page.text).not.toMatch(/\son[a-z]+\s*=/i);
    expect((await request(app).get('/request-link/' + a.id)).status).toBe(404);

    const reply = await request(app)
      .post('/request-link/' + link + '/reply')
      .type('form')
      .send({ note: 'Tuesday works' });
    expect(reply.status).toBe(302);
    expect(reply.headers.location).toBe('/request-link/' + link + '?done=replied');
    expect((await request(app).get(reply.headers.location)).text).toContain('Tuesday works');

    current = dana;
    const handlerPage = await request(app).get('/requests/' + a.id);
    expect(handlerPage.text).toContain('/requests/' + a.id + '/resend-link');
    const resent = await request(app).post('/requests/' + a.id + '/resend-link');
    expect(resent.headers.location).toBe('/requests/' + a.id + '?done=link-sent');
    current = anon;
    expect((await request(app).get('/request-link/' + link)).status).toBe(404);
    const second = token();

    const recovery = await request(app).get('/request-link-resend?id=' + a.id);
    expect(recovery.status).toBe(200);
    expect(recovery.text).toContain('type="email"');
    const wrong = await request(app).post('/request-link-resend').type('form').send({ id: a.id, email: 'stranger@example.test' });
    const right = await request(app).post('/request-link-resend').type('form').send({ id: a.id, email: 'visitor@example.test' });
    expect(wrong.status).toBe(200);
    expect(right.status).toBe(200);
    expect(right.text).toBe(wrong.text);
    expect((await request(app).get('/request-link/' + second)).status).toBe(404);

    const third = token();
    const withdrawn = await request(app)
      .post('/request-link/' + third + '/withdraw')
      .type('form')
      .send({});
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.text).toContain('Request withdrawn');
    expect((await rm.get(dana, a.id))?.status).toBe('withdrawn');
    expect((await request(app).get('/request-link/' + third)).status).toBe(404);

    let status = 0;
    for (let i = 0; i < 100 && status !== 429; i++) status = (await request(app).get('/request-link/' + third)).status;
    expect(status).toBe(429);
  });
});
