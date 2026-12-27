/**
 * #2007 slice 1 — PageManager.deleteUserProfilePages: the door that removes a
 * person's own profile page when they delete their own account.
 *
 * It is not the #2008 test-artifact door: an ordinary account's profile page
 * carries no `test-artifact` keyword. It reaches only pages whose author is the
 * person and whose system category is `user-profile`; every other page they
 * wrote stays. Each delete is recorded as `page-delete` first and goes through
 * `deletePage`.
 */
vi.unmock('../PageManager');

import PageManager from '../PageManager';
import { fakeIdentityManager } from '../../test-support/identities';
import { withWriteDoorAllowing } from '../../__tests__/__fixtures__/pageWriteDoor';

type Info = { title: string; uuid: string; metadata: Record<string, unknown> };

const JOB = { username: 'system', origin: 'boot', reason: 'delete the profile page of ann', requestedAt: new Date().toISOString() };

function makeManager(pages: Info[], { auditFails = false } = {}) {
  const deleted: string[] = [];
  const events: Array<Record<string, unknown>> = [];
  const order: string[] = [];
  const provider = {
    getAllPageInfo: vi.fn(() => Promise.resolve(pages.filter((p) => !deleted.includes(p.title)))),
    getPage: vi.fn((id: string) => Promise.resolve(pages.find((p) => p.title === id) ?? null)),
    deletePage: vi.fn((id: string) => { deleted.push(id); order.push(`delete:${id}`); return Promise.resolve(true); })
  };
  const audit = {
    logAuditEvent: vi.fn((event: Record<string, unknown>) => {
      if (auditFails) return Promise.reject(new Error('disk full'));
      events.push(event);
      order.push(`audit:${String((event.metadata as { pageName?: string }).pageName)}`);
      return Promise.resolve('id');
    }),
    flushAuditQueue: vi.fn(() => Promise.resolve())
  };
  const identities = fakeIdentityManager({ ann: 'urn:uuid:ann-1', bob: 'urn:uuid:bob-1' });
  const manager = new PageManager({
    getManager: vi.fn(withWriteDoorAllowing((name: string) => (name === 'AuditManager' ? audit : name === 'IdentityManager' ? identities : null)))
  }) as unknown as {
    provider: unknown;
    deleteUserProfilePages: (ctx: unknown, username: string) => Promise<{
      deleted: Array<{ title: string; uuid: string }>;
      failed: Array<{ title: string; uuid: string; error: string }>;
    }>;
  };
  manager.__setProviderForTest(provider);
  return { manager, deleted, events, order };
}

const page = (title: string, extra: Record<string, unknown> = {}): Info => ({
  title, uuid: `u-${title}`, metadata: { title, 'system-keywords': ['general'], ...extra }
});
const profile = (title: string, author: string) => page(title, { author, 'system-category': 'user-profile' });

describe('PageManager.deleteUserProfilePages (#2007)', () => {
  test('deletes the person\'s own profile page, with no test-artifact keyword needed, and nothing else', async () => {
    const { manager, deleted } = makeManager([
      profile('Profile: ann', 'ann'),
      profile('Profile: bob', 'bob'),
      page('Ann notes', { author: 'ann', 'system-category': 'general' }),
      page('Welcome')
    ]);

    const result = await manager.deleteUserProfilePages(JOB, 'ann');

    expect(deleted).toEqual(['Profile: ann']);
    expect(result.deleted).toEqual([{ title: 'Profile: ann', uuid: 'u-Profile: ann' }]);
    expect(result.failed).toEqual([]);
  });

  test('reaches a profile whose stored author is the identity @id as well as the username (#2097)', async () => {
    const { manager, deleted } = makeManager([profile('Profile: ann', 'urn:uuid:ann-1'), profile('Ann again', 'ann'), profile('Profile: bob', 'urn:uuid:bob-1')]);
    await manager.deleteUserProfilePages(JOB, 'ann');
    expect(deleted.sort()).toEqual(['Ann again', 'Profile: ann']);
  });

  test('records page-delete before each delete, naming the job and why', async () => {
    const { manager, events, order } = makeManager([profile('Profile: ann', 'ann')]);
    await manager.deleteUserProfilePages(JOB, 'ann');
    expect(order).toEqual(['audit:Profile: ann', 'delete:Profile: ann']);
    expect(events[0]).toMatchObject({
      eventType: 'page-delete',
      resource: 'u-Profile: ann',
      metadata: expect.objectContaining({ pageName: 'Profile: ann', ownerUser: 'ann', reason: 'account-deleted' })
    });
  });

  test('a record that cannot be written refuses that delete and is reported', async () => {
    const { manager, deleted } = makeManager([profile('Profile: ann', 'ann')], { auditFails: true });
    const result = await manager.deleteUserProfilePages(JOB, 'ann');
    expect(deleted).toEqual([]);
    expect(result.failed.map((f) => f.title)).toEqual(['Profile: ann']);
  });

  test('refuses an empty username, so it can never match every page', async () => {
    const { manager, deleted } = makeManager([profile('Profile: ann', 'ann'), page('No author')]);
    await expect(manager.deleteUserProfilePages(JOB, '')).rejects.toThrow(/username/);
    expect(deleted).toEqual([]);
  });

  test('a context is mandatory', async () => {
    const { manager } = makeManager([profile('Profile: ann', 'ann')]);
    await expect(manager.deleteUserProfilePages(undefined, 'ann')).rejects.toThrow(/ActorContext/);
  });
});
