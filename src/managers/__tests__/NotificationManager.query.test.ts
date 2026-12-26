/**
 * #3059 — the notification list is filtered and paged on the server, over the
 * whole set, and the counts the filter boxes show add up.
 */
import { promises as fs } from 'fs';
import path from 'path';
import NotificationManager from '../NotificationManager';
import type { Notification } from '../NotificationManager';

vi.mock('../../utils/logger', () => ({
  default: {
    child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
    info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn()
  }
}));

const JIM = { username: 'jim', roles: ['admin'], isAuthenticated: true };
const GUEST = { username: 'guest-reader', roles: ['reader'], isAuthenticated: true };
const DAY = 24 * 60 * 60 * 1000;

function engineFor(dataDir: string, grants: Record<string, string[]>) {
  const config = {
    getProperty: (key: string, fallback: unknown) => (key === 'ngdpbase.notifications.dir' ? dataDir : fallback),
    getResolvedDataPath: (key: string, fallback: unknown) => (key === 'ngdpbase.notifications.dir' ? dataDir : fallback)
  };
  const pdp = { permits: async (subject: { username: string }, action: string) => (grants[subject.username] ?? []).includes(action) };
  return {
    getManager: (name: string) => (name === 'ConfigurationManager' ? config : name === 'PolicyDecisionPoint' ? pdp : undefined)
  };
}

function notice(id: string, over: Partial<Notification> = {}): Notification {
  return {
    id, type: 'system', title: `Title ${id}`, message: 'm', level: 'info', targetUsers: [],
    createdAt: new Date(), expiresAt: null, dismissedBy: [], ...over
  };
}

describe('NotificationManager.queryNotifications and counts (#3059)', () => {
  let dir: string;
  let manager: NotificationManager;
  let store: Map<string, Notification>;

  beforeEach(async () => {
    dir = path.join(__dirname, 'temp', `q-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await fs.mkdir(dir, { recursive: true });
    manager = new NotificationManager(engineFor(dir, { jim: ['admin-system', 'admin-read'] }) as never);
    await manager.initialize({});
    store = (manager as unknown as { notifications: Map<string, Notification> }).notifications;
  });

  afterEach(async () => {
    await manager.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });

  test('getStats counts resolved separately, so active + expired + resolved = total', () => {
    store.set('a', notice('a'));
    store.set('e', notice('e', { expiresAt: new Date(Date.now() - DAY) }));
    store.set('r', notice('r', { resolvedAt: new Date() }));
    store.set('re', notice('re', { resolvedAt: new Date(), expiresAt: new Date(Date.now() - DAY) }));
    const stats = manager.getStats();
    expect(stats.total).toBe(4);
    expect(stats).toMatchObject({ active: 1, expired: 1, resolved: 2 });
    expect(stats.active + stats.expired + stats.resolved).toBe(stats.total);
  });

  test('status=expired over 601 stored notices returns only expired rows, 25 a page, and page 2 is reachable', async () => {
    for (let i = 0; i < 27; i++) store.set(`a${i}`, notice(`a${i}`));
    for (let i = 0; i < 571; i++) store.set(`e${i}`, notice(`e${i}`, { expiresAt: new Date(Date.now() - DAY), createdAt: new Date(Date.now() - i * 1000) }));
    for (let i = 0; i < 3; i++) store.set(`r${i}`, notice(`r${i}`, { resolvedAt: new Date() }));
    const first = await manager.queryNotifications(JIM, { scope: 'all', status: 'expired', page: 1, pageSize: 25 });
    expect(first.items).toHaveLength(25);
    expect(first.items.every((n) => n.state === 'expired')).toBe(true);
    expect(first.total).toBe(571);
    expect(first.totalPages).toBe(23);
    expect(first.counts).toEqual({ all: 601, active: 27, expired: 571, resolved: 3 });
    const second = await manager.queryNotifications(JIM, { scope: 'all', status: 'expired', page: 2, pageSize: 25 });
    expect(second.page).toBe(2);
    expect(second.items.map((n) => n.id)).not.toContain(first.items[0].id);
    const last = await manager.queryNotifications(JIM, { scope: 'all', status: 'expired', page: 999, pageSize: 25 });
    expect(last.page).toBe(23);
    expect(last.items).toHaveLength(571 - 22 * 25);
  });

  test('the newest notice comes first', async () => {
    store.set('old', notice('old', { createdAt: new Date(Date.now() - 5 * DAY) }));
    store.set('new', notice('new', { createdAt: new Date() }));
    const page = await manager.queryNotifications(JIM, { scope: 'all', status: 'all', page: 1, pageSize: 25 });
    expect(page.items.map((n) => n.id)).toEqual(['new', 'old']);
  });

  test('pageSize is capped and defaults to 25 for nonsense', async () => {
    for (let i = 0; i < 150; i++) store.set(`a${i}`, notice(`a${i}`));
    const big = await manager.queryNotifications(JIM, { scope: 'all', status: 'active', page: 1, pageSize: 100000 });
    expect(big.items).toHaveLength(100);
    expect(big.pageSize).toBe(100);
    const bad = await manager.queryNotifications(JIM, { scope: 'all', status: 'active', page: 1, pageSize: Number.NaN });
    expect(bad.items).toHaveLength(25);
  });

  test('scope=all is refused to someone without admin access: they get their own list', async () => {
    store.set('mine', notice('mine', { targetUsers: ['guest-reader'] }));
    store.set('theirs', notice('theirs', { targetUsers: ['someone-else'] }));
    store.set('everyone', notice('everyone'));
    const page = await manager.queryNotifications(GUEST, { scope: 'all', status: 'all', page: 1, pageSize: 25 });
    expect(page.scope).toBe('mine');
    expect(page.items.map((n) => n.id).sort()).toEqual(['everyone', 'mine']);
    expect(page.counts.all).toBe(2);
  });

  test('scope=mine hides what the viewer dismissed and what is addressed to others', async () => {
    store.set('kept', notice('kept'));
    store.set('gone', notice('gone', { dismissedBy: ['jim'] }));
    store.set('other', notice('other', { targetUsers: ['someone-else'] }));
    const page = await manager.queryNotifications(JIM, { scope: 'mine', status: 'active', page: 1, pageSize: 25 });
    expect(page.items.map((n) => n.id)).toEqual(['kept']);
  });

  test('dismissable is true only for an active notice addressed to the viewer and not yet dismissed by them', async () => {
    store.set('open', notice('open'));
    store.set('done', notice('done', { dismissedBy: ['jim'] }));
    store.set('old', notice('old', { expiresAt: new Date(Date.now() - DAY) }));
    store.set('fixed', notice('fixed', { resolvedAt: new Date() }));
    store.set('elsewhere', notice('elsewhere', { targetUsers: ['someone-else'] }));
    const page = await manager.queryNotifications(JIM, { scope: 'all', status: 'all', page: 1, pageSize: 25 });
    const flags = Object.fromEntries(page.items.map((n) => [n.id, n.dismissable]));
    expect(flags).toEqual({ open: true, done: false, old: false, fixed: false, elsewhere: false });
  });
});

describe('NotificationManager.dismissNotifications (#3059)', () => {
  let dir: string;
  let manager: NotificationManager;
  let store: Map<string, Notification>;

  beforeEach(async () => {
    dir = path.join(__dirname, 'temp', `d-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await fs.mkdir(dir, { recursive: true });
    manager = new NotificationManager(engineFor(dir, {}) as never);
    await manager.initialize({});
    store = (manager as unknown as { notifications: Map<string, Notification> }).notifications;
  });

  afterEach(async () => {
    await manager.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });

  test('adds the viewer to each known notice, skips an unknown id, returns the known count and saves once', async () => {
    store.set('a', notice('a'));
    store.set('b', notice('b'));
    const save = vi.spyOn(manager as unknown as { saveNotifications: () => Promise<void> }, 'saveNotifications');
    const count = await manager.dismissNotifications(['a', 'b', 'nope'], JIM);
    expect(count).toBe(2);
    expect(store.get('a')!.dismissedBy).toEqual(['jim']);
    expect(store.get('b')!.dismissedBy).toEqual(['jim']);
    expect(save).toHaveBeenCalledTimes(1);
  });

  test('saves nothing when every notice was already dismissed by the viewer', async () => {
    store.set('a', notice('a', { dismissedBy: ['jim'] }));
    const save = vi.spyOn(manager as unknown as { saveNotifications: () => Promise<void> }, 'saveNotifications');
    expect(await manager.dismissNotifications(['a'], JIM)).toBe(1);
    expect(store.get('a')!.dismissedBy).toEqual(['jim']);
    expect(save).not.toHaveBeenCalled();
  });

  test('looks the dismisser up once, not once per notice', async () => {
    for (const id of ['a', 'b', 'c']) store.set(id, notice(id));
    const lookups: string[] = [];
    const identities = { identityIdOf: async (_ctx: unknown, name: string) => { lookups.push(name); return `urn:uuid:${name}`; } };
    const engine = (manager as unknown as { engine: { getManager: (n: string) => unknown } }).engine;
    const original = engine.getManager;
    engine.getManager = (name: string) => (name === 'IdentityManager' ? identities : original(name));
    await manager.dismissNotifications(['a', 'b', 'c'], JIM);
    expect(lookups).toEqual(['jim']);
    expect(store.get('c')!.dismissedBy).toEqual(['urn:uuid:jim']);
  });
});
