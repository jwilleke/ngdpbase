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
 * The instance `.env` alone is `0640` (#2690), set on every start.
 *
 * With `ngdpbase.security.shared-group` on (#2747) they are group read-write
 * instead: files `0660`, directories `2770` (setgid, so a new file takes the
 * directory's group). Boot then cuts only access for others and still refuses
 * a file another account owns. Any member of the group can then replace the
 * user and credentials stores — sign-in data — so it is off by default. The
 * setting is read when the configuration loads; a file written before that
 * (the instance `.env` at bootstrap) gets the owner-only mode.
 *
 * No UID is configured anywhere: the mode is set on write, so the owner is
 * whoever runs the server (a login, `node` in the image, the pod's user).
 * Permissions keep out other local accounts and processes, not root; anyone
 * with root, the disk or a backup is outside what they protect against —
 * backup encryption, an optional setting still to be built (#1561), is for that.
 */
import fs from 'node:fs';

/** The setting that makes secrets group read-write (#2747). */
export const SHARED_GROUP_KEY = 'ngdpbase.security.shared-group';

const OWNER_FILE_MODE = 0o600;
const OWNER_DIR_MODE = 0o700;
const GROUP_FILE_MODE = 0o660;
const GROUP_DIR_MODE = 0o2770;

let sharedGroup = false;

/** Read the shared-group setting; ConfigurationManager calls this each time it loads. */
export function readSharedGroupSetting(getProperty: (key: string, fallback: unknown) => unknown): void {
  sharedGroup = getProperty(SHARED_GROUP_KEY, false) === true;
}

/** Whether the shared-group setting is on, as last read; a worker thread is handed this (#2759). */
export function isSharedGroup(): boolean {
  return sharedGroup;
}

/** The mode for a file that holds secrets: `0600`, or `0660` with the shared-group setting on. */
export function secretFileMode(): number {
  return sharedGroup ? GROUP_FILE_MODE : OWNER_FILE_MODE;
}

/** The mode for a directory that holds secrets: `0700`, or `2770` with the shared-group setting on. */
export function secretDirMode(): number {
  return sharedGroup ? GROUP_DIR_MODE : OWNER_DIR_MODE;
}

/**
 * With the shared-group setting on, set `p` to the group mode exactly: a mode
 * given when a file or directory is made is filtered by the umask, and a new
 * directory does not take setgid from it. Off, nothing: the mode given when it
 * was made is the owner-only one.
 */
export function shareWithGroup(p: string, kind: 'file' | 'dir'): void {
  if (sharedGroup) fs.chmodSync(p, kind === 'dir' ? GROUP_DIR_MODE : GROUP_FILE_MODE);
}

/**
 * The instance `.env` is the one exception (#2690): group-readable, so an
 * operator in the service account's group can run `server.sh update all`
 * without sudo. Never group-writable and never any access for others.
 */
export const ENV_FILE_MODE = 0o640;

/** The server's own UID, or null where the platform has none (Windows). */
function ownUid(): number | null {
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

/**
 * Check an existing secret file at boot. Missing is fine (it is created
 * owner-only on first write). Returns a line to log when it was tightened.
 * Throws, naming both UIDs, when another account owns it. With `mode` the file
 * is set to exactly that (the instance `.env`, `ENV_FILE_MODE`); without it
 * anything with group or other access is cut to `0600`; with the shared-group
 * setting on, only access for others is cut and the group's is kept.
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
  if (sharedGroup) {
    if ((st.mode & 0o007) === 0) return null;
    const next = st.mode & 0o770;
    fs.chmodSync(file, next);
    return `🔐 Tightened ${file} from ${before} to ${next.toString(8)}: it holds secrets, shared with the group only (#2747)`;
  }
  if ((st.mode & 0o077) === 0) return null;
  fs.chmodSync(file, OWNER_FILE_MODE);
  return `🔐 Tightened ${file} from ${before} to 600: it holds secrets (#1560)`;
}

/**
 * Make a directory holding secrets owner-only, creating it when absent.
 * Best effort on a filesystem that does not honour modes (an SMB share):
 * returns a warning instead of failing, since refusing to write a backup
 * over it would be worse than writing it with the share's permissions.
 */
export function ensureSecretDir(dir: string): string | null {
  fs.mkdirSync(dir, { recursive: true, mode: secretDirMode() });
  try {
    const st = fs.statSync(dir);
    if (sharedGroup) shareWithGroup(dir, 'dir');
    else if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, OWNER_DIR_MODE);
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
    fs.chmodSync(file, secretFileMode());
    return null;
  } catch (err) {
    return `Could not make ${file} owner-only (${(err as Error).message}); its filesystem may not support permissions (#1560)`;
  }
}
