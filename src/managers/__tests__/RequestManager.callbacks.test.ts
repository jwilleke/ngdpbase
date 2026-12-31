/**
 * RequestManager slice 5 (#3031): the filing add-on hears every saved status
 * change; a failed callback leaves the change in place, writes history and is
 * retried by a real BackgroundJobManager.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import RequestManager, { ReviewHandlerFailedError, ReviewRefusedError } from '../RequestManager';
import BackgroundJobManager from '../BackgroundJobManager';
import SqliteDatabaseProvider from '../../providers/SqliteDatabaseProvider';
import DATABASE_MIGRATIONS from '../../providers/databaseMigrations';
import { buildAddonHost } from '../../utils/addonHost';
import type { ActorContext } from '../../context/ActorContext';
import type { RequestStatusChange } from '../../types/Request';
import type { WikiEngine } from '../../types/WikiEngine';
import { jobContextFromSystem } from '../../context/JobContext';

const user = (username: string): ActorContext => ({ username, roles: ['reader'], isAuthenticated: true, signIn: { aal: 2 }, ipAddress: '192.0.2.10' }) as never;

type Provider = {
  handle: { prepare(sql: string): { run(...a: unknown[]): unknown; get(...a: unknown[]): unknown; all(...a: unknown[]): unknown[] } };
  storage(): { encrypted: boolean };
  close(): Promise<void> | void;
};

describe('RequestManager status-change callbacks (#3031)', () => {
  let dir: string;
  let provider: Provider;
  let rm: RequestManager;
  let jobs: BackgroundJobManager;
  let all: Record<string, unknown>;
  let seen: RequestStatusChange[];

  const input = (handlerId = 'accommodation.new-owner'): never => ({
    kind: handlerId,
    subject: 'Unit 12B',
    summary: 'Add Pat Lee as an owner of unit 12B',
    details: { Name: 'Pat Lee' },
    decidePermission: 'user-create',
    handlerId
  }) as never;

  const register = (callback: (change: RequestStatusChange) => Promise<void> | void, run = () => Promise.resolve({ summary: 'Done' })): void => {
    const host = buildAddonHost('accommodation', {}, undefined, { getManager: (n: string) => all[n === 'ReviewManager' ? 'RequestManager' : n] ?? null });
    host.registerReviewHandler('accommodation.new-owner', run, callback);
  };

  const statusOf = (id: string): unknown => (provider.handle.prepare('SELECT status FROM review_requests WHERE id = ?').get(id) as { status: string }).status;
  const history = (id: string) => rm.getHistory(user('dana'), id);
  const steps = (): string[] => seen.map((c) => c.fromStatus + ' -> ' + c.toStatus);
  const flush = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await jobs.whenIdle();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await jobs.whenIdle();
  };

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reviews-3031-'));
    provider = new SqliteDatabaseProvider(path.join(dir, 'ngdpbase.db'), randomBytes(16).toString('hex'), DATABASE_MIGRATIONS);
    seen = [];
    all = {
      ConfigurationManager: { getProperty: (k: string, d: unknown) => (k === 'ngdpbase.permissions.definitions' ? { 'user-create': { description: 'Create accounts' } } : d) },
      DatabaseManager: { isEnabled: () => true, isEncrypted: () => provider.storage().encrypted, getHandle: () => provider.handle },
      PolicyDecisionPoint: {
        decide: (s: { username: string }) => Promise.resolve(s.username === 'dana' ? { permit: true, applicable: true, reason: 'policy' } : { permit: false, applicable: true, reason: 'no_policy' }),
        permits: (s: { username: string }) => Promise.resolve(s.username === 'dana'),
        usersHolding: () => Promise.resolve([])
      },
      NotificationManager: { createNotification: () => Promise.resolve('n1'), notifyAdmins: () => Promise.resolve() }
    };
    const engine = { getManager: (n: string) => all[n] ?? null } as unknown as WikiEngine;
    jobs = new BackgroundJobManager(engine);
    await jobs.initialize();
    all.BackgroundJobManager = jobs;
    rm = new RequestManager(engine);
    all.RequestManager = rm;
    all.ReviewManager = rm;
    await rm.initialize();
  });

  afterEach(async () => {
    await flush();
    await jobs.shutdown();
    await provider.close();
    fs.rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  test('calls the filing add-on for every status change, with ids and statuses only, after the change is saved', async () => {
    const saved: unknown[] = [];
    register((change) => {
      seen.push(change);
      saved.push(provider.handle.prepare('SELECT to_status FROM review_request_history WHERE id = ?').get(change.changeId));
    });
    const other = vi.fn();
    rm.registerHandler('forms', 'forms.review', () => Promise.resolve({ summary: 'Done' }), other);
    const dana = user('dana');

    const first = await rm.fileRequest(user('ann'), input());
    expect(seen).toEqual([]);
    await rm.assign(dana, first.id);
    await rm.transitionStatus(dana, first.id, 'in-progress', { note: 'Pat Lee called' });
    await rm.transitionStatus(dana, first.id, 'waiting-on-requester');
    await rm.transitionStatus(dana, first.id, 'in-progress');
    await rm.transitionStatus(dana, first.id, 'resolved');
    await rm.transitionStatus(dana, first.id, 'closed');

    const approved = await rm.fileRequest(user('ann'), input());
    await rm.decide(dana, approved.id, 'approve', 'Checked Pat Lee');
    const rejected = await rm.fileRequest(user('ann'), input());
    await rm.decide(dana, rejected.id, 'reject', 'Pat Lee is not eligible');
    const withdrawn = await rm.fileRequest(user('ann'), input());
    await rm.withdraw(user('ann'), withdrawn.id, 'Pat Lee changed their mind');

    expect(steps()).toEqual([
      'new -> assigned',
      'assigned -> in-progress',
      'in-progress -> waiting-on-requester',
      'waiting-on-requester -> in-progress',
      'in-progress -> resolved',
      'resolved -> closed',
      'new -> approved',
      'approved -> closed',
      'new -> rejected',
      'new -> withdrawn'
    ]);
    expect(saved).toEqual(seen.map((c) => ({ to_status: c.toStatus })));
    for (const change of seen) {
      expect(Object.keys(change).sort()).toEqual(['changeId', 'fromStatus', 'handlerId', 'requestId', 'toStatus']);
      expect(change.handlerId).toBe('accommodation.new-owner');
      const row = (await history(change.requestId)).find((h) => h.id === change.changeId);
      expect(row?.toStatus).toBe(change.toStatus);
    }
    const text = JSON.stringify(seen);
    for (const personal of ['Pat Lee', 'Unit 12B', 'dana']) expect(text).not.toContain(personal);
    expect(other).not.toHaveBeenCalled();

    seen = [];
    const form = await rm.fileRequest(user('ann'), input('forms.review'));
    await rm.decide(dana, form.id, 'reject');
    expect(other).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([]);
  });

  test('does not call for refused changes, notes, escalation or a repeated approval attempt', async () => {
    const run = vi.fn()
      .mockRejectedValueOnce(new Error('not now'))
      .mockResolvedValueOnce({ summary: 'Done' });
    register((change) => { seen.push(change); }, run);
    const dana = user('dana');
    const filed = await rm.fileRequest(user('ann'), input());

    await expect(rm.decide(user('ann'), filed.id, 'reject')).rejects.toBeInstanceOf(ReviewRefusedError);
    await rm.transitionStatus(dana, filed.id, 'waiting-on-requester');
    await expect(rm.transitionStatus(dana, filed.id, 'new')).rejects.toThrow();
    seen = [];
    await rm.addNote(dana, filed.id, 'A note');
    await rm.escalate(dana, filed.id);
    expect(seen).toEqual([]);

    await expect(rm.decide(dana, filed.id, 'approve')).rejects.toBeInstanceOf(ReviewHandlerFailedError);
    expect(steps()).toEqual(['waiting-on-requester -> approved']);
    await rm.decide(dana, filed.id, 'approve');
    expect(steps()).toEqual(['waiting-on-requester -> approved', 'approved -> closed']);
  });

  test('a throwing callback leaves the status, is retried as a background job, and writes history', async () => {
    const enqueue = vi.spyOn(jobs, 'enqueue');
    const callback = vi.fn((change: RequestStatusChange): void => {
      seen.push(change);
      if (seen.length === 1) throw new Error('Pat Lee private failure');
    });
    register(callback);
    const filed = await rm.fileRequest(user('ann'), input());

    const rejected = await rm.decide(user('dana'), filed.id, 'reject');
    expect(rejected.status).toBe('rejected');
    expect(statusOf(filed.id)).toBe('rejected');
    expect(enqueue).toHaveBeenCalledWith('core.request-status-callback-retry', expect.anything());

    await flush();
    expect(callback).toHaveBeenCalledTimes(2);
    expect(seen[1]).toEqual(seen[0]);
    const rows = await history(filed.id);
    expect(rows.map((h) => [h.actionType, h.actionStatus])).toEqual([
      ['CreateAction', 'CompletedActionStatus'],
      ['RejectAction', 'CompletedActionStatus'],
      ['InformAction', 'FailedActionStatus'],
      ['InformAction', 'CompletedActionStatus']
    ]);
    expect(rows[2].note).toMatch(/failed; a background retry is queued/);
    expect(rows[3].note).toMatch(/delivered on retry/);
    expect(JSON.stringify(rows)).not.toContain('Pat Lee private failure');
    expect(statusOf(filed.id)).toBe('rejected');
  });

  test('an asynchronous rejection stops after three retries and leaves each failure in history', async () => {
    const callback = vi.fn(() => Promise.reject(new Error('still failing')));
    register(callback);
    const filed = await rm.fileRequest(user('ann'), input());
    await rm.withdraw(user('ann'), filed.id);
    await flush();
    expect(callback).toHaveBeenCalledTimes(2);

    for (let i = 0; i < 3; i++) {
      await jobs.enqueue('core.request-status-callback-retry', jobContextFromSystem('system', 'test retry'));
      await flush();
    }
    expect(callback).toHaveBeenCalledTimes(4);
    expect(statusOf(filed.id)).toBe('withdrawn');
    const failed = (await history(filed.id)).filter((h) => h.actionStatus === 'FailedActionStatus');
    expect(failed).toHaveLength(4);
    expect(failed[3].note).toMatch(/no more retries/);
  });

  test('a callback may change the same request without deadlocking, and callbacks stay in order', async () => {
    register(async (change) => {
      seen.push(change);
      if (change.toStatus === 'in-progress') {
        await rm.transitionStatus(user('dana'), change.requestId, 'resolved');
        seen.push({ ...change, fromStatus: 'in-progress', toStatus: 'in-progress' });
      }
    });
    const filed = await rm.fileRequest(user('ann'), input());
    await rm.transitionStatus(user('dana'), filed.id, 'in-progress');
    expect(steps()).toEqual(['new -> in-progress', 'in-progress -> in-progress', 'in-progress -> resolved']);
  });

  test('concurrent changes deliver their callbacks in the order they were saved', async () => {
    register(async (change) => {
      await new Promise((resolve) => setTimeout(resolve, change.toStatus === 'assigned' ? 10 : 0));
      seen.push(change);
    });
    const filed = await rm.fileRequest(user('ann'), input());
    await Promise.all([
      rm.assign(user('dana'), filed.id),
      rm.transitionStatus(user('dana'), filed.id, 'in-progress'),
      rm.decide(user('dana'), filed.id, 'reject')
    ]);
    expect(steps()).toEqual(['new -> assigned', 'assigned -> in-progress', 'in-progress -> rejected']);
  });

  test('without BackgroundJobManager the status still stands and the failure is in history', async () => {
    delete all.BackgroundJobManager;
    register(() => { throw new Error('failed'); });
    const filed = await rm.fileRequest(user('ann'), input());
    await rm.decide(user('dana'), filed.id, 'reject');
    expect(statusOf(filed.id)).toBe('rejected');
    expect((await history(filed.id)).filter((h) => h.actionStatus === 'FailedActionStatus').length).toBeGreaterThan(0);
  });

  test('refuses a status-change callback that is not a function', () => {
    expect(() => rm.registerHandler('accommodation', 'accommodation.new-owner', () => Promise.resolve({ summary: 'x' }), 'nope')).toThrow(/not a function/);
  });
});
