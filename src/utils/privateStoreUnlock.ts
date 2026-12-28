/**
 * Process-level unlock bag for private-store keys (#1384, #1391).
 *
 * Keyed by an opaque random handle — never the session id — created at
 * password login ({@link newPrivateStoreHandle}), stored on the session as
 * `privateStoreHandle`, and carried on the request subject so a caller reaches
 * its keys through the context it was given ({@link dekFor}; security-posture
 * P1). Key bytes never go into express-session JSON, a context, or a record.
 * Logout calls {@link lockPrivateStores}.
 *
 * There is no ambient slot: `AsyncLocalStorage` is refused by P1 because the
 * call site does not show what identity it runs under. Every caller reaches
 * its keys through the context it was handed.
 */

import { randomUUID } from 'node:crypto';
import fs from 'fs-extra';
import logger from './logger.js';
import {
  assertEncryptedStoreWritable,
  newPersonKey,
  openKekCopy,
  passkeyCanUnlock,
  passkeyPrfSaltFor,
  personPublicKey,
  recoveryWordsId,
  removePasskeyWrap,
  rewrapPassword,
  sealKekCopy,
  rewrapPasswordWithKek,
  unwrapDek,
  unwrapKekWithMnemonic,
  unwrapKekWithPasskey,
  unwrapKekWithPassword,
  wrapKekForPasskey,
  type UserKeyEnvelope,
  type WrappedBlob
} from './privateStoreCrypto.js';
import { readStoreMeta, readVaultSealState, refuseUnsealedVault } from './privateStoreMeta.js';
import { dropPendingWords } from './privateStoreDoor.js';
import {
  PRIVATE_USER_CATALOG_FILES,
  isSharedFolderOwner,
  isValidStoreId,
  privateUserDir,
  privateUserKeysPath,
  type PrivateStoreLayout
} from './privateStorePath.js';
import { emptyUserCatalog, readUserCatalog, type UserCatalog } from './privateStoreCatalogs.js';
import { hasJobShape, isJobContext, type ActorContext } from '../context/ActorContext.js';
import type { PermissionSubject } from '../managers/UserManager.js';
import { writeFileAtomic } from './atomicWrite.js';
import { secretFileMode } from './secretFileMode.js';
import { mixesProxyWithDelegation, proxyCarries } from './proxyClaim.js';
import { sharedFolderKeyFor } from './sharedFolderAccess.js';
import type { LinkPublicKey, Lockbox } from './shareLockbox.js';

/**
 * Someone else's keys, opened from the copy a proxy grant carries (#1762
 * slice 5): the represented person's KEK and their encrypted stores' DEKs.
 * Held inside the ACTOR's own bag, so whatever ends the actor's keys —
 * sign-out, session end, `lockPrivateStores` — ends these too.
 */
interface KeyCopy {
  grantId: string;
  owner: string;
  kek: Buffer;
  deks: Map<string, Buffer>;
}

interface UnlockedBag {
  username: string;
  kek: Buffer;
  deks: Map<string, Buffer>;
  /**
   * The legacy sealed-page catalog (#1385), read once at unlock so
   * `adoptUserPageCatalog` can move its entries into each store's own index
   * (#1456) and delete the file. The `user-versions.json` and `user-trash.json`
   * catalogs that used to sit beside it were never read and went with #1459:
   * a store's versions and trash live in the store.
   */
  userIndex: UserCatalog;
  /** The key copy opened under a proxy grant this session acts under, if any (#1762 slice 5). */
  copy?: KeyCopy;
  /** A grant whose copy did not open for this bag: not retried on every request. */
  copyRefused?: string;
}

const bags = new Map<string, UnlockedBag>();
export function unlockPrivateStores(sessionId: string, username: string, kek: Buffer): void {
  bags.set(sessionId, {
    username,
    kek: Buffer.from(kek),
    deks: new Map(),
    userIndex: emptyUserCatalog()
  });
}

export function getSessionUserIndex(sessionId: string): UserCatalog | undefined {
  return bags.get(sessionId)?.userIndex;
}

/**
 * Replace a user-keys.json (#1625): the only copy of both wraps of the KEK, so
 * atomic (a crash leaves the old file or the new one, never a truncated one),
 * owner-only and flushed to the device.
 */
async function writeUserKeyEnvelope(file: string, envelope: unknown): Promise<void> {
  await writeFileAtomic(file, JSON.stringify(envelope), 'utf8', { mode: secretFileMode(), fsync: true });
}

/**
 * Each read, change and write of one user-keys.json runs alone (#1700): a
 * password change and a passkey's vault copy landing together would each
 * write back the file as it read it, and lose the other's wrap. One process;
 * the queue for a file is dropped once it is empty.
 */
const envelopeQueues = new Map<string, Promise<unknown>>();
async function underEnvelopeLock<T>(file: string, work: () => Promise<T>): Promise<T> {
  const run = (envelopeQueues.get(file) ?? Promise.resolve()).then(work, work);
  const tail = run.catch(() => undefined);
  envelopeQueues.set(file, tail);
  try {
    return await run;
  } finally {
    if (envelopeQueues.get(file) === tail) envelopeQueues.delete(file);
  }
}

function wipeCopy(bag: UnlockedBag): void {
  if (!bag.copy) return;
  bag.copy.kek.fill(0);
  for (const dek of bag.copy.deks.values()) dek.fill(0);
  bag.copy.deks.clear();
  delete bag.copy;
}

export function lockPrivateStores(sessionId: string): void {
  const bag = bags.get(sessionId);
  if (bag) {
    wipeCopy(bag);
    bag.kek.fill(0);
    for (const dek of bag.deks.values()) dek.fill(0);
    bag.deks.clear();
    bags.delete(sessionId);
  }
  // #1920: a pass points at this bag and never outlives it.
  endPassesOf(sessionId, 'session-ended');
}

/**
 * A pass a person's session gave one background run to read their own sealed
 * vaults (#1920). A record in memory that points at the granting session's bag
 * by its handle: it holds no key, no copy of one and nothing that is written
 * to disk or a log. {@link dekFor} reads the key from the bag on each call, so
 * zeroing the bag ({@link lockPrivateStores}) is what ends the pass. Keyed by
 * run id; one pass per run.
 */
interface JobVaultPass {
  runId: string;
  owner: string;
  /** The private-store handle of the session that granted it: the bag it points at. Never recorded or listed. */
  handle: string;
  vaults: ReadonlySet<string>;
  grantedAt: string;
  ipAddress?: string;
  /** Vaults the audit log has already seen this run read: one row per run per vault, not per read. */
  used: Set<string>;
}

const passes = new Map<string, JobVaultPass>();

/** Most passes one person holds at once: a bound on how many runs may hold their vault open. */
export const MAX_JOB_VAULT_PASSES_PER_OWNER = 5;

export type JobVaultPassEndReason = 'session-ended' | 'run-finished';

/** What the audit log is told about a pass: ids and names only, never a key, a handle or a checkpoint. */
export interface JobVaultPassEvent {
  kind: 'granted' | 'used' | 'ended';
  runId: string;
  owner: string;
  /** `granted`: every vault the pass names. */
  vaults?: string[];
  /** `used`: the vault read for the first time by this run. */
  vault?: string;
  /** `ended`: why. */
  reason?: JobVaultPassEndReason;
  ipAddress?: string;
}

const passListeners = new Set<(event: JobVaultPassEvent) => void>();

/** Hear every pass event; returns the way to stop. A listener that throws is logged and skipped. */
export function onJobVaultPassEvent(listener: (event: JobVaultPassEvent) => void): () => void {
  passListeners.add(listener);
  return () => { passListeners.delete(listener); };
}

function emitPassEvent(event: JobVaultPassEvent): void {
  for (const listener of passListeners) {
    try {
      listener(event);
    } catch (err) {
      logger.warn('[private-store] a job vault pass listener failed; the pass itself is unaffected:', err instanceof Error ? err.message : String(err));
    }
  }
}

function endPass(pass: JobVaultPass, reason: JobVaultPassEndReason): void {
  passes.delete(pass.runId);
  emitPassEvent({ kind: 'ended', runId: pass.runId, owner: pass.owner, reason, ...(pass.ipAddress ? { ipAddress: pass.ipAddress } : {}) });
}

function endPassesOf(handle: string, reason: JobVaultPassEndReason): void {
  for (const pass of [...passes.values()]) {
    if (pass.handle === handle) endPass(pass, reason);
  }
}

export type JobVaultPassGrant =
  | { ok: true }
  | { ok: false; reason: 'not-owner-session' | 'no-vaults' | 'vault-locked' | 'run-has-other-owner' | 'too-many'; message: string };

/**
 * The owner's own request gives run `runId` a pass to the vaults it names
 * (#1920). Only a password or passkey session holding its own person's unlocked
 * key can grant ({@link holdsOwnUnlockedKey}); a job, a token, a share, a proxy
 * and anyone without that bag are refused, so there is no way for an admin, a
 * scheduled run or the server itself to hold one. Each vault named must be
 * unlocked in that session's bag now. Granting a run's pass again, as its
 * owner, from another session moves it there. The pass is memory only and ends
 * with the granting session or {@link revokeJobVaultPass}.
 */
export function grantJobVaultPass(ctx: ActorContext | undefined, args: { runId: string; vaults: readonly string[] }): JobVaultPassGrant {
  const subject = ctx as Partial<PermissionSubject> | undefined;
  const handle = handleOf(ctx);
  const bag = handle ? bags.get(handle) : undefined;
  if (!ctx || !handle || !bag || hasJobShape(ctx) || subject?.viaToken || subject?.viaShare || subject?.viaProxy || bag.username !== ctx.username) {
    return { ok: false, reason: 'not-owner-session', message: 'Only the vault owner, signed in with their password or a passkey that unlocked it, can give a job a pass. No pass was made. Sign in again and start the job from that session.' };
  }
  if (!args.runId || args.vaults.length === 0) {
    return { ok: false, reason: 'no-vaults', message: 'A pass names one run and at least one vault. No pass was made. Name the vault the job reads.' };
  }
  const vaults = new Set(args.vaults);
  for (const vault of vaults) {
    if (!bag.deks.has(vault)) {
      return { ok: false, reason: 'vault-locked', message: `The vault '${vault}' is not unlocked in this session. No pass was made. Sign in with the password or passkey that unlocks it, then start the job.` };
    }
  }
  const held = passes.get(args.runId);
  if (held && held.owner !== bag.username) {
    return { ok: false, reason: 'run-has-other-owner', message: 'That run already holds a pass for another person. No pass was made.' };
  }
  if (!held && [...passes.values()].filter(p => p.owner === bag.username).length >= MAX_JOB_VAULT_PASSES_PER_OWNER) {
    return { ok: false, reason: 'too-many', message: `${bag.username} already has ${MAX_JOB_VAULT_PASSES_PER_OWNER} jobs holding a pass. No pass was made. Wait for one to finish, then start this job.` };
  }
  const pass: JobVaultPass = {
    runId: args.runId,
    owner: bag.username,
    handle,
    vaults,
    grantedAt: new Date().toISOString(),
    ...(subject?.ipAddress ? { ipAddress: subject.ipAddress } : {}),
    used: new Set()
  };
  passes.set(args.runId, pass);
  emitPassEvent({ kind: 'granted', runId: pass.runId, owner: pass.owner, vaults: [...vaults], ...(pass.ipAddress ? { ipAddress: pass.ipAddress } : {}) });
  return { ok: true };
}

/** End run `runId`'s pass, e.g. when the run finishes. False when it held none. */
export function revokeJobVaultPass(runId: string, reason: JobVaultPassEndReason = 'run-finished'): boolean {
  const pass = passes.get(runId);
  if (!pass) return false;
  endPass(pass, reason);
  return true;
}

/** Who holds run `runId`'s pass and for which vaults, if any. Ids only: no key and no handle. */
export function jobVaultPassOf(runId: string): { runId: string; owner: string; vaults: string[]; grantedAt: string } | undefined {
  const pass = passes.get(runId);
  return pass ? { runId: pass.runId, owner: pass.owner, vaults: [...pass.vaults], grantedAt: pass.grantedAt } : undefined;
}

/**
 * The DEK a job reads through its pass (#1920), or none. Every part must
 * hold: a context core minted for a run a person's own request started (not a
 * schedule, boot or token, share or proxy origin); a pass for that run id; the
 * owner of the pass, the context and the vault all the same person; the vault
 * in the pass; and the granting session's bag still there with the vault in
 * it. The key is read from that bag on this call, never kept in the pass.
 */
function jobDek(ctx: ActorContext, owner: string, store: string): Buffer | undefined {
  if (!isJobContext(ctx) || ctx.origin !== 'request' || ctx.viaToken || ctx.viaShare || ctx.viaProxy || !ctx.runId) return undefined;
  const pass = passes.get(ctx.runId);
  if (!pass || pass.owner !== owner || pass.owner !== ctx.username || !pass.vaults.has(store)) return undefined;
  const bag = bags.get(pass.handle);
  if (!bag || bag.username !== pass.owner) return undefined;
  const dek = bag.deks.get(store);
  if (!dek) return undefined;
  if (!pass.used.has(store)) {
    pass.used.add(store);
    emitPassEvent({ kind: 'used', runId: pass.runId, owner: pass.owner, vault: store, ...(pass.ipAddress ? { ipAddress: pass.ipAddress } : {}) });
  }
  return Buffer.from(dek);
}

export function getUnlockedKek(sessionId: string): Buffer | undefined {
  const kek = bags.get(sessionId)?.kek;
  return kek ? Buffer.from(kek) : undefined;
}

export function setUnlockedDek(sessionId: string, storeId: string, dek: Buffer): void {
  const bag = bags.get(sessionId);
  if (!bag) throw new Error('private stores are locked for this session');
  bag.deks.set(storeId, Buffer.from(dek));
}

export function getUnlockedDek(sessionId: string, storeId: string): Buffer | undefined {
  const dek = bags.get(sessionId)?.deks.get(storeId);
  return dek ? Buffer.from(dek) : undefined;
}

/** DEK from the process bag for this request's session (or an explicit id). */
export function sessionDekForStore(storeId: string, handle: string): Buffer | undefined {
  return getUnlockedDek(handle, storeId);
}

function isUserKeyEnvelope(value: unknown): value is UserKeyEnvelope {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  return rec.version === 1 && rec.passwordWrap !== undefined && rec.kdf !== undefined;
}

/**
 * After password login: unwrap the user KEK into the bag and load store DEKs.
 * No-ops when the user has no envelope yet. Never writes key bytes to session JSON.
 */
export async function unlockPrivateStoresWithPassword(args: {
  /** The session's private-store handle ({@link newPrivateStoreHandle}), not its session id. */
  handle: string;
  username: string;
  password: string;
  pagesDirectory: string;
}): Promise<void> {
  const envelope = await readUserKeyEnvelope(args.pagesDirectory, args.username);
  if (!envelope) return;
  await unlockWithKek(args, envelope, await unwrapKekWithPassword(envelope, args.password));
}

/**
 * Unlock with the 12 recovery words instead of the password (#1453).
 *
 * The words unwrap the SAME key the password does — the envelope holds it
 * twice, once per wrap — so everything after the unwrap is the password
 * path's, shared. Wrong words fail the authenticated unwrap and return
 * `false`; nothing is unlocked and nothing is written. The words are never
 * logged, stored or returned.
 */
export async function unlockPrivateStoresWithMnemonic(args: {
  handle: string;
  username: string;
  words: string;
  pagesDirectory: string;
}): Promise<boolean> {
  const envelope = await readUserKeyEnvelope(args.pagesDirectory, args.username);
  if (!envelope) return false;
  let kek: Buffer;
  try {
    kek = unwrapKekWithMnemonic(envelope, args.words);
  } catch {
    return false;
  }
  await unlockWithKek(args, envelope, kek);
  return true;
}

/**
 * Unlock with a passkey's PRF output at sign-in (#1700 slice 3), into the
 * session's handle. The output opens that passkey's copy of the KEK; from
 * there it is the password path's, shared. Call it only after the passkey's
 * assertion has verified. A wrong or short output, a passkey with no copy or
 * a person with no keys returns `false`, unlocking and writing nothing. The
 * caller's `prfOutput` and the KEK the copy gives are zeroed whatever
 * happens; neither is logged, stored or returned.
 */
export async function unlockPrivateStoresWithPasskey(args: {
  handle: string;
  username: string;
  credentialId: string;
  prfOutput: Buffer;
  pagesDirectory: string;
}): Promise<boolean> {
  let kek: Buffer | undefined;
  try {
    const envelope = await readUserKeyEnvelope(args.pagesDirectory, args.username);
    if (!envelope) return false;
    try {
      kek = unwrapKekWithPasskey(envelope, args.credentialId, args.prfOutput);
    } catch {
      return false;
    }
    await unlockWithKek(args, envelope, kek);
    return true;
  } finally {
    kek?.fill(0);
    args.prfOutput.fill(0);
  }
}

/** The public PRF salt of `username`'s passkey `credentialId`, or null when it holds no vault copy or they have no keys (#1700). */
export async function passkeyPrfSaltOf(pagesDirectory: string, username: string, credentialId: string): Promise<string | null> {
  const envelope = await readUserKeyEnvelope(pagesDirectory, username);
  return envelope ? passkeyPrfSaltFor(envelope, credentialId) : null;
}

/**
 * Whether each of `username`'s passkeys holds a vault copy (#1700 slice 4),
 * by credential id: the passkeys list's "can unlock" note. Only the booleans
 * leave here, never a salt or a wrap. Null when they have no keys.
 */
export async function passkeysThatCanUnlock(pagesDirectory: string, username: string, credentialIds: readonly string[]): Promise<Map<string, boolean> | null> {
  const envelope = await readUserKeyEnvelope(pagesDirectory, username);
  return envelope ? new Map(credentialIds.map(id => [id, passkeyCanUnlock(envelope, id)])) : null;
}

/** The user's key envelope, or null when they have none (or it is not one). */
async function readUserKeyEnvelope(pagesDirectory: string, username: string): Promise<UserKeyEnvelope | null> {
  const keysPath = privateUserKeysPath(pagesDirectory, username);
  if (!await fs.pathExists(keysPath)) return null;
  const raw = await fs.readJson(keysPath) as unknown;
  return isUserKeyEnvelope(raw) ? raw : null;
}

/**
 * Everything an unlock does once it holds the user's key: the key into the
 * session's bag, each encrypted store's data key, and the user's catalogue.
 * One implementation, whichever wrap the key came out of.
 */
async function unlockWithKek(args: { handle: string; username: string; pagesDirectory: string }, envelope: UserKeyEnvelope, kek: Buffer): Promise<void> {
  unlockPrivateStores(args.handle, args.username, kek);
  for (const [store, dek] of await storeDeks(args.pagesDirectory, args.username, kek)) {
    setUnlockedDek(args.handle, store, dek);
    dek.fill(0);
  }
  try {
    await ensurePersonKey(args.pagesDirectory, args.username, envelope, kek);
  } catch {
    logger.warn('[private-store] the person key pair could not be made at unlock');
  }

  const bag = bags.get(args.handle);
  if (bag) {
    try {
      bag.userIndex = await readUserCatalog(args.pagesDirectory, args.username, kek);
    } catch {
      logger.warn('[private-store] the user page catalog stayed sealed after login');
    }
  }
}

/**
 * The data key of each of `username`'s encrypted stores that `kek` opens. One
 * walk of the container, for an unlock and for a proxy's key copy alike; a
 * store that does not open stays locked and is left out.
 */
async function storeDeks(pagesDirectory: string, username: string, kek: Buffer): Promise<Map<string, Buffer>> {
  const deks = new Map<string, Buffer>();
  const userDir = privateUserDir(pagesDirectory, username);
  if (!await fs.pathExists(userDir)) return deks;
  const entries = await fs.readdir(userDir, { withFileTypes: true });
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    if (PRIVATE_USER_CATALOG_FILES.has(ent.name)) continue;
    // Only store folders: a folder whose name is not a store id is not a store,
    // and must not abort the unlock of the stores that are.
    if (!isValidStoreId(ent.name)) continue;
    const meta = await readStoreMeta(pagesDirectory, username, ent.name);
    if (meta.encrypt !== true) continue;
    try {
      deks.set(ent.name, unwrapDek(kek, meta));
    } catch {
      logger.warn('[private-store] an encrypted store stayed locked');
    }
  }
  return deks;
}

/**
 * Give the person a key pair if their envelope has none (#1762 slice 5):
 * enrolment makes one (`createUserKeys`); a person enrolled before it existed
 * gets theirs the first time their store is unlocked. Only the new field is
 * added; every wrap of the KEK is written back as it was read.
 */
async function ensurePersonKey(pagesDirectory: string, username: string, envelope: UserKeyEnvelope, kek: Buffer): Promise<void> {
  if (envelope.personKey) return;
  const file = privateUserKeysPath(pagesDirectory, username);
  await underEnvelopeLock(file, async () => {
    const current = await readUserKeyEnvelope(pagesDirectory, username);
    if (!current || current.personKey) return;
    await writeUserKeyEnvelope(file, { ...current, personKey: await newPersonKey(kek) });
  });
}

/** Whether `username` has keys at all, i.e. a store that can be encrypted. */
export async function hasUserKeys(pagesDirectory: string, username: string): Promise<boolean> {
  return (await readUserKeyEnvelope(pagesDirectory, username)) !== null;
}

/** Which set of recovery words `username` has (#1928, `recoveryWordsId`), or null when they have no keys. */
export async function recoveryWordsIdOf(pagesDirectory: string, username: string): Promise<string | null> {
  const envelope = await readUserKeyEnvelope(pagesDirectory, username);
  return envelope ? recoveryWordsId(envelope) : null;
}

/** The user's key envelope as it is on disk now, or null: no keys. Ciphertext only; it opens nothing without the password or the words. */
export async function userKeyEnvelopeOf(pagesDirectory: string, username: string): Promise<UserKeyEnvelope | null> {
  return readUserKeyEnvelope(pagesDirectory, username);
}

/**
 * The set of recovery words a person was replacing is no longer the one on
 * disk (#1925): another tab made a new set, or the keys were made again. Or
 * the key file is gone. Nothing was written.
 */
export class RecoveryWordsChangedError extends Error {
  constructor() {
    super('The recovery words changed while the new ones were waiting, so nothing was saved. Your current words still work: make a new set to try again.');
    this.name = 'RecoveryWordsChangedError';
  }
}

/**
 * Replace only the recovery wrap of `username`'s key file (#1925), for a new
 * set of words typed back. The envelope is read again inside the file's lock,
 * so a password change or a passkey added or removed since the words were made
 * is kept: nothing but `recoveryWrap` is taken from the caller. Refused with
 * {@link RecoveryWordsChangedError}, writing nothing, when the set on disk is
 * no longer `expectedWordsId` (two tabs racing, or the keys made again).
 *
 * `beforeWrite` runs under the lock with the old and new set ids, after those
 * checks and before the write; when it throws (a refused audit record) nothing
 * is written. Returns the new set's id (`recoveryWordsId`).
 */
export async function replaceRecoveryWrap(args: {
  pagesDirectory: string;
  username: string;
  expectedWordsId: string;
  recoveryWrap: WrappedBlob;
  beforeWrite?: (change: { oldWordsId: string; newWordsId: string }) => Promise<void>;
}): Promise<string> {
  const file = privateUserKeysPath(args.pagesDirectory, args.username);
  return underEnvelopeLock(file, async () => {
    const current = await readUserKeyEnvelope(args.pagesDirectory, args.username);
    if (!current) throw new RecoveryWordsChangedError();
    const oldWordsId = recoveryWordsId(current);
    if (oldWordsId !== args.expectedWordsId) throw new RecoveryWordsChangedError();
    const next: UserKeyEnvelope = { ...current, recoveryWrap: args.recoveryWrap };
    const newWordsId = recoveryWordsId(next);
    await args.beforeWrite?.({ oldWordsId, newWordsId });
    await writeUserKeyEnvelope(file, next);
    return newWordsId;
  });
}

/**
 * The public half of `username`'s key pair (#1762 slice 5), or null when they
 * have no keys or no pair yet. Public: anyone may seal to it.
 */
export async function personKeyOf(pagesDirectory: string, username: string): Promise<LinkPublicKey | null> {
  const envelope = await readUserKeyEnvelope(pagesDirectory, username);
  return envelope ? personPublicKey(envelope) : null;
}

/**
 * Seal a copy of this context's OWN unlocked KEK to `recipient` (#1762 slice
 * 5): what a proxy grant made while the owner's store is open carries. Null
 * when the context holds no key — a locked store, a token, a proxy (it holds
 * no KEK of its own through `kekFor`). The KEK copy taken here is zeroed.
 */
export async function sealKekCopyFor(ctx: ActorContext, recipient: LinkPublicKey): Promise<Lockbox | null> {
  const kek = kekFor(ctx);
  if (!kek) return null;
  try {
    return await sealKekCopy(recipient, kek);
  } finally {
    kek.fill(0);
  }
}

/**
 * Store a passkey's copy of this context's OWN unlocked KEK in its envelope
 * (#1700 slice 2), wrapped under the passkey's PRF output. False, writing
 * nothing, when the context holds no key of its own (a locked vault, a token,
 * a proxy) or has no envelope. The PRF output and the KEK copy taken here are
 * zeroed whatever happens; neither is logged or kept.
 */
export async function storePasskeyKekCopy(ctx: ActorContext, args: {
  pagesDirectory: string;
  credentialId: string;
  prfSalt: string;
  prfOutput: Buffer;
}): Promise<boolean> {
  const handle = handleOf(ctx);
  const kek = handle && holdsOwnUnlockedKey(ctx) ? getUnlockedKek(handle) : undefined;
  try {
    if (!kek) return false;
    const file = privateUserKeysPath(args.pagesDirectory, ctx.username);
    return await underEnvelopeLock(file, async () => {
      const envelope = await readUserKeyEnvelope(args.pagesDirectory, ctx.username);
      if (!envelope) return false;
      await writeUserKeyEnvelope(file, wrapKekForPasskey(envelope, kek, args));
      return true;
    });
  } finally {
    kek?.fill(0);
    args.prfOutput.fill(0);
  }
}

/**
 * Delete a passkey's copy of the KEK from its person's envelope (#1702), so a
 * removed passkey leaves no way into the vault behind. It needs no KEK, so it
 * works with the vault locked. Runs under the envelope's lock, so it cannot
 * race a password change or an enrolment. True when a copy was removed; false,
 * writing nothing, when there is no envelope or the passkey holds no copy. A
 * file that cannot be read or written throws: the caller must not go on as if
 * the copy were gone.
 */
export async function removePasskeyKekCopy(pagesDirectory: string, username: string, credentialId: string): Promise<boolean> {
  const file = privateUserKeysPath(pagesDirectory, username);
  return underEnvelopeLock(file, async () => {
    const envelope = await readUserKeyEnvelope(pagesDirectory, username);
    if (!envelope || !passkeyCanUnlock(envelope, credentialId)) return false;
    await writeUserKeyEnvelope(file, removePasskeyWrap(envelope, credentialId));
    return true;
  });
}

/**
 * Open the key copy a proxy grant carries (#1762 slice 5) into the actor's
 * own bag (`handle`), when the actor's store is unlocked: their KEK unwraps
 * their private key, which opens the copy of the owner's KEK, which opens the
 * owner's encrypted stores. Replaces any copy the bag held. False — nothing
 * held — when the actor's store is locked, the bag is not the actor's, or the
 * copy does not open (it is then not retried for this bag). No key byte is
 * returned or logged.
 */
export async function openKeyCopy(args: {
  handle: string;
  actor: string;
  grantId: string;
  owner: string;
  copy: Lockbox;
  pagesDirectory: string;
}): Promise<boolean> {
  const bag = bags.get(args.handle);
  if (!bag || bag.username !== args.actor) return false;
  if (bag.copy?.grantId === args.grantId && bag.copy.owner === args.owner) return true;
  if (bag.copyRefused === args.grantId) return false;
  wipeCopy(bag);
  const envelope = await readUserKeyEnvelope(args.pagesDirectory, args.actor);
  let kek: Buffer;
  try {
    if (!envelope) throw new Error('no keys');
    kek = await openKekCopy(envelope, bag.kek, args.copy);
  } catch {
    bag.copyRefused = args.grantId;
    return false;
  }
  const deks = await storeDeks(args.pagesDirectory, args.owner, kek);
  // The bag may have been locked while the stores were read.
  if (bags.get(args.handle) !== bag) {
    kek.fill(0);
    for (const dek of deks.values()) dek.fill(0);
    return false;
  }
  delete bag.copyRefused;
  bag.copy = { grantId: args.grantId, owner: args.owner, kek, deks };
  return true;
}

/** The grant and person whose key copy this handle's bag holds, if any — ids only, no key. */
export function heldKeyCopy(handle: unknown): { grantId: string; owner: string } | undefined {
  const copy = typeof handle === 'string' ? bags.get(handle)?.copy : undefined;
  return copy ? { grantId: copy.grantId, owner: copy.owner } : undefined;
}

/** Wipe the key copy this handle's bag holds (#1762 slice 5): switching back, or to someone else. The actor's own keys stay. */
export function dropKeyCopy(handle: unknown): void {
  if (typeof handle !== 'string') return;
  const bag = bags.get(handle);
  if (!bag) return;
  wipeCopy(bag);
  delete bag.copyRefused;
}

/** Wipe every copy opened under this grant, in every session (#1762 slice 5): the grant was revoked or its account closed. */
export function dropKeyCopiesOfGrant(grantId: string): number {
  let dropped = 0;
  for (const bag of bags.values()) {
    if (bag.copy?.grantId !== grantId) continue;
    wipeCopy(bag);
    dropped++;
  }
  return dropped;
}

/**
 * Password change: re-wrap the user envelope. Recovery wrap is unchanged.
 * No-ops when there is no envelope yet. Not a manager — any caller can use this.
 */
export async function rewrapUserKeysOnPasswordChange(args: {
  pagesDirectory: string;
  username: string;
  oldPassword: string;
  newPassword: string;
}): Promise<void> {
  const keysPath = privateUserKeysPath(args.pagesDirectory, args.username);
  await underEnvelopeLock(keysPath, async () => {
    if (!await fs.pathExists(keysPath)) return;
    const raw = await fs.readJson(keysPath) as unknown;
    if (!isUserKeyEnvelope(raw)) return;
    const next = await rewrapPassword(raw, args.oldPassword, args.newPassword);
    await fs.ensureDir(privateUserDir(args.pagesDirectory, args.username));
    await writeUserKeyEnvelope(keysPath, next);
  });
}

/**
 * A forgotten password, reset with the recovery words (#1452): the words
 * unwrap the KEK, and the password wrap is replaced with one made from the
 * new password. The recovery wrap and the KEK are untouched.
 *
 * Returns `false` — writing nothing — when the user has no keys or the words
 * do not open them. The words are never logged or stored.
 */
export async function resetPasswordWrapWithMnemonic(args: {
  pagesDirectory: string;
  username: string;
  words: string;
  newPassword: string;
}): Promise<boolean> {
  const file = privateUserKeysPath(args.pagesDirectory, args.username);
  return underEnvelopeLock(file, async () => {
    const envelope = await readUserKeyEnvelope(args.pagesDirectory, args.username);
    if (!envelope) return false;
    let kek: Buffer;
    try {
      kek = unwrapKekWithMnemonic(envelope, args.words);
    } catch {
      return false;
    }
    try {
      await writeUserKeyEnvelope(file, await rewrapPasswordWithKek(envelope, kek, args.newPassword));
    } finally {
      kek.fill(0);
    }
    return true;
  });
}

/** A fresh handle for a session's key bag: random, never the session id. */
export function newPrivateStoreHandle(): string {
  return randomUUID();
}

/**
 * The handle a context carries to its session's key bag. Only a password
 * session's request subject has one; a `JobContext`, a bearer-token request
 * and a share visitor carry none, so they reach no keys.
 *
 * A subject acting for someone (`viaProxy`, #1762) reaches none of the bag's
 * own keys, whatever handle it carries: the session's bag is the actor's own.
 * The represented person's encrypted stores open to it only through the key
 * copy its grant carries ({@link copyFor}).
 */
function handleOf(ctx: ActorContext | undefined): string | undefined {
  // A caller that passed no context reaches no keys — a refusal, not a crash.
  const subject = ctx as Partial<PermissionSubject> | undefined;
  return subject?.viaProxy ? undefined : subject?.privateStoreHandle;
}

/**
 * The key copy a proxy subject reaches (#1762 slice 5), or none. All of it
 * must hold: a `proxy` claim (never `impersonation`) carrying `vault-proxy`
 * and no token or share; the bag at its `keyHandle` belongs to the claim's
 * actor; and the copy there was opened under this very grant for the person
 * the subject represents. Whether the grant is still in force is the
 * request's (`AuthManager.subjectActingFor` rebuilds the claim from the live
 * grant and wipes the copy when it is not).
 */
function copyFor(ctx: ActorContext | undefined): KeyCopy | undefined {
  // A job carries no key (#2047): `jobContextFromRequest` drops the handle, and
  // a job context that still names one is refused here as well.
  if (!ctx || hasJobShape(ctx)) return undefined;
  const subject = ctx as Partial<PermissionSubject> | undefined;
  const claim = subject?.viaProxy;
  if (!claim?.keyHandle || !proxyCarries(claim, 'vault-proxy') || mixesProxyWithDelegation(subject)) return undefined;
  const bag = bags.get(claim.keyHandle);
  if (!bag || bag.username !== claim.actor) return undefined;
  const copy = bag.copy;
  return copy && copy.grantId === claim.grantId && copy.owner === subject?.username ? copy : undefined;
}

/**
 * The DEK for `owner`'s `store` that this context holds, if any. Only from the
 * owner's own bag — DEKs are keyed by store id, and every user has a
 * `default` — or, for someone acting for the owner, from the key copy their
 * grant carries (#1762 slice 5).
 *
 * A shared folder's key is the server's, never in a bag (#2125): handed only
 * to a context the PDP has permitted on that folder (`sharedFolderKeyFor`).
 */
export function dekFor(ctx: ActorContext | undefined, owner: string, store: string): Buffer | undefined {
  if (isSharedFolderOwner(owner)) return sharedFolderKeyFor(ctx, store);
  // #1920: a job carries no key (#2047); it reads one vault through a pass its owner's session gave its run, and only from that session's bag.
  if (ctx && hasJobShape(ctx)) return jobDek(ctx, owner, store);
  const copy = copyFor(ctx);
  if (copy) {
    const dek = copy.owner === owner ? copy.deks.get(store) : undefined;
    return dek ? Buffer.from(dek) : undefined;
  }
  const handle = handleOf(ctx);
  if (!handle || bags.get(handle)?.username !== owner) return undefined;
  return getUnlockedDek(handle, store);
}

/**
 * The ids of the requester's OWN stores whose DEK its session holds (#1400) —
 * the encrypted stores it can open right now. Another user's, or a locked
 * store, is never listed; acting for someone, the represented person's stores
 * the grant's key copy opened (#1762 slice 5). Ids only: no key bytes leave
 * the bag.
 */
export function unlockedStoreIdsFor(ctx: ActorContext): string[] {
  const copy = copyFor(ctx);
  if (copy) return [...copy.deks.keys()];
  const handle = handleOf(ctx);
  const bag = handle ? bags.get(handle) : undefined;
  if (!bag || bag.username !== ctx.username) return [];
  return [...bag.deks.keys()];
}

/** The unlocked sealed-store page catalog this context's session holds, if any (#1385). */
export function userIndexFor(ctx: ActorContext | undefined): UserCatalog | undefined {
  const handle = handleOf(ctx);
  return handle ? getSessionUserIndex(handle) : undefined;
}

/**
 * Refuse a write into an encrypted store unless this context holds its DEK
 * (#1394). The context-carrying form of {@link assertCurrentSessionCanWriteStore}.
 */
export async function assertContextCanWriteStore(ctx: ActorContext, args: {
  pagesDirectory: string;
  owner: string;
  store: string;
  layout: PrivateStoreLayout;
}): Promise<void> {
  // #1834: a sealed kind's vault that is not sealed itself is refused, never
  // written in the clear; the kind is the layout's `sealedVaults`.
  const { state, meta } = await readVaultSealState(args.pagesDirectory, args.owner, args.store, args.layout);
  refuseUnsealedVault(args.owner, args.store, state);
  assertEncryptedStoreWritable({
    encrypt: meta.encrypt,
    dek: meta.encrypt ? dekFor(ctx, args.owner, args.store) : undefined
  });
}

/**
 * Whether this context's session holds an unlocked user key (#1448).
 *
 * A yes/no, deliberately. {@link kekFor} hands back a COPY of the key bytes,
 * which is right for a caller that is about to use them and wrong for one that
 * only needs to know they exist — every page render asks this, and none of
 * them should be copying key material into a buffer it then has to remember
 * to zero.
 */
export function hasUnlockedKey(ctx: ActorContext | undefined): boolean {
  const handle = handleOf(ctx);
  return !!handle && bags.get(handle)?.kek !== undefined;
}

/**
 * Whether this context's session holds its own person's unlocked key: the bag
 * is unlocked and belongs to `ctx.username` (#1700). What a passkey's vault
 * copy needs, so enrolment asks for PRF only when the copy can be stored.
 */
export function holdsOwnUnlockedKey(ctx: ActorContext | undefined): boolean {
  const handle = handleOf(ctx);
  const bag = handle ? bags.get(handle) : undefined;
  return !!bag && bag.username === ctx?.username;
}

/** The user KEK this context's session holds, if any. */
export function kekFor(ctx: ActorContext | undefined): Buffer | undefined {
  const handle = handleOf(ctx);
  return handle ? getUnlockedKek(handle) : undefined;
}

/**
 * The one door for a session ending (#1626): whatever ends it — logout, idle
 * timeout, a password change, an admin revoke, a new sign-in on the same
 * browser — calls this with the session's private-store handle before the
 * session is gone, so its keys are zeroed and dropped and no recovery words
 * stay pending. Takes the raw session value, so a caller never re-implements
 * the "is there a handle" check.
 */
export function endSessionKeys(handle: unknown): void {
  if (typeof handle !== 'string' || !handle) return;
  lockPrivateStores(handle);
  dropPendingWords(handle);
}

/**
 * Drop every unlocked bag whose handle no live session holds (#1626): a
 * session that expired in the store, or one destroyed by a path that could
 * not reach endSessionKeys, leaves its keys with no owner. Returns how many
 * bags were dropped.
 */
export function sweepOrphanedKeys(liveHandles: ReadonlySet<string>): number {
  let dropped = 0;
  for (const handle of [...bags.keys()]) {
    if (liveHandles.has(handle)) continue;
    endSessionKeys(handle);
    dropped++;
  }
  return dropped;
}

/** Test teardown only. */
export function clearUnlockedPrivateStores(): void {
  for (const id of [...bags.keys()]) lockPrivateStores(id);
  passes.clear();
}
