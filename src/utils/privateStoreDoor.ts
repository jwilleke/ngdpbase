/**
 * The store door (#1414, epic #1382).
 *
 * A user's copy of a store kind is created when they first walk through its
 * door — never at login and never mid-save. Decisions in
 * docs/private-stores.md: "Recovery words: at first deliberate entry
 * into the store", "The words are confirmed before anything is committed",
 * "Core owns the door", "The door asks for the password when the user has no
 * key", "`store.json` shape".
 *
 * This module holds what the door does, not how it is shown: which kinds
 * exist, the words that are pending confirmation, and the commit. The route
 * renders; nothing here touches HTTP.
 *
 * What exists only while the words screen is open lives in a process Map keyed
 * by the session's private-store handle — never in express-session JSON, never
 * logged, never in a record. Abandon the flow and nothing was written.
 */

import crypto from 'crypto';
import fs from 'fs-extra';
import path from 'path';
import {
  createEncryptedStore,
  isSealedBytes,
  newRecoveryWords,
  openBytes,
  sameMnemonic,
  unwrapDek,
  type UserKeyEnvelope,
  type WrappedBlob
} from './privateStoreCrypto.js';
import {
  isSharedFolderOwner,
  isValidStoreId,
  privateStoreRoot,
  privateUserDir,
  privateUserKeysPath,
  resolvePrivateStoreLayout,
  systemCategoryVaults,
  storeMetaPath,
  type PrivateStoreLayout,
  type PrivateStoreLayoutOverrides
} from './privateStorePath.js';
import { readVaultSealState, type StoreFileRecord, type VaultSealState } from './privateStoreMeta.js';
import { PLAIN_FILE_IO, sealedFileIO } from './privateStoreFiles.js';
import { SYSTEM_CATEGORY_KEY } from './systemCategoryRules.js';
import { listPrivateOwners } from './privateStoreTakeout.js';
import { writeFileAtomic } from './atomicWrite.js';
import logger from './logger.js';
import { beginSeal, endSeal } from './storeSealLock.js';
import { secretFileMode } from './secretFileMode.js';

type GetProperty = (key: string, defaultValue: unknown) => unknown;

/**
 * A vault kind (#1505): a system-category entry that declares a vault
 * (`storageLocation.privatestore`). Its id is the vault id, the last folder
 * of `privatestore`; `encrypt` is the entry's own. `ngdpbase.stores.{kind}`
 * no longer defines kinds (operator, 2026-09-29).
 */
export interface StoreKind {
  id: string;
  /** Whether a copy of this kind is created sealed: the system-category's `encrypt`. */
  encrypt: boolean;
  /**
   * Who decides about this vault (operator, 2026-09-29): `admin` for the
   * site's own system-categories, or the slug of the add-on that declared it.
   * The owner's declaration stands — an add-on that declares its vault
   * `encrypt: true` (a health-record add-on, say) keeps it sealed; nobody else
   * turns that off. The system-category entry's `owner`; absent means `admin`.
   */
  owner: string;
}

/** The site itself, as the owner of its own vault kinds; no add-on may claim it. */
export const ADMIN_STORE_OWNER = 'admin';

/**
 * The kind named `id`, or `null` when no system-category declares that vault.
 * `encrypt` is read as the boolean it is and nothing else (a string "true" is
 * not a switch).
 */
export function storeKindFromConfig(getProperty: GetProperty, id: string): StoreKind | null {
  if (!isValidStoreId(id)) return null;
  const categories = getProperty(SYSTEM_CATEGORY_KEY, null);
  const vault = systemCategoryVaults(categories).find((v) => v.vaultId === id);
  if (!vault) return null;
  const entry = (categories as Record<string, { owner?: unknown } | null>)[vault.key];
  const owner = typeof entry?.owner === 'string' && entry.owner ? entry.owner : ADMIN_STORE_OWNER;
  return { id, owner, encrypt: vault.encrypt };
}

/** Where the addon that owns a kind stands, as the door needs to know it. */
export type StoreOwnerState = 'loaded' | 'failed' | 'disabled' | 'absent';

/**
 * Whether a kind's door is open (#1414). A kind the site owns is always open.
 * An addon's kind is open only while that addon is loaded; otherwise the kind
 * and every user's copy stay exactly as they are — nothing is removed — and
 * the door says why it is shut.
 */
export type StoreDoorState =
  | { open: true }
  | { open: false; reason: 'unavailable' | 'disabled' | 'not-installed'; message: string };

export function storeDoorState(kind: StoreKind, ownerState: StoreOwnerState | null): StoreDoorState {
  if (kind.owner === ADMIN_STORE_OWNER || ownerState === 'loaded') return { open: true };
  switch (ownerState) {
  case 'failed':
    return { open: false, reason: 'unavailable', message: 'This store is temporarily unavailable. Its data is untouched; try again later.' };
  case 'disabled':
    return { open: false, reason: 'disabled', message: 'The add-on that owns this store is turned off on this site. Its data is untouched.' };
  default:
    return { open: false, reason: 'not-installed', message: 'The add-on that owns this store is not installed on this site. Its data is untouched.' };
  }
}

/** Every vault kind, by id: the vault each system-category declares (#1505). */
export function storeKindIds(allProperties: Record<string, unknown>): string[] {
  return [...new Set(systemCategoryVaults(allProperties[SYSTEM_CATEGORY_KEY]).map((v) => v.vaultId))].sort();
}

/**
 * How many users hold a copy of a kind: whose `store.json` for it exists.
 * The copy is what the door creates, so this is "who has walked through".
 */
export async function countStoreCopies(
  pagesDirectory: string,
  kindId: string,
  layout?: PrivateStoreLayoutOverrides
): Promise<number> {
  let copies = 0;
  for (const owner of await listPrivateOwners(pagesDirectory, layout)) {
    // #2125: the shared folders' container is the organization's, not a user holding a copy.
    if (isSharedFolderOwner(owner)) continue;
    if (await fs.pathExists(storeMetaPath(pagesDirectory, owner, kindId, layout))) copies++;
  }
  return copies;
}

/** A vault of a sealed kind whose copy is not sealed (#1834). */
export interface UnsealedVault {
  owner: string;
  vault: string;
  /** `unopened`: files but no `store.json`; `mismatch`: a `store.json` that is not sealed. */
  state: 'unopened' | 'mismatch';
}

/**
 * Every vault of a sealed kind that holds files in the clear (#1834): a folder
 * with something in it but no `store.json` (written before its door was
 * opened), or a `store.json` that is not sealed. Read only — nothing is moved,
 * sealed or deleted; what to do with the files is an administrator's call.
 */
export async function findUnsealedVaults(
  pagesDirectory: string,
  layout: PrivateStoreLayout
): Promise<UnsealedVault[]> {
  const found: UnsealedVault[] = [];
  if (layout.sealedVaults.length === 0) return found;
  for (const owner of await listPrivateOwners(pagesDirectory, layout)) {
    for (const vault of layout.sealedVaults) {
      const root = privateStoreRoot(pagesDirectory, owner, vault, layout);
      if (!await fs.pathExists(root)) continue;
      const { state } = await readVaultSealState(pagesDirectory, owner, vault, layout);
      if (state === 'mismatch') found.push({ owner, vault, state });
      else if (state === 'unopened' && (await fs.readdir(root)).length > 0) found.push({ owner, vault, state });
    }
  }
  return found;
}

/** A sealed vault holding files that are not sealed (#1836). */
export interface PlaintextInSealedVault {
  owner: string;
  vault: string;
  /** How many files in it are not sealed bytes. */
  files: number;
  /** Where they are: the vault's own folders (`versions`, `attachments`, …), `.` for its root. */
  areas: string[];
}

/** The first bytes of a file — enough to see the sealed-file magic without reading the rest. */
async function headOf(file: string): Promise<Buffer> {
  const handle = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.alloc(64);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * The files under `root` that are not sealed bytes (#1836, #3100), and where
 * they are: the folder's own sub-folders (`versions`, `attachments`, …), `.`
 * for its root. `store.json` is the one file that is never sealed, and an
 * empty file holds nothing: neither is counted. A folder that is not there
 * holds none. Read only. Shared by the start-up check
 * ({@link findPlaintextInSealedVaults}) and the Shared folders screen, which
 * counts one folder.
 */
export async function plaintextFilesIn(
  root: string,
  layout: PrivateStoreLayout
): Promise<{ files: number; areas: string[] }> {
  let files = 0;
  const areas = new Set<string>();
  let entries: fs.Dirent[];
  try {
    entries = await fs.readdir(root, { recursive: true, withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { files, areas: [] };
    throw err;
  }
  for (const f of entries) {
    if (!f.isFile()) continue;
    const full = path.join(f.parentPath, f.name);
    const rel = path.relative(root, full).split(path.sep);
    if (rel.length === 1 && rel[0] === layout.files.storemeta) continue;
    const head = await headOf(full);
    if (head.length === 0 || isSealedBytes(head)) continue;
    files++;
    areas.add(rel.length === 1 ? '.' : rel[0]);
  }
  return { files, areas: [...areas].sort() };
}

/**
 * Every sealed vault (its `store.json` says `encrypt: true`) that holds files
 * in the clear (#1836): a page's history moved in with `fs.move`, an
 * attachment adopted without its I/O, a backup restored from before the vault
 * was sealed. A sealed file starts with the `sealBytes` magic, so each file's
 * first bytes tell them apart without the key. `store.json` is the one file
 * that is never sealed; an empty file holds nothing and is not counted.
 *
 * Read only — nothing is moved, sealed or deleted; what to do with the files
 * is an administrator's call. Vaults that are not sealed at all are
 * {@link findUnsealedVaults}'s.
 */
export async function findPlaintextInSealedVaults(
  pagesDirectory: string,
  layout: PrivateStoreLayout
): Promise<PlaintextInSealedVault[]> {
  const found: PlaintextInSealedVault[] = [];
  for (const owner of await listPrivateOwners(pagesDirectory, layout)) {
    const userDir = path.join(pagesDirectory, layout.privateRoot, owner);
    for (const ent of await fs.readdir(userDir, { withFileTypes: true })) {
      if (!ent.isDirectory() || !isValidStoreId(ent.name)) continue;
      const vault = ent.name;
      let state: string;
      try {
        ({ state } = await readVaultSealState(pagesDirectory, owner, vault, layout));
      } catch {
        continue; // an unreadable store.json is not a sealed one; not this check's to report
      }
      if (state !== 'sealed') continue;
      const root = privateStoreRoot(pagesDirectory, owner, vault, layout);
      const { files, areas } = await plaintextFilesIn(root, layout);
      if (files > 0) found.push({ owner, vault, files, areas });
    }
  }
  return found;
}

/** Attempts at confirming the words: one, plus `ngdpbase.stores.recovery.confirmretries`. */
export function confirmAttempts(getProperty: GetProperty): number {
  const retries = getProperty('ngdpbase.stores.recovery.confirmretries', 1);
  return 1 + (typeof retries === 'number' && Number.isInteger(retries) && retries > 0 ? retries : 0);
}

interface PendingWords {
  username: string;
  store: string;
  kek: Buffer;
  envelope: UserKeyEnvelope;
  mnemonic: string;
  attemptsLeft: number;
  startedAt: number;
}

/** Words not confirmed within this time are forgotten, as an abandoned tab is. */
const PENDING_TTL_MS = 30 * 60 * 1000;

const pending = new Map<string, PendingWords>();

function forget(handle: string): void {
  const entry = pending.get(handle);
  if (entry) entry.kek.fill(0);
  pending.delete(handle);
}

function live(handle: string, username: string, store: string): PendingWords | undefined {
  const entry = pending.get(handle);
  if (!entry) return undefined;
  if (Date.now() - entry.startedAt > PENDING_TTL_MS || entry.username !== username || entry.store !== store) {
    forget(handle);
    return undefined;
  }
  return entry;
}

/**
 * Hold a new user KEK and its words while the user writes them down. Replaces
 * anything this session had pending: starting over is always allowed.
 */
export function holdWordsForConfirmation(handle: string, args: {
  username: string;
  store: string;
  kek: Buffer;
  envelope: UserKeyEnvelope;
  mnemonic: string;
  attempts: number;
}): void {
  forget(handle);
  pending.set(handle, {
    username: args.username,
    store: args.store,
    kek: Buffer.from(args.kek),
    envelope: args.envelope,
    mnemonic: args.mnemonic,
    attemptsLeft: Math.max(1, args.attempts),
    startedAt: Date.now()
  });
}

/** Whether this session is part-way through the words screen for `store`. */
export function hasPendingWords(handle: string, username: string, store: string): boolean {
  return live(handle, username, store) !== undefined;
}

/**
 * The words this session is part-way through confirming for `store`, to
 * download or print (#2144), or undefined: none, or they expired. Once
 * confirmed or abandoned they are gone.
 */
export function pendingWordsOf(handle: string, username: string, store: string): { words: string[]; madeAt: Date; envelope: UserKeyEnvelope } | undefined {
  const entry = live(handle, username, store);
  return entry ? { words: entry.mnemonic.split(' '), madeAt: new Date(entry.startedAt), envelope: entry.envelope } : undefined;
}

export type ConfirmOutcome =
  | { status: 'confirmed'; kek: Buffer; envelope: UserKeyEnvelope }
  | { status: 'retry'; mnemonic: string; attemptsLeft: number }
  | { status: 'exhausted' }
  | { status: 'none' };

/**
 * Check the words the user typed back. A match hands over the KEK and envelope
 * to commit and forgets the words. A miss discards the words it showed — they
 * are never shown again — and, while attempts remain, makes a new set for the
 * same uncommitted KEK. No attempts left: everything is forgotten and nothing
 * was ever written.
 */
export function confirmWords(handle: string, username: string, store: string, entered: string): ConfirmOutcome {
  const entry = live(handle, username, store);
  if (!entry) return { status: 'none' };
  if (sameMnemonic(entered, entry.mnemonic)) {
    const kek = Buffer.from(entry.kek);
    const envelope = entry.envelope;
    forget(handle);
    return { status: 'confirmed', kek, envelope };
  }
  entry.attemptsLeft -= 1;
  if (entry.attemptsLeft <= 0) {
    forget(handle);
    return { status: 'exhausted' };
  }
  const fresh = newRecoveryWords(entry.kek);
  entry.mnemonic = fresh.mnemonic;
  entry.envelope = { ...entry.envelope, recoveryWrap: fresh.recoveryWrap };
  return { status: 'retry', mnemonic: fresh.mnemonic, attemptsLeft: entry.attemptsLeft };
}

/**
 * A new set of recovery words for a signed-in person's existing key (#1925),
 * waiting for them to type it back. Its own map, so it never shares a key with
 * a door confirm in flight for the same session: `holdWordsForConfirmation`
 * replaces whatever the door had pending, and must not drop these, nor these
 * it. It holds the KEK only to make a fresh set after a miss, and never the
 * envelope: the key file may change in another tab while the words wait, so
 * the save reads it again under its lock and replaces only the recovery wrap.
 */
interface PendingNewWords {
  username: string;
  kek: Buffer;
  mnemonic: string;
  recoveryWrap: WrappedBlob;
  /** The set these words replace (`recoveryWordsId`), checked again under the lock at the save. */
  replaces: string;
  attemptsLeft: number;
  startedAt: number;
}

const pendingNewWords = new Map<string, PendingNewWords>();

function forgetNewWords(handle: string): void {
  const entry = pendingNewWords.get(handle);
  if (entry) entry.kek.fill(0);
  pendingNewWords.delete(handle);
}

function liveNewWords(handle: string, username: string): PendingNewWords | undefined {
  const entry = pendingNewWords.get(handle);
  if (!entry) return undefined;
  if (Date.now() - entry.startedAt > PENDING_TTL_MS || entry.username !== username) {
    forgetNewWords(handle);
    return undefined;
  }
  return entry;
}

/** Hold a new set of words for `username`'s existing KEK. Replaces any set this session had waiting: starting over is always allowed. */
export function holdNewRecoveryWords(handle: string, args: {
  username: string;
  kek: Buffer;
  mnemonic: string;
  recoveryWrap: WrappedBlob;
  replaces: string;
  attempts: number;
}): void {
  forgetNewWords(handle);
  pendingNewWords.set(handle, {
    username: args.username,
    kek: Buffer.from(args.kek),
    mnemonic: args.mnemonic,
    recoveryWrap: args.recoveryWrap,
    replaces: args.replaces,
    attemptsLeft: Math.max(1, args.attempts),
    startedAt: Date.now()
  });
}

/** Whether this session has a new set of words waiting for `username` to type back. */
export function hasPendingNewRecoveryWords(handle: string, username: string): boolean {
  return liveNewWords(handle, username) !== undefined;
}

/** The new words waiting for this session, to download or print while they wait, or undefined: none, or they expired. */
export function pendingNewRecoveryWordsOf(handle: string, username: string): { words: string[]; madeAt: Date; replaces: string; recoveryWrap: WrappedBlob } | undefined {
  const entry = liveNewWords(handle, username);
  return entry ? { words: entry.mnemonic.split(' '), madeAt: new Date(entry.startedAt), replaces: entry.replaces, recoveryWrap: entry.recoveryWrap } : undefined;
}

export type NewWordsOutcome =
  | { status: 'confirmed'; recoveryWrap: WrappedBlob; replaces: string }
  | { status: 'retry'; mnemonic: string; attemptsLeft: number }
  | { status: 'exhausted' }
  | { status: 'none' };

/**
 * Check the words typed back. A match hands over the new recovery wrap and
 * the id of the set it replaces, and forgets the words. A miss discards the
 * words it showed (never shown again) and, while attempts remain, makes a new
 * set for the same KEK. Nothing is written here either way.
 */
export function confirmNewRecoveryWords(handle: string, username: string, entered: string): NewWordsOutcome {
  const entry = liveNewWords(handle, username);
  if (!entry) return { status: 'none' };
  if (sameMnemonic(entered, entry.mnemonic)) {
    const { recoveryWrap, replaces } = entry;
    forgetNewWords(handle);
    return { status: 'confirmed', recoveryWrap, replaces };
  }
  entry.attemptsLeft -= 1;
  if (entry.attemptsLeft <= 0) {
    forgetNewWords(handle);
    return { status: 'exhausted' };
  }
  const fresh = newRecoveryWords(entry.kek);
  entry.mnemonic = fresh.mnemonic;
  entry.recoveryWrap = fresh.recoveryWrap;
  return { status: 'retry', mnemonic: fresh.mnemonic, attemptsLeft: entry.attemptsLeft };
}

/** The person gave up on the new words, or the flow ended: forget them. */
export function dropNewRecoveryWords(handle: string): void {
  forgetNewWords(handle);
}

/** Logout, or a new login in this session: nothing pending survives it. */
export function dropPendingWords(handle: string): void {
  forget(handle);
  forgetNewWords(handle);
}

/** Test teardown only. */
export function clearPendingWords(): void {
  for (const handle of [...pending.keys()]) forget(handle);
  for (const handle of [...pendingNewWords.keys()]) forgetNewWords(handle);
}

async function writeExclusive(file: string, value: unknown): Promise<void> {
  // An existing file is a refusal, never an overwrite: replacing a store.json
  // loses the wrapped DEK — and with it every byte of the store. Atomic, owner
  // only and flushed (#1625): a crash mid-write leaves no truncated key file.
  await writeFileAtomic(file, JSON.stringify(value), 'utf8', { exclusive: true, mode: secretFileMode(), fsync: true });
}

/** Whether `username` already has a copy of `store` — the door is then just a way in. */
export async function storeCopyExists(args: {
  pagesDirectory: string;
  username: string;
  store: string;
  layout?: PrivateStoreLayoutOverrides;
}): Promise<boolean> {
  return fs.pathExists(storeMetaPath(args.pagesDirectory, args.username, args.store, args.layout));
}

/** Whether `username` has a user KEK on disk. */
export async function userKeysExist(args: {
  pagesDirectory: string;
  username: string;
  layout?: PrivateStoreLayoutOverrides;
}): Promise<boolean> {
  return fs.pathExists(privateUserKeysPath(args.pagesDirectory, args.username, args.layout));
}

/**
 * Write the user's copy of a store kind: `user-keys.json` first when this
 * commit creates the user's KEK, then `store.json` — each written only if it
 * does not exist yet. Returns the store DEK for a sealed copy, so the caller
 * can put it in the session that walked through the door.
 */
export async function commitStoreCopy(args: {
  pagesDirectory: string;
  username: string;
  kind: StoreKind;
  /** The user KEK — required for a sealed copy. */
  kek?: Buffer;
  /** The new envelope, when this commit creates the user's KEK. */
  newEnvelope?: UserKeyEnvelope;
  layout?: PrivateStoreLayoutOverrides;
  now?: Date;
}): Promise<{ dek?: Buffer }> {
  const created = (args.now ?? new Date()).toISOString();
  if (args.kind.encrypt && !args.kek) throw new Error('encrypted store is locked: missing KEK');
  const keysFile = privateUserKeysPath(args.pagesDirectory, args.username, args.layout);
  if (args.newEnvelope) await writeExclusive(keysFile, args.newEnvelope);
  try {
    const metaFile = storeMetaPath(args.pagesDirectory, args.username, args.kind.id, args.layout);
    if (!args.kind.encrypt) {
      const record: StoreFileRecord = { kind: args.kind.id, encrypt: false, created };
      await writeExclusive(metaFile, record);
      return {};
    }
    const sealed = createEncryptedStore(args.kek as Buffer);
    const record: StoreFileRecord = { kind: args.kind.id, encrypt: true, created, dekWrap: sealed.dekWrap };
    await writeExclusive(metaFile, record);
    return { dek: unwrapDek(args.kek as Buffer, sealed) };
  } catch (err) {
    // A key must never outlive the store it was made for: no orphan key.
    if (args.newEnvelope) await fs.remove(keysFile);
    throw err;
  }
}

/**
 * Whether `owner`'s `store` can be sealed where it stands (#3089): it is not
 * sealed already, and its folder holds something — files written in the clear,
 * or a `store.json` that is not sealed. An empty or missing folder has nothing
 * to seal; its door creates the vault as usual.
 */
export async function vaultCanBeSealed(
  pagesDirectory: string,
  owner: string,
  store: string,
  layout?: PrivateStoreLayoutOverrides
): Promise<boolean> {
  const L = resolvePrivateStoreLayout(layout);
  const root = privateStoreRoot(pagesDirectory, owner, store, L);
  if (!await fs.pathExists(root)) return false;
  let state: VaultSealState;
  try {
    ({ state } = await readVaultSealState(pagesDirectory, owner, store, L));
  } catch {
    return false; // an unreadable store.json under a plain kind is not this flow's to replace
  }
  if (state === 'sealed') return false;
  return (await fs.readdir(root)).length > 0;
}

/**
 * Whether the door must seal `owner`'s `store` in place rather than create it
 * (#3089): its kind is sealed and the folder already holds files in the clear,
 * or a `store.json` that is not sealed. Creating a sealed `store.json` over
 * them would leave every one of them in the clear under a sealed vault.
 */
export async function vaultNeedsSealing(
  pagesDirectory: string,
  owner: string,
  store: string,
  layout: PrivateStoreLayout
): Promise<boolean> {
  const { state } = await readVaultSealState(pagesDirectory, owner, store, layout);
  if (state === 'mismatch') return true;
  return state === 'unopened' && await vaultCanBeSealed(pagesDirectory, owner, store, layout);
}

/** One user's vault and how it stands, for the admin vault list (#3089). */
export interface VaultStatus {
  owner: string;
  vault: string;
  state: VaultSealState;
}

/**
 * Every user's vaults, each with its {@link VaultSealState} (#3089), sorted by
 * owner then vault. Folder names and states only — nothing inside a vault is
 * read. The shared folders' container is the organization's and is left out;
 * so is any folder that is not a vault id, such as a seal's staging folder.
 */
export async function listVaultStatuses(
  pagesDirectory: string,
  layout: PrivateStoreLayout
): Promise<VaultStatus[]> {
  const out: VaultStatus[] = [];
  for (const owner of (await listPrivateOwners(pagesDirectory, layout)).sort()) {
    if (isSharedFolderOwner(owner)) continue;
    let entries: fs.Dirent[];
    try {
      entries = await fs.readdir(privateUserDir(pagesDirectory, owner, layout), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const vault of entries.filter((e) => e.isDirectory() && isValidStoreId(e.name)).map((e) => e.name).sort()) {
      // A state that cannot be read is never shown as encrypted or as plain.
      const state = (await readVaultSealState(pagesDirectory, owner, vault, layout).catch(() => null))?.state ?? 'mismatch';
      out.push({ owner, vault, state });
    }
  }
  return out;
}

/**
 * Seal `username`'s existing `store` where it stands (#3089, epic #3064): a
 * vault of a plain kind, one of a sealed kind whose door was never opened
 * (files but no `store.json`), or one whose `store.json` is not sealed.
 *
 * 1. A new DEK is made and wrapped with `kek`; `user-keys.json` is written
 *    first when this flow creates the user's key (`newEnvelope`).
 * 2. Every file but `store.json` is read in the clear and written sealed into
 *    a sibling staging folder, `{vault}.sealing-{pid}-{ts}`, on the same
 *    filesystem. Then the new `store.json` (`encrypt: true`, `dekWrap`) is
 *    written there, last.
 * 3. The folders are swapped by rename: the vault to `{vault}.pre-seal-{pid}-{ts}`,
 *    the staging folder to the vault. If the second rename fails the first is
 *    undone. The pre-seal copy is removed once the sealed vault is in place.
 *
 * A failure before the swap removes the staging folder and any key this flow
 * wrote; the vault is left exactly as it was. A vault that is already sealed
 * is refused, and so is one holding any file that is already sealed. Only one
 * seal of a vault runs at a time in this process: a second one is refused
 * while the first runs, so a double click never seals a vault twice.
 * Returns the DEK, for the caller to put in the owner's session.
 */
export async function sealStoreInPlace(args: {
  pagesDirectory: string;
  username: string;
  store: string;
  /** The owner's KEK: the new DEK is wrapped with it. */
  kek: Buffer;
  /** The new envelope, when this flow creates the user's key. */
  newEnvelope?: UserKeyEnvelope;
  layout?: PrivateStoreLayoutOverrides;
  now?: Date;
}): Promise<{ dek: Buffer; files: number }> {
  const L = resolvePrivateStoreLayout(args.layout);
  const { pagesDirectory, username, store } = args;
  if (!isValidStoreId(store)) throw new Error(`not a vault id: ${store}`);
  const root = privateStoreRoot(pagesDirectory, username, store, L);
  if (!beginSeal(root)) throw new Error(`${username}'s vault '${store}' is already being encrypted`);
  try {
    return await sealLockedStore(args, L, root);
  } finally {
    endSeal(root);
  }
}

async function sealLockedStore(
  args: Parameters<typeof sealStoreInPlace>[0],
  L: ReturnType<typeof resolvePrivateStoreLayout>,
  root: string
): Promise<{ dek: Buffer; files: number }> {
  const { pagesDirectory, username, store } = args;
  if (!await fs.pathExists(root)) throw new Error(`${username}'s vault '${store}' does not exist: nothing to seal`);
  const { state } = await readVaultSealState(pagesDirectory, username, store, L);
  if (state === 'sealed') throw new Error(`${username}'s vault '${store}' is already encrypted`);

  // What the old store.json said about this copy is kept; only its sealing changes.
  const metaFile = storeMetaPath(pagesDirectory, username, store, L);
  let previous: { kind?: unknown; created?: unknown } = {};
  if (await fs.pathExists(metaFile)) {
    const raw = await fs.readJson(metaFile, { throws: false }) as { kind?: unknown; created?: unknown } | null;
    if (raw && typeof raw === 'object') previous = raw;
  }

  const keysFile = privateUserKeysPath(pagesDirectory, username, L);
  let keysWritten = false;
  let dek: Buffer | undefined;
  let files: number;
  try {
    if (args.newEnvelope) {
      await writeExclusive(keysFile, args.newEnvelope);
      keysWritten = true;
    }
    const sealed = createEncryptedStore(args.kek);
    dek = unwrapDek(args.kek, sealed);
    const record: StoreFileRecord = {
      kind: typeof previous.kind === 'string' && previous.kind ? previous.kind : store,
      encrypt: true,
      created: typeof previous.created === 'string' && previous.created ? previous.created : (args.now ?? new Date()).toISOString(),
      dekWrap: sealed.dekWrap
    };
    ({ files } = await sealTreeInPlace({
      root,
      dek,
      storemeta: L.files.storemeta,
      record,
      label: `${username}'s vault '${store}'`,
      sealedFiles: 'refuse'
    }));
  } catch (err) {
    dek?.fill(0);
    // A key must never outlive the vault it was made for: no orphan key.
    if (keysWritten) await fs.remove(keysFile);
    throw err;
  }
  return { dek: dek, files };
}

/** A seal refused for a reason the person can act on; its message is written for them (#3100). */
export class SealRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SealRefusedError';
  }
}

/** `store.json` could not be read as a record, so what the folder says about itself is not known (#3100). */
export class UnreadableStoreMetaError extends SealRefusedError {
  constructor(label: string) {
    super(`${label}: its record of being encrypted cannot be read, so nothing was changed. Ask whoever runs the server to look at it`);
    this.name = 'UnreadableStoreMetaError';
  }
}

/**
 * Seal a shared folder where it stands, with the folder's own key (#3100,
 * epic #3064). The key was made with the folder, wrapped in the shared-folders
 * keys file, so it is given here, and `store.json` carries no `dekWrap`:
 * `{ kind: 'shared-folder', encrypt: true, created }`, `created` kept from
 * the old one when that can be read.
 *
 * The same staging-and-swap as {@link sealStoreInPlace}, with three differences
 * a folder needs:
 *
 * - A file that already opens with the folder key is copied into the staging
 *   folder as it is, ciphertext bytes and all: never left out, never sealed
 *   twice. One sealed with another key refuses the whole folder, naming it.
 * - The folder is scanned before the copy and again before the swap; an added,
 *   changed or deleted file stops the seal with nothing changed.
 * - Writes through the store I/O are refused while it runs (`storeSealLock`).
 *
 * A folder with a key but no `store.json`, or one saying `encrypt: false`, is
 * sealed even with no file in the clear. A `store.json` that cannot be read is
 * refused ({@link UnreadableStoreMetaError}). The caller zeroes `dek`.
 */
export async function sealFolderInPlace(args: {
  pagesDirectory: string;
  owner: string;
  store: string;
  /** The folder's key. Not kept, not zeroed here. */
  dek: Buffer;
  layout?: PrivateStoreLayoutOverrides;
  now?: Date;
}): Promise<{ files: number; kept: number }> {
  const L = resolvePrivateStoreLayout(args.layout);
  const { pagesDirectory, owner, store } = args;
  if (!isValidStoreId(store)) throw new Error(`not a folder name: ${store}`);
  const label = `Shared folder '${store}'`;
  const root = privateStoreRoot(pagesDirectory, owner, store, L);
  if (!beginSeal(root)) throw new SealRefusedError(`${label} is already being encrypted`);
  try {
    const metaFile = storeMetaPath(pagesDirectory, owner, store, L);
    let created: string | undefined;
    if (await fs.pathExists(metaFile)) {
      let raw: unknown;
      try {
        raw = await fs.readJson(metaFile);
      } catch {
        throw new UnreadableStoreMetaError(label);
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new UnreadableStoreMetaError(label);
      const previous = (raw as { created?: unknown }).created;
      if (typeof previous === 'string' && previous) created = previous;
    }
    // A folder made with its key whose place was never written has nothing in it: it still gets its store.json.
    await fs.ensureDir(root);
    return await sealTreeInPlace({
      root,
      dek: args.dek,
      storemeta: L.files.storemeta,
      record: { kind: 'shared-folder', encrypt: true, created: created ?? (args.now ?? new Date()).toISOString() },
      label,
      sealedFiles: 'keep-if-opens'
    });
  } finally {
    endSeal(root);
  }
}

/** What the scan of a folder holds for one path: a folder, or a file's size and modified time. */
type TreeEntry = { dir: true } | { dir: false; size: number; mtimeMs: number };

/**
 * Every path under `root` but its top-level `store.json`, with what changes
 * when someone writes it: a file's size and modified time, a folder's
 * presence. The relative-path set is part of the answer, so an added or
 * deleted file shows as well as a changed one (#3100).
 */
async function scanTree(root: string, storemeta: string): Promise<Map<string, TreeEntry>> {
  const out = new Map<string, TreeEntry>();
  for (const ent of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
    const full = path.join(ent.parentPath, ent.name);
    const rel = path.relative(root, full);
    if (ent.isDirectory()) {
      out.set(rel, { dir: true });
    } else if (ent.isFile()) {
      if (rel === storemeta) continue;
      const st = await fs.stat(full);
      out.set(rel, { dir: false, size: st.size, mtimeMs: st.mtimeMs });
    }
  }
  return out;
}

/** The first difference between two scans, in words, or null when they agree. */
function firstDifference(before: Map<string, TreeEntry>, after: Map<string, TreeEntry>): string | null {
  for (const [rel, was] of before) {
    const now = after.get(rel);
    if (!now) return `${rel} was removed`;
    if (was.dir !== now.dir || (!was.dir && !now.dir && (was.size !== now.size || was.mtimeMs !== now.mtimeMs))) return `${rel} was changed`;
  }
  for (const rel of after.keys()) if (!before.has(rel)) return `${rel} was added`;
  return null;
}

/**
 * The copy, seal and swap both seals share (#3089, #3100). Every file under
 * `root` but `store.json` goes sealed with `dek` into a sibling
 * `{root}.sealing-*` folder on the same filesystem; `record` is written there
 * as `store.json`, last; the folder is scanned again and must match the first
 * scan; then the swap: `root` to `{root}.pre-seal-*`, the staging folder to
 * `root`, the first rename undone if the second fails. The pre-seal copy is
 * removed once the sealed folder is in place. A failure before the swap
 * removes the staging folder and leaves `root` as it was.
 *
 * `sealedFiles`: a file that is already sealed is refused (`refuse`, a vault's
 * rule) or, when it opens with `dek`, copied byte for byte (`keep-if-opens`;
 * one that does not open is refused).
 */
async function sealTreeInPlace(args: {
  root: string;
  dek: Buffer;
  storemeta: string;
  record: object;
  label: string;
  sealedFiles: 'refuse' | 'keep-if-opens';
}): Promise<{ files: number; kept: number }> {
  const { root, dek, storemeta, label } = args;
  const stamp = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const staging = `${root}.sealing-${stamp}`;
  const backup = `${root}.pre-seal-${stamp}`;
  let files = 0;
  let kept = 0;
  try {
    const toIO = sealedFileIO(dek);
    await fs.ensureDir(staging);
    const first = await scanTree(root, storemeta);
    for (const [rel, entry] of first) {
      const target = path.join(staging, rel);
      if (entry.dir) {
        await fs.ensureDir(target); // an empty folder (an empty trash, say) is kept as it was
        continue;
      }
      let bytes: Buffer;
      try {
        bytes = await PLAIN_FILE_IO.readBytes(path.join(root, rel));
      } catch (err) {
        // Deleted after the first scan: the same answer the second scan would give.
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new SealRefusedError(`${label} changed while it was being encrypted (${rel} was removed), so nothing was changed. Try again`);
        throw err;
      }
      if (isSealedBytes(bytes)) {
        // Sealing it again would wrap it in a second key.
        if (args.sealedFiles === 'refuse') throw new Error(`${label}: ${rel} is already encrypted; nothing was changed`);
        try {
          openBytes(dek, bytes);
        } catch {
          throw new SealRefusedError(`${label}: ${rel} is encrypted with a different key, so the folder was not encrypted; nothing was changed`);
        }
        await fs.ensureDir(path.dirname(target));
        await writeFileAtomic(target, bytes);
        kept++;
        continue;
      }
      await fs.ensureDir(path.dirname(target));
      await toIO.writeBytes(target, bytes);
      files++;
    }
    await writeFileAtomic(path.join(staging, storemeta), JSON.stringify(args.record), 'utf8', { mode: secretFileMode(), fsync: true });

    // Someone may have written while the copy ran: any difference stops the seal.
    const changed = firstDifference(first, await scanTree(root, storemeta));
    if (changed) throw new SealRefusedError(`${label} changed while it was being encrypted (${changed}), so nothing was changed. Try again`);

    // The swap: both renames on the same filesystem, the second undone if it fails.
    await fs.rename(root, backup);
    try {
      await fs.rename(staging, root);
    } catch (err) {
      await fs.rename(backup, root);
      throw err;
    }
  } catch (err) {
    await fs.remove(staging);
    throw err;
  }
  // The sealed folder is in place; the plaintext copy goes now, in the same call.
  await fs.remove(backup);
  return { files, kept };
}

/**
 * Clear what a seal that was cut short leaves beside a folder, at start
 * (#3100). It never costs the only copy:
 *
 * - `{folder}.sealing-*` is a half-written staging folder: removed, always.
 * - `{folder}.pre-seal-*` is the original, moved aside for the swap. When
 *   `{folder}` is there the swap finished and the copy is stale: removed.
 *   When it is not, the process stopped between the two renames and this copy
 *   is all that is left: it is put back as `{folder}` (the newest, if there
 *   are several; the older ones are then stale).
 *
 * Run once at start, before anything seals. A leftover that cannot be handled
 * is logged and left alone; this never throws.
 */
export async function sweepSealLeftovers(
  pagesDirectory: string,
  layout: PrivateStoreLayout
): Promise<{ removed: string[]; restored: string[] }> {
  const removed: string[] = [];
  const restored: string[] = [];
  const leftover = /^(.+)\.(sealing|pre-seal)-(.+)$/;
  for (const owner of await listPrivateOwners(pagesDirectory, layout)) {
    const dir = privateUserDir(pagesDirectory, owner, layout);
    let entries: fs.Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const preSeals = new Map<string, Array<{ name: string; at: number }>>();
    for (const ent of entries) {
      const m = ent.isDirectory() ? leftover.exec(ent.name) : null;
      if (!m || !isValidStoreId(m[1])) continue;
      try {
        if (m[2] === 'sealing') {
          await fs.remove(path.join(dir, ent.name));
          removed.push(ent.name);
        } else {
          const list = preSeals.get(m[1]) ?? [];
          list.push({ name: ent.name, at: Number(m[3].split('-')[1]) || 0 });
          preSeals.set(m[1], list);
        }
      } catch (err) {
        logger.warn(`[seal-sweep] ${owner}: could not remove ${ent.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    for (const [base, list] of preSeals) {
      list.sort((a, b) => b.at - a.at);
      try {
        if (!await fs.pathExists(path.join(dir, base))) {
          await fs.rename(path.join(dir, list[0].name), path.join(dir, base));
          restored.push(base);
          logger.warn(`[seal-sweep] ${owner}/${base} was missing, and the copy kept for its encryption was put back: the process stopped part way (#3100)`);
          list.shift();
        }
        for (const old of list) {
          await fs.remove(path.join(dir, old.name));
          removed.push(old.name);
        }
      } catch (err) {
        logger.warn(`[seal-sweep] ${owner}/${base}: could not clear what an encryption left: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  if (removed.length > 0 || restored.length > 0) {
    logger.info(`[seal-sweep] cleared ${removed.length} leftover folder(s) of an encryption that was cut short, put back ${restored.length} (#3100)`);
  }
  return { removed, restored };
}
