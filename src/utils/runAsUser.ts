/**
 * The user the server runs as is a setting: PUID / PGID (#1693).
 *
 * Operator decision (2026-10-08): both are REQUIRED — the server refuses to
 * start without them, and it never runs as root. The standard default,
 * 1000:1000, ships in `.env.example`, the Compose file and the Kubernetes
 * example, so following the docs gives a non-root user and removing the lines
 * gives a refusal rather than root.
 *
 * One mechanism for every deployment, run by `bootstrap-env.ts` straight after
 * it loads the environment and the `.env` files, before anything is written:
 *
 * - Started as root (a plain `docker run`, a pod without `runAsUser`): make
 *   the instance data folder (`FAST_STORAGE`) belong to PUID:PGID if it does
 *   not already, then switch the process to that user and group. This is the
 *   LinuxServer.io pattern, done in the app so it is the same everywhere.
 * - Already non-root (Compose `user:`, Kubernetes `runAsUser`, bare metal): it
 *   cannot switch, so it must already BE PUID:PGID, or it refuses and says
 *   what to set. Except (#2693): when PUID/PGID come only from the instance
 *   `.env`, a mismatch is a warning and it starts as the user it is. That file
 *   is the service user's own (0640, no group write), so the operator
 *   restarting it often cannot correct it, and a value set only there is not a
 *   request from whoever started the server.
 *
 * One more exception (#2917), for an offline repair script only: run by a
 * member of the PUID:PGID group, with the script's own opt-in
 * (`src/utils/offlineRun.ts`, `--as-group-member --apply`), a mismatch is a
 * warning. The server never sets the opt-in, so it still refuses. Root and
 * PUID/PGID of 0 still refuse, and an account outside the group does too.
 *
 * `SLOW_STORAGE` is never re-owned — it can be a NAS holding tens of thousands
 * of files — only checked, after the switch, for being writable.
 *
 * On a platform with no user ids (Windows) none of this applies.
 */
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { REQUIRED_SETTINGS_HELP } from './requiredSettings.js';

/** What the run-as step needs from the process; the real one in production, a stand-in in tests. */
export interface ProcessIds {
  getuid(): number;
  getgid(): number;
  setuid(id: number): void;
  setgid(id: number): void;
  setgroups?(groups: number[]): void;
  /** The supplementary groups; absent where the platform cannot list them. */
  getgroups?(): number[];
}

export interface RunAsResult {
  uid: number;
  gid: number;
  /** Lines worth logging: a switch, a re-owned folder, an ownership change that could not be made. */
  notes: string[];
  /** True when an offline script run by a member of the PUID:PGID group was let through (#2917). */
  groupMemberRun?: boolean;
}

const HOW_TO_SET = 'Set PUID and PGID (in .env, or the container\'s environment) to the user the server runs as — the standard default is PUID=1000 and PGID=1000 (#1693). ' + REQUIRED_SETTINGS_HELP;

/** Parse one id variable: a whole number, never 0 (root). */
function idFrom(env: NodeJS.ProcessEnv, name: 'PUID' | 'PGID'): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') {
    throw new Error(`Refusing to start: ${name} is not set. ${HOW_TO_SET}`);
  }
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`Refusing to start: ${name}='${raw}' is not a numeric id. ${HOW_TO_SET}`);
  }
  const id = Number(raw.trim());
  if (id === 0) {
    throw new Error(`Refusing to start: ${name}=0 is root, and ngdpbase never runs as root. ${HOW_TO_SET}`);
  }
  return id;
}

/**
 * `envFile` when it is the only source of PUID and PGID (#2693): neither was
 * in the process environment before the `.env` files were loaded, and the file
 * sets both. Otherwise undefined: a value the launcher set is a request.
 */
export function runAsIdsFile(ambientNames: ReadonlySet<string>, envFile: string): string | undefined {
  if (ambientNames.has('PUID') || ambientNames.has('PGID')) return undefined;
  let parsed: Record<string, string>;
  try {
    parsed = dotenv.parse(fs.readFileSync(envFile));
  } catch {
    return undefined;
  }
  return parsed.PUID !== undefined && parsed.PGID !== undefined ? envFile : undefined;
}

/** What one walk of the data folder did (#1695). */
export interface HandOver {
  /** Entries whose owner was changed to uid:gid. */
  changed: number;
  /** Entries that could not be changed, with why: a read-only mount, an owner-mapping filesystem. */
  failed: Array<{ path: string; code: string }>;
}

/**
 * Give every entry under `dir` (and `dir`) to uid:gid, without following links
 * (#1695). Visits the whole tree whatever happens: an entry that cannot be
 * changed (a read-only ConfigMap file mounted inside the folder, a file on a
 * filesystem that maps owners itself) is recorded and skipped, never the end
 * of the walk. Only entries not already uid:gid are changed, so a second
 * start after a finished hand-over only reads owners.
 */
export function handOverTree(dir: string, uid: number, gid: number, out: HandOver = { changed: 0, failed: [] }): HandOver {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch (err) {
    out.failed.push({ path: dir, code: (err as NodeJS.ErrnoException).code ?? (err as Error).message });
    return out;
  }
  if (st.uid !== uid || st.gid !== gid) {
    try {
      fs.lchownSync(dir, uid, gid);
      out.changed++;
    } catch (err) {
      out.failed.push({ path: dir, code: (err as NodeJS.ErrnoException).code ?? (err as Error).message });
    }
  }
  if (st.isDirectory()) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch (err) {
      out.failed.push({ path: dir, code: (err as NodeJS.ErrnoException).code ?? (err as Error).message });
    }
    for (const name of names) handOverTree(path.join(dir, name), uid, gid, out);
  }
  return out;
}

/** How many failed entries a note names before it says "and N more". */
const FAILED_SHOWN = 5;

/**
 * Become the configured run-as user, or refuse (#1693).
 *
 * @param env       - the environment, after the `.env` files are applied
 * @param dataDir   - the instance data folder (FAST_STORAGE), re-owned when started as root
 * @param slowDir   - SLOW_STORAGE, checked for writability after the switch when it exists
 * @param ids       - the process's id calls (defaults to the real process)
 * @param idsFile   - the `.env` PUID/PGID came from alone (`runAsIdsFile`); a
 *   non-root process that is not PUID:PGID then warns and runs as itself (#2693)
 * @param groupMemberRun - an offline script's opt-in (#2917): a non-root process
 *   that is not PUID:PGID but belongs to group PGID warns and runs as itself
 * @throws when PUID/PGID are missing or invalid, when a non-root process is not
 *   PUID:PGID and they were not from `idsFile`, or when SLOW_STORAGE is not
 *   writable as the user it runs as
 */
export function becomeRunAsUser(
  env: NodeJS.ProcessEnv,
  dataDir: string,
  slowDir: string | undefined,
  ids: ProcessIds | null = typeof process.getuid === 'function' ? (process as unknown as ProcessIds) : null,
  idsFile?: string,
  groupMemberRun = false
): RunAsResult | null {
  if (!ids) return null; // no user ids on this platform
  let uid = idFrom(env, 'PUID');
  let gid = idFrom(env, 'PGID');
  const notes: string[] = [];
  let groupMemberRunResult = false;

  if (ids.getuid() === 0) {
    const data = path.resolve(dataDir);
    fs.mkdirSync(data, { recursive: true });
    // #1695: the whole tree, every start as root. Deciding by the top folder
    // alone meant one interrupted hand-over (top folder already PUID:PGID,
    // everything below still root's) was never finished, and the server
    // crash-looped on the first file it could not read.
    const result = handOverTree(data, uid, gid);
    if (result.changed > 0) {
      notes.push(`🔐 Gave ${result.changed} entr${result.changed === 1 ? 'y' : 'ies'} under ${data} to ${uid}:${gid}, the configured run-as user (#1693)`);
    }
    if (result.failed.length > 0) {
      const shown = result.failed.slice(0, FAILED_SHOWN).map((f) => `${f.path} (${f.code})`).join(', ');
      const more = result.failed.length > FAILED_SHOWN ? `, and ${result.failed.length - FAILED_SHOWN} more` : '';
      notes.push(`⚠️  Could not give ${result.failed.length} entr${result.failed.length === 1 ? 'y' : 'ies'} under ${data} to ${uid}:${gid}: ${shown}${more}. ` +
        `Usually a read-only mount or a filesystem that maps owners itself; anything ${uid}:${gid} cannot read will fail later (#1695)`);
    }
    ids.setgroups?.([gid]);
    ids.setgid(gid);
    ids.setuid(uid);
    notes.push(`👤 Running as ${uid}:${gid} (PUID/PGID), switched from root (#1693)`);
  } else if ((ids.getuid() !== uid || ids.getgid() !== gid) && groupMemberRun) {
    // #2917: an offline script, run by someone in the site's group. It stays
    // itself; the group is what lets it read and write the site's files.
    const groups = [ids.getgid(), ...(ids.getgroups?.() ?? [])];
    if (!groups.includes(gid)) {
      throw new Error(
        `Refusing to start: running as ${ids.getuid()}:${ids.getgid()}, which is not a member of group ${gid} (PGID), so it cannot run as an offline script for this site (#2917). ` +
        `Run it as a member of group ${gid}, or start it as ${uid}:${gid}. ${REQUIRED_SETTINGS_HELP}`
      );
    }
    notes.push(`⚠️  Offline script: running as ${ids.getuid()}:${ids.getgid()} (member of group ${gid}), but PUID/PGID say ${uid}:${gid}; ` +
      `continuing as ${ids.getuid()}:${ids.getgid()}. New files get mode 660 in group ${gid}, owned by ${ids.getuid()} (#2917)`);
    uid = ids.getuid();
    gid = ids.getgid();
    groupMemberRunResult = true;
  } else if ((ids.getuid() !== uid || ids.getgid() !== gid) && idsFile) {
    notes.push(`⚠️  ${idsFile} says PUID=${uid} PGID=${gid} (${uid}:${gid}), but the server is running as ${ids.getuid()}:${ids.getgid()}; ` +
      `continuing as ${ids.getuid()}:${ids.getgid()}. Set PUID=${ids.getuid()} and PGID=${ids.getgid()} in that file (#2693)`);
    uid = ids.getuid();
    gid = ids.getgid();
  } else if (ids.getuid() !== uid || ids.getgid() !== gid) {
    throw new Error(
      `Refusing to start: running as ${ids.getuid()}:${ids.getgid()}, but PUID/PGID say ${uid}:${gid}. ` +
      `Start the server as ${uid}:${gid}, or set PUID=${ids.getuid()} and PGID=${ids.getgid()} (#1693). ${REQUIRED_SETTINGS_HELP}`
    );
  }

  if (slowDir) {
    const slow = path.resolve(slowDir);
    if (fs.existsSync(slow)) {
      try {
        fs.accessSync(slow, fs.constants.W_OK);
      } catch {
        throw new Error(`Refusing to start: ${slow} (SLOW_STORAGE) is not writable as ${uid}:${gid}. Give it to that user, or set PUID/PGID to its owner (#1693).`);
      }
    }
  }
  return { uid, gid, notes, ...(groupMemberRunResult ? { groupMemberRun: true } : {}) };
}
