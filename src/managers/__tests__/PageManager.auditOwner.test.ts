/**
 * #1825 slice 2: a page event names the owner of the page it is about, so the
 * owner's access view lists who else wrote, renamed, deleted or was refused
 * a create on it. Each event is checked the way the view reads it:
 * `recordIsAbout` (the match `searchEntriesAbout` makes) for the owner, and not
 * for anyone else.
 */
vi.unmock('../PageManager');

import PageManager from '../PageManager';
import { withWriteDoorAllowing } from '../../__tests__/__fixtures__/pageWriteDoor';
import { recordIsAbout } from '../../providers/BaseAuditProvider';

type StoredPage = { title: string; content: string; metadata: Record<string, unknown>; uuid?: string };

const ANN_ID = 'urn:uuid:ann';
const ADMIN = { username: 'admin', roles: ['admin'], isAuthenticated: true };
const settle = () => new Promise(resolve => setImmediate(resolve));

function makeManager(existing: StoredPage[] = [], identityIdOf?: (ctx: unknown, username: string) => Promise<string | null>) {
  const byTitle = new Map(existing.map(p => [p.title, p]));
  const events: Array<Record<string, unknown>> = [];
  const provider = {
    getPage: vi.fn(async (title: string) => byTitle.get(title) ?? null),
    getPageMetadata: vi.fn(async (title: string) => byTitle.get(title)?.metadata ?? null),
    savePage: vi.fn(async (name: string) => ({ name, uuid: 'uuid-1' })),
    deletePage: vi.fn(async () => true)
  };
  const auditManager = { logAuditEvent: vi.fn(async (event: Record<string, unknown>) => { events.push(event); return 'id'; }), flushAuditQueue: vi.fn(async () => undefined) };
  const identities = { identityIdOf: vi.fn(identityIdOf ?? (async (_ctx: unknown, username: string) => `urn:uuid:${username}`)) };
  const manager = new PageManager({
    getManager: vi.fn(withWriteDoorAllowing((name: string) => (name === 'AuditManager' ? auditManager : name === 'IdentityManager' ? identities : null)))
  }) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  (manager as unknown as { __setProviderForTest: (p: unknown) => void }).__setProviderForTest(provider);
  return { manager, provider, events };
}

const about = (event: Record<string, unknown>, person: string) => recordIsAbout(event, person, `urn:uuid:${person}`);

describe('page events name the vault owner (#1825)', () => {
  const diary = { title: 'vaults/ann/default/Diary', content: 'old', metadata: { title: 'Diary', author: 'ann', private: true }, uuid: 'u1' };

  test('page-edit by another person is about the vault owner, and not about anyone else', async () => {
    const { manager, events } = makeManager([diary]);
    await manager.savePage('vaults/ann/default/Diary', 'body', { title: 'Diary' }, ADMIN);
    await settle();
    expect(events[0]).toMatchObject({ eventType: 'page-edit', user: 'admin', metadata: { owner: ANN_ID, ownerUser: 'ann' } });
    expect(about(events[0], 'ann')).toBe(true);
    expect(about(events[0], 'bob')).toBe(false);
  });

  test('#3224: a slow owner lookup does not delay the save, and the row is still written once it answers', async () => {
    let answer: (id: string | null) => void = () => undefined;
    const slow = () => new Promise<string | null>(resolve => { answer = resolve; });
    const { manager, events } = makeManager([diary], slow);
    const outcome = await Promise.race([
      manager.savePage('vaults/ann/default/Diary', 'body', { title: 'Diary' }, ADMIN).then(() => 'saved'),
      new Promise(resolve => setTimeout(() => resolve('delayed'), 200))
    ]);
    expect(outcome).toBe('saved');
    answer(ANN_ID);
    await settle();
    expect(events[0]).toMatchObject({ eventType: 'page-edit', metadata: { owner: ANN_ID, ownerUser: 'ann' } });
  });

  test('#3224: an owner lookup that throws logs a warning, writes no unhandled rejection and still saves', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const { manager, provider } = makeManager([diary], async () => { throw new Error('refused'); });
      await expect(manager.savePage('vaults/ann/default/Diary', 'body', { title: 'Diary' }, ADMIN)).resolves.toBeDefined();
      await settle();
      await settle();
      expect(provider.savePage).toHaveBeenCalled();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('page-create in a vault names its owner (only the owner creates there)', async () => {
    const { manager, events } = makeManager();
    await manager.savePage('vaults/ann/default/New', 'body', { title: 'New', private: true }, { username: 'ann', roles: ['reader'], isAuthenticated: true });
    await settle();
    expect(events[0]).toMatchObject({ eventType: 'page-create', metadata: { owner: ANN_ID, ownerUser: 'ann' } });
    expect(about(events[0], 'ann')).toBe(true);
  });

  test('page-rename of a vault page is about the vault owner', async () => {
    const { manager, events } = makeManager([diary]);
    await manager.savePage('vaults/ann/default/Diary', 'body', { title: 'Journal' }, ADMIN);
    await settle();
    expect(events[0]).toMatchObject({ eventType: 'page-rename', metadata: { owner: ANN_ID, ownerUser: 'ann' } });
    expect(about(events[0], 'ann')).toBe(true);
  });

  test('page-link-rewrite of a vault page is about the vault owner', async () => {
    const { manager, events } = makeManager([diary]);
    await manager.savePage('vaults/ann/default/Diary', '[New]', { title: 'Diary' }, ADMIN, { audit: { op: 'link-rewrite', rewriteOf: { from: 'Old', to: 'New' } } });
    await settle();
    expect(events[0]).toMatchObject({ eventType: 'page-link-rewrite', metadata: { owner: ANN_ID } });
    expect(about(events[0], 'ann')).toBe(true);
  });

  test('page-delete of a vault page is about the vault owner', async () => {
    const { manager, events } = makeManager([diary]);
    await manager.deletePage('vaults/ann/default/Diary', ADMIN);
    await settle();
    const deleted = events.find(e => e.eventType === 'page-delete');
    expect(deleted).toMatchObject({ user: 'admin', metadata: { owner: ANN_ID, ownerUser: 'ann' } });
    expect(about(deleted, 'ann')).toBe(true);
    expect(about(deleted, 'bob')).toBe(false);
  });

  test('a refused create in a vault is about the vault owner', async () => {
    const { manager, events } = makeManager();
    await (manager as unknown as { recordCreateRefusal: (ctx: unknown, name: string, reason: string) => Promise<void> })
      .recordCreateRefusal({ username: 'bob', roles: ['reader'], isAuthenticated: true }, 'vaults/ann/default/Nope', 'private_deny');
    expect(events[0]).toMatchObject({ eventType: 'authorization-deny', user: 'bob', metadata: { owner: ANN_ID, ownerUser: 'ann' } });
    expect(about(events[0], 'ann')).toBe(true);
    expect(about(events[0], 'bob')).toBe(true); // bob's own refusal stays his
  });

  test('a public page records no owner: its events stay as they were', async () => {
    const { manager, events } = makeManager([{ title: 'Main', content: 'old', metadata: { title: 'Main', author: 'ann' } }]);
    await manager.savePage('Main', 'body', { title: 'Main' }, ADMIN);
    await settle();
    expect(events[0].metadata).not.toHaveProperty('owner');
    expect(about(events[0], 'ann')).toBe(false);
  });

  test('a shared folder page names no person as its owner', async () => {
    const { manager, events } = makeManager();
    await (manager as unknown as { recordCreateRefusal: (ctx: unknown, name: string, reason: string) => Promise<void> })
      .recordCreateRefusal({ username: 'bob', roles: ['reader'], isAuthenticated: true }, 'shared/team/Plan', 'deny');
    expect(events[0].metadata).not.toHaveProperty('owner');
  });
});
