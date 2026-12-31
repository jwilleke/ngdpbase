/** #3402: open and check the backup for a command-line restore before touching the target. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { entries } from 'tar';
import { decryptStream, fileIsEncrypted, isEncryptedBackup } from './backupCrypto.js';
import { readBackupDocument, type BackupDocument } from './backupDocument.js';
import { backupKeyFingerprint, currentBackupKey, BACKUP_KEY_ENV } from './backupKey.js';
import { listTreeArchive } from './treeArchive.js';
import { secretFileMode } from './secretFileMode.js';
import { isAddonRestoreSlug, resolveAddonLocation } from './addonRestore.js';

export interface VerifiedOfflineBackup {
  document: string;
  directory: string;
  data: BackupDocument;
  encrypted: boolean;
  cleanup(): void;
}

const DOCUMENT = /\.json(\.gz)?(\.enc)?$/;

function bareName(name: unknown): name is string {
  return typeof name === 'string' && name.length > 0 && !name.startsWith('.') && !name.includes('/') && !name.includes('\\') && !name.includes('\0') && !/^[A-Za-z]:/.test(name);
}

function regularFile(file: string): fs.Stats {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) throw new Error('The backup file ' + file + ' is missing');
  if (!st.isFile()) throw new Error('Unsafe backup file ' + file + ': expected a regular file, not a link or another kind of entry');
  return st;
}

function checkKey(manager: string, fingerprint: unknown): string | undefined {
  if (fingerprint === undefined || fingerprint === null || fingerprint === '') return undefined;
  const key = currentBackupKey();
  if (!key) throw new Error(manager + ' in this backup is encrypted, and ' + BACKUP_KEY_ENV + ' is not set');
  if (typeof fingerprint !== 'string' || backupKeyFingerprint(key) !== fingerprint) {
    throw new Error(manager + ' in this backup was made with a different backup key. Set ' + BACKUP_KEY_ENV + ' to the key it was made with');
  }
  return key;
}

function unsafeInnerPath(name: string): boolean {
  return name.includes('\0') || name.includes('\\') || name.startsWith('/') || /^[A-Za-z]:/.test(name) || name.split('/').includes('..');
}

/** Open and fully check a backup without writing anything to the target site. */
export async function openOfflineBackup(input: string, fast: string, slow: string): Promise<VerifiedOfflineBackup> {
  const file = path.resolve(input);
  regularFile(file);
  let scratch: string | null = null;
  const cleanup = (): void => {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  };
  try {
    let document = file;
    if (file.endsWith('.tar')) {
      scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-restore-'));
      const dir = scratch;
      const stream = fs.createReadStream(file);
      try {
        for await (const entry of entries(stream, { strict: true })) {
          if (!bareName(entry.path) || !['File', 'OldFile', 'ContiguousFile'].includes(entry.type) || entry.invalid) {
            throw new Error('Unsafe entry in the backup archive: ' + JSON.stringify(entry.path) + ' (' + entry.type + '). The archive must hold only the backup document and the files beside it');
          }
          await pipeline(Readable.fromWeb(entry.body as import('node:stream/web').ReadableStream), fs.createWriteStream(path.join(dir, entry.path), { flags: 'wx', mode: secretFileMode() }));
        }
      } finally {
        stream.destroy();
      }
      const documents = fs.readdirSync(dir).filter((n) => DOCUMENT.test(n));
      if (documents.length !== 1) throw new Error('Invalid backup archive: expected one backup document, found ' + documents.length);
      document = path.join(dir, documents[0]);
    } else if (!DOCUMENT.test(file)) {
      throw new Error('Give the downloaded backup .tar, or a backup document (.json, .json.gz, or either with .enc) with its companion files beside it');
    }

    const directory = path.dirname(document);
    const bytes = fs.readFileSync(document);
    const encrypted = isEncryptedBackup(bytes);
    if (document.endsWith('.enc') && !encrypted) throw new Error('Invalid backup: ' + path.basename(document) + ' is named as encrypted but is not');
    const data = await readBackupDocument(bytes, currentBackupKey(), path.basename(document), { validate: true });
    if (Array.isArray(data.managers)) throw new Error('Invalid backup: missing or invalid managers data');
    if (data.application && data.application !== 'ngdpbase') throw new Error('Invalid backup: it was made by ' + String(data.application));

    const verifyArchive = async (manager: string, archive: unknown, fingerprint: unknown): Promise<void> => {
      if (!bareName(archive) || !(archive.endsWith('.tar') || archive.endsWith('.tar.enc'))) {
        throw new Error('Unsafe archive name for ' + manager + ': ' + JSON.stringify(archive));
      }
      const target = path.join(directory, archive);
      regularFile(target);
      const archiveKey = checkKey(manager, fingerprint);
      const actualEncrypted = await fileIsEncrypted(target);
      if (actualEncrypted !== Boolean(archiveKey) || (encrypted && !actualEncrypted) || archive.endsWith('.enc') !== actualEncrypted) {
        throw new Error('Invalid backup: the encryption of ' + archive + ' does not match the backup');
      }
      if (archiveKey) {
        await pipeline(
          fs.createReadStream(target),
          decryptStream(archiveKey),
          new Writable({
            write(_chunk, _enc, done) {
              done();
            }
          })
        );
      }
      await listTreeArchive(
        target,
        (entry) => {
          if (unsafeInnerPath(entry.path) || !['File', 'OldFile', 'ContiguousFile', 'Directory'].includes(entry.type)) {
            throw new Error('Unsafe entry in ' + archive + ': ' + JSON.stringify(entry.path) + ' (' + entry.type + ')');
          }
        },
        archiveKey ? { backupKey: archiveKey } : {}
      );
    };

    for (const [manager, entry] of Object.entries(data.managers)) {
      if (!entry || typeof entry !== 'object') continue;
      // Pages keep their content inside the document; they name no companion archives.
      if (manager === 'PageManager') continue;
      if (manager === 'DatabaseManager') {
        const db = (entry as { data?: { keyFingerprint?: string; databases?: Array<{ file?: unknown; sizeBytes?: unknown }> } | null }).data;
        if (db && Array.isArray(db.databases)) {
          if (db.databases.length > 0) checkKey(manager, db.keyFingerprint);
          for (const d of db.databases) {
            if (!d || !bareName(d.file) || !d.file.endsWith('.db')) throw new Error('Unsafe database file name in the backup: ' + JSON.stringify(d?.file));
            const st = regularFile(path.join(directory, d.file));
            if (typeof d.sizeBytes === 'number' && st.size !== d.sizeBytes) throw new Error('Invalid backup: the database file ' + d.file + ' has the wrong size');
          }
        }
        continue;
      }
      const walk = async (value: unknown, inherited: unknown): Promise<void> => {
        if (!value || typeof value !== 'object') return;
        if (Array.isArray(value)) {
          for (const v of value) await walk(v, inherited);
          return;
        }
        const obj = value as Record<string, unknown>;
        const fingerprint = obj.keyFingerprint !== undefined ? obj.keyFingerprint : inherited;
        if (Object.hasOwn(obj, 'archive')) await verifyArchive(manager, obj.archive, fingerprint);
        for (const v of Object.values(obj)) if (v && typeof v === 'object') await walk(v, fingerprint);
      };
      await walk(entry, undefined);
    }

    if (data.addonLocations !== undefined) {
      if (!data.addonLocations || typeof data.addonLocations !== 'object' || Array.isArray(data.addonLocations)) throw new Error('Invalid backup: add-on locations cannot be read');
      for (const locations of Object.values(data.addonLocations)) {
        if (!locations || typeof locations !== 'object') throw new Error('Unsafe add-on locations in the backup');
        for (const [part, location] of Object.entries(locations)) {
          if (!isAddonRestoreSlug(part)) throw new Error('Unsafe add-on part ' + JSON.stringify(part));
          try {
            resolveAddonLocation(location, fast, slow);
          } catch (err) {
            throw new Error('Unsafe add-on path: ' + (err as Error).message, { cause: err });
          }
        }
      }
    }
    return { document, directory, data, encrypted, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}
