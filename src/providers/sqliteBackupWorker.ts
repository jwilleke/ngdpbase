/**
 * The database backup's thread (#1723) — see `runOffThread` in sqliteBackup.ts.
 * One job per worker: export or stage, report, exit.
 */
import { createRequire } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';
import { exportDatabasesSync, stageDatabasesSync, type Driver, type WorkerJob } from './sqliteBackup.js';
import { readSharedGroupSetting, SHARED_GROUP_KEY } from '../utils/secretFileMode.js';

const job = workerData as WorkerJob;
// This thread never loads the configuration: take the main thread's setting, so
// the files it writes get the same mode as every other secret file (#2759).
readSharedGroupSetting((key, fallback) => (key === SHARED_GROUP_KEY ? job.sharedGroup : fallback));
try {
  const Database = createRequire(import.meta.url)(job.driver) as Driver;
  const result = job.kind === 'export' ? exportDatabasesSync(Database, job.exports, job.backupKey) : stageDatabasesSync(Database, job.stages, job.backupKey);
  parentPort?.postMessage({ ok: true, result });
} catch (err) {
  parentPort?.postMessage({ ok: false, error: (err as Error).message });
}
