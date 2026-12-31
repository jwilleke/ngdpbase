/**
 * #3030 / #3450: the viewer's own requests, the viewer's queue, and the
 * details, replies and withdrawals behind the core request route.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import RequestManager, { ReviewInputError, ReviewNotOpenError, ReviewRefusedError } from '../RequestManager';
import SqliteDatabaseProvider from '../../providers/SqliteDatabaseProvider';
import DATABASE_MIGRATIONS from '../../providers/databaseMigrations';
import type { ActorContext } from '../../context/ActorContext';
import type { ReviewRequestInput } from '../../types/Request';

const user = (username: string): ActorContext => ({ username, roles: ['reader'], isAuthenticated: username !== 'anonymous', signIn: { aal: 2 }, ipAddress: '192.0.2.10' }) as never;
const pat = user('pat');
const dana = user('dana');
const lead = user('lead');
const other = user('other');

describe.each([true, false])('RequestManager personal views (#3450), database encrypted: %s', (encrypted) => {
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
    audited = [];
    bumped = [];
    settings = {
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
  const ids = async (p: Promise<{ items: Array<{ id: string }> }>) => (await p).items.map((r) => r.id);
  const db = () => (provider as unknown as { handle: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).handle;

  test('MyRequests holds only the requests the viewer filed, and anonymous filing never makes a list', async () => {
    const a = await file(pat);
    const b = await file(other);
    await file(user('anonymous'));
    expect(await ids(rm.listPersonal(pat, 'requests'))).toEqual([a.id]);
    expect(await ids(rm.listPersonal(other, 'requests'))).toEqual([b.id]);
    expect(await ids(rm.listPersonal(dana, 'requests'))).toEqual([]);
    expect(await ids(rm.listPersonal(user('anonymous'), 'requests'))).toEqual([]);
    expect(bumped).toContain('RequestManager');
  });

  test('MyQueue holds assigned, routed and escalated requests, and a forwarded request leaves the old queue', async () => {
    const group = await file(pat);
    const board = await file(pat, { kind: 'maintenance.board', decidePermission: 'board-decide' });
    const escalated = await file(pat, { kind: 'maintenance.board', decidePermission: 'board-decide' });
    await rm.escalate(dana, escalated.id, 'Needs the lead', { permission: 'maintenance-lead' });
    expect(await ids(rm.listPersonal(pat, 'queue'))).toEqual([]);
    expect(new Set(await ids(rm.listPersonal(dana, 'queue')))).toEqual(new Set([group.id]));
    expect(new Set(await ids(rm.listPersonal(user('boardmember'), 'queue')))).toEqual(new Set([board.id, escalated.id]));
    expect(new Set(await ids(rm.listPersonal(lead, 'queue')))).toEqual(new Set([group.id, escalated.id]));
    await rm.forward(dana, group.id, { 'email-group': 'board@example.test' });
    expect(await ids(rm.listPersonal(dana, 'queue'))).toEqual([]);
  });

  test('status, priority and kind filters narrow the list before max applies', async () => {
    const a = await file(pat, { priority: 'urgent' });
    const b = await file(pat, { priority: 'stat', kind: 'maintenance.board' });
    const c = await file(pat);
    const d = await file(pat);
    db().prepare("UPDATE review_requests SET status = 'approved' WHERE id = ?").run(b.id);
    await rm.withdraw(pat, c.id);
    db().prepare("UPDATE review_requests SET status = 'closed' WHERE id = ?").run(d.id);
    const set = async (filter: Parameters<RequestManager['listPersonal']>[2]) => (await ids(rm.listPersonal(pat, 'requests', filter))).sort();
    expect(await set({})).toEqual([a.id, b.id].sort());
    expect(await set({ status: ['all'] })).toEqual([a.id, b.id, c.id, d.id].sort());
    expect(await set({ status: ['closed'] })).toEqual([d.id]);
    expect(await set({ status: ['approved'] })).toEqual([b.id]);
    expect(await set({ status: ['approved', 'withdrawn'] })).toEqual([b.id, c.id].sort());
    expect(await set({ status: ['closed', 'approved'], priority: ['stat'], kind: ['maintenance.board'] })).toEqual([b.id]);
    expect(await set({ priority: ['urgent'] })).toEqual([a.id]);
    expect(await set({ kind: ['other.thing'] })).toEqual([]);
    const limited = await rm.listPersonal(pat, 'requests', { max: 1, sort: 'priority' });
    expect(limited.items.map((r) => r.id)).toEqual([b.id]);
    expect(limited.total).toBe(2);
    await expect(rm.listPersonal(pat, 'requests', { status: ['nonsense'] })).rejects.toBeInstanceOf(ReviewInputError);
    await expect(rm.listPersonal(pat, 'queue', { priority: ['high'] })).rejects.toBeInstanceOf(ReviewInputError);
    await expect(rm.listPersonal(pat, 'queue', { sla: 'late' })).rejects.toBeInstanceOf(ReviewInputError);
    await expect(rm.listPersonal(pat, 'queue', { sort: 'random' })).rejects.toBeInstanceOf(ReviewInputError);
  });

  test('SLA filters and sorting follow weekday hours, calendar time for stat, and pauses', async () => {
    settings['ngdpbase.addons.maintenance.sla'] = {
      default: { 'resolve-within': 'P2D', 'pause-while': ['waiting-on-requester'] },
      quick: { 'respond-within': 'PT2H' }
    };
    const business = await file(pat);
    const stat = await file(pat, { priority: 'stat' });
    const quick = await file(pat, { kind: 'maintenance.quick' });
    const paused = await file(pat);
    await rm.transitionStatus(dana, paused.id, 'waiting-on-requester');
    const otherKind = await file(pat, { kind: 'other.thing', handlerId: 'other.done' });

    let list = await rm.listPersonal(dana, 'queue', { sort: 'due' });
    const due = Object.fromEntries(list.items.map((r) => [r.id, r.dueAt]));
    expect(due[business.id]).toBe('2027-01-12T10:00:00.000Z');
    expect(due[stat.id]).toBe('2027-01-10T10:00:00.000Z');
    expect(due[quick.id]).toBe('2027-01-08T12:00:00.000Z');
    expect(due[otherKind.id]).toBeNull();
    expect(list.items[0].id).toBe(quick.id);
    expect(list.items[list.items.length - 1].id).toBe(otherKind.id);

    vi.setSystemTime(new Date('2027-01-08T13:00:00.000Z'));
    await rm.escalate(dana, otherKind.id);
    expect(await ids(rm.listPersonal(dana, 'queue', { sla: 'overdue' }))).toEqual([quick.id]);
    expect(await ids(rm.listPersonal(dana, 'queue', { sla: 'due-soon' }))).toEqual([]);
    expect(await ids(rm.listPersonal(dana, 'queue', { sla: 'escalated' }))).toEqual([otherKind.id]);
    expect((await ids(rm.listPersonal(dana, 'queue', { sla: 'any' }))).length).toBe(5);

    vi.setSystemTime(new Date('2027-01-09T12:00:00.000Z'));
    expect(await ids(rm.listPersonal(dana, 'queue', { sla: 'due-soon' }))).toEqual([stat.id]);

    vi.setSystemTime(new Date('2027-01-12T09:00:00.000Z'));
    list = await rm.listPersonal(dana, 'queue');
    expect(list.items.find((r) => r.id === paused.id)?.dueAt).toBe('2027-01-14T09:00:00.000Z');
    expect(list.summary).toEqual({ open: 5, overdue: 2, dueSoon: 1, escalated: 1 });

    await rm.reply(pat, paused.id, 'The kitchen tap');
    expect((await rm.viewPersonal(pat, paused.id))?.request.status).toBe('in-progress');
  });

  test('the requester sees their request and shared replies, not internal reviewer notes', async () => {
    const a = await file(pat);
    await rm.addNote(dana, a.id, 'Internal reviewer note');
    await rm.escalate(dana, a.id, 'Private escalation');

    await rm.reply(dana, a.id, 'When can we come?');
    await rm.reply(pat, a.id, 'On Tuesday');
    const mine = await rm.viewPersonal(pat, a.id);
    expect(mine?.request.details).toEqual({ Room: 'Kitchen' });
    const text = JSON.stringify(mine);
    expect(text).toContain('When can we come?');
    expect(text).toContain('On Tuesday');
    expect(text).not.toContain('Internal reviewer note');
    expect(text).not.toContain('Private escalation');
    expect(JSON.stringify(await rm.viewPersonal(dana, a.id))).toContain('Internal reviewer note');

    await expect(rm.viewPersonal(other, a.id)).rejects.toBeInstanceOf(ReviewRefusedError);
    await expect(rm.reply(other, a.id, 'Hello')).rejects.toBeInstanceOf(ReviewRefusedError);
    await expect(rm.reply(pat, a.id, '   ')).rejects.toBeInstanceOf(ReviewInputError);
    await expect(rm.reply(pat, a.id, 'x'.repeat(2001))).rejects.toBeInstanceOf(ReviewInputError);
    expect(await rm.viewPersonal(pat, 'missing')).toBeNull();

    const anon = await file(user('anonymous'));
    await expect(rm.viewPersonal(user('anonymous'), anon.id)).rejects.toBeInstanceOf(ReviewRefusedError);

    await rm.withdrawPersonal(pat, a.id);
    await expect(rm.reply(pat, a.id, 'Too late')).rejects.toBeInstanceOf(ReviewNotOpenError);
    const events = audited.filter((e) => e.eventType === 'review-replied' || e.eventType === 'review-withdrawn');
    expect(events.map((e) => e.eventType)).toEqual(['review-replied', 'review-replied', 'review-withdrawn']);
    expect(JSON.stringify(events)).not.toContain('On Tuesday');
  });
});
