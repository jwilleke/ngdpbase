/**
 * #1700 slice 3: a passkey sign-in unlocks the vault with the passkey's PRF
 * output. The output opens the passkey's copy of the KEK; everything after
 * that is the password unlock's. A wrong output, a passkey with no copy or a
 * person with no keys unlocks nothing. The output and the KEK the copy gives
 * are zeroed after use, whatever happens.
 */

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { randomBytes } from 'crypto';
import {
  TEST_PRIVATE_STORE_KDF,
  createEncryptedStore,
  createUserKeys,
  newPasskeyPrfSalt,
  unwrapDek,
  wrapKekForPasskey
} from '../privateStoreCrypto';
import { privateUserKeysPath, storeMetaPath } from '../privateStorePath';
import {
  clearUnlockedPrivateStores,
  endSessionKeys,
  getUnlockedDek,
  getUnlockedKek,
  newPrivateStoreHandle,
  passkeyPrfSaltOf,
  unlockPrivateStoresWithPasskey
} from '../privateStoreUnlock';

// The KEKs unwrapKekWithPasskey hands back, so a test can see they were zeroed after use.
const openedKeks: Buffer[] = [];
vi.mock('../privateStoreCrypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../privateStoreCrypto')>();
  return {
    ...actual,
    unwrapKekWithPasskey: (...args: Parameters<typeof actual.unwrapKekWithPasskey>) => {
      const kek = actual.unwrapKekWithPasskey(...args);
      openedKeks.push(kek);
      return kek;
    }
  };
});

const kdf = TEST_PRIVATE_STORE_KDF;
const credentialId = 'cred_-0123456789abcdefABCDEF';
const zero = Buffer.alloc(32);

describe('unlockPrivateStoresWithPasskey (#1700 slice 3)', () => {
  let tmp: string;
  let pagesDirectory: string;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'priv-passkey-signin-'));
    pagesDirectory = path.join(tmp, 'pages');
    clearUnlockedPrivateStores();
    openedKeks.length = 0;
  });

  afterEach(async () => {
    clearUnlockedPrivateStores();
    await fs.remove(tmp);
  });

  /** Molly's keys and one encrypted store on disk; with `copy`, a passkey copy her PRF output opens. */
  async function molly(copy = true) {
    const created = await createUserKeys('pw', { kdf });
    const prfOutput = randomBytes(32);
    const prfSalt = newPasskeyPrfSalt();
    const envelope = copy ? wrapKekForPasskey(created.envelope, created.kek, { credentialId, prfSalt, prfOutput: Buffer.from(prfOutput) }) : created.envelope;
    const file = privateUserKeysPath(pagesDirectory, 'molly');
    await fs.ensureDir(path.dirname(file));
    await fs.writeJson(file, envelope);
    const store = createEncryptedStore(created.kek);
    await fs.ensureDir(path.dirname(storeMetaPath(pagesDirectory, 'molly', 'yourphr')));
    await fs.writeJson(storeMetaPath(pagesDirectory, 'molly', 'yourphr'), store);
    return { kek: created.kek, prfOutput, prfSalt, file, store };
  }

  const unlock = (handle: string, prfOutput: Buffer, id = credentialId, username = 'molly') =>
    unlockPrivateStoresWithPasskey({ handle, username, credentialId: id, prfOutput, pagesDirectory });

  test('the right PRF output puts the KEK and the store DEKs in the session\'s bag, as the password does', async () => {
    const { kek, prfOutput, store } = await molly();
    const handle = newPrivateStoreHandle();

    expect(await unlock(handle, Buffer.from(prfOutput))).toBe(true);

    expect(Buffer.compare(getUnlockedKek(handle)!, kek)).toBe(0);
    expect(Buffer.compare(getUnlockedDek(handle, 'yourphr')!, unwrapDek(kek, store))).toBe(0);
  });

  test('the caller\'s PRF output and the KEK the copy gave are zeroed after use; the bag keeps its own copy', async () => {
    const { prfOutput } = await molly();
    const handle = newPrivateStoreHandle();
    const given = Buffer.from(prfOutput);

    await unlock(handle, given);

    expect(given.equals(zero)).toBe(true);
    expect(openedKeks).toHaveLength(1);
    expect(openedKeks[0].equals(zero)).toBe(true);
    expect(getUnlockedKek(handle)!.equals(zero)).toBe(false);
  });

  test('a wrong PRF output unlocks nothing, and is zeroed', async () => {
    await molly();
    const handle = newPrivateStoreHandle();
    const wrong = randomBytes(32);

    expect(await unlock(handle, wrong)).toBe(false);

    expect(getUnlockedKek(handle)).toBeUndefined();
    expect(wrong.equals(zero)).toBe(true);
  });

  test.each([0, 16, 31, 33, 64])('a PRF output of %i bytes unlocks nothing, does not throw, and is zeroed', async (length) => {
    await molly();
    const handle = newPrivateStoreHandle();
    const odd = randomBytes(length).fill(9);

    expect(await unlock(handle, odd)).toBe(false);

    expect(getUnlockedKek(handle)).toBeUndefined();
    expect(odd.every(b => b === 0)).toBe(true);
  });

  test('a passkey with no copy unlocks nothing, and the output is zeroed', async () => {
    await molly(false);
    const handle = newPrivateStoreHandle();
    const out = randomBytes(32);

    expect(await unlock(handle, out)).toBe(false);

    expect(getUnlockedKek(handle)).toBeUndefined();
    expect(out.equals(zero)).toBe(true);
  });

  test('another credential\'s id does not open this passkey\'s copy', async () => {
    const { prfOutput } = await molly();
    const handle = newPrivateStoreHandle();

    expect(await unlock(handle, Buffer.from(prfOutput), 'someOtherCredential')).toBe(false);
    expect(getUnlockedKek(handle)).toBeUndefined();
  });

  test('a person with no keys: nothing unlocked, nothing written, the output zeroed', async () => {
    const handle = newPrivateStoreHandle();
    const out = randomBytes(32);

    expect(await unlock(handle, out, credentialId, 'jim')).toBe(false);

    expect(getUnlockedKek(handle)).toBeUndefined();
    expect(await fs.pathExists(privateUserKeysPath(pagesDirectory, 'jim'))).toBe(false);
    expect(out.equals(zero)).toBe(true);
  });

  test('the envelope is not changed by a sign-in, right or wrong output', async () => {
    const { prfOutput, file } = await molly();
    const before = await fs.readFile(file, 'utf8');

    await unlock(newPrivateStoreHandle(), randomBytes(32));
    await unlock(newPrivateStoreHandle(), Buffer.from(prfOutput));

    expect(await fs.readFile(file, 'utf8')).toBe(before);
  });

  test('the session-end path drops the key a passkey unlocked', async () => {
    const { prfOutput } = await molly();
    const handle = newPrivateStoreHandle();
    await unlock(handle, Buffer.from(prfOutput));

    endSessionKeys(handle);

    expect(getUnlockedKek(handle)).toBeUndefined();
    expect(getUnlockedDek(handle, 'yourphr')).toBeUndefined();
  });
});

describe('passkeyPrfSaltOf (#1700 slice 3)', () => {
  let tmp: string;
  let pagesDirectory: string;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'priv-passkey-salt-'));
    pagesDirectory = path.join(tmp, 'pages');
  });

  afterEach(async () => {
    await fs.remove(tmp);
  });

  test('the public salt of a passkey that holds a copy; null for one that does not, or a person with no keys', async () => {
    const created = await createUserKeys('pw', { kdf });
    const prfSalt = newPasskeyPrfSalt();
    const file = privateUserKeysPath(pagesDirectory, 'molly');
    await fs.ensureDir(path.dirname(file));
    await fs.writeJson(file, wrapKekForPasskey(created.envelope, created.kek, { credentialId, prfSalt, prfOutput: randomBytes(32) }));

    expect(await passkeyPrfSaltOf(pagesDirectory, 'molly', credentialId)).toBe(prfSalt);
    expect(await passkeyPrfSaltOf(pagesDirectory, 'molly', 'someOtherCredential')).toBeNull();
    expect(await passkeyPrfSaltOf(pagesDirectory, 'jim', credentialId)).toBeNull();
  });
});
