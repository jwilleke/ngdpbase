/**
 * #3032: one maintenance job escalates requests by their SLA, once per step.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import RequestManager, { ReviewInputError } from '../RequestManager';
import SqliteDatabaseProvider from '../../providers/SqliteDatabaseProvider';
import DATABASE_MIGRATIONS from '../../providers/databaseMigrations';
import type { ActorContext } from '../../context/ActorContext';
import type { ReviewRequestInput } from '../../types/Request';

const user = (username: string): ActorContext => ({ username, roles: ['reader'], isAuthenticated: username !== 'anonymous', signIn: { aal: 2 }, ipAddress: '192.0.2.10' }) as never;
const pat = user('pat');
const dana = user('dana');
const lead = user('lead');

type Job = { id: string; displayName: string; everyMs: number; run: () => Promise<string | void> };
type Notice = { title: string; message: string; targetUsers: string[] };

describe.each([true, false])('RequestManager SLA escalation (#3032), database encrypted: %s', (encrypted) => {
  let jobs: Map<string, Job>;
  let notices: Notice[];
  let emails: Array<{ to: string; subject: string; text: string }>;
  let allManagers: Record<string, unknown>;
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
    jobs = new Map();
    notices = [];
    emails = [];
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
        usersHolding: (a: string) => Promise.resolve(a === 'maintenance-lead' ? ['lead'] : a === 'board-decide' ? ['boardmember'] : ['dana'])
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
      NotificationManager: {
        createNotification: (n: Notice) => {
          notices.push(n);
          return Promise.resolve('n1');
        }
      },
      EmailManager: {
        sendTo: (_ctx: unknown, to: string, subject: string, text: string) => {
          emails.push({ to, subject, text });
          return Promise.resolve();
        }
      },
      BackgroundJobManager: {
        registerMaintenance: (job: Job) => {
          jobs.set(job.id, job);
        },
        getRegisteredJobIds: () => [...jobs.keys()]
      },
      AuditManager: {
        logAuditEvent: (e: Record<string, unknown>) => {
          audited.push(e);
          return Promise.resolve('evt');
        },
        flushAuditQueue: () => Promise.resolve()
      }
    };
    allManagers = all;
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

  const JOB = 'core.request-sla-escalation';
  const configure = (rules: Record<string, unknown>) => {
    settings['ngdpbase.addons.maintenance.sla'] = rules;
  };
  const rule = {
    'respond-within': 'P2D',
    'resolve-within': 'P14D',
    'pause-while': ['waiting-on-requester'],
    escalate: [
      { after: 'P2D', to: { permission: 'maintenance-lead' } },
      { after: 'P3D', to: { permission: 'board-decide' }, cc: ['board@example.test'] }
    ]
  };
  const at = (iso: string) => vi.setSystemTime(new Date(iso));
  const run = async () => {
    const job = jobs.get(JOB);
    expect(job).toBeDefined();
    await job.run();
  };
  const steps = async (id: string) => (await rm.getHistory(dana, id)).filter((h) => h.actionType === 'InformAction' && h.note?.startsWith('Automatic SLA escalation'));
  const clear = () => {
    notices = [];
    emails = [];
  };

  test('registers one repeating maintenance job', async () => {
    expect([...jobs.keys()]).toEqual([JOB]);
    expect(jobs.get(JOB)?.everyMs).toBe(5 * 60_000);
    const second = new RequestManager({ getManager: (n: string) => allManagers[n] ?? null });
    await second.initialize();
    expect([...jobs.keys()]).toEqual([JOB]);
  });

  test.each(['routine', 'urgent', 'asap'] as const)('P2D from Friday afternoon falls on Tuesday afternoon for %s', async (priority) => {
    configure({ repair: rule });
    at('2027-01-08T15:00:00.000Z');
    const r = await file(pat, { priority });
    expect(r.priority).toBe(priority);
    at('2027-01-12T14:59:00.000Z');
    await run();
    expect(await steps(r.id)).toHaveLength(0);
    clear();
    at('2027-01-12T15:00:00.000Z');
    await run();
    const fired = await rm.getHistory(dana, r.id);
    expect(await steps(r.id)).toHaveLength(1);
    expect(fired.at(-1)).toMatchObject({
      actionType: 'InformAction',
      fromStatus: 'new',
      toStatus: 'new',
      toHandler: { kind: 'permission', target: 'maintenance-lead' }
    });
    expect(notices.find((n) => n.targetUsers.includes('lead'))?.message).toContain('/requests/' + r.id);
  });

  test('stat counts weekend hours, and routine is the default priority', async () => {
    configure({ default: rule });
    at('2027-01-08T15:00:00.000Z');
    const stat = await file(pat, { priority: 'stat' });
    const routine = await file(pat);
    expect(routine.priority).toBe('routine');
    at('2027-01-10T14:59:00.000Z');
    await run();
    expect(await steps(stat.id)).toHaveLength(0);
    at('2027-01-10T15:00:00.000Z');
    await run();
    expect(await steps(stat.id)).toHaveLength(1);
    expect(await steps(routine.id)).toHaveLength(0);
  });

  test('uses the site time zone for weekends', async () => {
    settings['ngdpbase.time-zone'] = 'America/New_York';
    configure({ repair: { escalate: [{ after: 'P1D', to: { permission: 'maintenance-lead' } }] } });
    // Friday 2027-01-08, 23:00 in New York.
    at('2027-01-09T04:00:00.000Z');
    const r = await file();
    // Monday 2027-01-11, 22:59 and 23:00 in New York.
    at('2027-01-12T03:59:00.000Z');
    await run();
    expect(await steps(r.id)).toHaveLength(0);
    at('2027-01-12T04:00:00.000Z');
    await run();
    expect(await steps(r.id)).toHaveLength(1);
  });

  test('each step fires once, keeps the status, alerts its target and CC, and tells the requester only a generic note', async () => {
    configure({ repair: rule });
    const r = await file();
    db().prepare("UPDATE review_requests SET status = 'approved' WHERE id = ?").run(r.id);
    clear();

    at('2027-01-14T10:00:00.000Z');
    await Promise.all([run(), run()]);
    await run();
    const restarted = new RequestManager({ getManager: (n: string) => allManagers[n] ?? null });
    await restarted.initialize();

    const fired = await steps(r.id);
    expect(fired.map((h) => h.toHandler)).toEqual([
      { kind: 'permission', target: 'maintenance-lead' },
      { kind: 'permission', target: 'board-decide' }
    ]);
    const current = await rm.get(dana, r.id);
    expect(current).toMatchObject({ status: 'approved', escalated: true, routedTo: { kind: 'permission', target: 'maintenance-handle' } });

    expect(notices.filter((n) => n.targetUsers.includes('lead'))).toHaveLength(1);
    expect(notices.filter((n) => n.targetUsers.includes('boardmember'))).toHaveLength(1);
    const requester = notices.filter((n) => n.targetUsers.includes('pat'));
    expect(requester).toHaveLength(2);
    for (const n of requester) {
      expect(n.message).toContain('being looked at by more people');
      expect(n.message).not.toContain('board');
      expect(n.message).not.toContain('lead');
    }
    expect(emails.map((e) => e.to)).toEqual(['board@example.test']);
    expect(JSON.stringify([notices, emails])).not.toContain('Unit 12B');
    expect(await ids(rm.listPersonal(lead, 'queue', { sla: 'escalated' }))).toEqual([r.id]);
    const mine = JSON.stringify(await rm.viewPersonal(pat, r.id));
    expect(mine).toContain('being looked at by more people');
    expect(mine).not.toContain('Automatic SLA escalation');
  });

  test('time spent waiting on the requester does not count', async () => {
    configure({ repair: rule });
    // Monday.
    at('2027-01-11T10:00:00.000Z');
    const r = await file();
    at('2027-01-11T12:00:00.000Z');
    await rm.transitionStatus(dana, r.id, 'waiting-on-requester');
    at('2027-01-14T12:00:00.000Z');
    await run();
    expect(await steps(r.id)).toHaveLength(0);
    await rm.reply(pat, r.id, 'Here are the details');
    // Two hours were used on Monday; 46 more end on Saturday, so resume on the next Monday.
    at('2027-01-18T09:59:00.000Z');
    await run();
    expect(await steps(r.id)).toHaveLength(0);
    at('2027-01-18T10:00:00.000Z');
    await run();
    expect(await steps(r.id)).toHaveLength(1);
  });

  test('a request can override its configured SLA for deadlines and escalation', async () => {
    configure({ default: { ...rule, 'respond-within': 'P5D' }, repair: rule });
    const normal = await file();
    const custom = await file(pat, {
      sla: {
        'respond-within': 'PT1H',
        escalate: [{ after: 'PT2H', to: { permission: 'board-decide' } }]
      }
    });
    const none = await file(pat, { sla: { escalate: [] } });
    const fallback = await file(pat, { kind: 'maintenance.other' });
    const unmatched = await file(pat, { kind: 'other.thing', handlerId: 'other.done', sla: { escalate: [{ after: 'PT1H', to: { permission: 'maintenance-lead' } }] } });

    const list = await rm.listPersonal(pat, 'requests');
    expect(list.items.find((x) => x.id === custom.id)?.dueAt).toBe('2027-01-08T11:00:00.000Z');
    expect(list.items.find((x) => x.id === normal.id)?.dueAt).toBe('2027-01-12T10:00:00.000Z');
    expect(list.items.find((x) => x.id === fallback.id)?.dueAt).toBe('2027-01-15T10:00:00.000Z');

    clear();
    at('2027-01-08T12:00:00.000Z');
    await run();
    expect((await steps(custom.id)).map((h) => h.toHandler)).toEqual([{ kind: 'permission', target: 'board-decide' }]);
    expect(await steps(normal.id)).toHaveLength(0);
    expect(await steps(unmatched.id)).toHaveLength(1);

    at('2027-01-20T12:00:00.000Z');
    await run();
    expect(await steps(none.id)).toHaveLength(0);
    expect(await steps(custom.id)).toHaveLength(1);
  });

  test('refuses malformed or unconfigured overrides before filing', async () => {
    configure({ repair: rule });
    const bad = [{ 'respond-within': 'tomorrow' }, { 'pause-while': ['nonsense'] }, { escalate: [{ after: 'P1D', to: { permission: 'unknown' } }] }, { escalate: [{ after: 'P1D', to: { permission: 'maintenance-lead' }, cc: ['stranger@example.test'] }] }, { unknown: 'P1D' }];
    for (const sla of bad) {
      await expect(file(pat, { sla } as Partial<ReviewRequestInput>)).rejects.toBeInstanceOf(ReviewInputError);
    }
    expect(await ids(rm.listPersonal(pat, 'requests'))).toEqual([]);
  });

  test('finished requests and requests without escalation rules are left alone', async () => {
    configure({ repair: rule, quiet: { 'resolve-within': 'P1D' } });
    const requests = [];
    for (const status of ['resolved', 'closed', 'rejected', 'withdrawn']) {
      const r = await file();
      db().prepare('UPDATE review_requests SET status = ? WHERE id = ?').run(status, r.id);
      requests.push(r);
    }
    requests.push(await file(pat, { kind: 'maintenance.quiet' }));
    requests.push(await file(pat, { kind: 'other.thing', handlerId: 'other.done' }));
    clear();
    at('2027-02-01T10:00:00.000Z');
    await run();
    for (const r of requests) expect(await steps(r.id)).toHaveLength(0);
    expect(notices).toEqual([]);
    expect(emails).toEqual([]);
  });

  test('email-group targets and outsider requesters get generic emails, and empty target groups notify nobody', async () => {
    configure({
      repair: {
        escalate: [
          { after: 'PT1H', to: { 'email-group': 'board@example.test' } },
          { after: 'PT2H', to: { permission: 'maintenance-lead' } }
        ]
      }
    });
    const r = await file(user('anonymous'), { outsiderEmail: 'visitor@example.test' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    clear();
    const pdp = allManagers.PolicyDecisionPoint as { usersHolding: (a: string) => Promise<string[]> };
    pdp.usersHolding = () => Promise.resolve([]);
    at('2027-01-08T12:00:00.000Z');
    await run();
    expect(await steps(r.id)).toHaveLength(2);
    expect(emails.map((e) => e.to)).toEqual(['board@example.test', 'visitor@example.test', 'visitor@example.test']);
    expect(notices).toEqual([]);
    expect(emails[1].text).toContain('being looked at by more people');
    expect(emails[1].text).toContain('/request-link-resend');
  });
});
