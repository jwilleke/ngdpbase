/**
 * The built `@jwilleke/ngdpbase-types` package (#2725): `BackupManager` and
 * `DatabaseManager` start two worker files by URL, so the package must ship
 * them, or an add-on's test cannot take a backup.
 *
 * Reads `packages/ngdpbase-types/dist`, which `npm run build:types-package`
 * makes; the publish workflow builds before it runs this. Without a build there
 * is nothing to read, so the test is skipped. The build's own backup check
 * (`scripts/types-package-backup-check.mjs`) is the one that always runs.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';

const LIB = path.resolve(__dirname, '..', 'dist', 'lib');

describe.skipIf(!existsSync(LIB))('the built types package ships the backup workers (#2725)', () => {
  test.each(['src/providers/sqliteBackupWorker.js', 'src/utils/backupVerifyWorker.js'])('%s is in the package', (file) => {
    expect(existsSync(path.join(LIB, file))).toBe(true);
  });
});
