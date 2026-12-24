/**
 * Boot-time storage rules (#3038, Jim's rules on #1190, and his 2026-12-24
 * decision). Replaces the checkout-only guard of #1562.
 *
 * - Startup refuses, in every environment, only when `FAST_STORAGE` and
 *   `INSTANCE_DATA_FOLDER` are both unset or blank. There is no `./data` fallback,
 *   in a git checkout or out of it.
 * - `INSTANCE_DATA_FOLDER` alone is accepted as `FAST_STORAGE`, with one
 *   deprecation warning that says to rename it. Once `FAST_STORAGE` is set,
 *   `INSTANCE_DATA_FOLDER` defaults to it.
 * - `SLOW_STORAGE` defaults to `FAST_STORAGE`, with one warning so bulk data is
 *   not silently put on the fast disk.
 * - A blank value (`""`, or only whitespace) is unset, everywhere.
 *
 * Pure: the caller passes the environment (after every `.env` is applied), so it
 * is testable without a process, a checkout or POSIX user ids.
 */

type Env = Record<string, string | undefined>;

/** The three storage variables: a blank value of any of them is unset. */
export const STORAGE_ENV_NAMES = ['FAST_STORAGE', 'SLOW_STORAGE', 'INSTANCE_DATA_FOLDER'] as const;

export const isSet = (value: string | undefined): value is string => typeof value === 'string' && value.trim() !== '';

/**
 * The instance data folder: FAST_STORAGE, else the legacy INSTANCE_DATA_FOLDER, else
 * undefined. Blank counts as unset. The one resolver every reader of the folder shares.
 */
export function resolveInstanceDataFolder(env: Env = process.env): string | undefined {
  if (isSet(env.FAST_STORAGE)) return env.FAST_STORAGE;
  if (isSet(env.INSTANCE_DATA_FOLDER)) return env.INSTANCE_DATA_FOLDER;
  return undefined;
}

/** The text that says no data folder is set and how to set one. */
export function fastStorageUnsetMessage(_env: Env): string {
  return (
    'Refusing to start: FAST_STORAGE is not set. It is required: ngdpbase no longer falls back to ./data, so instance data is never written to a folder you did not choose. ' +
    'Set FAST_STORAGE in the environment or in .env to your instance data folder, for example FAST_STORAGE=/srv/ngdpbase/data. ' +
    'The older name INSTANCE_DATA_FOLDER is also accepted, with a deprecation warning, when FAST_STORAGE is not set (#3038).'
  );
}

/** The refusal message, or null when FAST_STORAGE or INSTANCE_DATA_FOLDER is set. */
export function instanceDataLocationRefusal(env: Env): string | null {
  return resolveInstanceDataFolder(env) === undefined ? fastStorageUnsetMessage(env) : null;
}

/**
 * With a data folder set: when only INSTANCE_DATA_FOLDER names it, make it
 * FAST_STORAGE (one deprecation warning); default INSTANCE_DATA_FOLDER and
 * SLOW_STORAGE to it, writing into `env`. Returns the warnings, each null when it
 * does not apply: the deprecation, the one SLOW_STORAGE warning, and a mismatch
 * when INSTANCE_DATA_FOLDER names another folder than FAST_STORAGE (an old override
 * next to the image's baked FAST_STORAGE would otherwise move the data unseen).
 * With both unset it changes nothing: the refusal comes first.
 */
export function applyStorageDefaults(env: Env): { deprecationWarning: string | null; mismatchWarning: string | null; warning: string | null } {
  const folder = resolveInstanceDataFolder(env);
  if (folder === undefined) return { deprecationWarning: null, mismatchWarning: null, warning: null };

  let deprecationWarning: string | null = null;
  if (!isSet(env.FAST_STORAGE)) {
    env.FAST_STORAGE = folder;
    deprecationWarning =
      `[startup] INSTANCE_DATA_FOLDER is deprecated: using it as FAST_STORAGE (${folder}). ` +
      'Rename INSTANCE_DATA_FOLDER to FAST_STORAGE (same value) to silence this (#3038)';
  }
  const fast = env.FAST_STORAGE as string;

  let mismatchWarning: string | null = null;
  if (!isSet(env.INSTANCE_DATA_FOLDER)) env.INSTANCE_DATA_FOLDER = fast;
  else if (env.INSTANCE_DATA_FOLDER !== fast) {
    mismatchWarning =
      `[startup] INSTANCE_DATA_FOLDER is ${env.INSTANCE_DATA_FOLDER} but FAST_STORAGE is ${fast}. FAST_STORAGE is used. ` +
      'If the data is in the INSTANCE_DATA_FOLDER folder, set FAST_STORAGE to it; then remove INSTANCE_DATA_FOLDER (#3038)';
  }
  if (isSet(env.SLOW_STORAGE)) return { deprecationWarning, mismatchWarning, warning: null };

  env.SLOW_STORAGE = fast;
  return {
    deprecationWarning,
    mismatchWarning,
    warning:
      `[startup] SLOW_STORAGE is not set, so bulk data (pages, attachments, backups) goes to FAST_STORAGE: ${fast}. ` +
      'Set SLOW_STORAGE to a separate folder to keep bulk data off the fast disk, or to the same folder to silence this (#3038)'
  };
}
