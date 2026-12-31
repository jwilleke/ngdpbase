/**
 * The instance `.env` in a backup, and its staged restore (#1876, operator
 * plan "one thing to save", 2026-10-20).
 *
 * `<FAST_STORAGE>/.env` holds the keys the site made for itself and the ones
 * the operator put there: the database key, the credentials key, the session
 * secret, the OpenID Connect keys, mail and add-on secrets. A backup carries
 * it, encrypted under the backup key, __without the backup key's own line__:
 * that one key is what the operator saves off the server, and a backup that
 * held it would hold the key to itself.
 *
 * A restore stages it as `<FAST_STORAGE>/.env.staged` with the rest of the
 * site restore. It is applied at the very start of the process
 * (`bootstrap-env.ts`), before the file is loaded, because every key in it is
 * read from the environment from then on. Three lines are always kept from the
 * live file, never taken from the backup:
 *
 * - `NGDPBASE_BACKUP_KEY` — the key this site's backups are made under;
 * - `NGDPBASE_DATABASE_KEY` — the restored databases are staged under the
 *   site's own database key (`DatabaseManager.restore`), so the key they open
 *   with is the live one;
 * - `NGDPBASE_DATABASE_KEY_NEXT` — the new key a staged key change was made
 *   for (#3165): the start still needs it, and a backup never carries it.
 *
 * Everything here is synchronous and depends on nothing but the filesystem:
 * it runs before the logger, the configuration or any manager exists.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { BACKUP_KEY_ENV } from './backupKey.js';
import { DATABASE_KEY_ENV, DATABASE_KEY_NEXT_ENV } from './databaseKey.js';
import { configFilePaths, readConfigFilesSync } from './configFiles.js';
import { applyPartAtStart, gatePart, SITE_RESTORE_MANIFEST_KEY, stagedPathFor } from './siteRestore.js';
import { secretFileMode, shareWithGroup } from './secretFileMode.js';

/** The part's name in the site restore manifest: BackupManager owns the `.env` part. */
export const INSTANCE_ENV_PART = 'BackupManager';

/** The lines a restore keeps from the live file, never from the backup: the backup key, the database key and the pending new database key (#3165). */
export const KEPT_ON_RESTORE: readonly string[] = [BACKUP_KEY_ENV, DATABASE_KEY_ENV, DATABASE_KEY_NEXT_ENV];

/** The instance `.env`: the one file ngdpbase writes generated secrets into (#1194). */
export function instanceEnvPath(instanceDataDir: string): string {
  return path.join(instanceDataDir, '.env');
}

/**
 * The names the instance `.env` sets, sorted, read the way the boot loads it
 * (`dotenv.parse`, `bootstrap-env.ts`): never a value (#1976).
 */
export function envKeyNames(content: string): string[] {
  return Object.keys(dotenv.parse(content)).sort();
}

/**
 * One `.env` line setting `name` to `value` (#2134): unquoted, or quoted only
 * when it must be, so the boot's reader (`dotenv.parse`) reads `value` back
 * exactly. Throws for a value no single line can carry.
 */
export function envFileLine(name: string, value: string): string {
  for (const form of [value, `'${value}'`, `"${value}"`, `\`${value}\``]) {
    const line = `${name}=${form}`;
    if (dotenv.parse(line)[name] === value) return line;
  }
  throw new Error(`${name} cannot be written as one .env line`);
}

/** A short fingerprint of a set of `.env` names (#1976): the first 16 hex digits of a SHA-256 of the sorted names, one per line. */
export function envKeyNamesFingerprint(names: readonly string[]): string {
  return createHash('sha256').update([...names].sort().join('\n')).digest('hex').slice(0, 16);
}

function assigns(line: string, names: readonly string[]): boolean {
  const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
  return m !== null && names.includes(m[1]);
}

/** The file without any line assigning one of `names`. */
export function withoutAssignments(content: string, names: readonly string[]): string {
  return content.split('\n').filter((line) => !assigns(line, names)).join('\n');
}

/** What goes into a backup: the file without the backup key's line and the pending new database key's (#3165: under the backup key, a leak of that key would give up the new database key). */
export function envForBackup(content: string): string {
  return withoutAssignments(content, [BACKUP_KEY_ENV, DATABASE_KEY_NEXT_ENV]);
}

/**
 * The file a restore puts in place: the backup's, without the kept names,
 * then the live file's lines for them (a name the live file does not set
 * stays unset).
 */
export function mergeRestoredEnv(restored: string, live: string, restoreDatabaseKey = false): string {
  // #3401: a site with no database key of its own takes the backup's.
  const takeDatabaseKey = restoreDatabaseKey && !dotenv.parse(live)[DATABASE_KEY_ENV] && Boolean(dotenv.parse(restored)[DATABASE_KEY_ENV]);
  const keeping = takeDatabaseKey ? KEPT_ON_RESTORE.filter((name) => name !== DATABASE_KEY_ENV) : KEPT_ON_RESTORE;
  const kept = live.split('\n').filter((line) => assigns(line, keeping));
  const body = withoutAssignments(restored, keeping).replace(/\n*$/, '\n');
  return kept.length === 0 ? body : `${body}# Kept from this site when a backup was restored (#1876): the backup key, the database key the restored databases were staged under, and the pending new database key.\n${kept.join('\n')}\n`;
}

/**
 * The site restore manifest's path, read before the configuration exists:
 * `ngdpbase.backup.restore-manifest` from the custom file, else the shipped
 * default, with `${FAST_STORAGE}` (and `./data`) resolved to the instance data
 * folder and `${SLOW_STORAGE}` to its variable — as `getResolvedDataPath`
 * resolves it once the configuration is loaded.
 */
export function siteRestoreFileAtBoot(instanceDataDir: string, env: Record<string, string | undefined> = process.env, cwd: string = process.cwd()): string {
  let value = '${FAST_STORAGE}/site-restore.json';
  try {
    const files = readConfigFilesSync(configFilePaths({ ...env, FAST_STORAGE: instanceDataDir }, cwd));
    const configured = files.customConfig[SITE_RESTORE_MANIFEST_KEY] ?? files.defaultConfig?.[SITE_RESTORE_MANIFEST_KEY];
    if (typeof configured === 'string' && configured.trim()) value = configured.trim();
  } catch { /* a configuration that can't be read: the default, as the boot will find out itself */ }
  const resolved = value
    .replace(/^\$\{(FAST_STORAGE|INSTANCE_DATA_FOLDER)\}/, instanceDataDir)
    .replace(/^\$\{SLOW_STORAGE\}/, env.SLOW_STORAGE ?? instanceDataDir)
    .replace(/^\.\/data(?=\/|$)/, instanceDataDir);
  return resolved.includes('${') ? path.join(instanceDataDir, path.basename(resolved)) : resolved;
}

export { recordEnvOverridesAtStart } from './siteRestore.js';

export interface EnvRestoreOutcome {
  /** The file before and after, when the restore was applied: the boot reloads the environment from them. */
  applied?: { before: string; after: string; restored?: string };
  refused?: string;
}

/**
 * Put a staged `.env` in place at the start of the process, when the whole
 * site restore is there to apply (`siteRestore.ts`). The live file is kept as
 * `.env.pre-restore`; the kept lines are carried over first. Null when there
 * is nothing to do.
 */
export function applyInstanceEnvAtStart(instanceDataDir: string, siteFile: string): EnvRestoreOutcome | null {
  const live = instanceEnvPath(instanceDataDir);
  const staged = stagedPathFor(live);
  const gate = gatePart(siteFile, INSTANCE_ENV_PART);
  const before = existsSync(live) ? readFileSync(live, 'utf8') : '';
  let restoredFromBackup: string | undefined;
  if (gate.decision === 'apply' && gate.part.swaps.length === 1 && path.resolve(gate.part.swaps[0].live) === path.resolve(live) && existsSync(staged)) {
    restoredFromBackup = readFileSync(staged, 'utf8');
    writeFileSync(staged, mergeRestoredEnv(restoredFromBackup, before, gate.manifest.restoreDatabaseKey === true), { mode: secretFileMode() });
    shareWithGroup(staged, 'file');
  }
  const outcome = applyPartAtStart(siteFile, INSTANCE_ENV_PART, {
    allowed: (swap) => path.resolve(swap.live) === path.resolve(live),
    strays: () => (existsSync(staged) ? [staged] : [])
  });
  if (!outcome) return null;
  if (outcome.refused) return { refused: outcome.refused };
  return { applied: { before, after: existsSync(live) ? readFileSync(live, 'utf8') : '', restored: restoredFromBackup } };
}

/**
 * Put a staged custom config (app-custom-config.json) in place at the very
 * start, before the configuration is read (#3400). The manifest is located
 * from the custom config as it is now, which is where the restore was staged,
 * so this runs before the swap. Null when there was nothing to do.
 */
export function applyStagedCustomConfigAtStart(customConfigPath: string, siteFile: string): { applied: Array<{ live: string; kept: string }>; refused?: string } | null {
  const live = path.resolve(customConfigPath);
  const staged = stagedPathFor(live);
  return applyPartAtStart(siteFile, 'ConfigurationManager', {
    allowed: (swap) => path.resolve(swap.live) === live,
    strays: () => (existsSync(staged) ? [staged] : [])
  });
}

/**
 * #3401: the names whose restored values the host overrides. The ambient
 * environment (Kubernetes Secrets, or values a launcher exported, including
 * root .env values server.sh sourced) wins over the instance .env. Only names
 * are returned, each with where it comes from; never a value.
 */
export function envOverrides(restored: string, effective: Record<string, string | undefined>, ambientNames: ReadonlySet<string>, rootEnv: Record<string, string> = {}): string[] {
  const out: string[] = [];
  for (const [name, value] of Object.entries(dotenv.parse(restored)).sort(([a], [b]) => a.localeCompare(b))) {
    // The backup key is this site's own and is never in a backup.
    if (name === BACKUP_KEY_ENV) continue;
    if (ambientNames.has(name)) {
      if (effective[name] !== value) {
        const fromRoot = Object.hasOwn(rootEnv, name) && rootEnv[name] === effective[name];
        out.push(name + (fromRoot ? ' (root .env)' : ' (process environment)'));
      }
    }
  }
  return out;
}
