/**
 * RequestManager slice 7 (#3033, slice 7 of #2227): each email a request sends
 * leaves a schema.org SendAction row, sent or failed; Resend sends the generic
 * notice again to the current email group and records that result too.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import RequestManager, { ReviewInputError, ReviewNotOpenError, ReviewRefusedError } from '../RequestManager';
import SqliteDatabaseProvider from '../../providers/SqliteDatabaseProvider';
import DATABASE_MIGRATIONS from '../../providers/databaseMigrations';
import EmailManager from '../EmailManager';
import type { ActorContext } from '../../context/ActorContext';

const user = (username: string, roles = ['reader']): ActorContext => ({ username, roles, isAuthenticated: true, signIn: { aal: 2 }, ipAddress: '192.0.2.10' }) as never;
const filer = user('private-filer-pat');

describe.each([true, false])('RequestManager email results and Resend (#3033), database encrypted: %s', (encrypted) => {
  let dir: string;
  let provider: SqliteDatabaseProvider;
  let rm: RequestManager;
  let mails: Array<{ to: string; subject: string; text: string }>;
  let audited: Array<Record<string, unknown>>;
  let fail: boolean;
  let hold: Promise<void> | null;
  let all: Record<string, unknown>;
  let settings: Record<string, unknown>;

  const input = (kind = 'maintenance.board'): never => ({
    kind,
    subject: 'Unit 12B',
    summary: 'Fix the leaking tap for Pat Lee',
    details: { Name: 'Pat Lee', Phone: '555-0142' },
    decidePermission: 'maintenance-handle',
    handlerId: 'maintenance.done'
  }) as never;

  const emails = async (id: string) => (await rm.getHistory(user('dana'), id)).filter((h) => h.actionType === 'SendAction');
  const settled = async (id: string, count: number): Promise<void> => {
    await vi.waitFor(async () => { expect(await emails(id)).toHaveLength(count); });
  };

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reviews-3033-'));
    provider = new SqliteDatabaseProvider(path.join(dir, 'ngdpbase.db'), encrypted ? randomBytes(16).toString('hex') : '', DATABASE_MIGRATIONS);
    mails = [];
    audited = [];
    fail = false;
    hold = null;
    settings = {
      'ngdpbase.permissions.definitions': {
        'maintenance-handle': { description: 'Handle maintenance requests' },
        'review-email-resent': { description: 'Email resent', grantable: false, audit: { 'on-failure': 'continue' } }
      },
      'ngdpbase.addons.maintenance.routing': {
        board: { handler: { 'email-group': 'board@example.test' } },
        other: { handler: { 'email-group': 'other@example.test' } }
      }
    };
    const grants = (s: { username: string }, a: string): boolean => s.username === 'dana' && a === 'maintenance-handle';
    all = {
      ConfigurationManager: { getProperty: (k: string, d: unknown) => (k in settings ? settings[k] : d) },
      DatabaseManager: {
        isEnabled: () => true,
        // RequestManager's own requirement is #3409; this slice adds none.
        isEncrypted: () => true,
        getHandle: () => (provider as unknown as { handle: unknown }).handle
      },
      PolicyDecisionPoint: {
        decide: (s: { username: string }, r: { action: string }) => Promise.resolve(
          grants(s, r.action) ? { permit: true, applicable: true, reason: 'policy' } : { permit: false, applicable: true, reason: 'no_policy' }),
        permits: (s: { username: string }, a: string) => Promise.resolve(grants(s, a)),
        usersHolding: () => Promise.resolve(['dana'])
      },
      NotificationManager: { createNotification: () => Promise.resolve('n1') },
      EmailManager: {
        sendTo: async (_ctx: unknown, to: string, subject: string, text: string) => {
          mails.push({ to, subject, text });
          const failing = fail;
          if (hold) await hold;
          if (failing) throw new Error('SMTP rejected board@example.test for Pat Lee');
        }
      },
      AuditManager: {
        logAuditEvent: (e: Record<string, unknown>) => { audited.push(e); return Promise.resolve('evt'); },
        flushAuditQueue: () => Promise.resolve()
      }
    };
  });

  afterEach(async () => {
    await provider.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function start(): Promise<void> {
    rm = new RequestManager({ getManager: (n: string) => all[n] ?? null });
    await rm.initialize();
    rm.registerHandler('maintenance', 'maintenance.done', () => Promise.resolve({ summary: 'Done' }));
  }

  test('a sent email leaves one completed SendAction row and changes no status', async () => {
    await start();
    const statusChanges: unknown[] = [];
    rm.registerHandler('maintenance', 'maintenance.done', () => Promise.resolve({ summary: 'Done' }), (c) => { statusChanges.push(c); });
    const filed = await rm.fileRequest(filer, input());
    await settled(filed.id, 1);
    expect(mails).toHaveLength(1);
    expect((await emails(filed.id))[0]).toMatchObject({
      requestId: filed.id,
      actionType: 'SendAction',
      actionStatus: 'CompletedActionStatus',
      fromStatus: 'new',
      toStatus: 'new',
      actor: 'private-filer-pat',
      note: 'Email notice sent.'
    });
    expect((await rm.get(user('dana'), filed.id))?.status).toBe('new');
    expect(statusChanges).toEqual([]);
  });

  test('a failed send leaves a failed row; Resend sends again and records the new result', async () => {
    await start();
    fail = true;
    const filed = await rm.fileRequest(filer, input());
    await settled(filed.id, 1);
    expect((await emails(filed.id))[0]).toMatchObject({
      actionStatus: 'FailedActionStatus',
      note: 'Email notice failed: the email could not be sent.'
    });

    const again = await rm.resendEmail(user('dana'), filed.id);
    expect(again.actionStatus).toBe('FailedActionStatus');
    fail = false;
    const sent = await rm.resendEmail(user('dana'), filed.id);
    expect(sent).toMatchObject({ actionType: 'SendAction', actionStatus: 'CompletedActionStatus', actor: 'dana', note: 'Email notice resent.' });
    expect(mails.map((m) => m.to)).toEqual(['board@example.test', 'board@example.test', 'board@example.test']);
    expect((await emails(filed.id)).map((h) => h.actionStatus)).toEqual(['FailedActionStatus', 'FailedActionStatus', 'CompletedActionStatus']);
    expect(JSON.stringify(await emails(filed.id))).not.toMatch(/Pat Lee|board@example|SMTP/);

    const events = audited.filter((e) => e.eventType === 'review-email-resent');
    expect(events).toHaveLength(2);
    expect(JSON.stringify(events)).toContain('dana');
    expect(JSON.stringify(events)).not.toMatch(/Pat Lee|12B|board@example/);
  });

  test('neither the first email nor a resend carries the request\'s personal details', async () => {
    await start();
    const filed = await rm.fileRequest(filer, input());
    await settled(filed.id, 1);
    await rm.forward(user('dana'), filed.id, { 'email-group': 'other@example.test' }, 'Private forwarding note');
    await settled(filed.id, 2);
    await rm.resendEmail(user('dana'), filed.id);
    expect(mails).toHaveLength(3);
    expect(mails.map((m) => m.to)).toEqual(['board@example.test', 'other@example.test', 'other@example.test']);
    for (const m of mails) {
      for (const secret of ['Unit 12B', '12B', 'Pat Lee', 'leaking', '555-0142', 'private-filer-pat', 'Private forwarding note']) {
        expect(m.subject).not.toContain(secret);
        expect(m.text).not.toContain(secret);
      }
    }
    expect(mails[2]).toEqual(mails[1]);
  });

  test('a missing EmailManager is a failed row, and Resend works once email is back', async () => {
    const mail = all.EmailManager;
    delete all.EmailManager;
    await start();
    const filed = await rm.fileRequest(filer, input());
    await settled(filed.id, 1);
    expect((await emails(filed.id))[0]).toMatchObject({ actionStatus: 'FailedActionStatus', note: 'Email notice failed: email is not available.' });
    all.EmailManager = mail;
    expect((await rm.resendEmail(user('dana'), filed.id)).actionStatus).toBe('CompletedActionStatus');
  });

  test('Resend sends a needed notice for an older request that has no email row', async () => {
    await start();
    const filed = await rm.fileRequest(filer, input());
    await settled(filed.id, 1);
    (provider as unknown as { handle: { prepare(sql: string): { run(...p: unknown[]): unknown } } }).handle
      .prepare("DELETE FROM review_request_history WHERE request_id = ? AND action_type = 'SendAction'").run(filed.id);
    expect((await rm.resendEmail(user('dana'), filed.id)).actionStatus).toBe('CompletedActionStatus');
    expect(await emails(filed.id)).toHaveLength(1);
  });

  test('someone without the request permission cannot resend, even as an administrator', async () => {
    await start();
    const filed = await rm.fileRequest(filer, input());
    await settled(filed.id, 1);
    await expect(rm.resendEmail(user('ann', ['admin']), filed.id)).rejects.toBeInstanceOf(ReviewRefusedError);
    expect(mails).toHaveLength(1);
    expect(await emails(filed.id)).toHaveLength(1);
    expect(audited.filter((e) => e.eventType === 'review-email-resent')).toEqual([]);
  });

  test('Resend is refused for a closed request, a removed address, or a request not routed to email', async () => {
    await start();
    const plain = await rm.fileRequest(filer, input('maintenance.repair'));
    await expect(rm.resendEmail(user('dana'), plain.id)).rejects.toBeInstanceOf(ReviewInputError);
    expect(await emails(plain.id)).toEqual([]);

    const filed = await rm.fileRequest(filer, input());
    await settled(filed.id, 1);
    const routing = settings['ngdpbase.addons.maintenance.routing'];
    settings['ngdpbase.addons.maintenance.routing'] = {};
    await expect(rm.resendEmail(user('dana'), filed.id)).rejects.toBeInstanceOf(ReviewInputError);
    settings['ngdpbase.addons.maintenance.routing'] = routing;

    await rm.decide(user('dana'), filed.id, 'reject');
    await expect(rm.resendEmail(user('dana'), filed.id)).rejects.toBeInstanceOf(ReviewNotOpenError);
    await expect(rm.resendEmail(user('dana'), 'missing')).rejects.toBeInstanceOf(ReviewNotOpenError);
    expect(mails).toHaveLength(1);
  });

  test('filing does not wait for the email, and Resend waits for the earlier send so the rows stay in order', async () => {
    await start();
    let release!: () => void;
    hold = new Promise<void>((r) => { release = r; });
    fail = true;
    const filed = await rm.fileRequest(filer, input());
    expect(await emails(filed.id)).toEqual([]);
    const resend = rm.resendEmail(user('dana'), filed.id);
    // Other actions on the request are not held up by a slow email.
    await rm.addNote(user('dana'), filed.id, 'Looking into it');
    fail = false;
    hold = null;
    release();
    await resend;
    const rows = await emails(filed.id);
    expect(rows).toHaveLength(2);
    expect(rows[0].note).toBe('Email notice failed: the email could not be sent.');
    expect(rows[1].note).toBe('Email notice resent.');
  });

  test('the real EmailManager records both outcomes without changing other senders', async () => {
    const sent: Array<{ to: string; subject: string; text?: string }> = [];
    let broken = true;
    const manager = new EmailManager({ getManager: () => null });
    (manager as unknown as { provider: unknown }).provider = {
      send: (m: { to: string; subject: string; text?: string }) => {
        if (broken) return Promise.reject(new Error('relay down'));
        sent.push(m);
        return Promise.resolve();
      }
    };
    all.EmailManager = manager;
    await start();
    const filed = await rm.fileRequest(filer, input());
    await settled(filed.id, 1);
    broken = false;
    await rm.resendEmail(user('dana'), filed.id);
    expect((await emails(filed.id)).map((h) => h.actionStatus)).toEqual(['FailedActionStatus', 'CompletedActionStatus']);
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent)).not.toMatch(/Pat Lee|12B|555-0142/);
  });
});
