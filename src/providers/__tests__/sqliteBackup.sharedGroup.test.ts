/**
 * #2759: database backups and staged restore files run on a worker thread
 * (`runOffThread`). With `ngdpbase.security.shared-group` on they are written
 * 0660 like every other secret file, and 0600 with it off. Real SQLite, real
 * worker threads; each test works in its own temp directory and removes only
 * that.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { runOffThread, stagedPath } from '../sqliteBackup';
import { readSharedGroupSetting, SHARED_GROUP_KEY } from '../../utils/secretFileMode';

const BACKUP_KEY = 'test-backup-key-2759';
const TIMEOUT_MS = 60_000;

/** The file's permission bits in octal, so a failure reads `600`, not `384`. */
const mode = (p: string): string => (fs.statSync(p).mode & 0o777).toString(8);
const sharedGroup = (on: boolean): void => readSharedGroupSetting((key, fallback) => (key === SHARED_GROUP_KEY ? on : fallback));

/** A small plaintext database to back up. */
function makeSource(file: string): void {
  const db = new Database(file);
  db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
  db.prepare('INSERT INTO notes (body) VALUES (?)').run('hello');
  db.close();
}

describe('database backup file modes from the worker thread (#2759)', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-2759-')); });
  afterEach(() => {
    sharedGroup(false);
    // Only the per-test temp directory, never a live data tree.
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const exportOne = async (): Promise<string> => {
    const source = path.join(dir, 'application.db');
    makeSource(source);
    const target = path.join(dir, 'backup', 'application.db');
    fs.mkdirSync(path.dirname(target));
    const outcome = await runOffThread({ kind: 'export', exports: [{ name: 'application', source, sourceKey: '', target }], backupKey: BACKUP_KEY }, TIMEOUT_MS);
    expect(outcome.failed).toEqual([]);
    return target;
  };

  test('with shared-group on, a database backup is written 0660', async () => {
    sharedGroup(true);
    expect(mode(await exportOne())).toBe('660');
  }, TIMEOUT_MS);

  test('with shared-group off, a database backup stays 0600', async () => {
    sharedGroup(false);
    expect(mode(await exportOne())).toBe('600');
  }, TIMEOUT_MS);

  const stageOne = async (): Promise<string> => {
    const backupFile = await exportOne();
    const live = path.join(dir, 'restored.db');
    const outcome = await runOffThread({ kind: 'stage', stages: [{ name: 'application', backupFile, live, targetKey: '' }], backupKey: BACKUP_KEY }, TIMEOUT_MS);
    expect(outcome.staged.map((s) => s.staged)).toEqual([stagedPath(live)]);
    return stagedPath(live);
  };

  test('with shared-group on, a staged restore file is written 0660', async () => {
    sharedGroup(true);
    expect(mode(await stageOne())).toBe('660');
  }, TIMEOUT_MS);

  test('with shared-group off, a staged restore file stays 0600', async () => {
    sharedGroup(false);
    expect(mode(await stageOne())).toBe('600');
  }, TIMEOUT_MS);
});
