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
import logger from '../../utils/logger';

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

/** Every line the logger was given at info or warn level, joined. */
const logged = () => [logger.info, logger.warn].flatMap(fn => (fn as unknown as { mock: { calls: unknown[][] } }).mock.calls.map(c => String(c[0]))).join('\n');
const enrolLines = () => logged().split('\n').filter(l => l.includes('#3340'));

beforeEach(async () => {
  vi.spyOn(logger, 'info').mockImplementation(() => logger);
  vi.spyOn(logger, 'warn').mockImplementation(() => logger);
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ngdpbase-1700-route-'));
  pagesDirectory = path.join(tmp, 'pages');
  clearUnlockedPrivateStores();
});

afterEach(async () => {
  vi.restoreAllMocks();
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
    expect(out.json).toHaveBeenCalledWith({ ok: true, state: 'stored' });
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

describe('enrolment says which of three states the new passkey is in, and logs one line (#3340)', () => {
  test('output present: state stored, and one line with the 8-character prefix and booleans, no secret material', async () => {
    const { handle, kek } = await jim(true);
    const prfOutput = randomBytes(32);
    const prfSalt = salt();
    const out = res();
    await routes().r.passkeyRegisterPrf(req(handle, pending(prfSalt), { credentialId: CRED, prfOutput: prfOutput.toString('base64url'), prfEnabled: true }), out);
    expect(out.json).toHaveBeenCalledWith({ ok: true, state: 'stored' });
    const lines = enrolLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`${CRED.slice(0, 8)}...`);
    expect(lines[0]).not.toContain(CRED);
    expect(lines[0]).toContain('vaultUnlocked=true prfEnabled=true outputReturned=true copyStored=true');
    for (const secret of [prfOutput, kek, Buffer.from(prfSalt, 'base64')]) {
      for (const enc of ['base64', 'base64url', 'hex'] as const) expect(logged()).not.toContain(secret.toString(enc));
    }
  });

  test('PRF enabled but no output after the second ask: state pending, nothing written, one line says so', async () => {
    const { handle, file } = await jim(true);
    const before = await fs.readFile(file, 'utf8');
    const out = res();
    await routes().r.passkeyRegisterPrf(req(handle, pending(salt()), { credentialId: CRED, prfEnabled: true }), out);
    expect(out.status).not.toHaveBeenCalledWith(400);
    expect(out.json).toHaveBeenCalledWith({ ok: true, state: 'pending' });
    expect(await fs.readFile(file, 'utf8')).toBe(before);
    expect(enrolLines()).toHaveLength(1);
    expect(enrolLines()[0]).toContain('vaultUnlocked=true prfEnabled=true outputReturned=false copyStored=false');
  });

  test('PRF not supported: state unsupported, nothing written, one line says so', async () => {
    const { handle, file } = await jim(true);
    const before = await fs.readFile(file, 'utf8');
    const out = res();
    await routes().r.passkeyRegisterPrf(req(handle, pending(salt()), { credentialId: CRED, prfEnabled: false }), out);
    expect(out.json).toHaveBeenCalledWith({ ok: true, state: 'unsupported' });
    expect(await fs.readFile(file, 'utf8')).toBe(before);
    expect(enrolLines()[0]).toContain('vaultUnlocked=true prfEnabled=false outputReturned=false copyStored=false');
  });

  test('a report for another passkey than the one just added is still refused, and logs nothing about it', async () => {
    const { handle } = await jim(true);
    const out = res();
    await routes().r.passkeyRegisterPrf(req(handle, pending(salt(), 'someOtherCredential'), { credentialId: CRED, prfEnabled: false }), out);
    expect(out.status).toHaveBeenCalledWith(400);
    expect(enrolLines()).toHaveLength(0);
  });

  test('vault locked when the output arrives: refused, one line says the copy was not stored', async () => {
    const { handle } = await jim(false);
    const out = res();
    await routes().r.passkeyRegisterPrf(req(handle, pending(salt()), { credentialId: CRED, prfOutput: randomBytes(32).toString('base64url'), prfEnabled: true }), out);
    expect(out.status).toHaveBeenCalledWith(409);
    expect(enrolLines()[0]).toContain('outputReturned=true copyStored=false');
  });

  test('an output that is not usable: refused, one line says an output came and no copy was stored, and the bad value is not logged', async () => {
    const { handle } = await jim(true);
    const bad = 'not base64url!';
    const out = res();
    await routes().r.passkeyRegisterPrf(req(handle, pending(salt()), { credentialId: CRED, prfOutput: bad, prfEnabled: true }), out);
    expect(out.status).toHaveBeenCalledWith(400);
    expect(enrolLines()[0]).toContain('outputReturned=true copyStored=false');
    expect(logged()).not.toContain(bad);
  });

  test('verify with a vault that is locked (no PRF asked): says vault-locked, and one line says no vault copy was made', async () => {
    const { handle } = await jim(false);
    const { r } = routes();
    const q = req(handle, { passkeyChallenge: { value: 'r1', purpose: 'register', expires: Date.now() + 60_000 } }, { response: { id: CRED }, label: 'Phone' });
    const out = res();
    await r.passkeyRegisterVerify(q, out);
    expect(out.json).toHaveBeenCalledWith({ ok: true, id: 'row-1', state: 'vault-locked' });
    expect(enrolLines()).toHaveLength(1);
    expect(enrolLines()[0]).toContain(`${CRED.slice(0, 8)}...`);
    expect(enrolLines()[0]).toContain('hasVault=true vaultUnlocked=false prfEnabled=false outputReturned=false copyStored=false');
  });

  test('verify for an account with no keys at all (no vault): says plainly added, never vault-locked, and the line says hasVault=false', async () => {
    const { r } = routes();
    const q = req('h', { passkeyChallenge: { value: 'r1', purpose: 'register', expires: Date.now() + 60_000 } }, { response: { id: CRED }, label: 'Phone' });
    const out = res();
    await r.passkeyRegisterVerify(q, out);
    expect(out.json).toHaveBeenCalledWith({ ok: true, id: 'row-1', state: 'added' });
    expect(enrolLines()).toHaveLength(1);
    expect(enrolLines()[0]).toContain('hasVault=false vaultUnlocked=false prfEnabled=false outputReturned=false copyStored=false');
    expect(logged()).not.toMatch(/vault was locked/i);
  });

  test('verify when the keys cannot be read: the passkey is still stored and the answer is ok, plainly added, never an error', async () => {
    const { r } = routes();
    const broken = (r as unknown as { engine: { getManager: (n: string) => Record<string, unknown> } }).engine.getManager('ConfigurationManager');
    broken.getResolvedDataPath = () => { throw new Error('disk gone'); };
    const q = req('h', { passkeyChallenge: { value: 'r1', purpose: 'register', expires: Date.now() + 60_000 } }, { response: { id: CRED }, label: 'Phone' });
    const out = res();
    await r.passkeyRegisterVerify(q, out);
    expect(out.status).not.toHaveBeenCalled();
    expect(out.json).toHaveBeenCalledWith({ ok: true, id: 'row-1', state: 'added' });
  });

  test('verify with PRF asked logs nothing yet: the one line comes when the browser reports', async () => {
    const { r } = routes();
    const q = req('h', { passkeyChallenge: { value: 'r1', purpose: 'register', expires: Date.now() + 60_000, prfSalt: salt() } }, { response: { id: CRED }, label: 'Phone' });
    await r.passkeyRegisterVerify(q, res());
    expect(enrolLines()).toHaveLength(0);
  });
});
