/**
 * The password prompt for a locked private store — #1448 (epic #1382).
 *
 * After a restart the session cookie survives but the unwrapped key does not.
 * These pin the unlock door's security properties: it is a password check with
 * login's throttle, it only ever unlocks the caller's own store, it cannot be
 * turned into an open redirect, and it tells an anonymous visitor nothing.
 *
 * Uses its own mkdtemp directory and removes only that.
 */
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import WikiRoutes from '../WikiRoutes';
import { TEST_PRIVATE_STORE_KDF, createUserKeys } from '../../utils/privateStoreCrypto';
import { privateUserKeysPath } from '../../utils/privateStorePath';
import { clearUnlockedPrivateStores, hasUnlockedKey } from '../../utils/privateStoreUnlock';
import { randomUUID } from 'node:crypto';
import { decisionSubject } from '../../context/ActorContext';
import { markRequestSubject, markSubject } from '../../context/coreMint';
// Test passwords are made when the test runs, never written in the source:
// a literal reads to a secret scanner as a hardcoded credential (#1758).
const RIGHT_PW = `pw-${randomUUID()}`;
const WRONG_PW = `pw-${randomUUID()}`;

type Res = {
  render: ReturnType<typeof vi.fn>;
  redirect: ReturnType<typeof vi.fn>;
  status: ReturnType<typeof vi.fn>;
  set: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
};

const newRes = (): Res => {
  const res = { render: vi.fn(), redirect: vi.fn(), set: vi.fn(), send: vi.fn() } as unknown as Res;
  res.status = vi.fn(() => res);
  return res;
};

describe('private store unlock door (#1448)', () => {
  let testDir: string;
  let pagesDir: string;
  let routes: WikiRoutes;
  let authenticate: ReturnType<typeof vi.fn>;
  let auditAuthentication: ReturnType<typeof vi.fn>;
  let throttle: { check: ReturnType<typeof vi.fn>; recordFailure: ReturnType<typeof vi.fn> } | null;
  let adoptUserPageCatalog: ReturnType<typeof vi.fn>;
  let migratePrivateLinks: ReturnType<typeof vi.fn>;
  let buildMissingStoreSearchIndexes: ReturnType<typeof vi.fn>;
  let purgeExpiredOwnPrivateTrash: ReturnType<typeof vi.fn>;
  let convertLegacyAccessOnSignIn: ReturnType<typeof vi.fn>;
  let managers: Record<string, unknown>;

  /** The restart case: the session still names a key-bag handle, the bag is empty. */
  const owner = { username: 'molly', roles: ['reader'], isAuthenticated: true, privateStoreHandle: 'h1' };

  const req = (opts: {
    body?: Record<string, unknown>;
    query?: Record<string, unknown>;
    userContext?: Record<string, unknown>;
    session?: Record<string, unknown>;
  } = {}) =>
    ({
      body: { _csrf: 't', ...(opts.body ?? {}) },
      query: opts.query ?? {},
      userContext: opts.userContext ?? owner,
      session: Object.assign(opts.session ?? { privateStoreHandle: 'h1' }, { save: (opts.session?.save ?? ((cb: () => void) => cb())) }),
      ip: '203.0.113.7',
      get: (h: string) => (h.toLowerCase() === 'user-agent' ? 'TestAgent/1.0' : undefined)
    }) as never;

  async function giveMollyKeys(): Promise<void> {
    const { envelope } = await createUserKeys(RIGHT_PW, { kdf: TEST_PRIVATE_STORE_KDF });
    const keysPath = privateUserKeysPath(pagesDir, 'molly');
    await fs.ensureDir(path.dirname(keysPath));
    await fs.writeJson(keysPath, envelope);
  }

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'store-unlock-routes-'));
    pagesDir = path.join(testDir, 'pages');
    await fs.ensureDir(pagesDir);
    clearUnlockedPrivateStores();
    // #1758: AuthManager names the account it checked; the door accepts only the caller's own.
    authenticate = vi.fn(async (_m: string, c: { username: string; password: string }) =>
      (c.password === RIGHT_PW ? { success: true, username: c.username } : { success: false }));
    adoptUserPageCatalog = vi.fn(async () => 0);
    migratePrivateLinks = vi.fn(async () => 0);
    buildMissingStoreSearchIndexes = vi.fn(async () => 0);
    purgeExpiredOwnPrivateTrash = vi.fn(async () => 0);
    convertLegacyAccessOnSignIn = vi.fn(async () => ({ converted: 0, left: 0 }));
    throttle = null;
    managers = {
      ConfigurationManager: {
        getProperty: (_key: string, def: unknown) => def,
        getResolvedDataPath: () => pagesDir
      },
      AuditManager: { logAuditEvent: vi.fn(async () => 'id'), flushAuditQueue: vi.fn(async () => {}) },
      AuthManager: { authenticate },
      // #1456: an unlock moves the owner's sealed pages into their stores' own indexes.
      PolicyInformationPoint: {
        subjectFor: vi.fn(async (username: string) => markSubject({ username, roles: ['Authenticated'], isAuthenticated: true }))
      },
      PageManager: {
        adoptUserPageCatalog,
        migratePrivateLinks,
        buildMissingStoreSearchIndexes,
        purgeExpiredOwnPrivateTrash,
        convertLegacyAccessOnSignIn
      }
    };
    routes = new WikiRoutes({ getManager: (name: string) => managers[name] ?? null });
    vi.spyOn(routes, 'createWikiContext').mockImplementation(() => ({ hasPermission: async () => true }) as never);
    vi.spyOn(routes, 'getCommonTemplateData').mockResolvedValue({ csrfToken: 't' });
    const internals = routes as unknown as { getLoginThrottle: () => unknown; auditAuthentication: () => Promise<void> };
    vi.spyOn(internals, 'getLoginThrottle').mockImplementation(() => throttle);
    auditAuthentication = vi.fn(async () => undefined);
    vi.spyOn(internals, 'auditAuthentication').mockImplementation(auditAuthentication);
    vi.spyOn(routes, 'renderError').mockResolvedValue(undefined);
  });

  afterEach(async () => {
    clearUnlockedPrivateStores();
    await fs.remove(testDir);
  });

  test('a locked owner is shown the password prompt, carrying where they were going', async () => {
    await giveMollyKeys();
    const res = newRes();
    await routes.privateStoreUnlockPage(req({ query: { next: '/view/Journal' } }), res);
    expect(res.render).toHaveBeenCalledWith('private-store-unlock', expect.objectContaining({ next: '/view/Journal' }));
  });

  test('the right password unlocks the store and returns to the page', async () => {
    await giveMollyKeys();
    const res = newRes();
    await routes.privateStoreUnlock(req({ body: { password: RIGHT_PW, next: '/view/Journal' } }), res);
    expect(res.redirect).toHaveBeenCalledWith('/view/Journal');
    // The session's existing handle was reused — the restart case.
    expect(hasUnlockedKey({ privateStoreHandle: 'h1' })).toBe(true);
    expect(auditAuthentication).toHaveBeenCalledWith(expect.anything(), 'molly', 'success', 'private store unlocked');
    // #1758: the password went through AuthManager, the one door, as a re-check from this request.
    expect(authenticate).toHaveBeenCalledWith('password', { username: 'molly', password: RIGHT_PW },
      { ipAddress: '203.0.113.7', userAgent: 'TestAgent/1.0', purpose: 're-check' });
    // The owner's sealed pages are adopted as the owner, through the unlocked session.
    expect(adoptUserPageCatalog).toHaveBeenCalledWith(expect.objectContaining({ username: 'molly', privateStoreHandle: 'h1' }));
    // #1457: and their links are migrated here, for the same reason — an
    // encrypted store cannot be read by the boot pass, only by its owner.
    expect(migratePrivateLinks).toHaveBeenCalledWith(
      expect.objectContaining({ username: 'molly', privateStoreHandle: 'h1' }),
      'molly'
    );
    // #1458: and a sealed store with no saved search index yet gets one, for
    // the same reason — only the owner's session holds the key to build it.
    expect(buildMissingStoreSearchIndexes).toHaveBeenCalledWith(
      expect.objectContaining({ username: 'molly', privateStoreHandle: 'h1' }),
      'molly'
    );
  });

  test('an unlock runs the upgrade clean-up of the owner\'s own pages, with the key now open', async () => {
    // A vault that was closed at sign-in was held back as not done (#2514); this
    // is the moment it can be opened, so the same per-person pass runs again.
    await giveMollyKeys();
    await routes.privateStoreUnlock(req({ body: { password: RIGHT_PW, next: '/' } }), newRes());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(convertLegacyAccessOnSignIn).toHaveBeenCalledTimes(1);
    expect(convertLegacyAccessOnSignIn).toHaveBeenCalledWith(expect.objectContaining({ username: 'molly', privateStoreHandle: 'h1' }));
  });

  // #3116: the page door decides through decisionSubject, which refuses a copy core did not mark.
  // Each method below is the real decisionSubject, so a spread that drops the mark fails here.
  describe('what an unlock hands the page door is a subject core made (#3116)', () => {
    test('the clean-up after unlock, the catalog, the vault conversions and the link migration all pass decisionSubject', async () => {
      await giveMollyKeys();
      const door = async (ctx: unknown): Promise<unknown> => decisionSubject(ctx as never);
      const pageManager = managers.PageManager as Record<string, unknown>;
      adoptUserPageCatalog.mockImplementation(door);
      migratePrivateLinks.mockImplementation(door);
      buildMissingStoreSearchIndexes.mockImplementation(door);
      convertLegacyAccessOnSignIn.mockImplementation(door);
      const convertVaultAuthorship = vi.fn(door);
      const convertVaultUploaders = vi.fn(door);
      pageManager.convertVaultAuthorship = convertVaultAuthorship;
      managers.AttachmentManager = { convertVaultUploaders };
      const marked = markRequestSubject({ username: 'molly', roles: ['reader'], isAuthenticated: true, privateStoreHandle: 'h1' });
      const res = newRes();
      await routes.privateStoreUnlock(req({ body: { password: RIGHT_PW, next: '/view/Journal' }, userContext: marked }), res);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(res.redirect).toHaveBeenCalledWith('/view/Journal');
      for (const fn of [adoptUserPageCatalog, convertLegacyAccessOnSignIn]) {
        expect(fn).toHaveBeenCalledTimes(1);
        await expect(fn.mock.results[0].value).resolves.toMatchObject({ username: 'molly', privateStoreHandle: 'h1' });
      }
      // The vault conversions catch a refusal and only log it, so read what they returned.
      await expect(convertVaultAuthorship.mock.results[0].value).resolves.toMatchObject({ username: 'molly' });
      await expect(convertVaultUploaders.mock.results[0].value).resolves.toMatchObject({ username: 'molly' });
    });
  });

  test('a clean-up that fails after an unlock does not fail the unlock', async () => {
    await giveMollyKeys();
    convertLegacyAccessOnSignIn.mockRejectedValue(new Error('boom'));
    const res = newRes();
    await routes.privateStoreUnlock(req({ body: { password: RIGHT_PW, next: '/view/Journal' } }), res);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(res.redirect).toHaveBeenCalledWith('/view/Journal');
    expect(hasUnlockedKey({ privateStoreHandle: 'h1' })).toBe(true);
  });

  test('a wrong password leaves it locked and says so', async () => {
    await giveMollyKeys();
    const res = newRes();
    await routes.privateStoreUnlock(req({ body: { password: WRONG_PW, next: '/view/Journal' } }), res);
    expect(res.redirect).not.toHaveBeenCalled();
    expect(res.render).toHaveBeenCalledWith('private-store-unlock', expect.objectContaining({ error: 'That password is not correct.' }));
    expect(hasUnlockedKey({ privateStoreHandle: 'h1' })).toBe(false);
    expect(convertLegacyAccessOnSignIn).not.toHaveBeenCalled();
  });

  test('login\'s throttle applies — a blocked caller is refused even with the right password', async () => {
    // An unlock prompt IS a password check; an unthrottled one would be a way
    // to guess passwords around the sign-in form's limits.
    await giveMollyKeys();
    throttle = { check: vi.fn(() => ({ blocked: true })), recordFailure: vi.fn() };
    const res = newRes();
    await routes.privateStoreUnlock(req({ body: { password: RIGHT_PW, next: '/' } }), res);
    expect(authenticate).not.toHaveBeenCalled();
    expect(hasUnlockedKey({ privateStoreHandle: 'h1' })).toBe(false);
  });

  test('a failed attempt is recorded against the throttle', async () => {
    await giveMollyKeys();
    throttle = { check: vi.fn(() => ({ blocked: false })), recordFailure: vi.fn() };
    await routes.privateStoreUnlock(req({ body: { password: WRONG_PW, next: '/' } }), newRes());
    expect(throttle.recordFailure).toHaveBeenCalled();
    // #1758: the audit record of the check is AuthManager's; the route writes no second one.
    expect(auditAuthentication).not.toHaveBeenCalledWith(expect.anything(), 'molly', 'failure', expect.anything());
  });

  test.each([
    ['//evil.example/phish'],
    ['https://evil.example/'],
    ['/\\evil.example'],
    ['javascript:alert(1)']
  ])('an off-site return address %s is refused — it is not an open redirect', async (next) => {
    await giveMollyKeys();
    const res = newRes();
    await routes.privateStoreUnlock(req({ body: { password: RIGHT_PW, next } }), res);
    const target = res.redirect.mock.calls.at(-1)?.[0] as string;
    expect(target.startsWith('/')).toBe(true);
    expect(target.startsWith('//')).toBe(false);
    expect(target).not.toContain('evil');
  });

  test('a session signed in without a password gets a fresh handle, and the password unlocks it', async () => {
    await giveMollyKeys();
    const session: Record<string, unknown> = {};
    const res = newRes();
    await routes.privateStoreUnlock(
      req({ body: { password: RIGHT_PW, next: '/' }, userContext: { ...owner, privateStoreHandle: undefined }, session }),
      res
    );
    expect(typeof session.privateStoreHandle).toBe('string');
    expect(hasUnlockedKey({ privateStoreHandle: session.privateStoreHandle })).toBe(true);
  });

  test('the redirect waits for the session save, so the next request sees the handle (#3397)', async () => {
    await giveMollyKeys();
    const session: Record<string, unknown> = {};
    let release: () => void = () => undefined;
    session.save = (cb: () => void) => { release = cb; };
    const res = newRes();
    await routes.privateStoreUnlock(
      req({ body: { password: RIGHT_PW, next: '/view/Welcome' }, userContext: { ...owner, privateStoreHandle: undefined }, session }),
      res
    );
    expect(typeof session.privateStoreHandle).toBe('string');
    expect(res.redirect).not.toHaveBeenCalled();
    release();
    expect(res.redirect).toHaveBeenCalledWith('/view/Welcome');
  });

  test('a user with no encrypted store is sent straight back — nothing to unlock', async () => {
    const res = newRes();
    await routes.privateStoreUnlockPage(req({ query: { next: '/view/Home' } }), res);
    expect(res.redirect).toHaveBeenCalledWith('/view/Home');
    expect(res.render).not.toHaveBeenCalled();
  });

  test('an anonymous visitor is sent back and no password is ever checked', async () => {
    await giveMollyKeys();
    const anonymous = { username: 'Anonymous', roles: ['anonymous'], isAuthenticated: false };
    const res = newRes();
    await routes.privateStoreUnlock(req({ body: { password: RIGHT_PW, next: '/' }, userContext: anonymous, session: {} }), res);
    expect(res.redirect).toHaveBeenCalledWith('/');
    expect(authenticate).not.toHaveBeenCalled();
  });

  test('one user cannot unlock another\'s store — only the subject\'s own keys are read', async () => {
    // molly has a store; root (no keys) submits molly's password. There is
    // nothing of root's to unlock, so it is refused before any check, and
    // molly's store stays locked.
    await giveMollyKeys();
    const root = { username: 'root', roles: ['admin'], isAuthenticated: true, privateStoreHandle: 'h2' };
    const res = newRes();
    await routes.privateStoreUnlock(req({ body: { password: RIGHT_PW, next: '/' }, userContext: root, session: { privateStoreHandle: 'h2' } }), res);
    expect(authenticate).not.toHaveBeenCalled();
    expect(hasUnlockedKey({ privateStoreHandle: 'h2' })).toBe(false);
    expect(hasUnlockedKey({ privateStoreHandle: 'h1' })).toBe(false);
  });

  describe('with the 12 recovery words (#1453)', () => {
    /** Molly's keys, returning the words that also open them. */
    async function giveMollyKeysWithWords(): Promise<string> {
      const { envelope, mnemonic } = await createUserKeys(RIGHT_PW, { kdf: TEST_PRIVATE_STORE_KDF });
      await fs.outputJson(privateUserKeysPath(pagesDir, 'molly'), envelope);
      return mnemonic;
    }

    test('the right words unlock the store, run the unlock work and return to the page', async () => {
      const words = await giveMollyKeysWithWords();
      const res = newRes();

      await routes.privateStoreUnlock(req({ body: { words, next: '/view/Journal' } }), res);

      expect(res.redirect).toHaveBeenCalledWith('/view/Journal');
      expect(hasUnlockedKey({ privateStoreHandle: 'h1' })).toBe(true);
      expect(adoptUserPageCatalog).toHaveBeenCalled();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(convertLegacyAccessOnSignIn).toHaveBeenCalledWith(expect.objectContaining({ username: 'molly', privateStoreHandle: 'h1' }));
      // No password check ran: the words ARE the proof.
      expect(authenticate).not.toHaveBeenCalled();
      expect(auditAuthentication).toHaveBeenCalledWith(expect.anything(), 'molly', 'success', 'private store unlocked with recovery words');
    });

    test('wrong words unlock nothing, are counted by the throttle, and never reach the record', async () => {
      const words = await giveMollyKeysWithWords();
      const wrong = words.split(' ').reverse().join(' ');
      throttle = { check: vi.fn(() => ({ blocked: false })), recordFailure: vi.fn() };
      const res = newRes();

      await routes.privateStoreUnlock(req({ body: { words: wrong, next: '/' } }), res);

      expect(hasUnlockedKey({ privateStoreHandle: 'h1' })).toBe(false);
      expect(throttle.recordFailure).toHaveBeenCalled();
      expect(res.render).toHaveBeenCalledWith('private-store-unlock', expect.objectContaining({ mode: 'words', error: expect.any(String) }));
      // What reaches the record: everything after the request (auditAuthentication
      // reads only the address and user agent from that).
      const recorded = JSON.stringify(auditAuthentication.mock.calls.map(call => call.slice(1)));
      for (const w of wrong.split(' ')) expect(recorded).not.toContain(w);
    });

    test('a throttled caller is refused even with the right words', async () => {
      const words = await giveMollyKeysWithWords();
      throttle = { check: vi.fn(() => ({ blocked: true })), recordFailure: vi.fn() };

      await routes.privateStoreUnlock(req({ body: { words, next: '/' } }), newRes());

      expect(hasUnlockedKey({ privateStoreHandle: 'h1' })).toBe(false);
    });

    test('the redirect waits for the session save after the words work (#3397)', async () => {
      const words = await giveMollyKeysWithWords();
      const session: Record<string, unknown> = {};
      let release: () => void = () => undefined;
      session.save = (cb: () => void) => { release = cb; };
      const res = newRes();
      await routes.privateStoreUnlock(req({ body: { words, next: '/view/Welcome' }, session }), res);
      expect(typeof session.privateStoreHandle).toBe('string');
      expect(res.redirect).not.toHaveBeenCalled();
      release();
      expect(res.redirect).toHaveBeenCalledWith('/view/Welcome');
    });

    test('a session with no key-bag handle keeps the new one only when the words work', async () => {
      const words = await giveMollyKeysWithWords();
      const failing = { } as Record<string, unknown>;
      await routes.privateStoreUnlock(req({ body: { words: 'wrong words', next: '/' }, session: failing }), newRes());
      expect(failing.privateStoreHandle).toBeUndefined();

      const working = { } as Record<string, unknown>;
      await routes.privateStoreUnlock(req({ body: { words, next: '/' }, session: working }), newRes());
      expect(typeof working.privateStoreHandle).toBe('string');
    });
  });
});

