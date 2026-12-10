/**
 * Files that hold secrets are owner-only (#1560).
 *
 * The user store (password hashes), the credentials store, the instance
 * `.env` and backups were written with the process's default mode, which on
 * most systems is world-readable (`-rw-r--r--`). They are written `0600` in
 * `0700` directories now, and at boot an existing file is checked:
 *
 * - wider than `0600` — tightened, and said so;
 * - owned by another account than the server runs as — the boot refuses,
 *   naming both, since the server could neither secure nor safely trust it.
 *
 * The instance `.env` alone is `0640` (#2690), set on every start. Where the
 * data folder is shared with its group, the user store folder takes its group
 * mode and the sign-in record is `0640` (#2746); the files in that folder stay `0600`.
 *
 * No UID is configured anywhere: the mode is set on write, so the owner is
 * whoever runs the server (a login, `node` in the image, the pod's user).
 * Permissions keep out other local accounts and processes, not root; anyone
 * with root, the disk or a backup is outside what they protect against —
 * backup encryption, an optional setting still to be built (#1561), is for that.
 */
import fs from 'node:fs';
import path from 'node:path';

export const SECRET_FILE_MODE = 0o600;
/**
 * The instance `.env` is the one exception (#2690): group-readable, so an
 * operator in the service account's group can run `server.sh update all`
 * without sudo. Never group-writable and never any access for others.
 */
export const ENV_FILE_MODE = 0o640;
export const SECRET_DIR_MODE = 0o700;
/** A record in a data folder shared with its group that operators need to read (#2746). */
export const GROUP_READ_FILE_MODE = 0o640;

/** The server's own UID, or null where the platform has none (Windows). */
function ownUid(): number | null {
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

/**
 * The mode a folder inside `dataDir` takes when the instance runs with a shared
 * group (#2746): `dataDir` itself is group rwx, as the service-account setup
 * makes it (docs/installation/bare-metal-service-account.md). Group rwx, plus
 * `dataDir`'s setgid bit, so a new entry keeps the group. Null for a
 * single-account install, a platform with no modes, or a folder that can't be read.
 */
export function groupSharedDirMode(dataDir: string): number | null {
  if (ownUid() === null) return null;
  try {
    const st = fs.statSync(dataDir);
    return (st.mode & 0o070) === 0o070 ? 0o770 | (st.mode & 0o2000) : null;
  } catch {
    return null;
  }
}

/**
 * The user store folder (#2746). Owner-only, as `ensureSecretDir`, unless the
 * folder holding it is shared with its group: then it takes that folder's
 * group mode, so a group member can manage the folder without sudo. The
 * files in it keep their own owner-only check; group write on the folder never
 * reaches them. Returns a line to log when it changed the mode or could not.
 */
export function ensureUserStoreDir(dir: string): string | null {
  const shared = groupSharedDirMode(path.dirname(path.resolve(dir)));
  if (shared === null) return ensureSecretDir(dir);
  fs.mkdirSync(dir, { recursive: true, mode: shared & 0o777 });
  try {
    const before = fs.statSync(dir).mode & 0o7777;
    if (before === shared) return null;
    fs.chmodSync(dir, shared);
    return `🔐 Set ${dir} from ${before.toString(8)} to ${shared.toString(8)}: its data folder is shared with the group (#2746)`;
  } catch (err) {
    return `Could not set ${dir} to ${shared.toString(8)} (${(err as Error).message}); its filesystem may not support permissions (#2746)`;
  }
}

/**
 * Check an existing secret file at boot. Missing is fine (it is created
 * owner-only on first write). Returns a line to log when it was tightened.
 * Throws, naming both UIDs, when another account owns it. With `mode` the file
 * is set to exactly that (the instance `.env`, `ENV_FILE_MODE`); without it
 * anything with group or other access is cut to `SECRET_FILE_MODE`.
 */
export function secureExistingSecretFile(file: string, mode?: number): string | null {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  const uid = ownUid();
  if (uid !== null && st.uid !== uid) {
    throw new Error(
      `Refusing to start: ${file} holds secrets and is owned by UID ${st.uid}, but the server runs as UID ${uid}. ` +
      'Give it to the server\'s account (chown) or start the server as its owner (#1560).'
    );
  }
  const before = (st.mode & 0o777).toString(8);
  if (mode !== undefined) {
    if ((st.mode & 0o777) === mode) return null;
    fs.chmodSync(file, mode);
    return `🔐 Set ${file} from ${before} to ${mode.toString(8)}: it holds secrets, group-readable (#2690)`;
  }
  if ((st.mode & 0o077) === 0) return null;
  fs.chmodSync(file, SECRET_FILE_MODE);
  return `🔐 Tightened ${file} from ${before} to 600: it holds secrets (#1560)`;
}

/**
 * Make a directory holding secrets owner-only, creating it when absent.
 * Best effort on a filesystem that does not honour modes (an SMB share):
 * returns a warning instead of failing, since refusing to write a backup
 * over it would be worse than writing it with the share's permissions.
 */
export function ensureSecretDir(dir: string): string | null {
  fs.mkdirSync(dir, { recursive: true, mode: SECRET_DIR_MODE });
  try {
    const st = fs.statSync(dir);
    if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, SECRET_DIR_MODE);
    return null;
  } catch (err) {
    return `Could not make ${dir} owner-only (${(err as Error).message}); its filesystem may not support permissions (#1560)`;
  }
}

/**
 * Whether a folder holding secrets is closed to every other account. Read from
 * the folder itself: a share that ignores `chmod` (an SMB share) keeps its own
 * permissions, and this says so. Null where the platform has no such modes
 * (Windows) or the folder can't be read.
 */
export function secretDirIsOwnerOnly(dir: string): boolean | null {
  if (ownUid() === null) return null;
  try {
    return (fs.statSync(dir).mode & 0o077) === 0;
  } catch {
    return null;
  }
}

/** After writing a secret file directly (not through writeFileAtomic's mode), make it owner-only. */
export function chmodSecretFile(file: string): string | null {
  try {
    fs.chmodSync(file, SECRET_FILE_MODE);
    return null;
  } catch (err) {
    return `Could not make ${file} owner-only (${(err as Error).message}); its filesystem may not support permissions (#1560)`;
  }
}
