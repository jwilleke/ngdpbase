// Stub so the tests in scripts/__tests__/migrate-journal-pages.test.ts run and fail on their assertions (#2911).
export async function planJournalMigration(_dir: string): Promise<any> {
  return { changes: [], cannotDate: [], totals: { alreadyDated: 0, notJournal: 0, skippedPrivate: 0 } };
}
export async function recheckJournalPages(_dir: string): Promise<any> {
  return { differences: [], journalWithDate: 0, datable: 0, leftAlone: [] };
}
export async function backupStore(_dir: string, _backup: string): Promise<void> {}
export async function run(_argv: string[], _out: (line: string) => void): Promise<number> {
  return 0;
}
