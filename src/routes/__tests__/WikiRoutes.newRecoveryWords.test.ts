/**
 * Make a new set of recovery words while signed in (#1925): /my/vaults/recovery-words.
 *
 * The person's password, a fresh sign-in on both steps, the 12 words shown
 * once and typed back with the "I've saved them" tick; only then is the
 * recovery wrap replaced. Owner only.
 */

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import WikiRoutes, { newWordsFinishRateLimiter, newWordsStartRateLimiter } from '../WikiRoutes';
import { privateUserKeysPath } from '../../utils/privateStorePath';
import { clearPendingWords } from '../../utils/privateStoreDoor';
import { clearUnlockedPrivateStores } from '../../utils/privateStoreUnlock';
import {
  TEST_PRIVATE_STORE_KDF,
  createUserKeys,
  recoveryWordsId,
  unwrapKekWithMnemonic,
  type UserKeyEnvelope
} from '../../utils/privateStoreCrypto';

type Res = {
  render: ReturnType<typeof vi.fn>;
  redirect: ReturnType<typeof vi.fn>;
  status: ReturnType<typeof vi.fn>;
  set: ReturnType<typeof vi.fn>;
  setHeader: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
};

const newRes = (): Res => {
  const res = { render: vi.fn(), redirect: vi.fn(), set: vi.fn(), setHeader: vi.fn(), send: vi.fn() } as unknown as Res;
  res.status = vi.fn(() => res);
  return res;
};

describe('make new recovery words while signed in (#1925)', () => {
  let testDir: string;
  let pagesDir: string;
  let audit: { logAuditEvent: ReturnType<typeof vi.fn>; flushAuditQueue: ReturnType<typeof vi.fn> };
  let consent: { documents: ReturnType<typeof vi.fn>; accept: ReturnType<typeof vi.fn> };
  let routes: WikiRoutes;
  let renderError: ReturnType<typeof vi.spyOn>;
  let askForFreshSignIn: ReturnType<typeof vi.fn>;
  let created: Awaited<ReturnType<typeof createUserKeys>>;
  /** What the policy answers: held and fresh, held but stale, or not held. */
  let grant: 'fresh' | 'stale' | 'none';
  const asked: string[] = [];
  const subject = { username: 'molly', roles: ['Authenticated'], isAuthenticated: true, privateStoreHandle: 'h1' };
  const TICK = { saved: 'on', 'words-document': 'recovery-words', 'words-version': '1' };

  const req = (body: Record<string, unknown> = {}, userContext: Record<string, unknown> = subject) =>
    ({ params: {}, query: {}, body: { _csrf: 't', ...body }, userContext, ip: '203.0.113.7', get: () => undefined, session: {}, protocol: 'https' }) as never;

  const keysFile = () => privateUserKeysPath(pagesDir, 'molly');
  const onDisk = async (): Promise<UserKeyEnvelope> => fs.readJson(keysFile());
  const step = (res: Res) => (res.render.mock.calls.at(-1)?.[1] as { step?: string } | undefined)?.step;
  const shownWords = (res: Res) => (res.render.mock.calls.at(-1)?.[1] as { words?: string[] } | undefined)?.words ?? [];
  const typedFrom = (words: string[]) => Object.fromEntries(words.map((w, i) => [`word${i + 1}`, w]));
  const replaces = () => audit.logAuditEvent.mock.calls.map((c) => c[0] as Record<string, unknown>).filter((e) => e.eventType === 'vault-recovery-words-replace');

  async function prepare(password = 'right-pw', userContext: Record<string, unknown> = subject): Promise<{ res: Res; words: string[] }> {
    const res = newRes();
    await routes.myRecoveryWordsPrepare(req({ password }, userContext), res);
    return { res, words: shownWords(res) };
  }

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'new-words-routes-'));
    pagesDir = path.join(testDir, 'pages');
    grant = 'fresh';
    asked.length = 0;
    created = await createUserKeys('right-pw', { kdf: TEST_PRIVATE_STORE_KDF });
    await fs.ensureDir(path.dirname(keysFile()));
    await fs.writeJson(keysFile(), created.envelope);
    audit = { logAuditEvent: vi.fn(async () => 'id'), flushAuditQueue: vi.fn(async () => {}) };
    consent = {
      documents: vi.fn(async (scope: string) => (scope === 'recovery-words' ? [{ id: 'recovery-words', scope, title: 'Your Recovery Words', version: '1', effective: null }] : [])),
      accept: vi.fn(async () => [])
    };
    const config: Record<string, unknown> = { 'ngdpbase.stores.recovery.confirmretries': 1 };
    const managers: Record<string, unknown> = {
      ConsentManager: consent,
      ConfigurationManager: {
        getProperty: (key: string, def: unknown) => (key in config ? config[key] : def),
        getResolvedDataPath: () => pagesDir
      },
      AuditManager: audit,
      AuthManager: { authenticate: vi.fn(async (_m: string, c: { username: string; password: string }) => (c.password === 'right-pw' ? { success: true, username: c.username } : { success: false })) }
    };
    routes = new WikiRoutes({ getManager: (name: string) => managers[name] ?? null });
    vi.spyOn(routes, 'createWikiContext').mockImplementation(() => ({
      userContext: subject,
      hasPermission: async (p: string) => { asked.push(p); return grant === 'fresh'; },
      holdsPermission: async () => grant !== 'none'
    }) as never);
    vi.spyOn(routes, 'getCommonTemplateData').mockResolvedValue({ csrfToken: 't' });
    const internals = routes as unknown as { getLoginThrottle: () => unknown; auditAuthentication: () => Promise<void>; askForFreshSignIn: () => Promise<void> };
    vi.spyOn(internals, 'getLoginThrottle').mockReturnValue(null);
    vi.spyOn(internals, 'auditAuthentication').mockResolvedValue(undefined);
    askForFreshSignIn = vi.spyOn(internals, 'askForFreshSignIn').mockResolvedValue(undefined) as never;
    renderError = vi.spyOn(routes, 'renderError').mockResolvedValue(undefined);
  });

  afterEach(async () => {
    newWordsStartRateLimiter.reset();
    newWordsFinishRateLimiter.reset();
    clearPendingWords();
    clearUnlockedPrivateStores();
    await fs.remove(testDir);
  });

  test('the password opens the key and the 12 words are shown once; nothing is written yet', async () => {
    const { res, words } = await prepare();
    expect(step(res)).toBe('words');
    expect(words).toHaveLength(12);
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(asked).toEqual(['account-security']);
    expect(await onDisk()).toEqual(created.envelope);
    expect(unwrapKekWithMnemonic(await onDisk(), created.mnemonic).equals(created.kek)).toBe(true);
    expect(replaces()).toEqual([]);
  });

  test('the confirm page never shows the words', async () => {
    await prepare();
    const res = newRes();
    await routes.myRecoveryWordsConfirmPage(req(), res);
    expect(step(res)).toBe('confirm');
    expect(shownWords(res)).toEqual([]);
    expect(res.render.mock.calls.at(-1)?.[1]).toMatchObject({ recoveryWordsDocument: { id: 'recovery-words', version: '1' } });
  });

  test('typed back with the tick: audited first, the recovery wrap replaced, the confirmation recorded for the new set', async () => {
    const { words } = await prepare();
    const diskWhenAudited: unknown[] = [];
    audit.logAuditEvent.mockImplementation(async () => { diskWhenAudited.push(await onDisk()); return 'id'; });

    const res = newRes();
    await routes.myRecoveryWordsConfirm(req({ ...typedFrom(words), ...TICK }), res);

    expect(step(res)).toBe('done');
    const after = await onDisk();
    expect(unwrapKekWithMnemonic(after, words.join(' ')).equals(created.kek)).toBe(true);
    expect(() => unwrapKekWithMnemonic(after, created.mnemonic)).toThrow();
    // The record came first: the old set was still on disk when it was written.
    expect(diskWhenAudited).toEqual([created.envelope]);
    expect(replaces()).toEqual([expect.objectContaining({
      user: 'molly',
      action: 'vault-recovery-words-replace',
      result: 'success',
      metadata: expect.objectContaining({ oldWordsId: recoveryWordsId(created.envelope), newWordsId: recoveryWordsId(after) })
    })]);
    // Never the words.
    expect(JSON.stringify(audit.logAuditEvent.mock.calls)).not.toContain(words[0] + ' ' + words[1]);
    // The banner asks again for the new set: the confirmation is bound to its id.
    expect(consent.accept).toHaveBeenCalledWith(expect.anything(), 'recovery-words', [{ id: 'recovery-words', version: '1' }], 'new-words', recoveryWordsId(after));
  });

  test('without the tick nothing is written, and the words still wait', async () => {
    const { words } = await prepare();
    const res = newRes();
    await routes.myRecoveryWordsConfirm(req(typedFrom(words)), res);
    expect(step(res)).toBe('confirm');
    expect(await onDisk()).toEqual(created.envelope);
    expect(replaces()).toEqual([]);

    const again = newRes();
    await routes.myRecoveryWordsConfirm(req({ ...typedFrom(words), ...TICK }), again);
    expect(step(again)).toBe('done');
  });

  test('wrong words write nothing, discard the set shown and show a new one', async () => {
    const { words } = await prepare();
    const res = newRes();
    await routes.myRecoveryWordsConfirm(req({ ...typedFrom(Array(12).fill('abandon')), ...TICK }), res);
    expect(step(res)).toBe('words');
    expect(shownWords(res)).toHaveLength(12);
    expect(shownWords(res).join(' ')).not.toBe(words.join(' '));
    expect(await onDisk()).toEqual(created.envelope);
    expect(replaces()).toEqual([]);
  });

  test('a wrong password makes no words', async () => {
    const { res } = await prepare('wrong-pw');
    expect(step(res)).toBe('password');
    expect(res.render.mock.calls.at(-1)?.[1]).toMatchObject({ error: expect.stringMatching(/password/i) });
    const confirm = newRes();
    await routes.myRecoveryWordsConfirmPage(req(), confirm);
    expect(confirm.redirect).toHaveBeenCalledWith('/my/vaults/recovery-words');
  });

  test('a person with no vault key is told so and nothing is made', async () => {
    await fs.remove(keysFile());
    const { res } = await prepare();
    expect(step(res)).toBe('no-keys');
  });

  test('a refused audit record refuses the replace: nothing is written and the old words work', async () => {
    const { words } = await prepare();
    audit.logAuditEvent.mockRejectedValue(new Error('audit device full'));
    const res = newRes();
    await routes.myRecoveryWordsConfirm(req({ ...typedFrom(words), ...TICK }), res);
    expect(step(res)).not.toBe('done');
    expect(await onDisk()).toEqual(created.envelope);
    expect(unwrapKekWithMnemonic(await onDisk(), created.mnemonic).equals(created.kek)).toBe(true);
    expect(consent.accept).not.toHaveBeenCalled();
  });

  test('the old set changed meanwhile (another tab): refused with a plain message, nothing written', async () => {
    const { words } = await prepare();
    const other = await createUserKeys('right-pw', { kdf: TEST_PRIVATE_STORE_KDF });
    const replacedElsewhere = { ...created.envelope, recoveryWrap: other.envelope.recoveryWrap };
    await fs.writeJson(keysFile(), replacedElsewhere);
    audit.logAuditEvent.mockClear();

    const res = newRes();
    await routes.myRecoveryWordsConfirm(req({ ...typedFrom(words), ...TICK }), res);

    expect(step(res)).toBe('changed');
    expect(await onDisk()).toEqual(replacedElsewhere);
    expect(replaces()).toEqual([]);
    expect(consent.accept).not.toHaveBeenCalled();
  });

  describe('owner only, with a fresh sign-in on both steps', () => {
    test.each([
      ['a proxy', { viaProxy: { grantId: 'g1' } }],
      ['an agent token', { viaToken: { id: 't1' } }],
      ['a share link', { viaShare: { id: 's1' } }]
    ])('%s is refused at every route, and nothing is made', async (_name, extra) => {
      const other = { ...subject, ...extra };
      for (const call of [
        (res: Res) => routes.myRecoveryWordsPage(req({}, other), res),
        (res: Res) => routes.myRecoveryWordsPrepare(req({ password: 'right-pw' }, other), res),
        (res: Res) => routes.myRecoveryWordsConfirmPage(req({}, other), res),
        (res: Res) => routes.myRecoveryWordsConfirm(req({ ...TICK }, other), res)
      ]) {
        const res = newRes();
        await call(res);
        expect(renderError).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), 403, expect.any(String), expect.any(String));
        expect(res.render).not.toHaveBeenCalled();
      }
      expect(await onDisk()).toEqual(created.envelope);
    });

    test('a session without a password sign-in (no key handle) is refused', async () => {
      const res = newRes();
      await routes.myRecoveryWordsPrepare(req({ password: 'right-pw' }, { ...subject, privateStoreHandle: undefined }), res);
      expect(renderError).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), 403, 'Password sign-in needed', expect.any(String));
      expect(res.render).not.toHaveBeenCalled();
    });

    test('a stale sign-in asks for a fresh one on prepare: no words are made', async () => {
      grant = 'stale';
      const res = newRes();
      await routes.myRecoveryWordsPrepare(req({ password: 'right-pw' }), res);
      expect(askForFreshSignIn).toHaveBeenCalledTimes(1);
      expect(res.render).not.toHaveBeenCalled();
      grant = 'fresh';
      const confirm = newRes();
      await routes.myRecoveryWordsConfirmPage(req(), confirm);
      expect(confirm.redirect).toHaveBeenCalledWith('/my/vaults/recovery-words');
    });

    test('a stale sign-in asks again on confirm: nothing is written and the words still wait', async () => {
      const { words } = await prepare();
      grant = 'stale';
      const res = newRes();
      await routes.myRecoveryWordsConfirm(req({ ...typedFrom(words), ...TICK }), res);
      expect(askForFreshSignIn).toHaveBeenCalledTimes(1);
      expect(res.render).not.toHaveBeenCalled();
      expect(await onDisk()).toEqual(created.envelope);

      grant = 'fresh';
      const again = newRes();
      await routes.myRecoveryWordsConfirm(req({ ...typedFrom(words), ...TICK }), again);
      expect(step(again)).toBe('done');
    });

    test('a person who does not hold account-security is refused', async () => {
      grant = 'none';
      const res = newRes();
      await routes.myRecoveryWordsPrepare(req({ password: 'right-pw' }), res);
      expect(askForFreshSignIn).not.toHaveBeenCalled();
      expect(res.render).not.toHaveBeenCalled();
    });
  });

  describe('a per-user cap on starting and finishing new words (#1925, CodeQL js/missing-rate-limiting)', () => {
    const asUser = (username: string) => ({ ...subject, username });
    const startAs = async (username: string): Promise<Res> => {
      const res = newRes();
      await routes.myRecoveryWordsPrepare(req({ password: 'right-pw' }, asUser(username)), res);
      return res;
    };
    const finishAs = async (username: string): Promise<Res> => {
      const res = newRes();
      await routes.myRecoveryWordsConfirm(req({ ...TICK }, asUser(username)), res);
      return res;
    };

    test('the 6th start by one user in the window is a 429 with Retry-After, before the password is checked', async () => {
      for (let i = 0; i < 5; i++) expect((await startAs('rita')).status).not.toHaveBeenCalledWith(429);
      const authenticate = (routes as unknown as { engine: { getManager: (n: string) => { authenticate: ReturnType<typeof vi.fn> } } }).engine.getManager('AuthManager').authenticate;
      authenticate.mockClear();
      const res = await startAs('rita');
      expect(res.status).toHaveBeenCalledWith(429);
      expect(res.set).toHaveBeenCalledWith('Retry-After', expect.stringMatching(/^\d+$/));
      // A page in the same card with a way back, not a bare string.
      expect(step(res)).toBe('too-many');
      expect(res.render.mock.calls.at(-1)?.[1]).toMatchObject({ retryAfterSeconds: expect.any(Number) });
      expect(res.send).not.toHaveBeenCalled();
      expect(authenticate).not.toHaveBeenCalled();
    });

    test('a wait over 90 seconds is shown in whole minutes, and Retry-After stays in seconds', async () => {
      for (let i = 0; i < 5; i++) await startAs('rita');
      const res = await startAs('rita');
      expect(res.render.mock.calls.at(-1)?.[1]).toMatchObject({ retryAfterText: expect.stringMatching(/^1[0-5] minutes$/) });
      expect(res.set).toHaveBeenCalledWith('Retry-After', expect.stringMatching(/^\d{3}$/));
    });

    test('another user is not held up by the first user\'s starts', async () => {
      for (let i = 0; i < 6; i++) await startAs('rita');
      const res = await startAs('sam');
      expect(res.status).not.toHaveBeenCalledWith(429);
      expect(step(res)).toBe('no-keys');
    });

    test('the 6th finish by one user in the window is a 429 with Retry-After, and nothing is written', async () => {
      for (let i = 0; i < 5; i++) expect((await finishAs('rita')).status).not.toHaveBeenCalledWith(429);
      const res = await finishAs('rita');
      expect(res.status).toHaveBeenCalledWith(429);
      expect(res.set).toHaveBeenCalledWith('Retry-After', expect.stringMatching(/^\d+$/));
      expect(step(res)).toBe('too-many');
      expect(res.render.mock.calls.at(-1)?.[1]).toMatchObject({ retryAfterSeconds: expect.any(Number) });
      expect(res.send).not.toHaveBeenCalled();
      expect(res.redirect).not.toHaveBeenCalled();
      expect(await onDisk()).toEqual(created.envelope);
    });

    test('another user is not held up by the first user\'s finishes', async () => {
      for (let i = 0; i < 6; i++) await finishAs('rita');
      const res = await finishAs('sam');
      expect(res.status).not.toHaveBeenCalledWith(429);
      expect(res.redirect).toHaveBeenCalledWith('/my/vaults/recovery-words');
    });
  });

  test('cancel forgets the waiting words; the old words keep working', async () => {
    const { words } = await prepare();
    await routes.myRecoveryWordsCancel(req(), newRes());
    const res = newRes();
    await routes.myRecoveryWordsConfirm(req({ ...typedFrom(words), ...TICK }), res);
    expect(res.redirect).toHaveBeenCalledWith('/my/vaults/recovery-words');
    expect(await onDisk()).toEqual(created.envelope);
  });

  describe('Download and Print while the words wait', () => {
    test('a text file: audited first as recovery-words-export, never the words; gone once confirmed', async () => {
      const { words } = await prepare();
      const res = newRes();
      await routes.myRecoveryWordsExport(req(), res, 'download');
      expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
      const text = res.send.mock.calls[0][0] as string;
      words.forEach((w, i) => expect(text).toContain(`${String(i + 1).padStart(2, ' ')}. ${w}\n`));
      const exported = audit.logAuditEvent.mock.calls.map((c) => c[0] as Record<string, unknown>).filter((e) => e.eventType === 'recovery-words-export');
      expect(exported).toEqual([expect.objectContaining({ user: 'molly', metadata: expect.objectContaining({ set: 'store', how: 'download' }) })]);
      expect(JSON.stringify(exported)).not.toContain(words[0] + ' ' + words[1]);

      await routes.myRecoveryWordsConfirm(req({ ...typedFrom(words), ...TICK }), newRes());
      const after = newRes();
      await routes.myRecoveryWordsExport(req(), after, 'download');
      expect(after.send).not.toHaveBeenCalled();
      expect(after.redirect).toHaveBeenCalledWith('/my/vaults/recovery-words');
    });
  });
});
