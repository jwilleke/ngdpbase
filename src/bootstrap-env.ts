/**
 * @file src/bootstrap-env.ts
 * @description Loads `.env` into process.env before anything else runs.
 *
 * MUST be the first import in the entry point. ES module imports are hoisted
 * and evaluated in order, so a side-effecting module imported first is the
 * only reliable way to populate the environment ahead of every other module's
 * top-level code. Calling `dotenv.config()` inline in app.ts would run AFTER
 * all of its imports had already been evaluated.
 *
 * Why this exists: `server.sh` sources .env with `set -a`, so direct installs
 * have always had it. Containers never did — the image runs
 * `node dist/src/app.js` directly and server.sh is not even COPYed in — so a
 * .env on the data volume was silently inert. Env-ref config values such as
 * `"$NGDPBASE_ADMIN_PASSWORD"` could then only be satisfied by a Secret plus
 * an `env:` block in the deployment manifest: the wrong home for application
 * configuration, and a GitOps change to alter. Now `.env` behaves the same
 * however the process is launched.
 *
 * Precedence, highest first:
 *
 *   1. The ambient environment      — Kubernetes `env:`, `PORT=x node …`
 *   2. `<FAST_STORAGE>/.env`        — per-instance, lives on the data volume
 *   3. `<cwd>/.env`                 — repo root
 *
 * The ambient environment wins so that an explicitly-set variable is never
 * silently overridden by a file. This is not a divergence from `server.sh` in
 * practice: it sources both files into the environment *before* node starts,
 * so by the time this runs the ambient values already carry them and there is
 * nothing to conflict with.
 *
 * The per-instance file is applied before the root one so it takes precedence
 * between the two, matching `server.sh`'s sourcing order. Its location can
 * itself be defined in the root file, so that file is parsed (not applied)
 * first purely to discover FAST_STORAGE.
 */

import path from 'path';
import fs from 'fs';
import dotenv from 'dotenv';
import {
  ensureSessionSecret,
  SESSION_SECRET_ENV,
  type SessionSecretOrigin
} from './utils/sessionSecret.js';
import { ensureInstanceEnvSecret, nodeInstanceEnvFs as instanceEnvFs } from './utils/instanceEnvSecret.js';
import { ENV_FILE_MODE, secureExistingSecretFile } from './utils/secretFileMode.js';
import { becomeRunAsUser, runAsIdsFile } from './utils/runAsUser.js';
import { offlineGroupMemberRunAllowed } from './utils/offlineRun.js';
import { CREDENTIALS_KEY_ENV } from './providers/BaseCredentialsProvider.js';
import { BACKUP_KEY_ENV } from './utils/backupKey.js';
import { SHARED_FOLDERS_KEY_ENV } from './utils/sharedFoldersKey.js';
import { applyInstanceEnvAtStart, applyStagedCustomConfigAtStart, envOverrides, recordEnvOverridesAtStart, siteRestoreFileAtBoot } from './utils/instanceEnvBackup.js';
import { setAmbientEnvNames } from './utils/ambientEnv.js';
import { instanceDataLocationRefusal, applyStorageDefaults, resolveInstanceDataFolder, STORAGE_ENV_NAMES, isSet } from './utils/instanceDataLocation.js';
import { configFilePaths } from './utils/configFiles.js';

const rootEnvPath = path.join(process.cwd(), '.env');

// #3038: a blank storage variable is unset. dotenv never overrides a variable that
// exists, so a blank one would hide the value in a `.env` file: drop it first.
for (const name of STORAGE_ENV_NAMES) if (!isSet(process.env[name])) delete process.env[name];

/** The variables set before any `.env` was read (#1876): a restored `.env` never overrides them. */
const ambientEnvNames = new Set(Object.keys(process.env));
setAmbientEnvNames(ambientEnvNames);

/**
 * Where the per-instance .env lives, or undefined when neither FAST_STORAGE nor the
 * legacy INSTANCE_DATA_FOLDER is set anywhere (#3038: no `./data` fallback). Either
 * may be set ambiently or declared in the root .env, so peek at that file without
 * applying it.
 */
function resolveInstanceDataDir(): string | undefined {
  // FAST_STORAGE from either source beats INSTANCE_DATA_FOLDER from either, as in the final environment.
  const ambient = process.env;
  let file: Record<string, string> = {};
  try {
    file = dotenv.parse(fs.readFileSync(rootEnvPath));
  } catch {
    // no root .env
  }
  return resolveInstanceDataFolder({
    FAST_STORAGE: isSet(ambient.FAST_STORAGE) ? ambient.FAST_STORAGE : file.FAST_STORAGE,
    INSTANCE_DATA_FOLDER: isSet(ambient.INSTANCE_DATA_FOLDER) ? ambient.INSTANCE_DATA_FOLDER : file.INSTANCE_DATA_FOLDER
  });
}

// Per-instance first so it beats the root file; neither overrides the
// ambient environment. With no FAST_STORAGE there is no per-instance file to load.
const instanceDirAtStart = resolveInstanceDataDir();
if (instanceDirAtStart) {
  dotenv.config({
    path: path.join(instanceDirAtStart, '.env'),
    quiet: true
  });
}

dotenv.config({ path: rootEnvPath, quiet: true });

/**
 * #3038 (Jim's rules on #1190): a data folder is required, always: refuse when
 * FAST_STORAGE and INSTANCE_DATA_FOLDER are both unset or blank, before anything
 * below re-owns a folder or writes a `.env` secret. Then the defaults:
 * INSTANCE_DATA_FOLDER alone becomes FAST_STORAGE (one deprecation warning), and
 * INSTANCE_DATA_FOLDER and SLOW_STORAGE become FAST_STORAGE when unset, SLOW_STORAGE
 * with one warning.
 */
{
  const refusal = instanceDataLocationRefusal(process.env);
  if (refusal) {
    console.error('🔥🔥🔥 FATAL: ' + refusal);
    process.exit(1);
  }
  const { deprecationWarning, mismatchWarning, warning } = applyStorageDefaults(process.env);
  if (deprecationWarning) console.warn(deprecationWarning);
  if (mismatchWarning) console.warn(mismatchWarning);
  if (warning) console.warn(warning);
}

/** The instance data folder. Safe to call below the refusal: FAST_STORAGE is set there. */
function instanceDataDir(): string {
  return process.env.FAST_STORAGE as string;
}

/**
 * #1693: become the configured run-as user (PUID/PGID) before anything below
 * writes a file — or refuse. Started as root, it re-owns the instance data
 * folder and switches; started as anyone else, it must already be that user,
 * unless the ids came only from the instance `.env` (#2693): then it warns, or
 * it is an offline script a member of the PUID:PGID group opted in (#2917).
 * `src/utils/runAsUser.ts` has the rule.
 */
try {
  const idsFile = runAsIdsFile(ambientEnvNames, path.join(instanceDataDir(), '.env'));
  // SLOW_STORAGE equal to FAST_STORAGE is the folder the run-as step already re-owns: no second check (#3038).
  const slowDir = process.env.SLOW_STORAGE === process.env.FAST_STORAGE ? undefined : process.env.SLOW_STORAGE;
  const runAs = becomeRunAsUser(process.env, instanceDataDir(), slowDir, undefined, idsFile, offlineGroupMemberRunAllowed());
  // #2917: an offline script run by a group member writes what the server can still write:
  // 660 files and 770 folders, the umask 007 the service start applies (docs/installation/bare-metal-service-account.md).
  if (runAs?.groupMemberRun) process.umask(0o007);
  for (const note of runAs?.notes ?? []) console.warn(note);
} catch (err) {
  console.error('🔥🔥🔥 FATAL: ' + (err as Error).message);
  process.exit(1);
}

/**
 * #1876: a staged site restore's `.env` goes in now — after the run-as user is
 * set, before any generated secret is looked for — and the environment is
 * reloaded from it: each variable the old instance file set is replaced by the
 * restored file's, never one set in the ambient environment, and the root
 * `.env` fills what the instance file no longer sets. The live backup,
 * database and pending database key lines are kept (`src/utils/instanceEnvBackup.ts`).
 */
let siteFileBeforeRestore: string | null = null;
try {
  const instanceDir = instanceDataDir();
  // Located from the custom config as it is before any restore, which is
  // where the restore was staged (#3400).
  siteFileBeforeRestore = siteRestoreFileAtBoot(instanceDir);
  const restored = applyInstanceEnvAtStart(instanceDir, siteFileBeforeRestore);
  if (restored?.refused) console.error(`[startup] A staged restore of the instance .env was NOT applied: ${restored.refused} (#1876)`);
  if (restored?.applied) {
    for (const name of Object.keys(dotenv.parse(restored.applied.before))) if (!ambientEnvNames.has(name)) delete process.env[name];
    for (const [name, value] of Object.entries(dotenv.parse(restored.applied.after))) if (!ambientEnvNames.has(name)) process.env[name] = value;
    dotenv.config({ path: rootEnvPath, quiet: true });
    console.warn('[startup] Restore applied: the instance .env from the backup (the previous one is kept as .env.pre-restore; the backup key line and the pending database key line were kept, and this site\'s database key line when it had one) (#1876)');
    // #3401: name what on this host overrides a restored value. Never the values.
    try {
      let rootEnv: Record<string, string> = {};
      try { rootEnv = dotenv.parse(fs.readFileSync(rootEnvPath)); } catch { /* no root .env */ }
      const overrides = envOverrides(restored.applied.after, process.env, ambientEnvNames, rootEnv);
      if (overrides.length > 0) {
        console.warn('[startup] Restore: environment variables on this host override values restored into the instance .env: ' + overrides.join(', ') + ' (#3401)');
        recordEnvOverridesAtStart(siteFileBeforeRestore ?? siteRestoreFileAtBoot(instanceDir), overrides);
      }
    } catch (err) {
      console.warn('[startup] The environment overrides of the restored .env could not be recorded: ' + (err as Error).message);
    }
  }
} catch (err) {
  console.error('🔥🔥🔥 FATAL: the staged restore of the instance .env could not be checked: ' + (err as Error).message);
  process.exit(1);
}

/**
 * #3400: a staged custom config goes in before anything reads it.
 * The manifest is the one the current custom config names, which is where
 * the restore was staged.
 */
try {
  const instanceDir = instanceDataDir();
  const siteFile = siteFileBeforeRestore ?? siteRestoreFileAtBoot(instanceDir);
  const customConfigPath = configFilePaths().customConfigPath;
  const restoredConfig = applyStagedCustomConfigAtStart(customConfigPath, siteFile);
  if (restoredConfig?.refused) console.error('[startup] A staged restore of the custom config was NOT applied: ' + restoredConfig.refused + ' (#3400)');
  else if (restoredConfig && restoredConfig.applied.length > 0) {
    console.warn('[startup] Restore applied: the custom config from the backup (the previous one is kept as *.pre-restore) (#3400)');
  }
} catch (err) {
  console.error('FATAL: the staged restore of the custom config could not be checked: ' + (err as Error).message);
  process.exit(1);
}

/**
 * #1194: `NGDPBASE_SESSION_SECRET` MUST be defined in `.env`. If none of the
 * three sources above supplied it, generate one and backfill the per-instance
 * file, so the rule is true from the second boot on and the first boot never
 * runs on the literal shipped in app-default-config.json.
 *
 * This is the one place ngdpbase writes a `.env`. The `env-keys` comment in
 * app-default-config.json records the exception. A placeholder value, or a
 * file that cannot be appended to, refuses boot here — before the logger
 * exists, so the message goes to stderr.
 */
export let sessionSecretOrigin: SessionSecretOrigin;
try {
  // #1560: the instance .env holds every generated secret. Owned by the account
  // the server runs as — checked before anything reads it. #2690: 640, so an
  // operator in that account's group can read it; nothing for other accounts.
  const tightened = secureExistingSecretFile(path.join(instanceDataDir(), '.env'), ENV_FILE_MODE);
  if (tightened) console.warn(tightened);

  const result = ensureSessionSecret(process.env, instanceDataDir(), instanceEnvFs);
  process.env[SESSION_SECRET_ENV] = result.secret;
  sessionSecretOrigin = result.origin;

  // #1524: the key that signs every credential row; #421 derives the TOTP seed key from it.
  // Generated the same way, so a planted row cannot be signed without it.
  const credentials = ensureInstanceEnvSecret({
    name: CREDENTIALS_KEY_ENV,
    comment: 'Generated by ngdpbase (#1524). Signs every row of the credentials store (passkeys, verified email) so a hand-edited row is rejected. Keep a copy: without it, every credential row is rejected.',
    refusal: (envPath, cause) => new Error(
      `[startup] Refusing to boot: ${CREDENTIALS_KEY_ENV} is not set and it could not be written to ${envPath} ` +
      `(${cause.message}). Make that file writable, or set it yourself: ${CREDENTIALS_KEY_ENV}=$(openssl rand -base64 32) (#1524)`,
      { cause })
  }, process.env, instanceDataDir(), instanceEnvFs);
  process.env[CREDENTIALS_KEY_ENV] = credentials.secret;

  // #1876 ("one thing to save"): every site has a backup key, made the same
  // way. It encrypts every backup; Admin → Backup asks an admin to save it off
  // the server, showing its fingerprint, until one confirms.
  const backupKey = ensureInstanceEnvSecret({
    name: BACKUP_KEY_ENV,
    comment: 'Generated by ngdpbase (#1876). Encrypts every backup. SAVE A COPY OFF THIS SERVER (password manager or paper): it is the one thing a restore on a new server needs, and without it no backup can be read. Admin -> Backup shows its fingerprint.',
    refusal: (envPath, cause) => new Error(
      `[startup] Refusing to boot: ${BACKUP_KEY_ENV} is not set and it could not be written to ${envPath} ` +
      `(${cause.message}). Make that file writable, or set it yourself: ${BACKUP_KEY_ENV}=$(openssl rand -base64 32) (#1876)`,
      { cause })
  }, process.env, instanceDataDir(), instanceEnvFs);
  process.env[BACKUP_KEY_ENV] = backupKey.secret;

  // #2124 (#1775 decision 1): the organization's shared-folders key, made the same way. Every
  // shared folder's own key is wrapped under it; Admin -> Backup asks for it to be saved with .env.
  const sharedFoldersKey = ensureInstanceEnvSecret({
    name: SHARED_FOLDERS_KEY_ENV,
    comment: 'Generated by ngdpbase (#2124). Opens every shared folder: each folder\'s key is wrapped under it. Keep a copy of this file off the server (Admin -> Backup); backups carry it under the backup key.',
    refusal: (envPath, cause) => new Error(
      `[startup] Refusing to boot: ${SHARED_FOLDERS_KEY_ENV} is not set and it could not be written to ${envPath} ` +
      `(${cause.message}). Make that file writable, or set it yourself: ${SHARED_FOLDERS_KEY_ENV}=$(openssl rand -base64 32) (#2124)`,
      { cause })
  }, process.env, instanceDataDir(), instanceEnvFs);
  process.env[SHARED_FOLDERS_KEY_ENV] = sharedFoldersKey.secret;
} catch (err) {
  console.error('🔥🔥🔥 FATAL: ' + (err as Error).message);
  process.exit(1);
}
