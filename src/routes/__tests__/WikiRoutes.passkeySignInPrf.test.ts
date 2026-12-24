/**
 * #1700 slice 3: a passkey sign-in unlocks the vault. The sign-in options are
 * the same for everyone and name no passkey, so they cannot ask for PRF.
 * Once the sign-in has verified and completed, the answer names that passkey's
 * public PRF salt with a fresh challenge; the browser asks the passkey once
 * more and posts the new assertion with the PRF output. The route verifies the
 * assertion first, then unlocks into the session's private-store handle. Any
 * refusal leaves the vault locked and the person signed in.
 */
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { randomBytes } from 'crypto';
import WikiRoutes from '../WikiRoutes';
import logger from '../../utils/logger';
import { TEST_PRIVATE_STORE_KDF, createUserKeys, newPasskeyPrfSalt, wrapKekForPasskey } from '../../utils/privateStoreCrypto';
import { privateUserKeysPath } from '../../utils/privateStorePath';
import { clearUnlockedPrivateStores, endSessionKeys, getUnlockedKek, newPrivateStoreHandle, unlockPrivateStores } from '../../utils/privateStoreUnlock';

// Whether an unwrap was tried at all, so a test can tell "refused before" from "failed at".
const unwraps: string[] = [];
vi.mock('../../utils/privateStoreCrypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/privateStoreCrypto')>();
  return {
    ...actual,
    unwrapKekWithPasskey: (...args: Parameters<typeof actual.unwrapKekWithPasskey>) => {
      unwraps.push(args[1]);
      return actual.unwrapKekWithPasskey(...args);
    }
  };
});

const res = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), redirect: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis(), render: vi.fn().mockReturnThis(), set: vi.fn().mockReturnThis(), setHeader: vi.fn().mockReturnThis() });
const CRED = 'cred_-0123456789abcdefABCDEF';

let tmp: string;
let pagesDirectory: string;

/** The routes over an AuthManager whose passkey check answers `authenticate`; completeSignIn signs the session in as the stored name. */
function routes(authenticate: (c: { webauthn: { response: { id?: string }; expectedChallenge: string } }) => Promise<unknown> = async () => ({ success: true, username: 'molly' })) {
  let n = 0;
  const authManager = {
    passkeyAuthenticationOptions: vi.fn(async () => ({ challenge: `chal-${++n}`, rpId: 'wiki.example.com', userVerification: 'required' })),
    authenticate: vi.fn((_id: string, c: { webauthn: { response: { id?: string }; expectedChallenge: string } }) => authenticate(c)),
    completeSignIn: vi.fn(async (q: { session: Record<string, unknown> }, result: { username: string }) => {
      for (const k of Object.keys(q.session)) if (!['save', 'regenerate'].includes(k)) delete q.session[k];
      Object.assign(q.session, { username: result.username, isAuthenticated: true, csrfToken: 'csrf-new' });
      return {};
    })
  };
  const managers: Record<string, unknown> = {
    AuthManager: authManager,
    // profile-manage: anyone signed in, as the route's own subject says.
    PolicyDecisionPoint: {
      permits: vi.fn(async (subject: { isAuthenticated?: boolean }) => subject.isAuthenticated === true),
      holds: vi.fn(async (subject: { isAuthenticated?: boolean }) => subject.isAuthenticated === true)
    },
    AuditManager: { logAuthentication: vi.fn().mockResolvedValue('a'), logAuditEvent: vi.fn().mockResolvedValue('a') },
    UserManager: { getUser: vi.fn().mockResolvedValue({ username: 'molly' }) },
    ConfigurationManager: { getProperty: (_k: string, d: unknown) => d, getResolvedDataPath: () => pagesDirectory }
  };
  const engine = { getManager: vi.fn((name: string) => managers[name] ?? null) };
  return { r: new WikiRoutes(engine) as unknown as Record<string, (q: unknown, s: unknown) => Promise<void>>, authManager };
}

const session = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  regenerate: vi.fn((cb: () => void) => cb()),
  save: vi.fn((cb: (e?: unknown) => void) => cb()),
  ...extra
});
/** The request, its subject read from the session as app.ts does. */
const req = (s: Record<string, unknown>, body: unknown = {}) => ({
  session: s, body, ip: '1.2.3.4', get: () => 'ua', headers: {}, query: {}, params: {}, method: 'POST', originalUrl: '/auth/passkey/authenticate/prf',
  userContext: s.isAuthenticated === true
    ? { username: s.username, roles: ['vault-owner'], isAuthenticated: true, ...(typeof s.privateStoreHandle === 'string' ? { privateStoreHandle: s.privateStoreHandle } : {}) }
    : { username: 'Anonymous', roles: ['anonymous'], isAuthenticated: false }
});

/** Molly's keys on disk; with `copy`, a passkey copy under CRED that `prfOutput` opens. */
async function molly(copy = true) {
  const created = await createUserKeys('pw', { kdf: TEST_PRIVATE_STORE_KDF });
  const prfOutput = randomBytes(32);
  const prfSalt = newPasskeyPrfSalt();
  const envelope = copy ? wrapKekForPasskey(created.envelope, created.kek, { credentialId: CRED, prfSalt, prfOutput: Buffer.from(prfOutput) }) : created.envelope;
  const file = privateUserKeysPath(pagesDirectory, 'molly');
  await fs.ensureDir(path.dirname(file));
  await fs.writeJson(file, envelope);
  return { kek: created.kek, prfOutput, prfSalt };
}

/** A session signed in a moment ago with CRED, waiting for its vault unlock. */
const signedIn = (pending: Record<string, unknown> = {}) => session({
  username: 'molly', isAuthenticated: true, csrfToken: 'csrf-new',
  passkeyUnlockPending: { challenge: 'chal-u', credentialId: CRED, expires: Date.now() + 60_000, ...pending }
});

const logged = (): string => [logger.info, logger.warn, logger.error, logger.debug]
  .flatMap(fn => (fn as unknown as { mock?: { calls: unknown[][] } }).mock?.calls ?? [])
  .map(call => call.map(a => (a instanceof Error ? a.message : typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
  .join('\n');

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ngdpbase-1700-signin-'));
  pagesDirectory = path.join(tmp, 'pages');
  clearUnlockedPrivateStores();
  unwraps.length = 0;
  for (const level of ['info', 'warn', 'error', 'debug'] as const) vi.spyOn(logger, level).mockImplementation(() => logger);
});

afterEach(async () => {
  vi.restoreAllMocks();
  clearUnlockedPrivateStores();
  await fs.remove(tmp);
});

describe('passkey sign-in options name no passkey and ask for no PRF (#1700)', () => {
  test('the options are what the provider made, with no PRF and no credential, while people with vault copies exist', async () => {
    await molly();
    const { r } = routes();
    const out = res();
    await r.passkeyAuthenticateOptions(req(session()), out);
    expect(out.json).toHaveBeenCalledWith({ challenge: 'chal-1', rpId: 'wiki.example.com', userVerification: 'required' });
  });
});

describe('passkey sign-in verify offers the vault unlock only after the sign-in (#1700)', () => {
  test('a passkey with a vault copy: the answer names its salt and a fresh challenge, kept in the new session', async () => {
    const { prfSalt } = await molly();
    const { r, authManager } = routes();
    const s = session();
    await r.passkeyAuthenticateOptions(req(s), res());
    const out = res();
    await r.passkeyAuthenticateVerify(req(s, { response: { id: CRED }, redirect: '/view/Home' }), out);

    expect(out.json).toHaveBeenCalledWith({
      ok: true,
      redirect: '/view/Home',
      vault: { challenge: 'chal-2', rpId: 'wiki.example.com', credentialId: CRED, prfSalt: Buffer.from(prfSalt, 'base64').toString('base64url'), csrfToken: 'csrf-new' }
    });
    const pending = s.passkeyUnlockPending as { challenge: string; credentialId: string; expires: number };
    expect(pending).toEqual({ challenge: 'chal-2', credentialId: CRED, expires: expect.any(Number) });
    expect(pending.expires).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
    // The salt is looked up only once the sign-in is complete.
    expect(authManager.completeSignIn.mock.invocationCallOrder[0]).toBeLessThan(authManager.passkeyAuthenticationOptions.mock.invocationCallOrder[1]);
    expect(s.isAuthenticated).toBe(true);
  });

  test.each([
    ['a passkey with no vault copy', true, false],
    ['a person with no keys', false, false]
  ])('%s: the answer is the plain sign-in, nothing pending', async (_name, keys, copy) => {
    if (keys) await molly(copy);
    const { r } = routes();
    const s = session();
    await r.passkeyAuthenticateOptions(req(s), res());
    const out = res();
    await r.passkeyAuthenticateVerify(req(s, { response: { id: CRED }, redirect: '/view/Home' }), out);
    expect(out.json).toHaveBeenCalledWith({ ok: true, redirect: '/view/Home' });
    expect(s.passkeyUnlockPending).toBeUndefined();
    expect(s.isAuthenticated).toBe(true);
  });

  test('a passkey with no vault copy: one info line names the person and a short credential prefix, no more', async () => {
    await molly(false);
    const { r } = routes();
    const s = session();
    await r.passkeyAuthenticateOptions(req(s), res());
    await r.passkeyAuthenticateVerify(req(s, { response: { id: CRED }, redirect: '/view/Home' }), res());
    const lines = (logger.info as unknown as { mock: { calls: unknown[][] } }).mock.calls.map(c => String(c[0])).filter(l => l.includes('no vault copy'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('molly');
    expect(lines[0]).toContain(CRED.slice(0, 8));
    expect(lines[0]).not.toContain(CRED);
    expect(lines[0]).toContain('#1700');
  });

  test('a passkey with a vault copy logs no no-vault-copy line', async () => {
    await molly();
    const { r } = routes();
    const s = session();
    await r.passkeyAuthenticateOptions(req(s), res());
    await r.passkeyAuthenticateVerify(req(s, { response: { id: CRED }, redirect: '/view/Home' }), res());
    expect(logged()).not.toContain('no vault copy');
  });

  test('a sign-in that fails offers nothing and looks nothing up', async () => {
    await molly();
    const { r } = routes(async () => ({ success: false }));
    const s = session();
    await r.passkeyAuthenticateOptions(req(s), res());
    const out = res();
    await r.passkeyAuthenticateVerify(req(s, { response: { id: CRED } }), out);
    expect(out.status).toHaveBeenCalledWith(401);
    expect(s.passkeyUnlockPending).toBeUndefined();
    expect(JSON.stringify(out.json.mock.calls)).not.toContain('prfSalt');
  });
});

describe('POST /auth/passkey/authenticate/prf unlocks the vault after a passkey sign-in (#1700)', () => {
  test('the right output: the assertion is verified against the kept challenge, then the vault unlocks into the session\'s handle', async () => {
    const { kek, prfOutput } = await molly();
    const { r, authManager } = routes();
    const s = signedIn();
    const out = res();
    await r.passkeyAuthenticatePrf(req(s, { response: { id: CRED }, prfOutput: prfOutput.toString('base64url') }), out);

    expect(authManager.authenticate).toHaveBeenCalledWith('passkey', { webauthn: { response: { id: CRED }, expectedChallenge: 'chal-u' } }, expect.anything());
    expect(out.json).toHaveBeenCalledWith({ ok: true });
    expect(typeof s.privateStoreHandle).toBe('string');
    expect(Buffer.compare(getUnlockedKek(s.privateStoreHandle as string), kek)).toBe(0);
    expect(s.passkeyUnlockPending).toBeUndefined();
    expect(s.isAuthenticated).toBe(true);
  });

  test('a session that already has a handle unlocks into that one', async () => {
    const { kek, prfOutput } = await molly();
    const { r } = routes();
    const handle = newPrivateStoreHandle();
    const s = signedIn();
    s.privateStoreHandle = handle;
    await r.passkeyAuthenticatePrf(req(s, { response: { id: CRED }, prfOutput: prfOutput.toString('base64url') }), res());
    expect(s.privateStoreHandle).toBe(handle);
    expect(Buffer.compare(getUnlockedKek(handle), kek)).toBe(0);
  });

  test('the key is dropped by the session-end path', async () => {
    const { prfOutput } = await molly();
    const { r } = routes();
    const s = signedIn();
    await r.passkeyAuthenticatePrf(req(s, { response: { id: CRED }, prfOutput: prfOutput.toString('base64url') }), res());
    endSessionKeys(s.privateStoreHandle);
    expect(getUnlockedKek(s.privateStoreHandle as string)).toBeUndefined();
  });

  test('an assertion that does not verify: refused before any unwrap, the vault stays locked, still signed in', async () => {
    const { prfOutput } = await molly();
    const { r } = routes(async () => ({ success: false }));
    const s = signedIn();
    const out = res();
    await r.passkeyAuthenticatePrf(req(s, { response: { id: CRED }, prfOutput: prfOutput.toString('base64url') }), out);
    expect(out.status).toHaveBeenCalledWith(401);
    expect(unwraps).toEqual([]);
    expect(s.privateStoreHandle).toBeUndefined();
    expect(s.isAuthenticated).toBe(true);
    expect(s.username).toBe('molly');
  });

  test('another person\'s passkey, or another of this person\'s passkeys: refused before any unwrap', async () => {
    const { prfOutput } = await molly();
    const other = routes(async () => ({ success: true, username: 'jim' }));
    const s1 = signedIn();
    const out1 = res();
    await other.r.passkeyAuthenticatePrf(req(s1, { response: { id: CRED }, prfOutput: prfOutput.toString('base64url') }), out1);
    expect(out1.status).toHaveBeenCalledWith(401);

    const same = routes();
    const s2 = signedIn();
    const out2 = res();
    await same.r.passkeyAuthenticatePrf(req(s2, { response: { id: 'someOtherCredential' }, prfOutput: prfOutput.toString('base64url') }), out2);
    expect(out2.status).toHaveBeenCalledWith(401);

    expect(unwraps).toEqual([]);
    expect(s1.privateStoreHandle).toBeUndefined();
    expect(s2.privateStoreHandle).toBeUndefined();
  });

  test('a wrong output: the vault stays locked, the sign-in stands, and the answer says what to do', async () => {
    await molly();
    const { r } = routes();
    const s = signedIn();
    const out = res();
    await r.passkeyAuthenticatePrf(req(s, { response: { id: CRED }, prfOutput: randomBytes(32).toString('base64url') }), out);
    expect(out.status).toHaveBeenCalledWith(409);
    expect((out.json.mock.calls[0][0] as { error: string }).error).toMatch(/password or recovery words/);
    expect(s.privateStoreHandle).toBeUndefined();
    expect(s.isAuthenticated).toBe(true);
  });

  test('a passkey with no vault copy: the vault stays locked, the sign-in stands', async () => {
    await molly(false);
    const { r } = routes();
    const s = signedIn();
    const out = res();
    await r.passkeyAuthenticatePrf(req(s, { response: { id: CRED }, prfOutput: randomBytes(32).toString('base64url') }), out);
    expect(out.status).toHaveBeenCalledWith(409);
    expect(s.privateStoreHandle).toBeUndefined();
    expect(s.isAuthenticated).toBe(true);
  });

  const out32 = randomBytes(32);
  test.each([
    ['no output', undefined],
    ['a number', 12345],
    ['an empty output', ''],
    ['a short output', randomBytes(31).toString('base64url')],
    ['a long output', randomBytes(33).toString('base64url')],
    ['a padded output', `${out32.toString('base64url')}=`],
    ['standard base64', out32.toString('base64')],
    ['a stray character', `${out32.toString('base64url').slice(0, 42)}!`],
    ['a huge output', 'A'.repeat(100_000)]
  ])('%s: refused before the assertion is checked, the vault stays locked, still signed in', async (_name, prfOutput) => {
    await molly();
    const { r, authManager } = routes();
    const s = signedIn();
    const out = res();
    await r.passkeyAuthenticatePrf(req(s, { response: { id: CRED }, prfOutput }), out);
    expect(out.status).toHaveBeenCalledWith(400);
    expect((out.json.mock.calls[0][0] as { error: string }).error).toMatch(/password or recovery words/);
    expect(authManager.authenticate).not.toHaveBeenCalled();
    expect(unwraps).toEqual([]);
    expect(s.privateStoreHandle).toBeUndefined();
    expect(s.passkeyUnlockPending).toBeUndefined();
    expect(s.isAuthenticated).toBe(true);
  });

  test.each([
    ['nothing pending', { passkeyUnlockPending: undefined }, 400],
    ['an expired pending unlock', { passkeyUnlockPending: { challenge: 'chal-u', credentialId: CRED, expires: Date.now() - 1 } }, 400],
    ['a session not signed in', { isAuthenticated: undefined, username: undefined }, 401]
  ])('%s: refused before any check', async (_name, change, status) => {
    const { prfOutput } = await molly();
    const { r, authManager } = routes();
    const s = { ...signedIn(), ...change };
    const out = res();
    await r.passkeyAuthenticatePrf(req(s, { response: { id: CRED }, prfOutput: prfOutput.toString('base64url') }), out);
    expect(out.status).toHaveBeenCalledWith(status);
    expect(authManager.authenticate).not.toHaveBeenCalled();
    expect(s.privateStoreHandle).toBeUndefined();
    expect(s.passkeyUnlockPending).toBeUndefined();
  });

  test('a subject that is not the session\'s person (a token riding on it) is refused before any check', async () => {
    const { prfOutput } = await molly();
    const { r, authManager } = routes();
    const s = signedIn();
    const q = { ...req(s, { response: { id: CRED }, prfOutput: prfOutput.toString('base64url') }), userContext: { username: 'jim', roles: ['vault-owner'], isAuthenticated: true } };
    const out = res();
    await r.passkeyAuthenticatePrf(q, out);
    expect(out.status).toHaveBeenCalledWith(400);
    expect(authManager.authenticate).not.toHaveBeenCalled();
    expect(s.privateStoreHandle).toBeUndefined();
  });

  test('the pending unlock is used once', async () => {
    const { prfOutput } = await molly();
    const { r, authManager } = routes(async () => ({ success: false }));
    const s = signedIn();
    await r.passkeyAuthenticatePrf(req(s, { response: { id: CRED }, prfOutput: prfOutput.toString('base64url') }), res());
    const again = res();
    await r.passkeyAuthenticatePrf(req(s, { response: { id: CRED }, prfOutput: prfOutput.toString('base64url') }), again);
    expect(again.status).toHaveBeenCalledWith(400);
    expect(authManager.authenticate).toHaveBeenCalledTimes(1);
  });

  test('a session whose vault is already unlocked is left as it is', async () => {
    const { kek, prfOutput } = await molly();
    const { r } = routes();
    const handle = newPrivateStoreHandle();
    unlockPrivateStores(handle, 'molly', kek);
    const s = signedIn();
    s.privateStoreHandle = handle;
    const out = res();
    await r.passkeyAuthenticatePrf(req(s, { response: { id: CRED }, prfOutput: prfOutput.toString('base64url') }), out);
    expect(out.json).toHaveBeenCalledWith({ ok: true });
    expect(unwraps).toEqual([]);
    expect(Buffer.compare(getUnlockedKek(handle), kek)).toBe(0);
  });

  test('the output the route decodes is zeroed on every path, including those that never reach the unwrap', async () => {
    const { prfOutput } = await molly();
    const decoded: Buffer[] = [];
    const from = Buffer.from.bind(Buffer) as (value: string, encoding?: BufferEncoding) => Buffer;
    vi.spyOn(Buffer, 'from').mockImplementation(((value: string, encoding?: BufferEncoding) => {
      const bytes = from(value, encoding);
      if (encoding === 'base64url' && bytes.length === 32) decoded.push(bytes);
      return bytes;
    }) as typeof Buffer.from);
    const cases = [
      routes(async () => ({ success: false })),
      routes(async () => ({ success: true, username: 'jim' })),
      routes()
    ];
    for (const { r } of cases) {
      await r.passkeyAuthenticatePrf(req(signedIn(), { response: { id: CRED }, prfOutput: prfOutput.toString('base64url') }), res());
    }
    expect(decoded).toHaveLength(3);
    for (const bytes of decoded) expect(bytes.equals(Buffer.alloc(32))).toBe(true);
  });

  test('no output and no key is logged or answered, right or wrong', async () => {
    const { kek, prfOutput } = await molly();
    const wrong = randomBytes(32);
    const answers: unknown[] = [];
    for (const given of [prfOutput, wrong]) {
      const { r } = routes();
      const out = res();
      await r.passkeyAuthenticatePrf(req(signedIn(), { response: { id: CRED }, prfOutput: given.toString('base64url') }), out);
      answers.push(out.json.mock.calls, out.status.mock.calls);
    }
    const seen = `${logged()}\n${JSON.stringify(answers)}`;
    for (const secret of [prfOutput, wrong, kek]) {
      for (const encoding of ['base64', 'base64url', 'hex'] as const) expect(seen).not.toContain(secret.toString(encoding));
    }
  });
});
