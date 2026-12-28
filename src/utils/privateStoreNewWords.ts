/**
 * A new set of recovery words for a signed-in person's own vault key (#1925).
 *
 * Two steps, as at the store door (`privateStoreDoor.ts`): prepare, which
 * opens the key with the password and makes the words, and save, which runs
 * once all 12 are typed back. Until then nothing is written and the old words
 * keep working. The key (KEK) does not change, so no store's wrapped data key
 * is touched; only the recovery wrap is replaced, under the key file's lock
 * (`replaceRecoveryWrap`), on the file as it is then, not as it was when the
 * words were made. The words are never logged or audited.
 */
import {
  newRecoveryWords,
  recoveryWordsId,
  unwrapKekWithPassword
} from './privateStoreCrypto.js';
import {
  confirmNewRecoveryWords,
  holdNewRecoveryWords,
  hasPendingNewRecoveryWords
} from './privateStoreDoor.js';
import { RecoveryWordsChangedError, replaceRecoveryWrap, userKeyEnvelopeOf } from './privateStoreUnlock.js';

export { dropNewRecoveryWords } from './privateStoreDoor.js';

export type PrepareOutcome =
  | { status: 'ready'; words: string[] }
  | { status: 'no-keys' }
  | { status: 'wrong-password' };

/**
 * Open `username`'s key with `password` and make a new set of words for it,
 * held in memory for this session (`handle`) until typed back. Replaces a set
 * this session already had waiting. Records which set it replaces.
 */
export async function prepareNewRecoveryWords(args: {
  pagesDirectory: string;
  username: string;
  handle: string;
  password: string;
  attempts: number;
}): Promise<PrepareOutcome> {
  const envelope = await userKeyEnvelopeOf(args.pagesDirectory, args.username);
  if (!envelope) return { status: 'no-keys' };
  let kek: Buffer;
  try {
    kek = await unwrapKekWithPassword(envelope, args.password);
  } catch {
    return { status: 'wrong-password' };
  }
  try {
    const { mnemonic, recoveryWrap } = newRecoveryWords(kek);
    holdNewRecoveryWords(args.handle, {
      username: args.username,
      kek,
      mnemonic,
      recoveryWrap,
      replaces: recoveryWordsId(envelope),
      attempts: args.attempts
    });
    return { status: 'ready', words: mnemonic.split(' ') };
  } finally {
    kek.fill(0);
  }
}

/** Whether this session has new words waiting to be typed back. */
export function hasNewRecoveryWordsWaiting(handle: string, username: string): boolean {
  return hasPendingNewRecoveryWords(handle, username);
}

export type SaveOutcome =
  | { status: 'saved'; wordsId: string }
  | { status: 'retry'; words: string[]; attemptsLeft: number }
  | { status: 'exhausted' }
  | { status: 'none' }
  | { status: 'changed' };

/**
 * Check the words typed back and, on a match, replace the recovery wrap.
 *
 * - No words waiting for this session and person, or they expired: `none`.
 * - A miss: `retry` with a new set (the shown one is discarded), or
 *   `exhausted` with everything forgotten. Nothing is written.
 * - A match: under the key file's lock the set on disk must still be the one
 *   these words replace, else `changed` and nothing is written. `audit` runs
 *   next, still under the lock and before the write; when it throws, nothing
 *   is written and its error is thrown (on-failure: refuse). The matched
 *   words are forgotten either way.
 */
export async function saveNewRecoveryWords(args: {
  pagesDirectory: string;
  username: string;
  handle: string;
  entered: string;
  audit: (change: { oldWordsId: string; newWordsId: string }) => Promise<void>;
}): Promise<SaveOutcome> {
  const outcome = confirmNewRecoveryWords(args.handle, args.username, args.entered);
  if (outcome.status === 'none') return { status: 'none' };
  if (outcome.status === 'exhausted') return { status: 'exhausted' };
  if (outcome.status === 'retry') return { status: 'retry', words: outcome.mnemonic.split(' '), attemptsLeft: outcome.attemptsLeft };
  try {
    const wordsId = await replaceRecoveryWrap({
      pagesDirectory: args.pagesDirectory,
      username: args.username,
      expectedWordsId: outcome.replaces,
      recoveryWrap: outcome.recoveryWrap,
      beforeWrite: args.audit
    });
    return { status: 'saved', wordsId };
  } catch (err) {
    if (err instanceof RecoveryWordsChangedError) return { status: 'changed' };
    throw err;
  }
}
