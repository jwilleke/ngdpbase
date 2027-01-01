#!/usr/bin/env tsx
/**
 * Files migration dry run (#1859, epic #1851).
 *
 * What copying today's attachments into files WOULD do, read through the
 * files door (`FileManager`, opened read-only): counts and sizes, owners
 * (with the configured owner mapping), name clashes per place with the
 * `-###` names they would get, the pages whose links would be rewritten,
 * and each vault's files as counts. It writes nothing: no file under the
 * data folders is created, changed or touched. Safe to run while the site
 * is up, and as often as wanted.
 *
 * The values are configuration (`ngdpbase.files.migration.*` in
 * app-custom-config.json): `owner-map`, `default-owner`,
 * `clash-suffix-digits`.
 *
 * Usage:
 *   npm run files:migration:dry
 *   npm run files:migration:dry -- --as jim     # who is running it (default: the shell user)
 *   npm run files:migration:dry -- --as-group-member  # run as a member of the site's group, no sudo
 */

import os from 'os';
import { optInForReadOnlyArgs } from '../src/utils/offlineRun.js';
import { loadBootstrapEnv } from './lib/readOnlyBootstrap.js';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  // #3548: the flag lets a member of the site's group run this read-only report; set before the guard loads.
  optInForReadOnlyArgs(argv);
  // Loads .env (root and <FAST_STORAGE>/.env) before anything else evaluates,
  // so the instance's data folders are the ones read (#1091).
  await loadBootstrapEnv();
  const { default: FileManager } = await import('../src/managers/FileManager.js');
  const { jobContextFromOperator } = await import('../src/context/JobContext.js');
  const { formatFileMigrationReport } = await import('../src/utils/fileMigrationPlan.js');
  const i = argv.indexOf('--as');
  const operator = i !== -1 && argv[i + 1] ? argv[i + 1] : os.userInfo().username;
  const ctx = jobContextFromOperator(operator, 'files migration dry run (#1859)');

  const files = await FileManager.openForOperator();
  const report = await files.migrationDryRun(ctx);
  process.stdout.write(formatFileMigrationReport(report, [
    `Files migration dry run, ${new Date().toLocaleString()}, run by ${operator}`
  ]) + '\n');
}

main().catch((err: unknown) => {
  process.stderr.write(`files migration dry run failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
