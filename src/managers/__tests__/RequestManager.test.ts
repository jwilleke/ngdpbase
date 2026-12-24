/**
 * RequestManager (#2072): requests filed by add-ons, decided by the holders of
 * a permission, carried out by the add-on's handler.
 *
 * The store is a real SQLCipher database (SqliteDatabaseProvider with the core
 * ledger) in a per-test mkdtemp folder, removed afterwards (never a data/
 * tree). The PDP, notifications, configuration and the audit sink are
 * stand-ins.
 *
 * Sabotaged once each (then restored), and the named test went red:
 * - listOpen's PDP check (pushed every row): "only a decider sees it";
 * - decide's requireDecider (skipped): "a non-decider cannot decide";
 * - the usersHolding target list (sent targetUsers: []): "tells the holders";
 * - the handler call passing a system context instead of ctx: "runs the handler with the decider's context";
 * - the failure write in decide (also set the status approved): "a failing handler leaves it open";
 * - the encryption check in initialize (opened an unencrypted database): "refuses an unencrypted database";
 * - registerHandler's owner check (removed): "only its own prefix";
 * - the KeyedSerial key in decide (a fresh key per call): "two approvals at once run the handler once";
 * - the audit record on approve (removed): "records filed and approved";
 * - the notice's message (back to the summary): "the notice names only the kind";
 * - the failure log line (with the reason again): "the log line for a failed handler".
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import RequestManager, {
  ReviewHandlerFailedError, ReviewInputError, ReviewNotOpenError, ReviewRefusedError, ReviewsUnavailableError
} from '../RequestManager';
import SqliteDatabaseProvider from '../../providers/SqliteDatabaseProvider';
import DATABASE_MIGRATIONS from '../../providers/databaseMigrations';
import { buildAddonHost } from '../../utils/addonHost';
import logger from '../../utils/logger';
import type { ActorContext } from '../../context/ActorContext';

interface Subj { username: string; isAuthenticated: boolean; roles: string[]; ipAddress?: string }
const user = (username: string): ActorContext => ({ username, roles: ['reader'], isAuthenticated: true, signIn: { aal: 2 }, ipAddress: '192.0.2.10' }) as never;
const anonymous: ActorContext = { username: 'anonymous', roles: ['anonymous'], isAuthenticated: false } as never;

const DEFINITIONS = {
  'user-create': { description: 'Create accounts' },
  'admin-system': { description: 'Run the site' },
  'job-failed': { description: 'A job failed', grantable: false }
};

describe('RequestManager (#2072)', () => {
  let dir: string;
  // The provider's shape as this test uses it (the class's own type is not seen by lint from tests).
  let provider: { handle: { prepare(sql: string): { run(...a: unknown[]): unknown; get(...a: unknown[]): unknown; all(...a: unknown[]): unknown[] } }; storage(): { encrypted: boolean }; close(): Promise<void> | void } | null;
  let key: string;
  let grants: Record<string, Set<string>>;
  let notices: Array<{ title: string; message: string; targetUsers: string[] }>;
  let audited: Array<Record<string, unknown>>;
  let settings: Record<string, unknown>;
  let rm: RequestManager;

  const managers = (): Record<string, unknown> => ({
    ConfigurationManager: { getProperty: (k: string, d: unknown) => (k in settings ? settings[k] : d) },
    DatabaseManager: {
      isEnabled: () => provider !== null,
      isEncrypted: () => provider?.storage().encrypted ?? false,
      getHandle: () => provider.handle
    },
    PolicyDecisionPoint: {
      decide: (s: Subj, r: { action: string }) => Promise.resolve(
        grants[s.username]?.has(r.action) ? { permit: true, applicable: true, reason: 'policy' } : { permit: false, applicable: true, reason: 'no_policy' }),
      permits: (s: Subj, a: string) => Promise.resolve(Boolean(grants[s.username]?.has(a))),
      usersHolding: (a: string) => Promise.resolve(Object.keys(grants).filter((u) => grants[u].has(a)))
    },
    NotificationManager: { createNotification: (n: { title: string; message: string; targetUsers: string[] }) => { notices.push(n); return Promise.resolve('n1'); } },
    AuditManager: {
      logAuditEvent: (e: Record<string, unknown>) => { audited.push(e); return Promise.resolve('evt'); },
      flushAuditQueue: () => Promise.resolve()
    }
  });

  const build = async (): Promise<RequestManager> => {
    const all = managers();
    const manager = new RequestManager({ getManager: (n: string) => all[n] ?? null });
    await manager.initialize();
    return manager;
  };

  const input = (over: Record<string, unknown> = {}): never => ({
    kind: 'accommodation.new-owner',
    subject: 'Unit 12B',
    summary: 'Add Pat Lee as an owner of unit 12B',
    details: { Name: 'Pat Lee', Email: 'pat-marker-7781@example.test' },
    decidePermission: 'user-create',
    handlerId: 'accommodation.new-owner',
    ...over
  }) as never;

  const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reviews-2072-'));
    key = randomBytes(16).toString('hex');
    provider = new SqliteDatabaseProvider(path.join(dir, 'ngdpbase.db'), key, DATABASE_MIGRATIONS);
    grants = { dana: new Set(['user-create']), root: new Set(['admin-system']), ann: new Set() };
    notices = [];
    audited = [];
    settings = { 'ngdpbase.permissions.definitions': DEFINITIONS };
    rm = await build();
    rm.registerHandler('accommodation', 'accommodation.new-owner', () => Promise.resolve({ summary: 'Account created and invitation sent' }));
  });

  afterEach(async () => {
    await provider?.close();
    // Only this test's own mkdtemp folder.
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('who sees and decides', () => {
    test('only a decider sees it in listOpen, and only a decider may get it', async () => {
      const filed = await rm.fileRequest(anonymous, input());
      expect((await rm.listOpen(user('dana'))).map((r) => r.id)).toEqual([filed.id]);
      expect(await rm.listOpen(user('ann'))).toEqual([]);
      expect(await rm.listOpen(user('root'))).toEqual([]); // admin-system is not user-create: a permission decides, not a role
      expect((await rm.get(user('dana'), filed.id))?.subject).toBe('Unit 12B');
      await expect(rm.get(user('ann'), filed.id)).rejects.toBeInstanceOf(ReviewRefusedError);
    });

    test('a non-decider cannot decide: refused, nothing changed, no handler run', async () => {
      const run = vi.fn(() => Promise.resolve({ summary: 'done' }));
      rm.registerHandler('accommodation', 'accommodation.new-owner', run);
      const filed = await rm.fileRequest(anonymous, input());
      await expect(rm.decide(user('ann'), filed.id, 'approve')).rejects.toBeInstanceOf(ReviewRefusedError);
      expect(run).not.toHaveBeenCalled();
      expect((await rm.get(user('dana'), filed.id))?.status).toBe('new');
    });

    test('a request names a permission the site grants, never an unknown or ungrantable one', async () => {
      await expect(rm.fileRequest(anonymous, input({ decidePermission: 'owner' }))).rejects.toBeInstanceOf(ReviewInputError);
      await expect(rm.fileRequest(anonymous, input({ decidePermission: 'job-failed' }))).rejects.toBeInstanceOf(ReviewInputError);
    });
  });

  test('a request from the anonymous subject (spelt Anonymous) is filed by "anonymous"', async () => {
    const filed = await rm.fileRequest({ username: 'Anonymous', roles: ['anonymous'], isAuthenticated: false }, input());
    expect(filed.filedBy).toBe('anonymous');
  });

  describe('notifying', () => {
    test('tells the holders of the permission when it is filed', async () => {
      await rm.fileRequest(anonymous, input());
      await tick();
      expect(notices).toHaveLength(1);
      expect(notices[0].targetUsers).toEqual(['dana']);
      expect(notices[0].message).toContain('/reviews');
    });

    test('the notice names only the kind: no subject, summary or details (notifications are stored in the clear)', async () => {
      await rm.fileRequest(anonymous, input());
      await tick();
      const text = JSON.stringify(notices);
      expect(text).toContain('accommodation.new-owner');
      for (const value of ['Unit 12B', 'Pat Lee', 'pat-marker-7781', 'Add Pat Lee']) expect(text).not.toContain(value);
    });

    test('nobody holding it is log-only: no notice to everyone', async () => {
      grants = { ann: new Set() };
      await rm.fileRequest(anonymous, input());
      await tick();
      expect(notices).toEqual([]);
    });
  });

  describe('deciding', () => {
    test('approve runs the handler with the decider\'s context and records its summary', async () => {
      const seen: ActorContext[] = [];
      rm.registerHandler('accommodation', 'accommodation.new-owner', (_req, ctx) => { seen.push(ctx); return Promise.resolve({ summary: 'Account created and invitation sent' }); });
      const filed = await rm.fileRequest(anonymous, input());
      const dana = user('dana');
      const approved = await rm.decide(dana, filed.id, 'approve', 'Checked the deed');
      expect(seen).toEqual([dana]);
      expect(seen[0]).toBe(dana);
      expect(approved.status).toBe('closed');
      expect(approved.outcome).toBe('Account created and invitation sent');
      expect(approved.decidedBy).toBe('dana');
      expect(approved.note).toBe('Checked the deed');
      expect(await rm.listOpen(dana)).toEqual([]);
    });

    test('a failing handler leaves it open with the reason, and a later approval completes it', async () => {
      let fail = true;
      rm.registerHandler('accommodation', 'accommodation.new-owner', () =>
        (fail ? Promise.reject(new Error('Email is not working, so no invitation was sent')) : Promise.resolve({ summary: 'Invitation sent' })));
      const filed = await rm.fileRequest(anonymous, input());
      const err = await rm.decide(user('dana'), filed.id, 'approve').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ReviewHandlerFailedError);
      expect((err as ReviewHandlerFailedError).reason).toBe('Email is not working, so no invitation was sent');
      const open = (await rm.listOpen(user('dana')))[0];
      expect(open.status).toBe('approved');
      expect(open.failure).toBe('Email is not working, so no invitation was sent');
      expect(open.failedAt).toEqual(expect.any(String));
      fail = false;
      const approved = await rm.decide(user('dana'), filed.id, 'approve');
      expect(approved.status).toBe('closed');
      expect(approved.failure).toBeNull();
    });

    test('the log line for a failed handler carries ids and names, never the reason', async () => {
      const lines: string[] = [];
      const spy = vi.spyOn(logger, 'error').mockImplementation(((m: string) => { lines.push(String(m)); return logger; }) as never);
      try {
        rm.registerHandler('accommodation', 'accommodation.new-owner', () => Promise.reject(new Error('Pat Lee could not be reached')));
        const filed = await rm.fileRequest(anonymous, input());
        await rm.decide(user('dana'), filed.id, 'approve').catch(() => undefined);
      } finally {
        spy.mockRestore();
      }
      const line = lines.find((l) => l.includes('[RequestManager]'));
      expect(line).toContain('accommodation.new-owner');
      expect(line).not.toContain('Pat Lee');
    });

    test('an add-on that is not running leaves the request open, saying so', async () => {
      const filed = await rm.fileRequest(anonymous, input());
      rm.unregisterHandlers('accommodation');
      await expect(rm.decide(user('dana'), filed.id, 'approve')).rejects.toBeInstanceOf(ReviewHandlerFailedError);
      expect((await rm.get(user('dana'), filed.id))?.failure).toContain('not running');
    });

    test('reject runs no handler, closes it, and a second decision is refused', async () => {
      const run = vi.fn(() => Promise.resolve({ summary: 'done' }));
      rm.registerHandler('accommodation', 'accommodation.new-owner', run);
      const filed = await rm.fileRequest(anonymous, input());
      const rejected = await rm.decide(user('dana'), filed.id, 'reject', 'Not an owner');
      expect(rejected.status).toBe('rejected');
      expect(rejected.note).toBe('Not an owner');
      expect(run).not.toHaveBeenCalled();
      await expect(rm.decide(user('dana'), filed.id, 'approve')).rejects.toBeInstanceOf(ReviewNotOpenError);
      expect(run).not.toHaveBeenCalled();
    });

    test('two approvals at once run the handler once', async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const run = vi.fn(async () => { await gate; return { summary: 'done' }; });
      rm.registerHandler('accommodation', 'accommodation.new-owner', run);
      const filed = await rm.fileRequest(anonymous, input());
      const first = rm.decide(user('dana'), filed.id, 'approve');
      const second = rm.decide(user('dana'), filed.id, 'approve').catch((e: unknown) => e);
      await tick();
      release();
      expect((await first).status).toBe('closed');
      expect(await second).toBeInstanceOf(ReviewNotOpenError);
      expect(run).toHaveBeenCalledTimes(1);
    });
  });

  describe('audit', () => {
    test('records filed, approved, rejected and failed, with names and never the summary, details or note', async () => {
      const a = await rm.fileRequest(user('ann'), input());
      await rm.decide(user('dana'), a.id, 'approve', 'secret-note-123');
      const b = await rm.fileRequest(user('ann'), input());
      await rm.decide(user('dana'), b.id, 'reject');
      rm.registerHandler('accommodation', 'accommodation.new-owner', () => Promise.reject(new Error('Pat Lee could not be reached')));
      const c = await rm.fileRequest(user('ann'), input());
      await rm.decide(user('dana'), c.id, 'approve').catch(() => undefined);

      expect(audited.map((e) => [e.eventType, e.user, e.resource])).toEqual([
        ['review-filed', 'ann', a.id],
        ['review-approved', 'dana', a.id],
        ['review-filed', 'ann', b.id],
        ['review-rejected', 'dana', b.id],
        ['review-filed', 'ann', c.id],
        ['review-failed', 'dana', c.id]
      ]);
      expect(audited[1].metadata).toMatchObject({ kind: 'accommodation.new-owner', handlerId: 'accommodation.new-owner', decidePermission: 'user-create' });
      expect(audited[5].result).toBe('failure');
      const text = JSON.stringify(audited);
      for (const value of ['Pat Lee', 'pat-marker-7781', 'Unit 12B', 'secret-note-123']) expect(text).not.toContain(value);
    });
  });

  describe('storage', () => {
    test('details are encrypted at rest: not in the file, and the file does not open without the key', async () => {
      await rm.fileRequest(anonymous, input());
      await provider.close();
      provider = null;
      const file = path.join(dir, 'ngdpbase.db');
      const bytes = Buffer.concat([file, `${file}-wal`].filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f)));
      expect(bytes.includes(Buffer.from('pat-marker-7781'))).toBe(false);
      expect(() => SqliteDatabaseProvider.readOnce(file, '', (db) => db.prepare('SELECT details FROM review_requests').all())).toThrow();
      const rows = SqliteDatabaseProvider.readOnce(file, key, (db) => db.prepare('SELECT details FROM review_requests').all()) as Array<{ details: string }>;
      expect(rows[0].details).toContain('pat-marker-7781');
    });

    test('refuses an unencrypted database: nothing is filed in the clear', async () => {
      await provider.close();
      provider = new SqliteDatabaseProvider(path.join(dir, 'plain.db'), '', DATABASE_MIGRATIONS);
      const plain = await build();
      expect(plain.getUnavailableReason()).toMatch(/not encrypted/);
      plain.registerHandler('accommodation', 'accommodation.new-owner', () => Promise.resolve({ summary: 'x' }));
      await expect(plain.fileRequest(anonymous, input())).rejects.toBeInstanceOf(ReviewsUnavailableError);
      const count = provider.handle.prepare('SELECT COUNT(*) AS n FROM review_requests').get() as { n: number };
      expect(count.n).toBe(0);
    });

    test('no application database: the door is closed and says why', async () => {
      await provider.close();
      provider = null;
      const none = await build();
      expect(none.getUnavailableReason()).toMatch(/ngdpbase\.database\.provider/);
      await expect(none.listOpen(user('dana'))).rejects.toBeInstanceOf(ReviewsUnavailableError);
    });

    test('a decided request past retention is removed; an open one is kept', async () => {
      const old = await rm.fileRequest(anonymous, input());
      await rm.decide(user('dana'), old.id, 'reject');
      const waiting = await rm.fileRequest(anonymous, input());
      provider.handle.prepare('UPDATE review_requests SET decided_at = ?, filed_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', old.id);
      provider.handle.prepare('UPDATE review_requests SET filed_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', waiting.id);
      settings['ngdpbase.reviews.retention-days'] = 30;
      await rm.fileRequest(anonymous, input());
      const ids = (provider.handle.prepare('SELECT id FROM review_requests').all() as Array<{ id: string }>).map((r) => r.id);
      expect(ids).not.toContain(old.id);
      expect(ids).toContain(waiting.id);
    });
  });

  describe('an add-on\'s own prefix', () => {
    test('registerHandler takes only the owner\'s prefix', () => {
      expect(() => rm.registerHandler('forms', 'accommodation.new-owner', () => Promise.resolve({ summary: 'x' }))).toThrow(/only its own review handlers/);
    });

    test('a kind outside the handler\'s add-on is refused', async () => {
      await expect(rm.fileRequest(anonymous, input({ kind: 'forms.submission' }))).rejects.toBeInstanceOf(ReviewInputError);
    });

    test('host.registerReviewHandler and host.reviews.fileRequest hold the add-on to its slug', async () => {
      const all = { ...managers(), ReviewManager: rm };
      const host = buildAddonHost('association', {}, undefined, { getManager: (n: string) => (all as Record<string, unknown>)[n] ?? null });
      expect(() => host.registerReviewHandler('accommodation.new-owner', () => Promise.resolve({ summary: 'x' }))).toThrow(/only its own review handlers/);
      await expect(host.reviews.fileRequest(anonymous, input())).rejects.toThrow(/may file only its own review requests/);
      host.registerReviewHandler('association.occupancy', () => Promise.resolve({ summary: 'Occupancy recorded' }));
      const filed = await host.reviews.fileRequest(anonymous, input({ kind: 'association.occupancy', handlerId: 'association.occupancy' }));
      expect((await host.reviews.decide(user('dana'), filed.id, 'approve')).outcome).toBe('Occupancy recorded');
    });
  });

  describe('deciding needs a live AAL2 sign-in (#3035)', () => {
    const withFacts = (facts: Record<string, unknown>): ActorContext => ({ username: 'dana', roles: ['reader'], isAuthenticated: true, ipAddress: '192.0.2.10', ...facts }) as never;

    test('an AAL1 session, a session with no recorded level, and no level at all are refused, and nothing is decided', async () => {
      for (const ctx of [withFacts({ signIn: { aal: 1 } }), withFacts({}), withFacts({ signIn: {} })]) {
        const filed = await rm.fileRequest(anonymous, input());
        const err = await rm.decide(ctx, filed.id, 'approve').catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ReviewRefusedError);
        expect((await rm.listOpen(user('dana'))).map((r) => r.id)).toContain(filed.id);
        await rm.decide(user('dana'), filed.id, 'reject');
      }
    });

    test('a bearer credential is refused even when it was minted at AAL2', async () => {
      const bearers = [
        withFacts({ viaToken: { id: 't2', name: 'agent', scopes: ['profile-manage'], aal: 2 } }),
        withFacts({ bearerWithoutLevel: true, signIn: { aal: 2 } })
      ];
      for (const ctx of bearers) {
        const filed = await rm.fileRequest(anonymous, input());
        await expect(rm.decide(ctx, filed.id, 'approve')).rejects.toBeInstanceOf(ReviewRefusedError);
        await expect(rm.decide(ctx, filed.id, 'reject')).rejects.toBeInstanceOf(ReviewRefusedError);
        await rm.decide(user('dana'), filed.id, 'reject');
      }
    });

    test('the add-on door reviews.decide is held to the same rule', async () => {
      const all = { ...managers(), ReviewManager: rm };
      const host = buildAddonHost('association', {}, undefined, { getManager: (n: string) => (all as Record<string, unknown>)[n] ?? null });
      host.registerReviewHandler('association.occupancy', () => Promise.resolve({ summary: 'Occupancy recorded' }));
      const filed = await host.reviews.fileRequest(anonymous, input({ kind: 'association.occupancy', handlerId: 'association.occupancy' }));
      await expect(host.reviews.decide(withFacts({ signIn: { aal: 1 } }), filed.id, 'approve')).rejects.toBeInstanceOf(ReviewRefusedError);
      await expect(host.reviews.decide(withFacts({ viaToken: { id: 't2', name: 'agent', scopes: [], aal: 2 } }), filed.id, 'approve')).rejects.toBeInstanceOf(ReviewRefusedError);
      expect((await host.reviews.decide(user('dana'), filed.id, 'approve')).outcome).toBe('Occupancy recorded');
    });

    test('an AAL2 browser session decides', async () => {
      const filed = await rm.fileRequest(anonymous, input());
      expect((await rm.decide(withFacts({ signIn: { aal: 2 } }), filed.id, 'approve')).status).toBe('closed');
    });
  });

  describe('slice 2 (#2799): statuses, transitions, history, priority and migration', () => {
    /** Bring a freshly filed request into any open status via legal steps. */
    async function requestInStatus(status: import('../RequestManager').RequestStatus): Promise<import('../RequestManager').ReviewRequest> {
      const filed = await rm.fileRequest(user('ann'), input());
      if (status === 'new') return filed;
      if (status === 'closed') {
        await rm.transitionStatus(user('dana'), filed.id, 'resolved');
        return rm.transitionStatus(user('dana'), filed.id, 'closed');
      }
      if (status === 'approved') {
        // Only decide approves; an approved request stays open when its handler fails.
        rm.registerHandler('accommodation', 'accommodation.new-owner', () => Promise.reject(new Error('Mail relay down')));
        await rm.decide(user('dana'), filed.id, 'approve').catch(() => undefined);
        rm.registerHandler('accommodation', 'accommodation.new-owner', () => Promise.resolve({ summary: 'Account created and invitation sent' }));
        const approved = await rm.get(user('dana'), filed.id);
        if (approved?.status !== 'approved') throw new Error('could not bring the request to approved');
        return approved;
      }
      return rm.transitionStatus(user('dana'), filed.id, status);
    }

    test('walks every allowed transition in ALLOWED_TRANSITIONS and refuses disallowed transitions', async () => {
      const { ALLOWED_TRANSITIONS, REQUEST_STATUSES, ReviewTransitionError, actionTypeForTransition } = await import('../RequestManager');

      for (const from of REQUEST_STATUSES) {
        for (const to of REQUEST_STATUSES) {
          if (from === to) continue;
          const req = await requestInStatus(from);
          // transitionStatus never approves and never closes an approved request: decide and its handler do.
          const allowed = ALLOWED_TRANSITIONS[from].includes(to) && to !== 'approved' && !(from === 'approved' && to === 'closed');
          if (allowed) {
            const moved = await rm.transitionStatus(user('dana'), req.id, to, { note: `step ${from}->${to}` });
            expect(moved.status).toBe(to);
            const history = await rm.getHistory(user('dana'), req.id);
            const last = history[history.length - 1];
            expect(last.actionType).toBe(actionTypeForTransition(to, from));
            expect(last.actionStatus).toBe('CompletedActionStatus');
            expect(last.fromStatus).toBe(from);
            expect(last.toStatus).toBe(to);
            expect(last.actor).toBe('dana');
            expect(last.note).toBe(`step ${from}->${to}`);
          } else if (ALLOWED_TRANSITIONS[from].length === 0) {
            await expect(rm.transitionStatus(user('dana'), req.id, to)).rejects.toBeInstanceOf(ReviewNotOpenError);
          } else {
            await expect(rm.transitionStatus(user('dana'), req.id, to)).rejects.toBeInstanceOf(ReviewTransitionError);
          }
        }
      }

      const fresh = await rm.fileRequest(anonymous, input());
      await expect(rm.transitionStatus(user('dana'), fresh.id, 'bogus' as unknown as import('../RequestManager').RequestStatus)).rejects.toBeInstanceOf(ReviewInputError);
    });

    test('escalate sets the escalated flag and appends InformAction without replacing status', async () => {
      const filed = await rm.fileRequest(user('ann'), input());
      await rm.transitionStatus(user('dana'), filed.id, 'in-progress');
      const escalated = await rm.escalate(user('dana'), filed.id, 'SLA nearing breach');
      expect(escalated.status).toBe('in-progress');
      expect(escalated.escalated).toBe(true);

      const history = await rm.getHistory(user('dana'), filed.id);
      expect(history.map((h) => h.actionType)).toEqual(['CreateAction', 'AssessAction', 'InformAction']);
      expect(history[2]).toMatchObject({
        actionType: 'InformAction',
        actionStatus: 'CompletedActionStatus',
        fromStatus: 'in-progress',
        toStatus: 'in-progress',
        note: 'SLA nearing breach'
      });

      await rm.decide(user('dana'), filed.id, 'reject');
      await expect(rm.escalate(user('dana'), filed.id)).rejects.toBeInstanceOf(ReviewNotOpenError);
    });

    test('addNote appends CommentAction, AssignAction and TransferAction and keeps notes encrypted at rest', async () => {
      const filed = await rm.fileRequest(user('ann'), input());
      const c = await rm.addNote(user('dana'), filed.id, 'Secret note about Pat Lee');
      const a = await rm.addNote(user('dana'), filed.id, 'Assigned to board', 'AssignAction');
      const t = await rm.addNote(user('dana'), filed.id, 'Forwarded to maintenance', 'TransferAction');
      expect(c.actionType).toBe('CommentAction');
      expect(a.actionType).toBe('AssignAction');
      expect(t.actionType).toBe('TransferAction');
      await expect(rm.addNote(user('dana'), filed.id, '   ')).rejects.toBeInstanceOf(ReviewInputError);
      const badAction: unknown = 'CreateAction';
      await expect(rm.addNote(user('dana'), filed.id, 'hi', badAction as 'CommentAction')).rejects.toBeInstanceOf(ReviewInputError);

      const loaded = await rm.get(user('dana'), filed.id);
      expect(loaded?.history?.map((h) => h.actionType)).toEqual(['CreateAction', 'CommentAction', 'AssignAction', 'TransferAction']);

      await provider.close();
      provider = null;
      const file = path.join(dir, 'ngdpbase.db');
      const bytes = Buffer.concat([file, `${file}-wal`].filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f)));
      expect(bytes.includes(Buffer.from('Secret note about Pat Lee'))).toBe(false);
    });

    test('withdraw lets the requester or a decider close with CancelAction and refuses others', async () => {
      const filed = await rm.fileRequest(user('ann'), input());
      await expect(rm.withdraw(user('root'), filed.id)).rejects.toBeInstanceOf(ReviewRefusedError);
      await expect(rm.withdraw(anonymous, filed.id)).rejects.toBeInstanceOf(ReviewRefusedError);

      const withdrawn = await rm.withdraw(user('ann'), filed.id, 'No longer needed');
      expect(withdrawn.status).toBe('withdrawn');
      expect(await rm.listOpen(user('dana'))).toEqual([]);

      const history = await rm.getHistory(user('dana'), filed.id);
      expect(history[history.length - 1]).toMatchObject({
        actionType: 'CancelAction',
        fromStatus: 'new',
        toStatus: 'withdrawn',
        actor: 'ann',
        note: 'No longer needed'
      });
    });

    test('HL7 FHIR RequestPriority defaults to routine, accepts all four codes and refuses unknown values', async () => {
      const def = await rm.fileRequest(anonymous, input());
      expect(def.priority).toBe('routine');
      expect((await rm.get(user('dana'), def.id))?.priority).toBe('routine');

      for (const priority of ['routine', 'urgent', 'asap', 'stat'] as const) {
        const filed = await rm.fileRequest(anonymous, input({ priority }));
        expect(filed.priority).toBe(priority);
        expect((await rm.get(user('dana'), filed.id))?.priority).toBe(priority);
      }

      await expect(rm.fileRequest(anonymous, input({ priority: 'high' }))).rejects.toBeInstanceOf(ReviewInputError);
      await expect(rm.fileRequest(anonymous, input({ priority: 'p0' }))).rejects.toBeInstanceOf(ReviewInputError);
    });

    test('locked lifecycle: approved stays open on handler failure (and survives retention) until retry confirms closed', async () => {
      let fail = true;
      rm.registerHandler('accommodation', 'accommodation.new-owner', () =>
        (fail ? Promise.reject(new Error('Mail relay down')) : Promise.resolve({ summary: 'Invitation sent' })));
      const filed = await rm.fileRequest(user('ann'), input({ priority: 'urgent' }));

      await expect(rm.decide(user('dana'), filed.id, 'approve', 'Looks good')).rejects.toBeInstanceOf(ReviewHandlerFailedError);

      const openList = await rm.listOpen(user('dana'));
      expect(openList).toHaveLength(1);
      expect(openList[0].status).toBe('approved');
      expect(openList[0].failure).toBe('Mail relay down');
      expect(openList[0].decidedBy).toBe('dana');

      // An approved-but-unclosed request is still open, so retention must NOT purge it.
      provider.handle.prepare('UPDATE review_requests SET decided_at = ?, filed_at = ? WHERE id = ?')
        .run('2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', filed.id);
      settings['ngdpbase.reviews.retention-days'] = 30;
      await rm.fileRequest(anonymous, input());
      expect(await rm.get(user('dana'), filed.id)).not.toBeNull();

      fail = false;
      const closed = await rm.decide(user('dana'), filed.id, 'approve');
      expect(closed.status).toBe('closed');
      expect(closed.outcome).toBe('Invitation sent');
      expect(closed.failure).toBeNull();

      const history = await rm.getHistory(user('dana'), filed.id);
      expect(history.map((h) => [h.actionType, h.actionStatus, h.fromStatus, h.toStatus])).toEqual([
        ['CreateAction', 'CompletedActionStatus', null, 'new'],
        ['AcceptAction', 'CompletedActionStatus', 'new', 'approved'],
        ['ConfirmAction', 'FailedActionStatus', 'approved', 'approved'],
        ['ConfirmAction', 'CompletedActionStatus', 'approved', 'closed']
      ]);
    });

    test('transitionStatus cannot approve, and cannot close an approved request; reject and withdraw still can', async () => {
      const { ReviewTransitionError } = await import('../RequestManager');
      const filed = await rm.fileRequest(user('ann'), input());
      await expect(rm.transitionStatus(user('dana'), filed.id, 'approved')).rejects.toBeInstanceOf(ReviewTransitionError);
      expect((await rm.get(user('dana'), filed.id))?.status).toBe('new');

      const approved = await requestInStatus('approved');
      await expect(rm.transitionStatus(user('dana'), approved.id, 'closed')).rejects.toBeInstanceOf(ReviewTransitionError);
      expect((await rm.get(user('dana'), approved.id))?.status).toBe('approved');
      expect((await rm.transitionStatus(user('dana'), approved.id, 'withdrawn')).status).toBe('withdrawn');
    });

    test('a handler id needs the dot: foo_bar and foo+bar are refused', () => {
      expect(() => rm.registerHandler('foo', 'foo_bar', () => Promise.resolve({ summary: 'x' }))).toThrow(/only its own review handlers/);
      expect(() => rm.registerHandler('foo', 'foo+bar', () => Promise.resolve({ summary: 'x' }))).toThrow(/only its own review handlers/);
      expect(() => rm.registerHandler('foo', 'foo.bar', () => Promise.resolve({ summary: 'x' }))).not.toThrow();
    });

    test('a summary longer than the limit is shortened, not refused', async () => {
      const filed = await rm.fileRequest(user('ann'), input({ summary: 'x'.repeat(600) }));
      expect(filed.summary).toHaveLength(500);
    });

    test('migrates existing open rows once to new so /reviews lists them and Approve works after upgrade', async () => {
      await provider.close();
      provider = null;
      const upgradedFile = path.join(dir, 'upgrade.db');
      const preSlice2 = DATABASE_MIGRATIONS.filter((m) => m.id < '20261224120000');
      const oldDb = new SqliteDatabaseProvider(upgradedFile, key, preSlice2);
      oldDb.handle.prepare(`INSERT INTO review_requests
        (id, kind, handler_id, decide_permission, subject, summary, details, status, filed_at, filed_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`)
        .run('11111111-1111-4111-8111-111111111111', 'accommodation.new-owner', 'accommodation.new-owner',
          'user-create', 'Unit 4A', 'Legacy open request', '{}', '2026-10-25T00:00:00.000Z', 'ann');
      oldDb.handle.prepare(`INSERT INTO review_requests
        (id, kind, handler_id, decide_permission, subject, summary, details, status, outcome, filed_at, filed_by, decided_at, decided_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'approved', 'Account created', ?, ?, ?, ?)`)
        .run('22222222-2222-4222-8222-222222222222', 'accommodation.new-owner', 'accommodation.new-owner',
          'user-create', 'Unit 5B', 'Legacy approved request', '{}', '2026-10-25T00:00:00.000Z', 'ann', '2026-10-26T00:00:00.000Z', 'dana');
      await oldDb.close();

      // Reopen with all migrations (including 20261224120000)
      provider = new SqliteDatabaseProvider(upgradedFile, key, DATABASE_MIGRATIONS);
      const upgradedRm = await build();
      upgradedRm.registerHandler('accommodation', 'accommodation.new-owner', () => Promise.resolve({ summary: 'Migrated and done' }));

      const open = await upgradedRm.listOpen(user('dana'));
      expect(open).toHaveLength(1);
      expect(open[0].id).toBe('11111111-1111-4111-8111-111111111111');
      expect(open[0].status).toBe('new');
      expect(open[0].priority).toBe('routine');
      expect(open[0].escalated).toBe(false);
      // A slice 1 approval was finished, so it is closed, not waiting.
      const legacyApproved = provider.handle.prepare('SELECT status FROM review_requests WHERE id = ?')
        .get('22222222-2222-4222-8222-222222222222') as { status: string };
      expect(legacyApproved.status).toBe('closed');

      const decided = await upgradedRm.decide(user('dana'), open[0].id, 'approve');
      expect(decided.status).toBe('closed');
      expect(decided.outcome).toBe('Migrated and done');
      expect(await upgradedRm.listOpen(user('dana'))).toEqual([]);
    });
  });
});

