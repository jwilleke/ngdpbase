#!/usr/bin/env tsx
/**
 * Trim padded `videoCodec` values in a media index file (#3077).
 *
 * ExifTool reports DV camcorder files as `dvc ` (trailing space), and indexes
 * written before #3077 hold it that way. A rescan only re-reads files whose
 * mtime changed, so those entries stay padded until a forced rescan or a
 * rebuild. This script trims them in place without touching the media folders
 * or running ExifTool.
 *
 * By default a DRY RUN: reads the index, writes nothing, prints counts.
 *
 * With `--apply` it:
 *   1. refuses to run while the server is up (the server keeps the index in
 *      memory and would write the padded values back on its next save),
 *   2. copies the original index to the backup folder, never beside the live
 *      file, and checks the copy,
 *   3. refuses to write if the live file changed since it was read,
 *   4. writes the trimmed index through a temp file and a rename,
 *   5. re-reads the result and prints the counts after.
 *
 * Backup cleanup: the backup is one file in the backup folder
 * (default /tmp/trim-media-videocodec). After the counts are right and the
 * server is back up, remove it: `rm -r /tmp/trim-media-videocodec`.
 *
 * Usage (from the instance's root folder, server stopped):
 *   npx tsx scripts/trim-media-videocodec.ts --index /path/to/media-index.json
 *   npx tsx scripts/trim-media-videocodec.ts --index /path/to/media-index.json --apply
 *   npx tsx scripts/trim-media-videocodec.ts --index <file> --apply --backup-dir /tmp/other
 */
import crypto from 'crypto';
import fs from 'fs-extra';
import path from 'path';

interface IndexEntry {
  metadata?: Record<string, unknown>;
}
type Items = Record<string, IndexEntry>;
interface IndexFile {
  version: number;
  items: Items;
  [key: string]: unknown;
}

export interface CodecCounts {
  entries: number;
  withCodec: number;
  padded: number;
}

export interface TrimReport {
  applied: boolean;
  before: CodecCounts;
  after: CodecCounts;
  changed: number;
  backupFile: string | null;
}

export interface TrimOptions {
  indexFile: string;
  backupDir: string;
  apply: boolean;
  /** Test hook: runs after the backup, before the final check and write. */
  beforeWrite?: () => Promise<void>;
}

const DEFAULT_BACKUP_DIR = '/tmp/trim-media-videocodec';

/** Entries, entries with a string `videoCodec`, and how many of those are padded. */
export function countVideoCodecs(items: Items): CodecCounts {
  let withCodec = 0;
  let padded = 0;
  const all = Object.values(items);
  for (const entry of all) {
    const codec = entry.metadata?.['videoCodec'];
    if (typeof codec !== 'string') continue;
    withCodec++;
    if (codec !== codec.trim()) padded++;
  }
  return { entries: all.length, withCodec, padded };
}

/** Trim every padded `videoCodec` in place; a blank one is removed. Returns how many changed. */
export function trimVideoCodecs(items: Items): number {
  let changed = 0;
  for (const entry of Object.values(items)) {
    const metadata = entry.metadata;
    const codec = metadata?.['videoCodec'];
    if (!metadata || typeof codec !== 'string' || codec === codec.trim()) continue;
    const trimmed = codec.trim();
    if (trimmed) metadata['videoCodec'] = trimmed;
    else delete metadata['videoCodec'];
    changed++;
  }
  return changed;
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function parseIndex(raw: Buffer, indexFile: string): IndexFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch (err) {
    throw new Error(`${indexFile} is not valid JSON (${err instanceof Error ? err.message : String(err)}). Nothing was changed. Check the path.`, { cause: err });
  }
  const file = parsed as Partial<IndexFile> | null;
  if (!file || file.version !== 1 || typeof file.items !== 'object' || file.items === null) {
    throw new Error(`${indexFile} is not a media index (expected version 1 with an items object). Nothing was changed. Check the path.`);
  }
  return file as IndexFile;
}

/** Trim `videoCodec` in the index file; see the file header for the steps. */
export async function trimMediaIndex(opts: TrimOptions): Promise<TrimReport> {
  const indexFile = path.resolve(opts.indexFile);
  const backupDir = path.resolve(opts.backupDir);
  const liveDir = path.dirname(indexFile);
  if (backupDir === liveDir || backupDir.startsWith(liveDir + path.sep)) {
    throw new Error(`The backup folder ${backupDir} is the live file's folder or inside it. Nothing was changed. Pick a folder elsewhere, such as ${DEFAULT_BACKUP_DIR}.`);
  }

  const original = await fs.readFile(indexFile);
  const originalHash = sha256(original);
  const index = parseIndex(original, indexFile);
  const before = countVideoCodecs(index.items);
  const changed = trimVideoCodecs(index.items);
  const planned = countVideoCodecs(index.items);

  if (!opts.apply || changed === 0) {
    return { applied: false, before, after: planned, changed, backupFile: null };
  }

  await fs.ensureDir(backupDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupFile = path.join(backupDir, `${path.basename(indexFile)}.${stamp}.bak`);
  await fs.writeFile(backupFile, original, { flag: 'wx' });
  if (sha256(await fs.readFile(backupFile)) !== originalHash) {
    throw new Error(`The backup ${backupFile} does not match the index. Nothing was changed. Remove it and run again.`);
  }

  if (opts.beforeWrite) await opts.beforeWrite();

  if (sha256(await fs.readFile(indexFile)) !== originalHash) {
    throw new Error(`${indexFile} changed while the script ran. Nothing was written. Make sure the server is stopped, remove the backup ${backupFile}, and run again.`);
  }

  // Same layout the provider writes (2-space JSON, trailing newline), so the diff is only the trimmed lines.
  const tmpFile = path.join(liveDir, `.${path.basename(indexFile)}.trim-${process.pid}.tmp`);
  await fs.writeFile(tmpFile, JSON.stringify(index, null, 2) + '\n', 'utf8');
  try {
    if (sha256(await fs.readFile(indexFile)) !== originalHash) {
      throw new Error(`${indexFile} changed while the script ran. Nothing was written. Make sure the server is stopped, remove the backup ${backupFile}, and run again.`);
    }
    await fs.rename(tmpFile, indexFile);
  } finally {
    await fs.remove(tmpFile);
  }

  const written = parseIndex(await fs.readFile(indexFile), indexFile);
  return { applied: true, before, after: countVideoCodecs(written.items), changed, backupFile };
}

/** The server's PID lock (src/app.ts). A live PID means the server is up. */
function serverRunning(): number | null {
  const pidFile = path.join(process.cwd(), '.ngdpbase.pid');
  if (!fs.existsSync(pidFile)) return null;
  const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  if (!pid) return null;
  try {
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i === -1 ? undefined : argv[i + 1];
  };
  const apply = argv.includes('--apply');
  const indexFile = get('--index');
  if (!indexFile || !(await fs.pathExists(indexFile))) {
    console.error('✗ --index <path to media-index.json> is required and must exist');
    process.exit(1);
  }
  if (apply) {
    const pid = serverRunning();
    if (pid) {
      console.error(`✗ The server is running (PID ${pid}). Stop it first — ./server.sh stop <env> — then re-run, and start it after.`);
      process.exit(1);
    }
  }
  const backupDir = get('--backup-dir') ?? DEFAULT_BACKUP_DIR;
  const report = await trimMediaIndex({ indexFile, backupDir, apply });
  const line = (label: string, c: CodecCounts): string => `${label}: ${c.entries} entries, ${c.withCodec} with a videoCodec, ${c.padded} padded`;
  console.log(line('Before', report.before));
  console.log(line(report.applied ? 'After' : 'After (planned, nothing written)', report.after));
  console.log(`${report.applied ? 'Trimmed' : 'Would trim'} ${report.changed} entries.`);
  if (report.backupFile) {
    console.log(`Backup: ${report.backupFile}`);
    console.log(`When the counts are right and the server is back up, remove it: rm -r ${backupDir}`);
  }
  if (!apply && report.changed > 0) console.log('Dry run. Re-run with --apply (server stopped) to write.');
}

if (process.argv[1] && process.argv[1].endsWith('trim-media-videocodec.ts')) {
  main().catch((err: unknown) => {
    console.error('✗ trim-media-videocodec failed:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
