/**
 * #1700 slice 2: enrolling a passkey while the vault is unlocked stores the
 * passkey's copy of the KEK in the person's envelope. Only the session's own
 * unlocked KEK is used; a locked session stores nothing.
 */

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { randomBytes } from 'crypto';
import {
  TEST_PRIVATE_STORE_KDF,
  createUserKeys,
  newPasskeyPrfSalt,
  unwrapKekWithPasskey,
  unwrapKekWithPassword,
  type UserKeyEnvelope
} from '../privateStoreCrypto';
import { privateUserKeysPath } from '../privateStorePath';
import {
  clearUnlockedPrivateStores,
  newPrivateStoreHandle,
  rewrapUserKeysOnPasswordChange,
  storePasskeyKekCopy,
  unlockPrivateStores
} from '../privateStoreUnlock';

// The KEK copies handed to wrapKekForPasskey, so a test can see they were zeroed after use.
const wrappedKeks: Buffer[] = [];
vi.mock('../privateStoreCrypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../privateStoreCrypto')>();
  return {
    ...actual,
    wrapKekForPasskey: (...args: Parameters<typeof actual.wrapKekForPasskey>) => {
      wrappedKeks.push(args[1]);
      return actual.wrapKekForPasskey(...args);
    }
  };
});

const kdf = TEST_PRIVATE_STORE_KDF;
const credentialId = 'cred_-0123456789abcdefABCDEF';

describe('storePasskeyKekCopy (#1700 slice 2)', () => {
  let tmp: string;
  let pagesDirectory: string;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'priv-passkey-enrol-'));
    pagesDirectory = path.join(tmp, 'pages');
    clearUnlockedPrivateStores();
  });

  afterEach(async () => {
    clearUnlockedPrivateStores();
    await fs.remove(tmp);
  });

  async function withKeys(username = 'molly') {
    const created = await createUserKeys('pw', { kdf });
    const file = privateUserKeysPath(pagesDirectory, username);
    await fs.ensureDir(path.dirname(file));
    await fs.writeJson(file, created.envelope);
    return { ...created, file };
  }

  function session(username: string, kek?: Buffer) {
    const handle = newPrivateStoreHandle();
    if (kek) unlockPrivateStores(handle, username, kek);
    return { username, isAuthenticated: true, roles: [], privateStoreHandle: handle };
  }

  test('an unlocked vault stores a copy the same PRF output opens, and zeroes the PRF output', async () => {
    const { kek, file } = await withKeys();
    const prfOutput = randomBytes(32);
    const kept = Buffer.from(prfOutput);
    const prfSalt = newPasskeyPrfSalt();

    expect(await storePasskeyKekCopy(session('molly', kek), { pagesDirectory, credentialId, prfSalt, prfOutput })).toBe(true);

    const envelope = await fs.readJson(file) as UserKeyEnvelope;
    expect(envelope.passkeyWraps![credentialId].prfSalt).toBe(prfSalt);
    expect(Buffer.compare(unwrapKekWithPasskey(envelope, credentialId, kept), kek)).toBe(0);
    expect(prfOutput.equals(Buffer.alloc(32))).toBe(true);
  });

  test('a locked vault is refused: nothing is written and the PRF output is zeroed', async () => {
    const { file } = await withKeys();
    const before = await fs.readFile(file, 'utf8');
    const prfOutput = randomBytes(32);

    expect(await storePasskeyKekCopy(session('molly'), { pagesDirectory, credentialId, prfSalt: newPasskeyPrfSalt(), prfOutput })).toBe(false);

    expect(await fs.readFile(file, 'utf8')).toBe(before);
    expect(prfOutput.equals(Buffer.alloc(32))).toBe(true);
  });

  test('another person\'s unlocked bag is refused: nothing is written', async () => {
    const molly = await withKeys('molly');
    const jim = await withKeys('jim');
    const before = await fs.readFile(jim.file, 'utf8');
    const ctx = { ...session('molly', molly.kek), username: 'jim' };

    expect(await storePasskeyKekCopy(ctx, { pagesDirectory, credentialId, prfSalt: newPasskeyPrfSalt(), prfOutput: randomBytes(32) })).toBe(false);
    expect(await fs.readFile(jim.file, 'utf8')).toBe(before);
  });

  test('no envelope yet stores nothing', async () => {
    const { kek } = await createUserKeys('pw', { kdf });

    expect(await storePasskeyKekCopy(session('molly', kek), { pagesDirectory, credentialId, prfSalt: newPasskeyPrfSalt(), prfOutput: randomBytes(32) })).toBe(false);
    expect(await fs.pathExists(privateUserKeysPath(pagesDirectory, 'molly'))).toBe(false);
  });

  test('a bad salt or an over-long credential id is refused: nothing is written and the PRF output is zeroed', async () => {
    const { kek, file } = await withKeys();
    const before = await fs.readFile(file, 'utf8');
    const ctx = session('molly', kek);

    const badSalt = randomBytes(32);
    await expect(storePasskeyKekCopy(ctx, { pagesDirectory, credentialId, prfSalt: randomBytes(16).toString('base64'), prfOutput: badSalt })).rejects.toThrow(/salt/i);
    const longId = randomBytes(32);
    await expect(storePasskeyKekCopy(ctx, { pagesDirectory, credentialId: 'A'.repeat(5000), prfSalt: newPasskeyPrfSalt(), prfOutput: longId })).rejects.toThrow(/credential id/i);

    expect(await fs.readFile(file, 'utf8')).toBe(before);
    expect(badSalt.equals(Buffer.alloc(32))).toBe(true);
    expect(longId.equals(Buffer.alloc(32))).toBe(true);
  });

  test('the KEK copy taken from the session is zeroed after use, written or refused, and the session keeps its own', async () => {
    const { kek } = await withKeys();
    const ctx = session('molly', kek);
    wrappedKeks.length = 0;

    await storePasskeyKekCopy(ctx, { pagesDirectory, credentialId, prfSalt: newPasskeyPrfSalt(), prfOutput: randomBytes(32) });
    await expect(storePasskeyKekCopy(ctx, { pagesDirectory, credentialId, prfSalt: 'not a salt', prfOutput: randomBytes(32) })).rejects.toThrow(/salt/i);

    expect(wrappedKeks).toHaveLength(2);
    for (const copy of wrappedKeks) expect(copy.equals(Buffer.alloc(32))).toBe(true);
    expect(await storePasskeyKekCopy(ctx, { pagesDirectory, credentialId, prfSalt: newPasskeyPrfSalt(), prfOutput: randomBytes(32) })).toBe(true);
  });

  test.each(['password first', 'passkey first'])('a password change landing with the copy keeps both (%s)', async (order) => {
    const { kek, file } = await withKeys();
    const prfOutput = randomBytes(32);
    const kept = Buffer.from(prfOutput);
    const change = () => rewrapUserKeysOnPasswordChange({ pagesDirectory, username: 'molly', oldPassword: 'pw', newPassword: 'pw2' });
    const copy = () => storePasskeyKekCopy(session('molly', kek), { pagesDirectory, credentialId, prfSalt: newPasskeyPrfSalt(), prfOutput });

    await Promise.all(order === 'password first' ? [change(), copy()] : [copy(), change()]);

    const envelope = await fs.readJson(file) as UserKeyEnvelope;
    expect(Buffer.compare(await unwrapKekWithPassword(envelope, 'pw2'), kek)).toBe(0);
    expect(Buffer.compare(unwrapKekWithPasskey(envelope, credentialId, kept), kek)).toBe(0);
  });

  test('the envelope file holds no PRF output and no KEK', async () => {
    const { kek, file } = await withKeys();
    const prfOutput = randomBytes(32);
    const kept = Buffer.from(prfOutput);

    await storePasskeyKekCopy(session('molly', kek), { pagesDirectory, credentialId, prfSalt: newPasskeyPrfSalt(), prfOutput });

    const raw = await fs.readFile(file, 'utf8');
    for (const secret of [kept, kek]) {
      for (const encoding of ['base64', 'base64url', 'hex'] as const) expect(raw).not.toContain(secret.toString(encoding));
    }
  });
});
