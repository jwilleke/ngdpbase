/**
 * A passkey's copy of the vault key (#1700, epic #1594): wrapped under the
 * passkey's WebAuthn PRF output, stored per credential in the envelope.
 * These tests exercise the pure envelope helpers only; no route is involved.
 */

import { randomBytes } from 'crypto';
import {
  PASSKEY_CREDENTIAL_ID_MAX_LENGTH,
  TEST_PRIVATE_STORE_KDF,
  createUserKeys,
  newPasskeyPrfSalt,
  passkeyCanUnlock,
  passkeyPrfSaltFor,
  removePasskeyWrap,
  rewrapPassword,
  unwrapKekWithMnemonic,
  unwrapKekWithPasskey,
  wrapKekForPasskey
} from '../privateStoreCrypto';

const kdf = TEST_PRIVATE_STORE_KDF;
const credA = 'AAAAcredentialIdA_-0123456789';
const credB = 'BBBBcredentialIdB_-0123456789';

async function enrolled(credentialId = credA) {
  const created = await createUserKeys('pw', { kdf });
  const prfOutput = randomBytes(32);
  const prfSalt = newPasskeyPrfSalt();
  const envelope = wrapKekForPasskey(created.envelope, created.kek, { credentialId, prfSalt, prfOutput });
  return { ...created, envelope, prfOutput, prfSalt };
}

describe('passkey PRF wrap (#1700)', () => {
  test('the passkey PRF output unwraps the KEK', async () => {
    const { envelope, kek, prfOutput } = await enrolled();

    expect(Buffer.compare(unwrapKekWithPasskey(envelope, credA, prfOutput), kek)).toBe(0);
  });

  test('a different PRF output does not unwrap the KEK', async () => {
    const { envelope } = await enrolled();

    expect(() => unwrapKekWithPasskey(envelope, credA, randomBytes(32))).toThrow(/passkey/i);
  });

  test('the PRF output of one credential does not open another credential entry', async () => {
    const { envelope, kek, prfOutput, prfSalt } = await enrolled(credA);
    const second = randomBytes(32);
    const both = wrapKekForPasskey(envelope, kek, { credentialId: credB, prfSalt: newPasskeyPrfSalt(), prfOutput: second });

    expect(Buffer.compare(unwrapKekWithPasskey(both, credB, second), kek)).toBe(0);
    expect(() => unwrapKekWithPasskey(both, credB, prfOutput)).toThrow(/passkey/i);
    expect(() => unwrapKekWithPasskey(both, credA, second)).toThrow(/passkey/i);
    expect(Buffer.compare(unwrapKekWithPasskey(both, credA, prfOutput), kek)).toBe(0);
    expect(passkeyPrfSaltFor(both, credA)).toBe(prfSalt);
  });

  test('a wrap moved under another credential id does not open', async () => {
    const { envelope, prfOutput } = await enrolled(credA);
    const moved = { ...envelope, passkeyWraps: { [credB]: envelope.passkeyWraps![credA] } };

    expect(() => unwrapKekWithPasskey(moved, credB, prfOutput)).toThrow(/passkey/i);
  });

  test('a credential with no wrap is refused, with a message that says what to do', async () => {
    const { envelope, prfOutput } = await enrolled();

    expect(() => unwrapKekWithPasskey(envelope, credB, prfOutput)).toThrow(/no copy.*password or recovery words/i);
    const bare = (await createUserKeys('pw', { kdf })).envelope;
    expect(() => unwrapKekWithPasskey(bare, credA, prfOutput)).toThrow(/no copy/i);
  });

  test('a PRF output that is not 32 bytes is refused on wrap and on unwrap', async () => {
    const { envelope, kek } = await enrolled();

    for (const bad of [randomBytes(16), randomBytes(33), Buffer.alloc(0)]) {
      expect(() => wrapKekForPasskey(envelope, kek, { credentialId: credB, prfSalt: newPasskeyPrfSalt(), prfOutput: bad })).toThrow(/32 bytes/);
      expect(() => unwrapKekWithPasskey(envelope, credA, bad)).toThrow(/32 bytes/);
    }
  });

  test('a KEK that is not 32 bytes and an empty credential id are refused', async () => {
    const { envelope, prfOutput } = await enrolled();

    expect(() => wrapKekForPasskey(envelope, randomBytes(8), { credentialId: credB, prfSalt: newPasskeyPrfSalt(), prfOutput })).toThrow(/KEK/);
    expect(() => wrapKekForPasskey(envelope, randomBytes(32), { credentialId: '', prfSalt: newPasskeyPrfSalt(), prfOutput })).toThrow(/credential id/i);
  });

  test('the envelope holds the salt and the wrap, never the PRF output, the KEK or a key that opens it alone', async () => {
    const { envelope, kek, prfOutput } = await enrolled();
    const json = JSON.stringify(envelope);

    expect(json).not.toContain(prfOutput.toString('base64'));
    expect(json).not.toContain(prfOutput.toString('hex'));
    expect(json).not.toContain(kek.toString('base64'));
    expect(json).not.toContain(kek.toString('hex'));
    expect(envelope.passkeyWraps![credA].prfSalt).toBe(passkeyPrfSaltFor(envelope, credA));
    // The salt is public and is not the secret: it alone opens nothing.
    expect(() => unwrapKekWithPasskey(envelope, credA, Buffer.from(envelope.passkeyWraps![credA].prfSalt, 'base64'))).toThrow(/passkey/i);
  });

  test('wrapping returns a new envelope and leaves the input and the other wraps alone', async () => {
    const created = await createUserKeys('pw', { kdf });
    const before = JSON.stringify(created.envelope);
    const next = wrapKekForPasskey(created.envelope, created.kek, { credentialId: credA, prfSalt: newPasskeyPrfSalt(), prfOutput: randomBytes(32) });

    expect(JSON.stringify(created.envelope)).toBe(before);
    expect(next.passwordWrap).toEqual(created.envelope.passwordWrap);
    expect(next.recoveryWrap).toEqual(created.envelope.recoveryWrap);
    expect(next.personKey).toEqual(created.envelope.personKey);
  });

  test('enrolling the same credential again replaces its wrap', async () => {
    const { envelope, kek, prfOutput } = await enrolled();
    const fresh = randomBytes(32);
    const again = wrapKekForPasskey(envelope, kek, { credentialId: credA, prfSalt: newPasskeyPrfSalt(), prfOutput: fresh });

    expect(Object.keys(again.passkeyWraps)).toEqual([credA]);
    expect(Buffer.compare(unwrapKekWithPasskey(again, credA, fresh), kek)).toBe(0);
    expect(() => unwrapKekWithPasskey(again, credA, prfOutput)).toThrow(/passkey/i);
  });

  test('a credential id of __proto__ is stored as an entry, never on the prototype', async () => {
    const created = await createUserKeys('pw', { kdf });
    const prfOutput = randomBytes(32);
    const next = wrapKekForPasskey(created.envelope, created.kek, { credentialId: '__proto__', prfSalt: newPasskeyPrfSalt(), prfOutput });

    expect(Object.getPrototypeOf(next.passkeyWraps)).toBe(Object.prototype);
    expect(Buffer.compare(unwrapKekWithPasskey(next, '__proto__', prfOutput), created.kek)).toBe(0);
  });

  test('inherited names such as toString and constructor are not credentials', async () => {
    const { envelope } = await enrolled();

    for (const name of ['__proto__', 'toString', 'constructor', 'hasOwnProperty']) {
      expect(passkeyCanUnlock(envelope, name)).toBe(false);
      expect(passkeyPrfSaltFor(envelope, name)).toBeNull();
      expect(() => unwrapKekWithPasskey(envelope, name, randomBytes(32))).toThrow(/no copy/i);
    }
  });

  test('passkeyCanUnlock and passkeyPrfSaltFor report per credential', async () => {
    const { envelope } = await enrolled();

    expect(passkeyCanUnlock(envelope, credA)).toBe(true);
    expect(passkeyCanUnlock(envelope, credB)).toBe(false);
    expect(passkeyPrfSaltFor(envelope, credB)).toBeNull();
    expect(passkeyPrfSaltFor((await createUserKeys('pw', { kdf })).envelope, credA)).toBeNull();
  });

  test('a password change leaves every passkey copy byte-identical and the passkey still opens', async () => {
    const { envelope, kek, prfOutput, mnemonic } = await enrolled();
    const rewrapped = await rewrapPassword(envelope, 'pw', 'new-pw', { kdf });

    expect(JSON.stringify(rewrapped.passkeyWraps)).toBe(JSON.stringify(envelope.passkeyWraps));
    expect(Buffer.compare(unwrapKekWithPasskey(rewrapped, credA, prfOutput), kek)).toBe(0);
    expect(Buffer.compare(unwrapKekWithMnemonic(rewrapped, mnemonic), kek)).toBe(0);
  });

  test('a PRF salt that is not exactly 32 bytes of base64 is refused before it reaches the envelope (slice 2)', async () => {
    const { envelope, kek } = await enrolled();
    const good = newPasskeyPrfSalt();

    for (const prfSalt of ['', 'not base64!', randomBytes(31).toString('base64'), randomBytes(33).toString('base64'), good.replace(/=$/, ''), `${good} `, Buffer.from(good, 'base64').toString('base64url')]) {
      expect(() => wrapKekForPasskey(envelope, kek, { credentialId: credB, prfSalt, prfOutput: randomBytes(32) })).toThrow(/salt/i);
    }
    expect(() => wrapKekForPasskey(envelope, kek, { credentialId: credB, prfSalt: good, prfOutput: randomBytes(32) })).not.toThrow();
  });

  test('a credential id longer than WebAuthn allows, or not base64url, is refused (slice 2)', async () => {
    const { envelope, kek } = await enrolled();
    const longest = 'A'.repeat(PASSKEY_CREDENTIAL_ID_MAX_LENGTH);

    expect(() => wrapKekForPasskey(envelope, kek, { credentialId: `${longest}A`, prfSalt: newPasskeyPrfSalt(), prfOutput: randomBytes(32) })).toThrow(/credential id/i);
    for (const credentialId of ['has space', 'slash/plus+', 'pad=', 'line\nbreak']) {
      expect(() => wrapKekForPasskey(envelope, kek, { credentialId, prfSalt: newPasskeyPrfSalt(), prfOutput: randomBytes(32) })).toThrow(/credential id/i);
    }
    expect(passkeyCanUnlock(wrapKekForPasskey(envelope, kek, { credentialId: longest, prfSalt: newPasskeyPrfSalt(), prfOutput: randomBytes(32) }), longest)).toBe(true);
  });

  test('the PRF salt is 32 random bytes in base64 and differs each time', () => {
    const a = newPasskeyPrfSalt();
    const b = newPasskeyPrfSalt();

    expect(Buffer.from(a, 'base64')).toHaveLength(32);
    expect(a).not.toBe(b);
  });
});

describe('removePasskeyWrap (#1702)', () => {
  async function twoPasskeys() {
    const first = await enrolled(credA);
    const prfB = randomBytes(32);
    const envelope = wrapKekForPasskey(first.envelope, first.kek, { credentialId: credB, prfSalt: newPasskeyPrfSalt(), prfOutput: prfB });
    return { ...first, envelope, prfB };
  }

  test('the removed passkey no longer unlocks and its entry is gone', async () => {
    const { envelope, prfOutput } = await twoPasskeys();
    const next = removePasskeyWrap(envelope, credA);

    expect(passkeyCanUnlock(next, credA)).toBe(false);
    expect(passkeyPrfSaltFor(next, credA)).toBeNull();
    expect(Object.hasOwn(next.passkeyWraps ?? {}, credA)).toBe(false);
    expect(() => unwrapKekWithPasskey(next, credA, prfOutput)).toThrow(/no copy/i);
  });

  test('the other passkey, the password and recovery wraps and every other field are untouched', async () => {
    const { envelope, kek, prfB, mnemonic } = await twoPasskeys();
    const next = removePasskeyWrap(envelope, credA);

    expect(JSON.stringify(next.passkeyWraps![credB])).toBe(JSON.stringify(envelope.passkeyWraps![credB]));
    expect(Buffer.compare(unwrapKekWithPasskey(next, credB, prfB), kek)).toBe(0);
    expect(Buffer.compare(unwrapKekWithMnemonic(next, mnemonic), kek)).toBe(0);
    const { passkeyWraps: _before, ...restBefore } = envelope;
    const { passkeyWraps: _after, ...restAfter } = next;
    expect(JSON.stringify(restAfter)).toBe(JSON.stringify(restBefore));
  });

  test('the input envelope is not mutated', async () => {
    const { envelope } = await twoPasskeys();
    const before = JSON.stringify(envelope);

    removePasskeyWrap(envelope, credA);

    expect(JSON.stringify(envelope)).toBe(before);
  });

  test('removing the last passkey drops passkeyWraps altogether', async () => {
    const { envelope } = await enrolled(credA);
    const next = removePasskeyWrap(envelope, credA);

    expect(Object.hasOwn(next, 'passkeyWraps')).toBe(false);
  });

  test('an unknown credential id, and an envelope with no passkeys, change nothing', async () => {
    const { envelope } = await twoPasskeys();
    const plain = (await createUserKeys('pw', { kdf })).envelope;

    expect(JSON.stringify(removePasskeyWrap(envelope, 'unknownCredentialId'))).toBe(JSON.stringify(envelope));
    expect(JSON.stringify(removePasskeyWrap(plain, credA))).toBe(JSON.stringify(plain));
  });

  test('inherited names such as __proto__ and toString remove nothing', async () => {
    const { envelope } = await twoPasskeys();

    for (const name of ['__proto__', 'toString', 'constructor', 'hasOwnProperty']) {
      expect(JSON.stringify(removePasskeyWrap(envelope, name))).toBe(JSON.stringify(envelope));
    }
  });

  test('a credential id of __proto__ that was enrolled as an own entry is removed as one', async () => {
    const created = await createUserKeys('pw', { kdf });
    const withProto = wrapKekForPasskey(created.envelope, created.kek, { credentialId: '__proto__', prfSalt: newPasskeyPrfSalt(), prfOutput: randomBytes(32) });

    expect(passkeyCanUnlock(removePasskeyWrap(withProto, '__proto__'), '__proto__')).toBe(false);
  });
});
