/**
 * Boot-time guard: instance data must not default into the source checkout (#1562).
 *
 * With neither `FAST_STORAGE` nor `INSTANCE_DATA_FOLDER` set, every `./data/...`
 * path resolves against the folder the process started in. Started from the
 * source checkout, that makes the repo's `data/` a live instance: it collected
 * import-runs, logs and a generated `data/.env` holding a session secret.
 *
 * The rule, decided by the operator on #1562 (2026-10-03): refuse only when both
 * variables are unset AND the working directory is a git checkout (a `.git`
 * entry, folder or file). That leaves untouched an explicit `FAST_STORAGE=./data`,
 * the Docker image (no `.git`, relies on the `./data` fallback at `/app/data`),
 * and the test runs (they set FAST_STORAGE to a temporary folder).
 *
 * Pure: the caller passes the environment (after every `.env` is applied), the
 * working directory and an existence check, so it is testable without a checkout.
 */

import path from 'path';

type Env = Record<string, string | undefined>;

/** The refusal message, or null when instance data is not headed into a checkout. */
export function instanceDataLocationRefusal(
  env: Env,
  cwd: string,
  exists: (p: string) => boolean
): string | null {
  if (env.FAST_STORAGE || env.INSTANCE_DATA_FOLDER) return null;
  if (!exists(path.join(cwd, '.git'))) return null;

  return (
    `Refusing to start: FAST_STORAGE is not set, so instance data would be written inside the source checkout at ${path.join(cwd, 'data')}. ` +
    'That folder is not backed up as instance data, can be deleted with the code, and must never be committed. ' +
    'Set FAST_STORAGE in .env to your instance data folder, for example FAST_STORAGE=/srv/ngdpbase/data (#1562).'
  );
}
