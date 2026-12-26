/**
 * A signed-in person makes a new set of recovery words for their own vault
 * (#1925): prepare with the password, show the words once, type them back, and
 * only then replace the recovery wrap. Nothing else in the key file changes.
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
  recoveryWordsId,
  unwrapDek,
  unwrapKekWithMnemonic,
  unwrapKekWithPassword,
  wrapKekForPasskey,
  type UserKeyEnvelope
} from '../privateStoreCrypto';
import { privateUserKeysPath, storeMetaPath } from '../privateStorePath';
import { clearPendingWords, confirmWords, hasPendingWords, holdWordsForConfirmation } from '../privateStoreDoor';
import { recoveryWordsIdOf, rewrapUserKeysOnPasswordChange } from '../privateStoreUnlock';
import { prepareNewRecoveryWords, saveNewRecoveryWords, dropNewRecoveryWords, hasNewRecoveryWordsWaiting } from '../privateStoreNewWords';

const kdf = TEST_PRIVATE_STORE_KDF;
const credA = 'AAAAcredentialIdA_-0123456789';
const WRONG = 'abandon '.repeat(11) + 'about';

describe('a new set of recovery words while signed in (#1925)', () => {
  let tmp: string;
  let pagesDir: string;
  let created: Awaited<ReturnType<typeof createUserKeys>>;
  let storeRecord: ReturnType<typeof createEncryptedStore>;
  const keysFile = () => privateUserKeysPath(pagesDir, 'molly');
  const onDisk = async (): Promise<UserKeyEnvelope> => fs.readJson(keysFile());
  const audit = vi.fn(async (_event: { oldWordsId: string; newWordsId: string }) => undefined);
  const base = () => ({ pagesDirectory: pagesDir, username: 'molly', handle: 'h1' });
  const prepare = async (password = 'right-pw', handle = 'h1') => prepareNewRecoveryWords({ ...base(), handle, password, attempts: 2 });
  const words = (r: Awaited<ReturnType<typeof prepare>>): string => {
    if (r.status !== 'ready') throw new Error(`not ready: ${r.status}`);
    return r.words.join(' ');
  };
  const save = (typed: string, handle = 'h1') => saveNewRecoveryWords({ ...base(), handle, entered: typed, audit });

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'new-words-'));
    pagesDir = path.join(tmp, 'pages');
    created = await createUserKeys('right-pw', { kdf });
    storeRecord = createEncryptedStore(created.kek);
    await fs.ensureDir(path.dirname(keysFile()));
    await fs.writeJson(keysFile(), created.envelope);
    await fs.ensureDir(path.dirname(storeMetaPath(pagesDir, 'molly', 'vault')));
    await fs.writeJson(storeMetaPath(pagesDir, 'molly', 'vault'), { kind: 'vault', ...storeRecord });
    audit.mockReset();
    audit.mockImplementation(async () => undefined);
  });

  afterEach(async () => {
    clearPendingWords();
    await fs.remove(tmp);
  });

  test('after the words are typed back the new words open the key and the old words stop; nothing is written before', async () => {
    const shown = words(await prepare());
    expect(await onDisk()).toEqual(created.envelope);
    expect(unwrapKekWithMnemonic(await onDisk(), created.mnemonic).equals(created.kek)).toBe(true);

    const saved = await save(shown);
    expect(saved.status).toBe('saved');

    const after = await onDisk();
    expect(unwrapKekWithMnemonic(after, shown).equals(created.kek)).toBe(true);
    expect(() => unwrapKekWithMnemonic(after, created.mnemonic)).toThrow();
    if (saved.status === 'saved') {
      expect(saved.wordsId).toBe(recoveryWordsId(after));
      expect(saved.wordsId).not.toBe(recoveryWordsId(created.envelope));
    }
    // The reminder asks again for the new set: the id a recorded confirmation is bound to has moved.
    expect(await recoveryWordsIdOf(pagesDir, 'molly')).toBe(recoveryWordsId(after));
  });

  test('the key does not change: the password, the person key and each store\'s wrapped key stay as they were', async () => {
    const shown = words(await prepare());
    await save(shown);
    const after = await onDisk();
    expect(after.passwordWrap).toEqual(created.envelope.passwordWrap);
    expect(after.kdf).toEqual(created.envelope.kdf);
    expect(after.personKey).toEqual(created.envelope.personKey);
    expect((await unwrapKekWithPassword(after, 'right-pw')).equals(created.kek)).toBe(true);
    const meta = await fs.readJson(storeMetaPath(pagesDir, 'molly', 'vault'));
    expect(unwrapDek(created.kek, meta).length).toBe(32);
  });

  test('a wrong password makes no words and holds nothing', async () => {
    expect((await prepare('wrong-pw')).status).toBe('wrong-password');
    expect(hasNewRecoveryWordsWaiting('h1', 'molly')).toBe(false);
    expect(await onDisk()).toEqual(created.envelope);
  });

  test('a person with no keys is told so, and nothing is held', async () => {
    const r = await prepareNewRecoveryWords({ pagesDirectory: pagesDir, username: 'nobody', handle: 'h9', password: 'x', attempts: 2 });
    expect(r.status).toBe('no-keys');
    expect(hasNewRecoveryWordsWaiting('h9', 'nobody')).toBe(false);
  });

  test('words typed back wrong write nothing; the old words keep working, and a new set is shown', async () => {
    const shown = words(await prepare());
    const miss = await save(WRONG);
    expect(miss.status).toBe('retry');
    expect(await onDisk()).toEqual(created.envelope);
    expect(unwrapKekWithMnemonic(await onDisk(), created.mnemonic).equals(created.kek)).toBe(true);
    if (miss.status === 'retry') expect(miss.words.join(' ')).not.toBe(shown);
    expect(audit).not.toHaveBeenCalled();
  });

  test('out of attempts, everything is forgotten and the old words keep working', async () => {
    await prepare();
    expect((await save(WRONG)).status).toBe('retry');
    expect((await save(WRONG)).status).toBe('exhausted');
    expect(hasNewRecoveryWordsWaiting('h1', 'molly')).toBe(false);
    expect(await onDisk()).toEqual(created.envelope);
  });

  test('words not confirmed in 30 minutes are forgotten, and the old words keep working', async () => {
    vi.useFakeTimers();
    try {
      const shown = words(await prepare());
      vi.advanceTimersByTime(31 * 60 * 1000);
      expect((await save(shown)).status).toBe('none');
      expect(await onDisk()).toEqual(created.envelope);
    } finally {
      vi.useRealTimers();
    }
  });

  test('cancelled words are gone', async () => {
    const shown = words(await prepare());
    dropNewRecoveryWords('h1');
    expect((await save(shown)).status).toBe('none');
    expect(await onDisk()).toEqual(created.envelope);
  });

  test('words made in one session cannot be confirmed from another session or as another person', async () => {
    const shown = words(await prepare());
    expect((await save(shown, 'h2')).status).toBe('none');
    const wrongUser = await saveNewRecoveryWords({ ...base(), username: 'sam', entered: shown, audit });
    expect(wrongUser.status).toBe('none');
    expect(await onDisk()).toEqual(created.envelope);
  });

  describe('what happens in another tab between prepare and confirm', () => {
    test('a password change survives the confirm: only the recovery wrap is replaced', async () => {
      const shown = words(await prepare());
      await rewrapUserKeysOnPasswordChange({ pagesDirectory: pagesDir, username: 'molly', oldPassword: 'right-pw', newPassword: 'changed-pw' });
      const changed = await onDisk();

      expect((await save(shown)).status).toBe('saved');

      const after = await onDisk();
      expect(after.passwordWrap).toEqual(changed.passwordWrap);
      expect(after.kdf).toEqual(changed.kdf);
      expect((await unwrapKekWithPassword(after, 'changed-pw')).equals(created.kek)).toBe(true);
      await expect(unwrapKekWithPassword(after, 'right-pw')).rejects.toThrow();
      expect(unwrapKekWithMnemonic(after, shown).equals(created.kek)).toBe(true);
    });

    test('a passkey added meanwhile survives the confirm', async () => {
      const shown = words(await prepare());
      const prfSalt = newPasskeyPrfSalt();
      await fs.writeJson(keysFile(), wrapKekForPasskey(await onDisk(), created.kek, { credentialId: credA, prfSalt, prfOutput: randomBytes(32) }));
      const withPasskey = await onDisk();

      expect((await save(shown)).status).toBe('saved');

      const after = await onDisk();
      expect(after.passkeyWraps).toEqual(withPasskey.passkeyWraps);
      expect(after.passkeyWraps?.[credA]?.prfSalt).toBe(prfSalt);
    });

    test('a passkey removed meanwhile stays removed', async () => {
      await fs.writeJson(keysFile(), wrapKekForPasskey(await onDisk(), created.kek, { credentialId: credA, prfSalt: newPasskeyPrfSalt(), prfOutput: randomBytes(32) }));
      const shown = words(await prepare());
      const { passkeyWraps: _gone, ...without } = await onDisk();
      await fs.writeJson(keysFile(), without);

      expect((await save(shown)).status).toBe('saved');
      expect((await onDisk()).passkeyWraps).toBeUndefined();
    });

    test('the set being replaced changed meanwhile (another tab, or a door set up again): refused, nothing written, the words forgotten', async () => {
      const shown = words(await prepare());
      // Another tab finished its own new set first.
      const other = words(await prepare('right-pw', 'h2'));
      expect((await save(other, 'h2')).status).toBe('saved');
      const afterOther = await onDisk();
      audit.mockClear();

      const late = await save(shown);

      expect(late.status).toBe('changed');
      expect(await onDisk()).toEqual(afterOther);
      expect(unwrapKekWithMnemonic(await onDisk(), other).equals(created.kek)).toBe(true);
      expect(() => unwrapKekWithMnemonic(afterOther, shown)).toThrow();
      expect(audit).not.toHaveBeenCalled();
      expect(hasNewRecoveryWordsWaiting('h1', 'molly')).toBe(false);
    });

    test('the key file is gone at confirm: refused as changed, nothing written', async () => {
      const shown = words(await prepare());
      await fs.remove(keysFile());
      expect((await save(shown)).status).toBe('changed');
      expect(await fs.pathExists(keysFile())).toBe(false);
    });
  });

  describe('audit, written before the replace (on-failure: refuse)', () => {
    test('the event carries the old and new set ids, and runs while the old set is still on disk', async () => {
      const shown = words(await prepare());
      let diskDuringAudit: UserKeyEnvelope | undefined;
      audit.mockImplementation(async () => { diskDuringAudit = await onDisk(); });

      const saved = await save(shown);

      expect(audit).toHaveBeenCalledTimes(1);
      const event = audit.mock.calls[0][0];
      expect(event.oldWordsId).toBe(recoveryWordsId(created.envelope));
      if (saved.status === 'saved') expect(event.newWordsId).toBe(saved.wordsId);
      expect(Object.keys(event).sort()).toEqual(['newWordsId', 'oldWordsId']);
      expect(diskDuringAudit).toEqual(created.envelope);
    });

    test('a refused record refuses the replace: nothing is written and the old words keep working', async () => {
      const shown = words(await prepare());
      audit.mockRejectedValue(new Error('audit refused'));
      await expect(save(shown)).rejects.toThrow('audit refused');
      expect(await onDisk()).toEqual(created.envelope);
      expect(unwrapKekWithMnemonic(await onDisk(), created.mnemonic).equals(created.kek)).toBe(true);
    });
  });

  describe('a store door confirm in flight for the same session', () => {
    const holdDoor = () => holdWordsForConfirmation('h1', { username: 'molly', store: 'vault', kek: created.kek, envelope: created.envelope, mnemonic: created.mnemonic, attempts: 2 });

    test('is not replaced by the new-words flow, and is still confirmable after it', async () => {
      holdDoor();
      const shown = words(await prepare());
      expect(hasPendingWords('h1', 'molly', 'vault')).toBe(true);
      expect(hasNewRecoveryWordsWaiting('h1', 'molly')).toBe(true);

      expect((await save(shown)).status).toBe('saved');
      expect(hasPendingWords('h1', 'molly', 'vault')).toBe(true);
      expect(confirmWords('h1', 'molly', 'vault', created.mnemonic).status).toBe('confirmed');
    });

    test('starting the door again does not drop the words waiting here', async () => {
      const shown = words(await prepare());
      holdDoor();
      expect((await save(shown)).status).toBe('saved');
    });
  });
});
