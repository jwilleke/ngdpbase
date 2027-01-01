#!/usr/bin/env tsx
/**
 * Files migration copy (#1859, epic #1851).
 *
 * Copies today's attachments into file records, next to the originals: the
 * shared pool into the public place, and the operator's own unsealed vaults
 * into the same vaults. The originals are only read. Another person's vault
 * and a sealed vault are not written; each is listed in the report, and the
 * report says the site is not ready to switch while any is listed or any file
 * failed. Running it again copies only what is not yet copied.
 *
 * The site's own storage setting stays as it is: this process holds
 * `ngdpbase.files.storage` at `records` in memory only.
 *
 * Usage:
 *   npm run files:migration:copy
 *   npm run files:migration:copy -- --dry     # the plan only, nothing written
 *   npm run files:migration:copy -- --as jim  # who is running it (default: the shell user)
 */

import '../src/bootstrap-env.js';
import os from 'os';
import FileManager from '../src/managers/FileManager.js';
import { jobContextFromOperator } from '../src/context/JobContext.js';
import { formatFileCopyReport } from '../src/utils/fileMigrationPlan.js';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--as');
  const operator = i !== -1 && argv[i + 1] ? argv[i + 1] : os.userInfo().username;
  const dry = argv.includes('--dry');
  const ctx = jobContextFromOperator(operator, `files migration copy (#1859)${dry ? ', dry' : ''}`);

  const files = await FileManager.openForOperator({ copy: {} });
  const report = await files.copyLegacyFiles(ctx, { dry });
  process.stdout.write(formatFileCopyReport(report, [
    `Files migration copy, ${new Date().toLocaleString()}, run by ${operator}`
  ]) + '\n');
  if (report.failed.length > 0) process.exitCode = 2;
}

main().catch((err: unknown) => {
  process.stderr.write(`files migration copy failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
