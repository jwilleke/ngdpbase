/**
 * #1700 slice 2: a passkey enrolled while the vault is unlocked gets a copy of
 * the vault key. The options ask for the PRF extension with a salt the server
 * made; the verify step remembers which passkey was just added; the PRF route
 * takes only the PRF output from the browser and stores the copy.
 */
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { randomBytes } from 'crypto';
import WikiRoutes from '../WikiRoutes';
import { TEST_PRIVATE_STORE_KDF, createUserKeys, unwrapKekWithPasskey, type UserKeyEnvelope } from '../../utils/privateStoreCrypto';
import { privateUserKeysPath } from '../../utils/privateStorePath';
import { clearUnlockedPrivateStores, newPrivateStoreHandle, unlockPrivateStores } from '../../utils/privateStoreUnlock';

const res = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), redirect: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis(), render: vi.fn().mockReturnThis(), set: vi.fn().mockReturnThis(), setHeader: vi.fn().mockReturnThis() });
const CRED = 'cred_-0123456789abcdefABCDEF';

let tmp: string;
let pagesDirectory: string;

function routes(permits = true) {
  const authManager = {
    stepUpNeeded: vi.fn(() => false),
    passkeyRegistrationOptions: vi.fn().mockResolvedValue({ challenge: 'r1' }),
    passkeyRegister: vi.fn().mockResolvedValue({ id: 'row-1', credentialId: CRED }),
    trustedNetworkEnrolment: vi.fn(() => null),
    recordTrustedNetworkEnrolment: vi.fn().mockResolvedValue(undefined),
    askForFreshSignIn: vi.fn().mockResolvedValue({ reauth: '/auth/reauth?next=%2Fprofile' }),
    requiredAalFor: vi.fn(() => 2)
  };
  const managers: Record<string, unknown> = {
    AuthManager: authManager,
    PolicyDecisionPoint: { permits: vi.fn(() => Promise.resolve(permits)), holds: vi.fn(() => Promise.resolve(permits)) },
    AuditManager: { logAuditEvent: vi.fn().mockResolvedValue('a') },
    ConfigurationManager: { getProperty: (_k: string, d: unknown) => d, getResolvedDataPath: () => pagesDirectory },
    UserManager: { getUser: vi.fn().mockResolvedValue({ username: 'jim' }) }
  };
  const engine = { getManager: vi.fn((n: string) => managers[n] ?? null) };
  const r = new WikiRoutes(engine) as unknown as Record<string, (q: unknown, s: unknown) => Promise<void>>;
  return { r, authManager };
}

/** Jim's keys on disk; `unlocked` puts his KEK in this session's bag. */
async function jim(unlocked: boolean) {
  const created = await createUserKeys('pw', { kdf: TEST_PRIVATE_STORE_KDF });
  const file = privateUserKeysPath(pagesDirectory, 'jim');
  await fs.ensureDir(path.dirname(file));
  await fs.writeJson(file, created.envelope);
  const handle = newPrivateStoreHandle();
  if (unlocked) unlockPrivateStores(handle, 'jim', created.kek);
  return { ...created, file, handle };
}

function req(handle: string, session: Record<string, unknown> = {}, body: Record<string, unknown> = {}) {
  return {
    session: { username: 'jim', isAuthenticated: true, privateStoreHandle: handle, save: vi.fn((cb: () => void) => cb()), ...session },
    body, ip: '10.0.0.1', headers: {}, query: {}, params: {}, method: 'POST', originalUrl: '/auth/passkey/register/prf', get: () => 'ua',
    userContext: { username: 'jim', roles: ['vault-owner'], isAuthenticated: true, privateStoreHandle: handle }
  };
}

const pending = (prfSalt: string, credentialId = CRED, expires = Date.now() + 60_000) => ({ passkeyPrfPending: { credentialId, prfSalt, expires } });
const salt = () => randomBytes(32).toString('base64');

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ngdpbase-1700-route-'));
  pagesDirectory = path.join(tmp, 'pages');
  clearUnlockedPrivateStores();
});

afterEach(async () => {
  clearUnlockedPrivateStores();
  await fs.remove(tmp);
});

describe('passkey enrolment options ask for PRF only with the vault unlocked (#1700)', () => {
  test('unlocked: a fresh 32-byte salt goes to the options and is kept with the challenge', async () => {
    const { handle } = await jim(true);
    const { r, authManager } = routes();
    const q = req(handle);
    await r.passkeyRegisterOptions(q, res());
    const prfSalt = authManager.passkeyRegistrationOptions.mock.calls[0][4] as string;
    expect(Buffer.from(prfSalt, 'base64')).toHaveLength(32);
    expect((q.session as { passkeyChallenge?: { prfSalt?: string } }).passkeyChallenge?.prfSalt).toBe(prfSalt);
  });

  test('locked: no salt, no PRF asked', async () => {
    const { handle } = await jim(false);
    const { r, authManager } = routes();
    const q = req(handle);
    await r.passkeyRegisterOptions(q, res());
    expect(authManager.passkeyRegistrationOptions.mock.calls[0][4]).toBeUndefined();
    expect((q.session as { passkeyChallenge?: { prfSalt?: string } }).passkeyChallenge?.prfSalt).toBeUndefined();
  });

  test('another person\'s unlocked bag: no salt, no PRF asked, as the vault copy would refuse it', async () => {
    const handle = newPrivateStoreHandle();
    unlockPrivateStores(handle, 'molly', randomBytes(32));
    const { r, authManager } = routes();
    const q = req(handle);
    await r.passkeyRegisterOptions(q, res());
    expect(authManager.passkeyRegistrationOptions.mock.calls[0][4]).toBeUndefined();
    expect((q.session as { passkeyChallenge?: { prfSalt?: string } }).passkeyChallenge?.prfSalt).toBeUndefined();
  });
});

describe('passkey enrolment verify remembers the new passkey for its vault copy (#1700)', () => {
  test('with a salt: the verified credential id and the salt are pending, for five minutes at most', async () => {
    const { r } = routes();
    const prfSalt = salt();
    const q = req('h', { passkeyChallenge: { value: 'r1', purpose: 'register', expires: Date.now() + 60_000, prfSalt } }, { response: { id: CRED }, label: 'Phone' });
    await r.passkeyRegisterVerify(q, res());
    const kept = (q.session as { passkeyPrfPending?: { credentialId: string; prfSalt: string; expires: number } }).passkeyPrfPending;
    expect(kept).toEqual({ credentialId: CRED, prfSalt, expires: expect.any(Number) });
    expect(kept.expires).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
  });

  test('the pending id is the stored passkey\'s, never the id the request claims', async () => {
    const { r } = routes();
    const q = req('h', { passkeyChallenge: { value: 'r1', purpose: 'register', expires: Date.now() + 60_000, prfSalt: salt() } }, { response: { id: 'someOtherCredential' }, label: 'Phone' });
    const out = res();
    await r.passkeyRegisterVerify(q, out);
    expect((q.session as { passkeyPrfPending?: { credentialId: string } }).passkeyPrfPending?.credentialId).toBe(CRED);
    expect(out.json).toHaveBeenCalledWith({ ok: true, id: 'row-1' });
  });

  test('without a salt, or when the passkey did not verify, nothing is pending', async () => {
    const plain = routes();
    const q1 = req('h', { passkeyChallenge: { value: 'r1', purpose: 'register', expires: Date.now() + 60_000 } }, { response: { id: CRED }, label: 'Phone' });
    await plain.r.passkeyRegisterVerify(q1, res());
    expect((q1.session as { passkeyPrfPending?: unknown }).passkeyPrfPending).toBeUndefined();

    const failed = routes();
    failed.authManager.passkeyRegister.mockResolvedValue(null);
    const q2 = req('h', { passkeyChallenge: { value: 'r1', purpose: 'register', expires: Date.now() + 60_000, prfSalt: salt() } }, { response: { id: CRED }, label: 'Phone' });
    await failed.r.passkeyRegisterVerify(q2, res());
    expect((q2.session as { passkeyPrfPending?: unknown }).passkeyPrfPending).toBeUndefined();
  });
});

describe('POST /auth/passkey/register/prf stores the passkey\'s vault copy (#1700)', () => {
  test('unlocked: the copy opens with the same PRF output, is taken once, and the file holds no PRF output or KEK', async () => {
    const { handle, file, kek } = await jim(true);
    const { r } = routes();
    const prfOutput = randomBytes(32);
    const q = req(handle, pending(salt()), { credentialId: CRED, prfOutput: prfOutput.toString('base64url') });
    const out = res();
    await r.passkeyRegisterPrf(q, out);
    expect(out.json).toHaveBeenCalledWith({ ok: true });
    const raw = await fs.readFile(file, 'utf8');
    expect(Buffer.compare(unwrapKekWithPasskey(JSON.parse(raw) as UserKeyEnvelope, CRED, prfOutput), kek)).toBe(0);
    for (const secret of [prfOutput, kek]) {
      for (const enc of ['base64', 'base64url', 'hex'] as const) expect(raw).not.toContain(secret.toString(enc));
    }
    expect((q.session as { passkeyPrfPending?: unknown }).passkeyPrfPending).toBeUndefined();
  });

  test('locked vault: refused, nothing written', async () => {
    const { handle, file } = await jim(false);
    const before = await fs.readFile(file, 'utf8');
    const { r } = routes();
    const out = res();
    await r.passkeyRegisterPrf(req(handle, pending(salt()), { credentialId: CRED, prfOutput: randomBytes(32).toString('base64url') }), out);
    expect(out.status).toHaveBeenCalledWith(409);
    expect(await fs.readFile(file, 'utf8')).toBe(before);
  });

  test('a bad salt in the pending record: refused, nothing written', async () => {
    const { handle, file } = await jim(true);
    const before = await fs.readFile(file, 'utf8');
    const { r } = routes();
    const out = res();
    await r.passkeyRegisterPrf(req(handle, pending(randomBytes(16).toString('base64')), { credentialId: CRED, prfOutput: randomBytes(32).toString('base64url') }), out);
    expect(out.status).toHaveBeenCalledWith(400);
    expect(await fs.readFile(file, 'utf8')).toBe(before);
  });

  test('an over-long credential id: refused before anything else, nothing written', async () => {
    const { handle, file } = await jim(true);
    const before = await fs.readFile(file, 'utf8');
    const { r } = routes();
    const long = 'A'.repeat(5000);
    const out = res();
    await r.passkeyRegisterPrf(req(handle, pending(salt(), long), { credentialId: long, prfOutput: randomBytes(32).toString('base64url') }), out);
    expect(out.status).toHaveBeenCalledWith(400);
    expect(await fs.readFile(file, 'utf8')).toBe(before);
  });

  test('no pending passkey, another passkey\'s id, or a pending record past its time: refused, nothing written', async () => {
    const { handle, file } = await jim(true);
    const before = await fs.readFile(file, 'utf8');
    const body = { credentialId: CRED, prfOutput: randomBytes(32).toString('base64url') };
    for (const session of [{}, pending(salt(), 'someOtherCredential'), pending(salt(), CRED, Date.now() - 1)]) {
      const out = res();
      await routes().r.passkeyRegisterPrf(req(handle, session, body), out);
      expect(out.status).toHaveBeenCalledWith(400);
    }
    expect(await fs.readFile(file, 'utf8')).toBe(before);
  });

  test('a PRF output that is not 32 bytes of base64url: refused, nothing written', async () => {
    const { handle, file } = await jim(true);
    const before = await fs.readFile(file, 'utf8');
    const good = randomBytes(32).toString('base64url');
    // The last three decode to 32 bytes all the same: only the base64url check refuses them.
    const stray = [`${good.slice(0, 20)}!${good.slice(20)}`, `${good}=`, Buffer.from(good, 'base64url').toString('base64').replace(/=+$/, '').replace(/^./, '+')];
    for (const prfOutput of [undefined, 42, '', randomBytes(16).toString('base64url'), randomBytes(33).toString('base64url'), 'not base64url!', ...stray]) {
      const out = res();
      await routes().r.passkeyRegisterPrf(req(handle, pending(salt()), { credentialId: CRED, prfOutput }), out);
      expect(out.status).toHaveBeenCalledWith(400);
    }
    expect(await fs.readFile(file, 'utf8')).toBe(before);
  });

  test('no account-security permission: refused, nothing written', async () => {
    const { handle, file } = await jim(true);
    const before = await fs.readFile(file, 'utf8');
    const out = res();
    await routes(false).r.passkeyRegisterPrf(req(handle, pending(salt()), { credentialId: CRED, prfOutput: randomBytes(32).toString('base64url') }), out);
    expect(out.json).not.toHaveBeenCalledWith({ ok: true });
    expect(await fs.readFile(file, 'utf8')).toBe(before);
  });
});
