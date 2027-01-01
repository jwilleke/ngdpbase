/**
 * The offline-script opt-in for the run-as guard (#2917).
 *
 * A repair script run by an operator (a member of the site's group) may ask
 * `becomeRunAsUser` (src/utils/runAsUser.ts) to accept that it is not the
 * PUID:PGID user. The switch lives in the process, set by the script's own
 * code before it loads `bootstrap-env.ts`. It is not an environment variable:
 * a launcher, a unit file or a `.env` cannot turn it on for the server, whose
 * entry point never calls `allowOfflineGroupMemberRun`.
 */

const KEY = Symbol.for('ngdpbase.offlineGroupMemberRun');

type Holder = { [KEY]?: boolean };

/** Let this process, an offline script, run as a member of the PUID:PGID group. */
export function allowOfflineGroupMemberRun(): void {
  (globalThis as Holder)[KEY] = true;
}

/** Whether a script of this process asked for it. False for the server. */
export function offlineGroupMemberRunAllowed(): boolean {
  return (globalThis as Holder)[KEY] === true;
}

/** Clear the switch (tests). */
export function resetOfflineRun(): void {
  delete (globalThis as Holder)[KEY];
}

/** The flag a page-store script takes to ask for it. */
export const AS_GROUP_MEMBER_FLAG = '--as-group-member';

/**
 * Turn the switch on when `argv` has `--apply` and `--as-group-member`.
 * `--apply` is the only run that boots the engine; the flag alone does nothing.
 */
export function optInFromArgs(argv: readonly string[]): boolean {
  if (!argv.includes('--apply') || !argv.includes(AS_GROUP_MEMBER_FLAG)) return false;
  allowOfflineGroupMemberRun();
  return true;
}

/**
 * Turn the switch on when `argv` has `--as-group-member`, for a script that
 * writes nothing (#3548): the flag alone is enough, with no `--apply`.
 */
export function optInForReadOnlyArgs(argv: readonly string[]): boolean {
  if (!argv.includes(AS_GROUP_MEMBER_FLAG)) return false;
  allowOfflineGroupMemberRun();
  return true;
}

/**
 * `files:migration:copy`: `--dry` writes nothing, so the flag alone opts in;
 * a real copy needs `--apply --as-group-member` like other writing scripts.
 */
export function optInForCopyArgs(argv: readonly string[]): boolean {
  return argv.includes('--dry') ? optInForReadOnlyArgs(argv) : optInFromArgs(argv);
}
