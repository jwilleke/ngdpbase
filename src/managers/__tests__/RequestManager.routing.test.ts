/**
 * RequestManager slice 3 (#3029, slice 3 of #2227): routing, assignment and
 * forwarding.
 *
 * A request type's handler is set in its add-on's routing configuration
 * (\`ngdpbase.addons.<slug>.routing\`): a permission, an email group, or code an
 * add-on registered. Who may assign or forward is asked of the PDP by the
 * request's \`decidePermission\`; each assignment and forward writes one
 * history row with from, to and time, and the queue follows the current handler.
 *
 * Same store as RequestManager.test.ts: a real SQLCipher database in a per-test
 * mkdtemp folder, removed afterwards. The PDP, notifications, email, users and
 * configuration are stand-ins.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import RequestManager, { ReviewInputError, ReviewNotOpenError, ReviewRefusedError, ReviewTransitionError } from '../RequestManager';
import SqliteDatabaseProvider from '../../providers/SqliteDatabaseProvider';
import DATABASE_MIGRATIONS from '../../providers/databaseMigrations';
import { buildAddonHost } from '../../utils/addonHost';
import type { ActorContext } from '../../context/ActorContext';
import type { ReviewRequest } from '../../types/Request';

interface Subj { username: string }
const user = (username: string): ActorContext => ({ username, roles: ['reader'], isAuthenticated: true, signIn: { aal: 2 }, ipAddress: '192.0.2.10' }) as never;
const anonymous: ActorContext = { username: 'anonymous', roles: ['anonymous'], isAuthenticated: false } as never;

const DEFINITIONS = {
  'maintenance-handle': { description: 'Handle maintenance requests' },
  'arc-review': { description: 'Review architectural requests' },
  'job-failed': { description: 'A job failed', grantable: false }
};

const ROUTING = {
  repair: { handler: { permission: 'maintenance-handle' } },
  board: { handler: { 'email-group': 'board@example.test' } },
  pest: { handler: { code: 'maintenance.pest' } },
  default: { handler: { permission: 'arc-review' } }
};

describe('RequestManager routing, assignment and forwarding (#3029)', () => {
  let dir: string;
  let provider: { close(): Promise<void> | void } | null;
  let grants: Record<string, Set<string>>;
  let emails: Record<string, string>;
  let notices: Array<{ title: string; message: string; targetUsers: string[] }>;
  let mails: Array<{ to: string; subject: string; text: string }>;
  let audited: Array<Record<string, unknown>>;
  let settings: Record<string, unknown>;
  let routed: Array<{ id: string; kind: string; by: string }>;
  let rm: RequestManager;

  const managers = (): Record<string, unknown> => ({
    ConfigurationManager: { getProperty: (k: string, d: unknown) => (k in settings ? settings[k] : d) },
    DatabaseManager: {
      isEnabled: () => provider !== null,
      isEncrypted: () => true,
      getHandle: () => (provider as unknown as { handle: unknown }).handle
    },
    PolicyDecisionPoint: {
      decide: (s: Subj, r: { action: string }) => Promise.resolve(
        grants[s.username]?.has(r.action) ? { permit: true, applicable: true, reason: 'policy' } : { permit: false, applicable: true, reason: 'no_policy' }),
      permits: (s: Subj, a: string) => Promise.resolve(Boolean(grants[s.username]?.has(a))),
      usersHolding: (a: string) => Promise.resolve(Object.keys(grants).filter((u) => grants[u].has(a)))
    },
    NotificationManager: { createNotification: (n: { title: string; message: string; targetUsers: string[] }) => { notices.push(n); return Promise.resolve('n1'); } },
    EmailManager: { sendTo: (_ctx: unknown, to: string, subject: string, text: string) => { mails.push({ to, subject, text }); } },
    UserManager: { getUser: (u: string) => Promise.resolve(emails[u] ? { username: u, email: emails[u] } : undefined) },
    AuditManager: {
      logAuditEvent: (e: Record<string, unknown>) => { audited.push(e); return Promise.resolve('evt'); },
      flushAuditQueue: () => Promise.resolve()
    }
  });

  const input = (kind: string, over: Record<string, unknown> = {}): never => ({
    kind,
    subject: 'Unit 12B',
    summary: 'Fix the leaking tap in unit 12B for Pat Lee',
    details: { Name: 'Pat Lee' },
    decidePermission: 'maintenance-handle',
    handlerId: 'maintenance.done',
    ...over
  }) as never;

  const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reviews-3029-'));
    provider = new SqliteDatabaseProvider(path.join(dir, 'ngdpbase.db'), randomBytes(16).toString('hex'), DATABASE_MIGRATIONS) as never;
    // dana handles maintenance; erin reviews architecture and also handles maintenance; ann holds nothing.
    grants = { dana: new Set(['maintenance-handle']), erin: new Set(['maintenance-handle', 'arc-review']), ann: new Set() };
    emails = { dana: 'dana@example.test', erin: 'board@example.test', ann: 'ann@example.test' };
    notices = [];
    mails = [];
    audited = [];
    routed = [];
    settings = { 'ngdpbase.permissions.definitions': DEFINITIONS, 'ngdpbase.addons.maintenance.routing': ROUTING };
    const all = managers();
    rm = new RequestManager({ getManager: (n: string) => all[n] ?? null });
    await rm.initialize();
    rm.registerHandler('maintenance', 'maintenance.done', () => Promise.resolve({ summary: 'Done' }));
    rm.registerRouteHandler('maintenance', 'maintenance.pest', (request: ReviewRequest, ctx: ActorContext) => {
      routed.push({ id: request.id, kind: request.kind, by: (ctx as unknown as Subj).username });
    });
  });

  afterEach(async () => {
    await provider?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('routing each request type to its handler', () => {
    test('a permission: its holders are told and see it in their queue', async () => {
      const filed = await rm.fileRequest(anonymous, input('maintenance.repair'));
      await tick();
      expect(filed.routedTo).toEqual({ kind: 'permission', target: 'maintenance-handle' });
      expect(notices).toHaveLength(1);
      expect(notices[0].targetUsers.sort()).toEqual(['dana', 'erin']);
      expect((await rm.listQueue(user('dana'))).map((r) => r.id)).toEqual([filed.id]);
      expect(await rm.listQueue(user('ann'))).toEqual([]);
      const created = (await rm.getHistory(user('dana'), filed.id))[0];
      expect(created).toMatchObject({ actionType: 'CreateAction', fromHandler: null, toHandler: { kind: 'permission', target: 'maintenance-handle' } });
    });

    test('an email group: one generic email to the configured address, and only that person sees it in their queue', async () => {
      const filed = await rm.fileRequest(anonymous, input('maintenance.board'));
      await tick();
      expect(filed.routedTo).toEqual({ kind: 'email-group', target: 'board@example.test' });
      expect(mails.map((m) => m.to)).toEqual(['board@example.test']);
      // Generic: no subject, summary or details leave the encrypted store.
      expect(JSON.stringify(mails)).not.toMatch(/Pat Lee|12B|leaking/);
      expect(notices).toEqual([]);
      expect((await rm.listQueue(user('erin'))).map((r) => r.id)).toEqual([filed.id]);
      expect(await rm.listQueue(user('dana'))).toEqual([]); // holds the permission, but is not the handler
    });

    test('registered code: the add-on\'s route handler is called with the request, and it is in no person\'s queue', async () => {
      const filed = await rm.fileRequest(anonymous, input('maintenance.pest'));
      await tick();
      expect(filed.routedTo).toEqual({ kind: 'code', target: 'maintenance.pest' });
      expect(routed).toEqual([{ id: filed.id, kind: 'maintenance.pest', by: 'anonymous' }]);
      expect(await rm.listQueue(user('dana'))).toEqual([]);
      expect(notices).toEqual([]);
    });

    test('a type with no entry takes the add-on\'s default; no routing at all keeps the request\'s own permission', async () => {
      const viaDefault = await rm.fileRequest(anonymous, input('maintenance.other'));
      expect(viaDefault.routedTo).toEqual({ kind: 'permission', target: 'arc-review' });
      delete settings['ngdpbase.addons.maintenance.routing'];
      const unrouted = await rm.fileRequest(anonymous, input('maintenance.other'));
      expect(unrouted.routedTo).toEqual({ kind: 'permission', target: 'maintenance-handle' });
      expect(unrouted.status).toBe('new');
    });

    test('a routing entry naming an unknown permission or an unregistered handler falls back to the request\'s own permission', async () => {
      settings['ngdpbase.addons.maintenance.routing'] = { repair: { handler: { permission: 'job-failed' } }, pest: { handler: { code: 'maintenance.nope' } } };
      expect((await rm.fileRequest(anonymous, input('maintenance.repair'))).routedTo).toEqual({ kind: 'permission', target: 'maintenance-handle' });
      expect((await rm.fileRequest(anonymous, input('maintenance.pest'))).routedTo).toEqual({ kind: 'permission', target: 'maintenance-handle' });
    });
  });

  describe('assignment', () => {
    test('assign moves new to assigned with one AssignAction row from, to and time', async () => {
      const filed = await rm.fileRequest(anonymous, input('maintenance.repair'));
      const assigned = await rm.assign(user('dana'), filed.id, { 'email-group': 'board@example.test' });
      expect(assigned.status).toBe('assigned');
      expect(assigned.routedTo).toEqual({ kind: 'email-group', target: 'board@example.test' });
      const rows = (await rm.getHistory(user('dana'), filed.id)).filter((h) => h.actionType === 'AssignAction');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        fromStatus: 'new', toStatus: 'assigned', actor: 'dana',
        fromHandler: { kind: 'permission', target: 'maintenance-handle' },
        toHandler: { kind: 'email-group', target: 'board@example.test' }
      });
      expect(Number.isNaN(Date.parse(rows[0].at))).toBe(false);
    });

    test('assign with no handler keeps the routed one; assigning an assigned request is refused', async () => {
      const filed = await rm.fileRequest(anonymous, input('maintenance.repair'));
      const assigned = await rm.assign(user('dana'), filed.id);
      expect(assigned.routedTo).toEqual({ kind: 'permission', target: 'maintenance-handle' });
      await expect(rm.assign(user('dana'), filed.id)).rejects.toBeInstanceOf(ReviewTransitionError);
    });

    test('someone without the request\'s permission cannot assign it', async () => {
      const filed = await rm.fileRequest(anonymous, input('maintenance.repair'));
      await expect(rm.assign(user('ann'), filed.id)).rejects.toBeInstanceOf(ReviewRefusedError);
      expect((await rm.get(user('dana'), filed.id))?.status).toBe('new');
    });
  });

  describe('forwarding', () => {
    test('a forward writes one TransferAction row and the previous handler no longer sees it in their queue', async () => {
      const filed = await rm.fileRequest(anonymous, input('maintenance.repair'));
      expect((await rm.listQueue(user('dana'))).map((r) => r.id)).toEqual([filed.id]);
      const before = (await rm.getHistory(user('dana'), filed.id)).length;

      const forwarded = await rm.forward(user('dana'), filed.id, { 'email-group': 'board@example.test' }, 'Needs the board');
      expect(forwarded.status).toBe('new'); // forwarding hands it on; it does not change the status
      const history = (await rm.getHistory(user('dana'), filed.id)).filter((h) => h.actionType !== 'SendAction');
      expect(history).toHaveLength(before + 1);
      expect(history[history.length - 1]).toMatchObject({
        actionType: 'TransferAction', actor: 'dana', fromStatus: 'new', toStatus: 'new', note: 'Needs the board',
        fromHandler: { kind: 'permission', target: 'maintenance-handle' },
        toHandler: { kind: 'email-group', target: 'board@example.test' }
      });
      expect(await rm.listQueue(user('dana'))).toEqual([]);
      expect((await rm.listQueue(user('erin'))).map((r) => r.id)).toEqual([filed.id]);
    });

    test('a forward by someone who does not hold the request\'s permission is refused, and nothing is written', async () => {
      const filed = await rm.fileRequest(anonymous, input('maintenance.repair'));
      const before = (await rm.getHistory(user('dana'), filed.id)).length;
      await expect(rm.forward(user('ann'), filed.id, { permission: 'arc-review' })).rejects.toBeInstanceOf(ReviewRefusedError);
      expect(await rm.getHistory(user('dana'), filed.id)).toHaveLength(before);
      expect((await rm.get(user('dana'), filed.id))?.routedTo).toEqual({ kind: 'permission', target: 'maintenance-handle' });
    });

    test('forwarding to registered code calls it; to a permission tells its holders', async () => {
      const filed = await rm.fileRequest(anonymous, input('maintenance.repair'));
      await tick();
      notices = [];
      await rm.forward(user('dana'), filed.id, { code: 'maintenance.pest' });
      expect(routed.map((r) => [r.id, r.by])).toEqual([[filed.id, 'dana']]);
      await rm.forward(user('erin'), filed.id, { permission: 'arc-review' });
      await tick();
      expect(notices.map((n) => n.targetUsers)).toEqual([['erin']]);
    });

    test('a forward to an unknown permission, an unconfigured email group, unregistered code or the same handler is refused', async () => {
      const filed = await rm.fileRequest(anonymous, input('maintenance.repair'));
      await expect(rm.forward(user('dana'), filed.id, { permission: 'job-failed' })).rejects.toBeInstanceOf(ReviewInputError);
      await expect(rm.forward(user('dana'), filed.id, { 'email-group': 'someone@example.test' })).rejects.toBeInstanceOf(ReviewInputError);
      await expect(rm.forward(user('dana'), filed.id, { code: 'maintenance.nope' })).rejects.toBeInstanceOf(ReviewInputError);
      await expect(rm.forward(user('dana'), filed.id, { permission: 'maintenance-handle' })).rejects.toBeInstanceOf(ReviewInputError);
      await expect(rm.forward(user('dana'), filed.id, {})).rejects.toBeInstanceOf(ReviewInputError);
    });

    test('a closed request cannot be forwarded', async () => {
      const filed = await rm.fileRequest(anonymous, input('maintenance.repair'));
      await rm.decide(user('dana'), filed.id, 'reject');
      await expect(rm.forward(user('dana'), filed.id, { permission: 'arc-review' })).rejects.toBeInstanceOf(ReviewNotOpenError);
    });

    test('assign and forward are audited with names only', async () => {
      const filed = await rm.fileRequest(anonymous, input('maintenance.repair'));
      await rm.assign(user('dana'), filed.id);
      await rm.forward(user('dana'), filed.id, { 'email-group': 'board@example.test' }, 'Pat Lee asked twice');
      const events = audited.filter((e) => e.eventType === 'review-assigned' || e.eventType === 'review-forwarded');
      expect(events.map((e) => e.eventType)).toEqual(['review-assigned', 'review-forwarded']);
      expect(JSON.stringify(events)).not.toMatch(/Pat Lee|12B|leaking|board@example/);
    });
  });

  describe('the add-on door', () => {
    test('host.registerRouteHandler takes only the add-on\'s own prefix, and host.reviews assigns, forwards and lists the queue', async () => {
      const all = { ...managers(), ReviewManager: rm };
      const host = buildAddonHost('maintenance', {}, undefined, { getManager: (n: string) => (all as Record<string, unknown>)[n] ?? null });
      expect(() => host.registerRouteHandler('forms.pest', () => undefined)).toThrow(/only its own/);
      host.registerRouteHandler('maintenance.triage', () => undefined);
      const filed = await host.reviews.fileRequest(anonymous, input('maintenance.repair'));
      expect((await host.reviews.listQueue(user('dana'))).map((r) => r.id)).toEqual([filed.id]);
      expect((await host.reviews.assign(user('dana'), filed.id)).status).toBe('assigned');
      expect((await host.reviews.forward(user('dana'), filed.id, { code: 'maintenance.triage' })).routedTo).toEqual({ kind: 'code', target: 'maintenance.triage' });
    });
  });
});
