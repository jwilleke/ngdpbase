/**
 * Plain wording for dashboard items that more than one manager raises (#2354).
 *
 * The dashboard's "needs attention" and "not working" items are read by home
 * users. Each says what is wrong and one thing to do, with no issue numbers,
 * setting names, environment variable names, file paths or "see the log". The
 * developer detail goes to the log, beside the call that marks the item.
 */

/** Where a staged restore is looked at and cancelled: the Backup page. */
export const STAGED_RESTORE_FIX = { fixUrl: '/admin/backup', fixLabel: 'Open Admin → Backup' };

/** A staged restore that was set aside at start-up instead of put back (#1876, #1985). */
export function stagedRestoreNotApplied(what: string): string {
  return `A saved copy of ${what} was not put back when the site started, so what was there before is still in use. Open the Backup page to see what to do next.`;
}

/** Said where the fix is a setting only the server can change: the app refuses to save it. */
export const IN_SERVER_SETTINGS = "This is set in the server's settings, outside this page.";

/** A configured folder on a drive that is not connected (`preflightConfiguredPath`). */
export const UNUSABLE_FOLDER_REASON =
  'The drive or folder this feature keeps its files on is not connected, so it is switched off. Connect the drive again, or choose another folder, then restart the site.';

/** A new database key was staged, but the server still holds the old one (#2078). */
export const KEY_CHANGE_WAITING_FOR_KEY =
  "A new database key was staged for the databases, but the server still has the old key, so the databases were not changed and the site is running as before. Set the new key in the server's settings (outside this page) and restart the site.";

/**
 * What administrators read when vaults of an encrypted category hold files
 * that are not encrypted (#3566). Names each vault and links the page that
 * lists them; the log line keeps the issue numbers.
 */
export function unsealedVaultsAdminMessage(
  found: { owner: string; vault: string; state: string }[],
  mixed: { owner: string; vault: string; files: number; areas: string[] }[]
): string {
  const parts: string[] = [];
  if (found.length > 0) {
    const names = found.map((v) => `${v.owner}/${v.vault}`).join(', ');
    parts.push(`${found.length === 1 ? 'A private vault' : `${found.length} private vaults`} (${names}) ${found.length === 1 ? 'is' : 'are'} marked as encrypted but ${found.length === 1 ? 'holds' : 'hold'} files that are not, so ${found.length === 1 ? 'it stays' : 'they stay'} closed and the files were left as they are. Each owner can encrypt their vault from the My private pages page.`);
  }
  if (mixed.length > 0) {
    const names = mixed.map((v) => `${v.owner}/${v.vault} (${v.files} file${v.files === 1 ? '' : 's'} in ${v.areas.join(', ')})`).join(', ');
    parts.push(`${mixed.length === 1 ? 'An encrypted vault holds' : `${mixed.length} encrypted vaults hold`} files that are not encrypted: ${names}. They were left as they are, and the vault still works. An administrator decides what to do with them.`);
  }
  parts.push('See every vault at /admin/stores.');
  return parts.join(' ');
}
