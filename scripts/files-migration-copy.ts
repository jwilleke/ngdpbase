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
 *   npm run files:migration:copy -- --apply   # copies; needed since #3548
 *   npm run files:migration:copy -- --dry     # the plan only, nothing written
 *   npm run files:migration:copy -- --dry --as-group-member      # as a member of the site's group, no sudo
 *   npm run files:migration:copy -- --apply --as-group-member    # the same for the real copy
 *   npm run files:migration:copy -- --as jim  # who is running it (default: the shell user)
 */

import os from 'os';
import { optInForCopyArgs } from '../src/utils/offlineRun.js';
import { loadBootstrapEnv } from './lib/readOnlyBootstrap.js';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (!argv.includes('--dry') && !argv.includes('--apply')) {
    process.stderr.write('files migration copy writes file records: re-run with --apply, or with --dry for the plan only.\n');
    process.exit(1);
  }
  // #3548: a member of the site's group runs `--dry --as-group-member` or `--apply --as-group-member`; set before the guard loads.
  optInForCopyArgs(argv);
  await loadBootstrapEnv();
  const { default: FileManager } = await import('../src/managers/FileManager.js');
  const { jobContextFromOperator } = await import('../src/context/JobContext.js');
  const { formatFileCopyReport } = await import('../src/utils/fileMigrationPlan.js');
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
