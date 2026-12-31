/**
 * Private stores as a streamed archive beside a backup document (#3403).
 * Files are copied as stored: a sealed vault file stays the same sealed bytes.
 */
import fs from 'fs-extra';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import type { BackupPartRecord, ManagerRestoreOptions } from '../managers/BaseManager.js';
import { extractTreeArchive, listTreeArchive, readHead } from '../utils/treeArchive.js';
import logger from '../utils/logger.js';
import { isSafePathSegment, isValidStoreId } from '../utils/privateStorePath.js';
import { secretFileMode, shareWithGroup } from '../utils/secretFileMode.js';

export type PrivateArchiveReader = NonNullable<ManagerRestoreOptions['readArchive']>;

export interface ExtractedPrivateArchive {
  scratch: string;
  root: string;
  /** Paths relative to the pages directory, posix form. */
  files: string[];
}

/** Extract and check a private-store archive into a scratch folder beside the destination. */
export async function extractPrivateArchive(backup: { privateArchive?: BackupPartRecord; privateFiles?: unknown; privateOmitted?: unknown }, reader: PrivateArchiveReader | undefined, destination: string, privateRoot: string): Promise<ExtractedPrivateArchive> {
  const record = backup.privateArchive;
  if (!record || typeof record !== 'object' || record.format !== 1 || !Number.isSafeInteger(record.files) || record.files < 0 || !Number.isSafeInteger(record.bytes) || record.bytes < 0 || backup.privateFiles !== undefined || backup.privateOmitted !== undefined) {
    throw new Error('The backup has an invalid private-store archive record. Choose another backup on /admin/backup.');
  }
  if (!reader) {
    throw new Error('The private stores in this backup are in a separate archive. Restore the backup from /admin/backup.');
  }
  const encrypted = typeof record.archive === 'string' && record.archive.endsWith('.tar.enc');
  if (record.keyFingerprint !== undefined && (typeof record.keyFingerprint !== 'string' || !record.keyFingerprint)) {
    throw new Error('The backup has an invalid private-store archive key record. Choose another backup on /admin/backup.');
  }
  const archive = reader('PageManager', record.archive, record.keyFingerprint);
  if (encrypted !== Boolean(record.keyFingerprint)) {
    throw new Error('The private-store archive does not match the backup. Choose another backup on /admin/backup.');
  }
  const stat = await fs.lstat(archive.path).catch(() => null);
  if (!stat || !stat.isFile()) {
    throw new Error("The backup's private-store archive is missing or is not a file. Put all files of the backup together and restore again from /admin/backup.");
  }

  const seen = new Set<string>();
  const listed: string[] = [];
  await listTreeArchive(
    archive.path,
    (entry) => {
      const directory = entry.type === 'Directory';
      const name = directory ? entry.path.replace(/\/$/, '') : entry.path;
      const parts = [privateRoot, ...name.split('/')];
      if (path.posix.isAbsolute(name) || path.win32.isAbsolute(name) || parts.some((p) => !p || p === '.' || p === '..' || p.includes('\\') || p.includes('\0')) || parts.slice(1).length === 0) {
        throw new Error('The private-store archive holds an unsafe path: ' + JSON.stringify(entry.path) + '. Choose another backup on /admin/backup.');
      }
      if (!directory && !['File', 'OldFile', 'ContiguousFile'].includes(entry.type)) {
        throw new Error('The private-store archive holds an entry that is not a file or folder: ' + JSON.stringify(entry.path) + '. Choose another backup on /admin/backup.');
      }
      if (seen.has(name)) {
        throw new Error('The private-store archive holds the same path twice: ' + JSON.stringify(entry.path) + '. Choose another backup on /admin/backup.');
      }
      seen.add(name);
      if (!directory) {
        listed.push(parts.join('/'));
        if (parts.length < 3 || !isSafePathSegment(parts[1]) || (parts.length > 3 && !isValidStoreId(parts[2]))) {
          throw new Error('The private-store archive holds a file outside a private store: ' + JSON.stringify(entry.path) + '. Choose another backup on /admin/backup.');
        }
      }
    },
    { backupKey: archive.backupKey }
  );

  await fs.ensureDir(path.dirname(path.resolve(destination)));
  // Created and recorded in one turn, so a start-up sweep never sees it unrecorded.
  const scratch = fs.mkdtempSync(path.join(path.dirname(path.resolve(destination)), '.private-restore-' + process.pid + '-'));
  activeScratch.add(path.resolve(scratch));
  const root = path.join(scratch, 'files');
  try {
    await fs.mkdir(root);
    const outcome = await extractTreeArchive(archive.path, path.join(root, privateRoot), { backupKey: archive.backupKey });
    const files: string[] = [];
    let bytes = 0;
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.isFile()) {
          files.push(path.relative(root, full).split(path.sep).join('/'));
          bytes += (await fs.lstat(full)).size;
        } else {
          throw new Error('The private-store archive holds an entry that is not a file or folder. Choose another backup on /admin/backup.');
        }
      }
    };
    await walk(root);
    files.sort();
    listed.sort();
    if (outcome.files !== record.files || files.length !== record.files || bytes !== record.bytes || files.some((f, i) => f !== listed[i])) {
      throw new Error('The private-store archive is incomplete or does not match its backup. Choose another backup on /admin/backup.');
    }
    return { scratch, root, files };
  } catch (error) {
    await removePrivateRestoreScratch(scratch);
    throw error;
  }
}

const activeScratch = new Set<string>();

/** Remove an extracted copy when its restore ends. */
export async function removePrivateRestoreScratch(scratch: string): Promise<void> {
  try {
    await fs.remove(scratch);
  } finally {
    activeScratch.delete(path.resolve(scratch));
  }
}

function isStaleScratch(name: string): boolean {
  const match = /^\.private-restore-([1-9]\d*)-[A-Za-z0-9]{6}$/.exec(name);
  if (!match) return false;
  const pid = Number(match[1]);
  if (!Number.isSafeInteger(pid)) return false;
  // A restarted container often has the same process id (1) as before.
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** At start: remove extracted copies a killed restore left beside the pages folder. Never throws. */
export async function removePrivateRestoreLeftovers(pagesDirectory: string): Promise<void> {
  const parent = path.dirname(path.resolve(pagesDirectory));
  try {
    const entries = await fs.readdir(parent, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !isStaleScratch(entry.name)) continue;
      const full = path.resolve(parent, entry.name);
      if (activeScratch.has(full)) continue;
      try {
        await fs.remove(full);
        logger.warn('[privateStoreBackup] Removed a private-store copy left by an interrupted restore: ' + full);
      } catch (error) {
        logger.error('[privateStoreBackup] Could not remove ' + full + '; delete that folder and restart.', error);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.error('[privateStoreBackup] Could not check ' + parent + ' for copies left by an interrupted restore.', error);
    }
  }
}

export async function privateFilePrefix(file: string): Promise<Buffer> {
  return readHead(file, 64);
}

/**
 * Put an extracted file in place without reading it whole. Staged files are
 * renamed; live files are streamed into a temporary sibling and renamed over
 * the old one. Existing symlinks in the destination are refused.
 */
export async function placePrivateFile(source: string, destinationRoot: string, relative: string, move: boolean): Promise<void> {
  const parts = relative.split('/');
  let current = path.resolve(destinationRoot);
  for (let i = 0; i < parts.length - 1; i++) {
    current = path.join(current, parts[i]);
    const st = await fs.lstat(current).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (!st) await fs.mkdir(current);
    else if (!st.isDirectory()) {
      throw new Error('Refusing to restore private file through a path that is not a folder: ' + relative + '. Check the site storage and try again from /admin/backup.');
    }
  }
  const target = path.join(current, parts[parts.length - 1]);
  const existing = await fs.lstat(target).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (existing && !existing.isFile()) {
    throw new Error('Refusing to replace a path that is not a file with private file: ' + relative + '. Check the site storage and try again from /admin/backup.');
  }
  if (move) {
    await fs.rename(source, target);
    return;
  }
  const temp = path.join(current, '.' + parts[parts.length - 1] + '.restore.' + randomUUID());
  try {
    await pipeline(fs.createReadStream(source), fs.createWriteStream(temp, { flags: 'wx', mode: secretFileMode() }));
    shareWithGroup(temp, 'file');
    await fs.rename(temp, target);
  } finally {
    await fs.remove(temp);
  }
}
