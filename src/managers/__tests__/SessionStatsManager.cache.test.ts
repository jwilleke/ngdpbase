/**
 * listSessionUsers caches each store's list briefly (#3333).
 */
import SessionStatsManager, { listSessionUsers, clearSessionUsersCache } from '../SessionStatsManager';

describe('listSessionUsers cache (#3333)', () => {
  let data: Record<string, unknown>[];
  let fail: boolean;

  function makeStore() {
    return {
      all: vi.fn((cb: (err: unknown, sessions?: unknown) => void) => {
        if (fail) cb(new Error('disk'));
        else cb(null, data);
      })
    };
  }

  beforeEach(() => {
    data = [{ username: 'alice' }];
    fail = false;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  });

  afterEach(() => {
    clearSessionUsersCache();
    vi.useRealTimers();
  });

  test('reuses the result within ten seconds and scans again once they pass', async () => {
    const store = makeStore();
    expect((await listSessionUsers(store)).users).toEqual(['alice']);
    data = [{ username: 'bob' }];
    vi.setSystemTime(Date.now() + 9999);
    expect((await listSessionUsers(store)).users).toEqual(['alice']);
    expect(store.all).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 1);
    expect((await listSessionUsers(store)).users).toEqual(['bob']);
    expect(store.all).toHaveBeenCalledTimes(2);
  });

  test('concurrent calls share one scan', async () => {
    const store = makeStore();
    const results = await Promise.all([listSessionUsers(store), listSessionUsers(store), listSessionUsers(store)]);
    expect(results.map((r) => r.users)).toEqual([['alice'], ['alice'], ['alice']]);
    expect(store.all).toHaveBeenCalledTimes(1);
  });

  test('keeps separate stores separate and caches the length-only fallback', async () => {
    const first = makeStore();
    const second = { length: vi.fn((cb: (err: unknown, count?: number) => void) => cb(null, 2)) };
    expect(await listSessionUsers(first)).toEqual({ users: ['alice'], anonymous: 0, total: 1 });
    expect(await listSessionUsers(second)).toEqual({ users: [], anonymous: 2, total: 2 });
    expect(await listSessionUsers(second)).toEqual({ users: [], anonymous: 2, total: 2 });
    expect(second.length).toHaveBeenCalledTimes(1);
  });

  test('does not cache a failed scan', async () => {
    const store = makeStore();
    fail = true;
    await expect(listSessionUsers(store)).rejects.toThrow('disk');
    fail = false;
    expect((await listSessionUsers(store)).users).toEqual(['alice']);
    expect(store.all).toHaveBeenCalledTimes(2);
  });

  test('clearing the cache and destroying a session force a new scan', async () => {
    const store = { ...makeStore(), destroy: (_sid: string, cb: (err: unknown) => void) => cb(null) };
    const manager = new SessionStatsManager({});
    manager.attachStore(store);
    await manager.users();
    data = [{ username: 'bob' }];
    clearSessionUsersCache(store);
    expect((await manager.users()).users).toEqual(['bob']);
    data = [];
    await manager.destroy('one');
    expect((await manager.users()).users).toEqual([]);
    data = [{ username: 'carol' }];
    clearSessionUsersCache();
    expect((await manager.users()).users).toEqual(['carol']);
    expect(store.all).toHaveBeenCalledTimes(4);
  });

  test('a caller changing the returned list does not change the cached one', async () => {
    const store = makeStore();
    const first = await listSessionUsers(store);
    first.users.push('changed');
    expect((await listSessionUsers(store)).users).toEqual(['alice']);
  });

  test('a scan cleared while in flight does not replace a newer result', async () => {
    let release: ((err: unknown, sessions?: unknown) => void) | undefined;
    let calls = 0;
    const store = {
      all: (cb: (err: unknown, sessions?: unknown) => void) => {
        calls++;
        if (calls === 1) release = cb;
        else cb(null, [{ username: 'new' }]);
      }
    };
    const old = listSessionUsers(store);
    clearSessionUsersCache(store);
    expect((await listSessionUsers(store)).users).toEqual(['new']);
    release(null, [{ username: 'old' }]);
    await old;
    expect((await listSessionUsers(store)).users).toEqual(['new']);
    expect(calls).toBe(2);
  });
});
