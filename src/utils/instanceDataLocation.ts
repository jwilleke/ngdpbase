/**
 * Boot-time storage rules (#3038, Jim's rules on #1190). Replaces the
 * checkout-only guard of #1562.
 *
 * - `FAST_STORAGE` is required at every startup. Unset, empty or whitespace-only
 *   refuses to start: there is no `./data` fallback, in a git checkout or out of it.
 * - `INSTANCE_DATA_FOLDER` is a legacy alias of `FAST_STORAGE`. It never satisfies
 *   the requirement; once `FAST_STORAGE` is set it defaults to it.
 * - `SLOW_STORAGE` defaults to `FAST_STORAGE`, with one warning so bulk data is
 *   not silently put on the fast disk.
 *
 * Pure: the caller passes the environment (after every `.env` is applied), so it
 * is testable without a process, a checkout or POSIX user ids.
 */

type Env = Record<string, string | undefined>;

const isSet = (value: string | undefined): value is string => typeof value === 'string' && value.trim() !== '';

/** The text that says FAST_STORAGE is missing, how to set it, and, for an upgrader, what to rename. */
export function fastStorageUnsetMessage(env: Env): string {
  const hint = isSet(env.INSTANCE_DATA_FOLDER)
    ? ' INSTANCE_DATA_FOLDER is set: it is a legacy alias and no longer satisfies FAST_STORAGE. Rename INSTANCE_DATA_FOLDER to FAST_STORAGE (same value).'
    : '';
  return (
    'Refusing to start: FAST_STORAGE is not set. It is required: ngdpbase no longer falls back to ./data, so instance data is never written to a folder you did not choose. ' +
    'Set FAST_STORAGE in the environment or in .env to your instance data folder, for example FAST_STORAGE=/srv/ngdpbase/data (#3038).' +
    hint
  );
}

/** The refusal message, or null when FAST_STORAGE is set. */
export function instanceDataLocationRefusal(env: Env): string | null {
  return isSet(env.FAST_STORAGE) ? null : fastStorageUnsetMessage(env);
}

/**
 * With FAST_STORAGE set: default INSTANCE_DATA_FOLDER and SLOW_STORAGE to it,
 * writing into `env`. Returns the one SLOW_STORAGE warning, or null when it was set.
 * With FAST_STORAGE unset it changes nothing: the refusal comes first.
 */
export function applyStorageDefaults(env: Env): { warning: string | null } {
  const fast = env.FAST_STORAGE;
  if (!isSet(fast)) return { warning: null };

  if (!isSet(env.INSTANCE_DATA_FOLDER)) env.INSTANCE_DATA_FOLDER = fast;
  if (isSet(env.SLOW_STORAGE)) return { warning: null };

  env.SLOW_STORAGE = fast;
  return {
    warning:
      `[startup] SLOW_STORAGE is not set, so bulk data (pages, attachments, backups) goes to FAST_STORAGE: ${fast}. ` +
      'Set SLOW_STORAGE to a separate folder to keep bulk data off the fast disk, or to the same folder to silence this (#3038)'
  };
}
