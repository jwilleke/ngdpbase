/**
 * The store door routes — #1414 (epic #1382).
 */

import ejs from 'ejs';
import fs from 'fs-extra';
import { JSDOM } from 'jsdom';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import WikiRoutes, { storeSealRateLimiter } from '../WikiRoutes';
import { privateStoreRoot, privateUserKeysPath, storeMetaPath } from '../../utils/privateStorePath';
import { clearUnlockedPrivateStores, dekFor, kekFor } from '../../utils/privateStoreUnlock';
import { clearPendingWords } from '../../utils/privateStoreDoor';
import { pageUrl } from '../../utils/pageUrl';
import { vaultKindCategories } from '../../test-support/vaults';
import { isSealedBytes, openBytes, recoveryWordsId } from '../../utils/privateStoreCrypto';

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

describe('store door routes (#1414)', () => {
  let testDir: string;
  let pagesDir: string;
  let audit: { logAuditEvent: ReturnType<typeof vi.fn>; flushAuditQueue: ReturnType<typeof vi.fn> };
  let routes: WikiRoutes;
  let renderError: ReturnType<typeof vi.spyOn>;
  const subject = { username: 'molly', roles: ['Authenticated'], isAuthenticated: true, privateStoreHandle: 'h1' };

  // #1505: vault kinds are system-category entries.
  const config: Record<string, unknown> = {
    'ngdpbase.system-category': vaultKindCategories({
      default: { encrypt: false },
      vault: { encrypt: true },
      yourphr: { owner: 'yourphr', encrypt: false }
    }),
    'ngdpbase.stores.recovery.confirmretries': 1
  };
  /** #1414 step 2: where the addon owning `yourphr` stands. */
  let ownerState: string;
  /** #3477: whether the account has a password of its own; a passkey-only account has none. */
  let accountHasPassword: boolean;
  /** #1928: the recovery-words document as it stands, and the consents recorded. */
  let wordsVersion: string;
  let consent: { documents: ReturnType<typeof vi.fn>; accept: ReturnType<typeof vi.fn> };
  /** The tick and the wording's version a confirm form sends (#1928). */
  const TICK = { saved: 'on', 'words-document': 'recovery-words', 'words-version': '1' };

  const req = (kind: string, body: Record<string, unknown> = {}, userContext: Record<string, unknown> = subject, query: Record<string, unknown> = {}) =>
    ({ params: { kind }, query, body: { _csrf: 't', ...body }, userContext, ip: '203.0.113.7', get: () => undefined, session: {} }) as never;

  const renderedStep = (res: Res) => (res.render.mock.calls.at(-1)?.[1] as { step?: string } | undefined)?.step;
  const renderedWords = (res: Res) => (res.render.mock.calls.at(-1)?.[1] as { words?: string[] } | undefined)?.words ?? [];

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'store-door-routes-'));
    ownerState = 'loaded';
    accountHasPassword = true;
    pagesDir = path.join(testDir, 'pages');
    audit = { logAuditEvent: vi.fn(async () => 'id'), flushAuditQueue: vi.fn(async () => {}) };
    wordsVersion = '1';
    consent = {
      documents: vi.fn(async (scope: string) => (scope === 'recovery-words' ? [{ id: 'recovery-words', scope, title: 'Your Recovery Words', version: wordsVersion, effective: null }] : [])),
      accept: vi.fn(async () => [])
    };
    const managers: Record<string, unknown> = {
      ConsentManager: consent,
      ConfigurationManager: {
        getProperty: (key: string, def: unknown) => (key in config ? config[key] : def),
        getResolvedDataPath: () => pagesDir
      },
      AuditManager: audit,
      UserManager: { hasPassword: vi.fn(async () => accountHasPassword) },
      AddonsManager: {
        storeOwnerState: () => ownerState
      },
      // #1758: AuthManager names the account it checked; the door accepts only the caller's own.
      AuthManager: { authenticate: vi.fn(async (_m: string, c: { username: string; password: string }) => (c.password === 'right-pw' ? { success: true, username: c.username } : { success: false })) }
    };
    routes = new WikiRoutes({ getManager: (name: string) => managers[name] ?? null });
    vi.spyOn(routes, 'createWikiContext').mockImplementation(() => ({ hasPermission: async () => true }) as never);
    vi.spyOn(routes, 'getCommonTemplateData').mockResolvedValue({ csrfToken: 't' });
    // Private helpers: the sign-in throttle and the failed-attempt record are the login form's, tested there.
    const internals = routes as unknown as { getLoginThrottle: () => unknown; auditAuthentication: () => Promise<void> };
    vi.spyOn(internals, 'getLoginThrottle').mockReturnValue(null);
    vi.spyOn(internals, 'auditAuthentication').mockResolvedValue(undefined);
    renderError = vi.spyOn(routes, 'renderError').mockResolvedValue(undefined);
  });

  afterEach(async () => {
    storeSealRateLimiter.reset();
    clearPendingWords();
    clearUnlockedPrivateStores();
    await fs.remove(testDir);
  });

  describe('a session with no store handle, such as a passkey sign-in (#3477)', () => {
    // As in production: a request's subject is frozen, so the route cannot write a handle onto it.
    const passkey = () => Object.freeze({ ...subject, privateStoreHandle: undefined }) as Record<string, unknown>;
    const reqWithSession = (kind: string, body: Record<string, unknown>, userContext: Record<string, unknown>) =>
      req(kind, body, userContext) as unknown as { session: Record<string, unknown> };
    const writePlain = async () => {
      const root = privateStoreRoot(pagesDir, 'molly', 'default');
      await fs.outputFile(path.join(root, 'u1.md'), 'secret body');
      return root;
    };
    const typed = (words: string[]) => Object.fromEntries(words.map((w, i) => [`word${i + 1}`, w]));

    test('the pages that only show the door reach the form, not a 403', async () => {
      const ctx = passkey();
      let res = newRes();
      await routes.storeDoorPage(req('vault', {}, ctx), res);
      expect(renderedStep(res)).toBe('intro-sealed');
      expect((res.render.mock.calls.at(-1)?.[1] as { needsPassword?: boolean }).needsPassword).toBe(true);
      res = newRes();
      await routes.storeDoorConfirmPage(req('vault', {}, ctx), res);
      expect(renderError).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), 403, 'Password sign-in needed', expect.anything());
    });

    test('an unencrypted store is not created for a session with no handle, and no password is taken for it', async () => {
      const request = reqWithSession('default', {}, passkey());
      await routes.storeDoorEnter(request, newRes());
      expect(renderError).toHaveBeenCalledWith(expect.anything(), expect.anything(), 403, 'Password sign-in needed', expect.any(String));
      expect(await fs.pathExists(storeMetaPath(pagesDir, 'molly', 'default'))).toBe(false);
      expect(request.session.privateStoreHandle).toBeUndefined();
    });

    test('a session that holds a handle still creates an unencrypted store at once', async () => {
      const res = newRes();
      await routes.storeDoorEnter(req('default', {}, subject), res);
      expect(await fs.pathExists(storeMetaPath(pagesDir, 'molly', 'default'))).toBe(true);
      expect(res.redirect).toHaveBeenCalled();
    });

    describe('an account with no password (#3477 test c)', () => {
      const shown = (res: Res) => res.render.mock.calls.at(-1)?.[1] as { step?: string; error?: string; noPassword?: boolean };

      test('Encrypt and create says so, is not told the password is wrong, and writes nothing', async () => {
        accountHasPassword = false;
        const request = reqWithSession('vault', { password: 'anything' }, passkey());
        const res = newRes();
        await routes.storeDoorEnter(request, res);
        expect(shown(res).step).toBe('intro-sealed');
        expect(shown(res).noPassword).toBe(true);
        expect(shown(res).error).not.toContain('not correct');
        expect(shown(res).error).toContain('no password');
        expect(request.session.privateStoreHandle).toBeUndefined();
        expect(await fs.pathExists(storeMetaPath(pagesDir, 'molly', 'vault'))).toBe(false);
        expect(await fs.pathExists(privateUserKeysPath(pagesDir, 'molly'))).toBe(false);
      });

      test('the encrypt step says so and leaves the files as they were', async () => {
        accountHasPassword = false;
        const root = await writePlain();
        const res = newRes();
        await routes.storeDoorSeal(reqWithSession('default', { password: 'anything' }, passkey()), res);
        expect(shown(res).step).toBe('seal');
        expect(shown(res).noPassword).toBe(true);
        expect(shown(res).error).not.toContain('not correct');
        expect(await fs.readFile(path.join(root, 'u1.md'), 'utf8')).toBe('secret body');
      });

      test('the page links to the account page to add one', async () => {
        accountHasPassword = false;
        const res = newRes();
        await routes.storeDoorEnter(req('vault', { password: 'x' }, passkey()), res);
        const views = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../views');
        const html = await ejs.renderFile(path.join(views, 'store-door.ejs'), {
          pageName: '', pageUrl, jsonForScript: (v: unknown) => JSON.stringify(v), lockedUnless: () => '', shareEnabled: true,
          storeName: 'vault', doorUrl: '/stores/vault', ...(res.render.mock.calls.at(-1)?.[1] as Record<string, unknown>)
        });
        const doc = new JSDOM(html).window.document;
        expect(doc.querySelector('[data-no-password] a[href="/profile"]')).not.toBeNull();
        expect(doc.body.textContent).not.toContain('That password is not correct.');
      });
    });

    test('the right password encrypts the vault: words, confirm, sealed, and the session keeps a handle', async () => {
      const root = await writePlain();
      const ctx = passkey();
      const request = reqWithSession('default', { password: 'right-pw' }, ctx);
      let res = newRes();
      await routes.storeDoorSeal(request, res);
      expect(renderedStep(res)).toBe('words');
      expect(typeof request.session.privateStoreHandle).toBe('string');

      const words = renderedWords(res);
      res = newRes();
      // The next request carries the handle the session now holds.
      await routes.storeDoorConfirm(req('default', { ...typed(words), ...TICK }, { ...ctx, privateStoreHandle: request.session.privateStoreHandle }), res);
      expect(renderedStep(res)).toBe('done');
      expect(isSealedBytes(await fs.readFile(path.join(root, 'u1.md')))).toBe(true);
    });

    test('an owner whose key is already on disk seals with the password alone', async () => {
      let res = newRes();
      await routes.storeDoorEnter(req('vault', { password: 'right-pw' }), res);
      await routes.storeDoorConfirm(req('vault', { ...typed(renderedWords(res)), ...TICK }), newRes());
      clearUnlockedPrivateStores();
      const root = await writePlain();

      res = newRes();
      await routes.storeDoorSeal(req('default', { password: 'right-pw' }, passkey()), res);
      expect(renderedStep(res)).toBe('sealed');
      expect(isSealedBytes(await fs.readFile(path.join(root, 'u1.md')))).toBe(true);
    });

    test('a wrong password writes nothing and the session stays without a handle', async () => {
      const root = await writePlain();
      const ctx = passkey();
      const request = reqWithSession('default', { password: 'wrong' }, ctx);
      const res = newRes();
      await routes.storeDoorSeal(request, res);
      expect(renderedStep(res)).toBe('seal');
      expect(request.session.privateStoreHandle).toBeUndefined();
      expect(await fs.readFile(path.join(root, 'u1.md'), 'utf8')).toBe('secret body');
      expect(await fs.pathExists(privateUserKeysPath(pagesDir, 'molly'))).toBe(false);

      const enter = reqWithSession('vault', { password: 'wrong' }, ctx);
      await routes.storeDoorEnter(enter, newRes());
      expect(enter.session.privateStoreHandle).toBeUndefined();
    });
  });

  test('policy decides, not a role name: an admin whom no policy grants store-create is refused at every door route', async () => {
    const asked: string[] = [];
    const admin = { ...subject, roles: ['admin', 'Authenticated'] };
    vi.mocked(routes.createWikiContext).mockImplementation(() => ({
      userContext: admin,
      hasPermission: async (permission: string) => { asked.push(permission); return false; },
      holdsPermission: async () => false // #1635: not held, so a plain refusal
    }) as never);

    for (const route of ['storeDoorPage', 'storeDoorEnter', 'storeDoorConfirmPage', 'storeDoorConfirm'] as const) {
      const res = newRes();
      await routes[route](req('default', {}, admin), res);
      expect(renderError).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), 403, 'Access Denied', expect.stringContaining('store-create'));
      expect(res.render).not.toHaveBeenCalled();
    }
    expect(asked).toEqual(['store-create', 'store-create', 'store-create', 'store-create']);
    expect(audit.logAuditEvent).not.toHaveBeenCalled();
    expect(await fs.pathExists(storeMetaPath(pagesDir, 'molly', 'default'))).toBe(false);
  });

  test('an anonymous caller refused by policy is sent to sign in, and nothing is created', async () => {
    const anonymous = { username: 'Anonymous', roles: ['Anonymous', 'All'], isAuthenticated: false };
    vi.mocked(routes.createWikiContext).mockImplementation(() => ({
      userContext: anonymous,
      hasPermission: async () => false,
      holdsPermission: async () => false // #1635
    }) as never);
    const res = newRes();
    const request = { ...(req('default', {}, anonymous) as object), originalUrl: '/stores/default' };
    Object.assign(res, { req: request }); // as Express does: the refusal reads the return page from res.req
    await routes.storeDoorEnter(request, res);

    expect(res.redirect).toHaveBeenCalledWith('/login?redirect=%2Fstores%2Fdefault');
    expect(audit.logAuditEvent).not.toHaveBeenCalled();
    expect(await fs.pathExists(storeMetaPath(pagesDir, 'Anonymous', 'default'))).toBe(false);
  });

  test.each([
    ['failed', 'unavailable'],
    ['disabled', 'disabled'],
    ['absent', 'not-installed']
  ])('an addon\'s kind whose owner is %s: the door is shut (503, %s) and nothing is created', async (state, reason) => {
    ownerState = state;
    const shown = newRes();
    const entered = newRes();
    await routes.storeDoorPage(req('yourphr'), shown);
    await routes.storeDoorEnter(req('yourphr'), entered);

    for (const res of [shown, entered]) {
      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.render.mock.calls.at(-1)?.[1]).toMatchObject({ step: 'closed', closedReason: reason });
    }
    expect(await fs.pathExists(storeMetaPath(pagesDir, 'molly', 'yourphr'))).toBe(false);
    expect(audit.logAuditEvent).not.toHaveBeenCalled();
  });
  test('an addon\'s kind whose owner is loaded opens as any other', async () => {
    const res = newRes();
    await routes.storeDoorEnter(req('yourphr'), res);

    expect(await fs.readJson(storeMetaPath(pagesDir, 'molly', 'yourphr'))).toMatchObject({ kind: 'yourphr', encrypt: false });
  });

  test('an unknown kind is a 404', async () => {
    await routes.storeDoorPage(req('nosuch'), newRes());
    expect(renderError).toHaveBeenCalledWith(expect.anything(), expect.anything(), 404, 'Not Found', expect.any(String));
  });

  test('an unencrypted kind is recorded, then created', async () => {
    const res = newRes();
    await routes.storeDoorEnter(req('default'), res);

    expect(await fs.readJson(storeMetaPath(pagesDir, 'molly', 'default'))).toMatchObject({ kind: 'default', encrypt: false });
    expect(audit.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'store-create',
      user: 'molly',
      metadata: expect.objectContaining({ store: 'default', encrypt: false, keyCreated: false })
    }));
    expect(res.redirect).toHaveBeenCalledWith('/my/vaults');
  });

  test('when the record cannot be written, nothing is created (refuse on failure)', async () => {
    audit.logAuditEvent.mockRejectedValue(new Error('disk full'));
    await routes.storeDoorEnter(req('default'), newRes());

    expect(await fs.pathExists(storeMetaPath(pagesDir, 'molly', 'default'))).toBe(false);
    expect(renderError).toHaveBeenCalledWith(expect.anything(), expect.anything(), 500, 'Error', expect.stringMatching(/Nothing was saved/));
  });

  test('sealed kind, no key yet: password, words once, confirm, then keys and store written and unlocked', async () => {
    let res = newRes();
    await routes.storeDoorEnter(req('vault', { password: 'wrong' }), res);
    expect(renderedStep(res)).toBe('intro-sealed');
    expect(await fs.pathExists(privateUserKeysPath(pagesDir, 'molly'))).toBe(false);

    res = newRes();
    await routes.storeDoorEnter(req('vault', { password: 'right-pw' }), res);
    expect(renderedStep(res)).toBe('words');
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
    const words = renderedWords(res);
    expect(words).toHaveLength(12);
    // Nothing exists until the words come back.
    expect(await fs.pathExists(privateUserKeysPath(pagesDir, 'molly'))).toBe(false);
    expect(await fs.pathExists(storeMetaPath(pagesDir, 'molly', 'vault'))).toBe(false);

    res = newRes();
    await routes.storeDoorConfirmPage(req('vault'), res);
    expect(renderedStep(res)).toBe('confirm');
    expect(renderedWords(res)).toEqual([]);

    res = newRes();
    const typed = Object.fromEntries(words.map((w, i) => [`word${i + 1}`, w]));
    await routes.storeDoorConfirm(req('vault', { ...typed, ...TICK }), res);
    expect(renderedStep(res)).toBe('done');

    expect(await fs.pathExists(privateUserKeysPath(pagesDir, 'molly'))).toBe(true);
    expect(await fs.readJson(storeMetaPath(pagesDir, 'molly', 'vault'))).toMatchObject({ kind: 'vault', encrypt: true });
    expect(audit.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'store-create',
      metadata: expect.objectContaining({ store: 'vault', encrypt: true, keyCreated: true })
    }));
    // The record never carries the words.
    expect(JSON.stringify(audit.logAuditEvent.mock.calls)).not.toContain(words[0] + ' ' + words[1]);
    // This session can now read and write the new store.
    expect(kekFor(subject)).toBeDefined();
    expect(dekFor(subject, 'molly', 'vault')).toBeDefined();
  });

  describe('Download and Print while the words wait (#2144)', () => {
    type ExportRes = Res & { setHeader: ReturnType<typeof vi.fn> };
    const exportRes = (): ExportRes => Object.assign(newRes(), { setHeader: vi.fn() });
    const exported = () => audit.logAuditEvent.mock.calls.map((c) => c[0] as Record<string, unknown>).filter((e) => e.eventType === 'recovery-words-export');

    test('a plain text file of the waiting words: no-store, an attachment, audited with the set and never the words; gone once confirmed', async () => {
      const shown = newRes();
      await routes.storeDoorEnter(req('vault', { password: 'right-pw' }), shown);
      const words = renderedWords(shown);

      const res = exportRes();
      await routes.storeDoorWordsExport(req('vault'), res, 'download');
      expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
      expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', expect.stringMatching(/^attachment; filename=".*recovery-words\.txt"$/));
      const text = res.send.mock.calls[0][0] as string;
      words.forEach((w, i) => expect(text).toContain(`${String(i + 1).padStart(2, ' ')}. ${w}\n`));
      expect(text).toMatch(/encrypted vaults/);
      expect(exported()).toEqual([expect.objectContaining({ user: 'molly', metadata: expect.objectContaining({ set: 'store', store: 'vault', how: 'download' }) })]);
      for (const w of words) expect(JSON.stringify(exported())).not.toMatch(new RegExp(`\\b${w}\\b`));
      // Nothing is made by downloading.
      expect(await fs.pathExists(privateUserKeysPath(pagesDir, 'molly'))).toBe(false);

      const printed = exportRes();
      await routes.storeDoorWordsExport(req('vault'), printed, 'print');
      expect(printed.render).toHaveBeenCalledWith('recovery-words-print', { sheet: expect.objectContaining({ words }) });

      const typed = Object.fromEntries(words.map((w, i) => [`word${i + 1}`, w]));
      await routes.storeDoorConfirm(req('vault', { ...typed, ...TICK }), newRes());
      const after = exportRes();
      await routes.storeDoorWordsExport(req('vault'), after, 'download');
      expect(after.send).not.toHaveBeenCalled();
      expect(after.redirect).toHaveBeenCalledWith('/stores/vault');
    });

    test('a record that cannot be written sends nothing', async () => {
      await routes.storeDoorEnter(req('vault', { password: 'right-pw' }), newRes());
      audit.logAuditEvent.mockRejectedValue(new Error('audit device full'));
      const res = exportRes();
      await routes.storeDoorWordsExport(req('vault'), res, 'download');
      expect(res.send).not.toHaveBeenCalled();
      expect(renderError).toHaveBeenCalledWith(expect.anything(), expect.anything(), 500, 'Error', expect.any(String));
    });
  });

  describe('"I\'ve saved my recovery words" (#1928)', () => {
    async function showWords(): Promise<Record<string, string>> {
      const res = newRes();
      await routes.storeDoorEnter(req('vault', { password: 'right-pw' }), res);
      return Object.fromEntries(renderedWords(res).map((w, i) => [`word${i + 1}`, w]));
    }

    test('the confirm step shows the wording at its current version', async () => {
      await showWords();
      const res = newRes();
      await routes.storeDoorConfirmPage(req('vault'), res);
      expect(res.render.mock.calls.at(-1)?.[1]).toMatchObject({ step: 'confirm', recoveryWordsDocument: { id: 'recovery-words', version: '1' } });
    });

    test('the step refuses to finish without the tick: nothing written, the same words still finish it once ticked', async () => {
      const typed = await showWords();
      let res = newRes();
      await routes.storeDoorConfirm(req('vault', typed), res);
      expect(renderedStep(res)).toBe('confirm');
      expect((res.render.mock.calls.at(-1)?.[1] as { error?: string }).error).toMatch(/I've saved my recovery words and understand they are the only way back/);
      expect(await fs.pathExists(privateUserKeysPath(pagesDir, 'molly'))).toBe(false);
      expect(await fs.pathExists(storeMetaPath(pagesDir, 'molly', 'vault'))).toBe(false);
      expect(consent.accept).not.toHaveBeenCalled();

      res = newRes();
      await routes.storeDoorConfirm(req('vault', { ...typed, ...TICK }), res);
      expect(renderedStep(res)).toBe('done');
    });

    test('once finished, the confirmation is recorded as a consent: the user, the wording\'s version, how, and which set of words', async () => {
      const typed = await showWords();
      await routes.storeDoorConfirm(req('vault', { ...typed, ...TICK }), newRes());
      const envelope = await fs.readJson(privateUserKeysPath(pagesDir, 'molly'));
      expect(consent.accept).toHaveBeenCalledTimes(1);
      expect(consent.accept).toHaveBeenCalledWith(subject, 'recovery-words', [{ id: 'recovery-words', version: '1' }], 'store-door', recoveryWordsId(envelope));
    });

    test('a changed wording version asks again before anything is written', async () => {
      const typed = await showWords();
      wordsVersion = '2';
      let res = newRes();
      await routes.storeDoorConfirm(req('vault', { ...typed, ...TICK }), res);
      expect(res.render.mock.calls.at(-1)?.[1]).toMatchObject({ step: 'confirm', recoveryWordsDocument: { version: '2' }, error: expect.stringMatching(/changed while you were reading/) });
      expect(await fs.pathExists(privateUserKeysPath(pagesDir, 'molly'))).toBe(false);

      res = newRes();
      await routes.storeDoorConfirm(req('vault', { ...typed, ...TICK, 'words-version': '2' }), res);
      expect(renderedStep(res)).toBe('done');
      expect(consent.accept).toHaveBeenCalledWith(subject, 'recovery-words', [{ id: 'recovery-words', version: '2' }], 'store-door', expect.any(String));
    });

    test('a confirmation that cannot be recorded never undoes the vault (the reminder asks instead)', async () => {
      consent.accept.mockRejectedValue(new Error('consent folder gone'));
      const typed = await showWords();
      const res = newRes();
      await routes.storeDoorConfirm(req('vault', { ...typed, ...TICK }), res);
      expect(renderedStep(res)).toBe('done');
      expect(await fs.readJson(storeMetaPath(pagesDir, 'molly', 'vault'))).toMatchObject({ encrypt: true });
    });
  });

  test('a miss shows a NEW set; out of attempts, nothing was created', async () => {
    let res = newRes();
    await routes.storeDoorEnter(req('vault', { password: 'right-pw' }), res);
    const first = renderedWords(res);

    const wrong = Object.fromEntries(first.map((_, i) => [`word${i + 1}`, 'nope']));
    res = newRes();
    await routes.storeDoorConfirm(req('vault', { ...wrong, ...TICK }), res);
    expect(renderedStep(res)).toBe('words');
    expect(renderedWords(res)).not.toEqual(first);

    res = newRes();
    await routes.storeDoorConfirm(req('vault', { ...Object.fromEntries(first.map((w, i) => [`word${i + 1}`, w])), ...TICK }), res);
    expect(renderedStep(res)).toBe('exhausted');
    expect(await fs.pathExists(privateUserKeysPath(pagesDir, 'molly'))).toBe(false);
    expect(await fs.pathExists(storeMetaPath(pagesDir, 'molly', 'vault'))).toBe(false);
    expect(audit.logAuditEvent).not.toHaveBeenCalled();
  });

  describe('sealing a vault that holds files in the clear (#3089)', () => {
    /** A page and its history, written in the clear before the vault was sealed. */
    const writePlainPages = async (store: string) => {
      const root = privateStoreRoot(pagesDir, 'molly', store);
      await fs.outputFile(path.join(root, 'u1.md'), 'secret body');
      await fs.outputFile(path.join(root, 'versions', 'u1', 'v1.md'), 'first secret draft');
      return root;
    };
    const sealedOnDisk = async (root: string, dek: Buffer) => {
      for (const [rel, text] of [['u1.md', 'secret body'], [path.join('versions', 'u1', 'v1.md'), 'first secret draft']]) {
        const bytes = await fs.readFile(path.join(root, rel));
        expect(isSealedBytes(bytes)).toBe(true);
        expect(openBytes(dek, bytes).toString('utf8')).toBe(text);
      }
    };
    const typedBack = (words: string[]) => Object.fromEntries(words.map((w, i) => [`word${i + 1}`, w]));

    test('a sealed kind never opened, with files: its door offers to encrypt them, and after the words every file is sealed', async () => {
      const root = await writePlainPages('vault');
      let res = newRes();
      await routes.storeDoorPage(req('vault'), res);
      expect(renderedStep(res)).toBe('seal');

      res = newRes();
      await routes.storeDoorSeal(req('vault', { password: 'right-pw' }), res);
      expect(renderedStep(res)).toBe('words');
      // Nothing changes on disk until the words come back.
      expect(await fs.readFile(path.join(root, 'u1.md'), 'utf8')).toBe('secret body');
      expect(await fs.pathExists(storeMetaPath(pagesDir, 'molly', 'vault'))).toBe(false);
    });

    test('the words flow seals what is there, keys and all, and the session can read it at once', async () => {
      const root = await writePlainPages('vault');
      let res = newRes();
      await routes.storeDoorSeal(req('vault', { password: 'right-pw' }), res);
      const words = renderedWords(res);
      res = newRes();
      await routes.storeDoorConfirm(req('vault', { ...typedBack(words), ...TICK }), res);
      expect(renderedStep(res)).toBe('done');

      expect(await fs.readJson(storeMetaPath(pagesDir, 'molly', 'vault'))).toMatchObject({ encrypt: true });
      const dek = dekFor(subject, 'molly', 'vault') as Buffer;
      expect(dek).toBeDefined();
      await sealedOnDisk(root, dek);
      expect(audit.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        eventType: 'store-create',
        metadata: expect.objectContaining({ store: 'vault', encrypt: true, keyCreated: true, sealedInPlace: true })
      }));
    });

    test('walking through the door of a sealed kind that holds files never writes a sealed store.json over them', async () => {
      await writePlainPages('vault');
      const res = newRes();
      await routes.storeDoorEnter(req('vault', { password: 'right-pw' }), res);
      expect(res.redirect).toHaveBeenCalledWith('/stores/vault');
      expect(await fs.pathExists(storeMetaPath(pagesDir, 'molly', 'vault'))).toBe(false);
    });

    test('an owner whose key is unlocked seals a plain vault from its door with their password, and reads it at once', async () => {
      // A sealed vault first, so this session holds the owner's key.
      let res = newRes();
      await routes.storeDoorEnter(req('vault', { password: 'right-pw' }), res);
      await routes.storeDoorConfirm(req('vault', { ...typedBack(renderedWords(res)), ...TICK }), newRes());
      await routes.storeDoorEnter(req('default'), newRes());
      const root = await writePlainPages('default');

      res = newRes();
      await routes.storeDoorPage(req('default', {}, subject, { encrypt: '1' }), res);
      expect(renderedStep(res)).toBe('seal');

      res = newRes();
      await routes.storeDoorSeal(req('default', { password: 'wrong' }), res);
      expect(renderedStep(res)).toBe('seal');
      expect(await fs.readFile(path.join(root, 'u1.md'), 'utf8')).toBe('secret body');

      res = newRes();
      await routes.storeDoorSeal(req('default', { password: 'right-pw' }), res);
      expect(renderedStep(res)).toBe('sealed');
      expect(await fs.readJson(storeMetaPath(pagesDir, 'molly', 'default'))).toMatchObject({ kind: 'default', encrypt: true });
      await sealedOnDisk(root, dekFor(subject, 'molly', 'default') as Buffer);
    });

    test('more than 5 seal attempts in 15 minutes by one owner is a 429 with Retry-After, before the password is checked', async () => {
      const root = await writePlainPages('default');
      for (let i = 0; i < 5; i++) storeSealRateLimiter.consume('molly');
      const res = newRes();
      await routes.storeDoorSeal(req('default', { password: 'right-pw' }), res);
      expect(res.status).toHaveBeenCalledWith(429);
      expect(res.set).toHaveBeenCalledWith('Retry-After', expect.stringMatching(/^\d+$/));
      expect(res.render).not.toHaveBeenCalled();
      expect(await fs.readFile(path.join(root, 'u1.md'), 'utf8')).toBe('secret body');
      expect(await fs.pathExists(storeMetaPath(pagesDir, 'molly', 'default'))).toBe(false);
    });

    test('a vault that is already encrypted is not sealed again', async () => {
      let res = newRes();
      await routes.storeDoorEnter(req('vault', { password: 'right-pw' }), res);
      await routes.storeDoorConfirm(req('vault', { ...typedBack(renderedWords(res)), ...TICK }), newRes());
      const before = await fs.readJson(storeMetaPath(pagesDir, 'molly', 'vault'));

      res = newRes();
      await routes.storeDoorSeal(req('vault', { password: 'right-pw' }), res);
      expect(res.redirect).toHaveBeenCalledWith('/stores/vault');
      expect(await fs.readJson(storeMetaPath(pagesDir, 'molly', 'vault'))).toEqual(before);
    });
  });
});

describe('GET /admin/stores (#1414)', () => {
  test('lists each kind with its owner, encryption, door and how many users have a copy — counts only', async () => {
    const testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'admin-stores-'));
    const pagesDir = path.join(testDir, 'pages');
    const cfg: Record<string, unknown> = {
      'ngdpbase.system-category': vaultKindCategories({ default: { encrypt: false }, yourphr: { owner: 'yourphr', encrypt: true } }),
      'ngdpbase.stores.recovery.confirmretries': 1
    };
    await fs.outputJson(storeMetaPath(pagesDir, 'molly', 'default'), { kind: 'default' });
    await fs.outputJson(storeMetaPath(pagesDir, 'jim', 'default'), { kind: 'default' });
    await fs.outputJson(storeMetaPath(pagesDir, 'molly', 'yourphr'), { kind: 'yourphr' });
    const routes = new WikiRoutes({
      getManager: (name: string) => ({
        ConfigurationManager: {
          getProperty: (k: string, d: unknown) => (k in cfg ? cfg[k] : d),
          getAllProperties: () => cfg,
          getResolvedDataPath: () => pagesDir
        },
        AddonsManager: { storeOwnerState: () => 'disabled' }
      } as Record<string, unknown>)[name] ?? null
    });
    vi.spyOn(routes, 'createWikiContext').mockImplementation(() => ({ userContext: { username: 'root' }, hasPermission: async () => true }) as never);
    vi.spyOn(routes as unknown as { hasAdminViewAccess: () => Promise<boolean> }, 'hasAdminViewAccess').mockResolvedValue(true);
    vi.spyOn(routes, 'getCommonTemplateData').mockResolvedValue({});
    const res = newRes();

    await routes.adminStores({ userContext: {} }, res);

    const data = res.render.mock.calls[0][1] as { kinds: Array<Record<string, unknown>> };
    expect(data.kinds).toEqual([
      { id: 'default', owner: 'admin', encrypt: false, door: 'open', copies: 2 },
      { id: 'yourphr', owner: 'yourphr', encrypt: true, door: 'disabled', copies: 1 }
    ]);
    // `recovery` is a setting, never a kind.
    expect(data.kinds.some(k => k.id === 'recovery')).toBe(false);
    // #3089: and every user's vaults with a plain status; the view offers a button only on the viewer's own.
    expect((data as unknown as { vaults: unknown }).vaults).toEqual([
      { owner: 'jim', vault: 'default', state: 'plain' },
      { owner: 'molly', vault: 'default', state: 'plain' },
      { owner: 'molly', vault: 'yourphr', state: 'mismatch' }
    ]);
    expect((data as unknown as { currentUsername: unknown }).currentUsername).toBe('root');
    await fs.remove(testDir);
  });

  test('a signed-in admin stays signed in on the rendered page, and only their own vaults offer Encrypt (#3481)', async () => {
    const testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'admin-stores-header-'));
    try {
      const pagesDir = path.join(testDir, 'pages');
      const cfg: Record<string, unknown> = {
        'ngdpbase.system-category': vaultKindCategories({ default: { encrypt: false } })
      };
      await fs.outputJson(storeMetaPath(pagesDir, 'root', 'default'), { kind: 'default' });
      await fs.outputJson(storeMetaPath(pagesDir, 'molly', 'default'), { kind: 'default' });
      const routes = new WikiRoutes({
        getManager: (name: string) => ({
          ConfigurationManager: {
            getProperty: (k: string, d: unknown) => (k in cfg ? cfg[k] : d),
            getAllProperties: () => cfg,
            getResolvedDataPath: () => pagesDir
          },
          AddonsManager: { storeOwnerState: () => 'loaded' }
        } as Record<string, unknown>)[name] ?? null
      });
      const admin = { username: 'root', roles: ['admin', 'Authenticated'], isAuthenticated: true };
      vi.spyOn(routes, 'createWikiContext').mockImplementation(() => ({ userContext: admin, hasPermission: async () => true }) as never);
      vi.spyOn(routes as unknown as { hasAdminViewAccess: () => Promise<boolean> }, 'hasAdminViewAccess').mockResolvedValue(true);
      vi.spyOn(routes, 'getCommonTemplateData').mockResolvedValue({ currentUser: admin, allowRegistration: true });
      const res = newRes();

      await routes.adminStores({ userContext: admin }, res);

      expect(res.render).toHaveBeenCalledTimes(1);
      const [view, data] = res.render.mock.calls[0] as [string, Record<string, unknown>];
      expect(view).toBe('admin-stores');
      expect(data.currentUser).toBe(admin);
      expect(data.currentUser).toEqual(expect.objectContaining({ username: 'root', isAuthenticated: true }));
      expect(data.currentUsername).toBe('root');

      const views = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../views');
      const html = await ejs.renderFile(path.join(views, view + '.ejs'), {
        pageName: '', csrfToken: 't', pageUrl, jsonForScript: (v: unknown) => JSON.stringify(v),
        lockedUnless: () => '', shareEnabled: true, ...data
      });
      const doc = new JSDOM(html).window.document;
      expect(doc.querySelector('meta[name="current-user"]')?.getAttribute('content')).toBe('root');
      expect(doc.querySelector('a[href^="/login?redirect="]')).toBeNull();
      expect(doc.querySelector('a[href="/register"]')).toBeNull();

      const buttons = (document: Document) => [...document.querySelectorAll('tr[data-vault-row]')]
        .filter(row => row.querySelector('a[data-vault-encrypt]'))
        .map(row => [row.getAttribute('data-vault-row'), row.querySelector('a[data-vault-encrypt]')?.getAttribute('href')]);
      expect(buttons(doc)).toEqual([['root/default', '/stores/default?encrypt=1']]);
      expect(doc.querySelector('tr[data-vault-row="molly/default"]')?.textContent).toContain('Only molly can encrypt it');
    } finally {
      await fs.remove(testDir);
    }
  });
});
