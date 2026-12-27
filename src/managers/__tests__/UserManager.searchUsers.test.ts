'use strict';
import { roleManagerOver } from './__fixtures__/roleManagerOver';

/**
 * Tests for UserManager.searchUsers(, ACTOR) — issue #466
 */

/** #1179: search-user is a disclosive lookup; it records who asked. */
const ACTOR = { username: 'root', roles: ['admin'], isAuthenticated: true };

const makeUser = (overrides = {}) => ({
  username: 'testuser',
  displayName: 'Test User',
  email: 'test@example.com',
  roles: ['reader'],
  isActive: true,
  password: 'hashed:test-fixture',
  isSystem: false,
  isExternal: false,
  createdAt: new Date().toISOString(),
  loginCount: 0,
  preferences: {},
  ...overrides
});

describe('UserManager#searchUsers()', () => {
  let UserManager;
  let manager;
  let mockProvider;

  const users = [
    makeUser({ username: 'alice',   displayName: 'Alice Smith',   email: 'alice@example.com',   roles: ['admin'],       isActive: true  }),
    makeUser({ username: 'bob',     displayName: 'Bob Jones',     email: 'bob@example.com',     roles: ['editor'],      isActive: true  }),
    makeUser({ username: 'carol',   displayName: 'Carol White',   email: 'carol@corp.com',      roles: ['reader'],      isActive: true  }),
    makeUser({ username: 'dave',    displayName: 'Dave Brown',    email: 'dave@corp.com',       roles: ['user-admin'],  isActive: false }),
    makeUser({ username: 'erin',    displayName: 'Erin Alice',    email: 'erin@example.com',    roles: ['reader'],      isActive: true  })
  ];

  // #617 iteration 3b: searchUsers' role filter resolves via RoleManager.
  // The mocks below translate the legacy `roles: [...]` test fixture data
  // into RoleManager.listByMember responses, keyed by Person @id of the
  // form `urn:uuid:test:<username>`.
  const personIdFor = (username) => `urn:uuid:test:${username}`;

  const pdp = { decide: vi.fn(async (_subject: unknown, _request: { action: string }) => ({ permit: true, applicable: true })) };

  const makeEngine = (allUsers) => {
    const identityManager = {
      getByUserIdentifier: vi.fn(async (_ctx: unknown, username: string) => {
        const u = allUsers.find((x) => x.username === username);
        return u ? { '@id': personIdFor(username), identifier: username } : null;
      })
    };
    const roleManager = {
      listByMember: vi.fn(async (personId) => {
        const username = personId.replace('urn:uuid:test:', '');
        const u = allUsers.find((x) => x.username === username);
        if (!u || !Array.isArray(u.roles)) return [];
        return u.roles.map((r) => ({ '@id': `r-${r}`, namedPosition: r, organization: { '@id': 'o' } }));
      })
    };
    const engine = {
      getManager: vi.fn((name) => {
        if (name === 'IdentityManager') return identityManager;
        if (name === 'RoleManager') return roles;
        // #2018: searchUsers decides search-user with the caller's context.
        if (name === 'PolicyDecisionPoint') return pdp;
        return null;
      }),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
    };
    // #1431 step 12: membership is RoleManager's; the stub is its storage.
    const roles = roleManagerOver(engine, roleManager);
    return engine;
  };

  beforeEach(async () => {
    vi.resetModules();
    const mod = await import('../UserManager');
    UserManager = mod.default ?? mod;

    mockProvider = {
      getAllUsers: vi.fn().mockResolvedValue(new Map(users.map(u => [u.username, u]))),
      getUser: vi.fn(async (username) => users.find(u => u.username === username) ?? null),
      saveUser: vi.fn(),
      deleteUser: vi.fn()
    };

    manager = new UserManager(makeEngine(users));
    manager.provider = mockProvider;
  });

  test('asks the PDP for search-user with the caller\'s context (#2018)', async () => {
    pdp.decide.mockClear();
    await manager.searchUsers('', {}, ACTOR);
    expect(pdp.decide).toHaveBeenCalledWith(ACTOR, { action: 'search-user' });
  });

  test('refused without search-user: throws ContactRefusedError and reads no user (#2018)', async () => {
    pdp.decide.mockResolvedValueOnce({ permit: false, applicable: true });
    await expect(manager.searchUsers('alice', {}, { username: 'nobody', roles: [], isAuthenticated: true }))
      .rejects.toMatchObject({ name: 'ContactRefusedError', permission: 'search-user' });
    expect(mockProvider.getAllUsers).not.toHaveBeenCalled();
  });

  test('returns all active users when query is empty', async () => {
    const results = await manager.searchUsers('', {}, ACTOR);
    expect(results.length).toBe(4); // dave is inactive
    expect(results.find(u => u.username === 'dave')).toBeUndefined();
  });

  test('matches username (case-insensitive)', async () => {
    const results = await manager.searchUsers('ALICE', {}, ACTOR);
    const usernames = results.map(u => u.username);
    expect(usernames).toContain('alice');
    expect(usernames).toContain('erin'); // displayName: 'Erin Alice'
  });

  test('matches displayName (case-insensitive)', async () => {
    const results = await manager.searchUsers('jones', {}, ACTOR);
    expect(results.map(u => u.username)).toContain('bob');
  });

  test('matches email (case-insensitive)', async () => {
    const results = await manager.searchUsers('corp.com', {}, ACTOR);
    const usernames = results.map(u => u.username);
    expect(usernames).toContain('carol');
    expect(usernames).not.toContain('alice');
  });

  test('filters by role', async () => {
    const results = await manager.searchUsers('', { role: 'editor' }, ACTOR);
    expect(results.length).toBe(1);
    expect(results[0].username).toBe('bob');
  });

  test('respects limit', async () => {
    const results = await manager.searchUsers('', { limit: 2 }, ACTOR);
    expect(results.length).toBe(2);
  });

  test('includes inactive users when activeOnly is false', async () => {
    const results = await manager.searchUsers('', { activeOnly: false }, ACTOR);
    const usernames = results.map(u => u.username);
    expect(usernames).toContain('dave');
  });

  test('never returns password field', async () => {
    const results = await manager.searchUsers('', {}, ACTOR);
    results.forEach(u => expect(u).not.toHaveProperty('password'));
  });

  test('returns empty array when no users match', async () => {
    const results = await manager.searchUsers('zzznomatch', {}, ACTOR);
    expect(results).toEqual([]);
  });

  test('returns empty array when role filter matches nothing', async () => {
    const results = await manager.searchUsers('', { role: 'nonexistent-role' }, ACTOR);
    expect(results).toEqual([]);
  });

  test('combined query + role filter', async () => {
    const results = await manager.searchUsers('example.com', { role: 'admin' }, ACTOR);
    expect(results.map(u => u.username)).toContain('alice');
    expect(results.map(u => u.username)).not.toContain('bob');
  });

  // #2302: the search bar's Author and Editor menus show display names, so a
  // typed name is turned into the accounts it names. Exact, any case; a
  // closed account still named the pages it wrote.
  describe('usernamesNamed()', () => {
    test('matches a display name or a username exactly, in any case', async () => {
      expect(await manager.usernamesNamed('alice smith')).toEqual(['alice']);
      expect(await manager.usernamesNamed('  CAROL ')).toEqual(['carol']);
      expect(await manager.usernamesNamed('Dave Brown')).toEqual(['dave']);
    });

    test('a part of a name, or no name, matches nobody', async () => {
      expect(await manager.usernamesNamed('Smith')).toEqual([]);
      expect(await manager.usernamesNamed('')).toEqual([]);
    });

    test('two accounts with one display name are both named', async () => {
      mockProvider.getAllUsers.mockResolvedValue(new Map([...users, makeUser({ username: 'alice2', displayName: 'Alice Smith' })].map(u => [u.username, u])));
      expect((await manager.usernamesNamed('Alice Smith')).sort()).toEqual(['alice', 'alice2']);
    });
  });
});
