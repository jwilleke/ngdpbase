/**
 * A file is a front-matter record plus its bytes on the page path (#3273).
 *
 * `{uuid}.file` holds the record (YAML front matter, no body) and `{uuid}.bin`
 * the bytes, side by side in the folder a page of the same place would sit in:
 * the public pages folder, or a vault's folder. The record is not `.md`, so
 * nothing that scans for pages (the page cache, a vault's index repair, an
 * operator script) can take it for one, and the bytes are never read as text.
 * Both are written and read through the place's {@link StoreFileIO}, so a
 * sealed vault holds both sealed.
 *
 * No deduplication: every save is a new record with a new uuid. The SHA-256 is
 * a field, for verification only.
 */
import { createHash } from 'crypto';
import fs from 'fs-extra';
import matter from 'gray-matter';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { isUuid } from '../types/guards.js';
import { parsePageFrontmatter } from './pageFrontmatter.js';
import type { StoreFileIO } from './privateStoreFiles.js';

/** Extension of a record. Not `.md`: a record is never a page. */
export const FILE_RECORD_EXT = '.file';
/** Extension of a record's bytes. */
export const FILE_BYTES_EXT = '.bin';

/** What the page provider is asked to store. */
export interface FileRecordInput {
  /** The file's name, kept as the record's `title`. */
  name: string;
  bytes: Buffer;
  /** Media type, e.g. `application/pdf`. */
  encodingFormat: string;
  /** Front matter to keep as given (`legacyId`, anything a later step adds). */
  metadata?: Record<string, unknown>;
  /** A vault to put the file in; omitted, the public space. */
  place?: { owner: string; store: string };
}

/** One entry of a listing: a page or a file. */
export interface RecordListEntry {
  uuid: string;
  title: string;
  encodingFormat: string;
  kind: 'page' | 'file';
  lastModified?: string;
  /** The record's front matter, for the permission walk (#3274). A list is filtered by it before it leaves PageManager. */
  metadata?: Record<string, unknown>;
}

const text = (value: unknown): string | undefined => {
  if (value instanceof Date) return value.toISOString();
  return typeof value === 'string' ? value : undefined;
};

/** Write a record and its bytes into `dir`. The bytes land first, so a record never points at bytes that are not there. */
export async function writeFileRecord(
  dir: string,
  io: StoreFileIO,
  encoding: BufferEncoding,
  input: FileRecordInput
): Promise<{ uuid: string; name: string }> {
  const uuid = uuidv4();
  const now = new Date().toISOString();
  const { uuid: _own, ...given } = input.metadata ?? {};
  const metadata = {
    ...given,
    title: input.name,
    uuid,
    encodingFormat: input.encodingFormat,
    contentSize: input.bytes.length,
    sha256: createHash('sha256').update(input.bytes).digest('hex'),
    created: given.created ?? now,
    lastModified: now
  };
  await fs.ensureDir(dir);
  await io.writeBytes(path.join(dir, `${uuid}${FILE_BYTES_EXT}`), input.bytes);
  await io.writeText(path.join(dir, `${uuid}${FILE_RECORD_EXT}`), matter.stringify('', metadata), encoding);
  return { uuid, name: input.name };
}

async function readRecordMetadata(dir: string, io: StoreFileIO, encoding: BufferEncoding, uuid: string): Promise<Record<string, unknown> | null> {
  const file = path.join(dir, `${uuid}${FILE_RECORD_EXT}`);
  if (!await fs.pathExists(file)) return null;
  return parsePageFrontmatter(await io.readText(file, encoding)).data;
}

/** A record's front matter alone, or null when there is no such record (#3274): what a decision reads. */
export async function readFileRecordMetadata(dir: string, io: StoreFileIO, encoding: BufferEncoding, uuid: string): Promise<Record<string, unknown> | null> {
  if (!isUuid(uuid)) return null;
  return readRecordMetadata(dir, io, encoding, uuid);
}

/** A record's front matter and bytes, or null when there is no such record. */
export async function readFileRecord(
  dir: string,
  io: StoreFileIO,
  encoding: BufferEncoding,
  uuid: string
): Promise<{ metadata: Record<string, unknown>; bytes: Buffer } | null> {
  if (!isUuid(uuid)) return null;
  const metadata = await readRecordMetadata(dir, io, encoding, uuid);
  if (!metadata) return null;
  return { metadata, bytes: await io.readBytes(path.join(dir, `${uuid}${FILE_BYTES_EXT}`)) };
}

/** Every record in `dir`, read for its front matter. A record that cannot be parsed is skipped. */
export async function listFileRecords(dir: string, io: StoreFileIO, encoding: BufferEncoding): Promise<RecordListEntry[]> {
  if (!await fs.pathExists(dir)) return [];
  const out: RecordListEntry[] = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(FILE_RECORD_EXT)) continue;
    const uuid = entry.name.slice(0, -FILE_RECORD_EXT.length);
    if (!isUuid(uuid)) continue;
    let data: Record<string, unknown> | null;
    try {
      data = await readRecordMetadata(dir, io, encoding, uuid);
    } catch {
      continue;
    }
    if (!data) continue;
    out.push({
      uuid,
      title: text(data.title) ?? uuid,
      encodingFormat: text(data.encodingFormat) ?? 'application/octet-stream',
      kind: 'file',
      lastModified: text(data.lastModified),
      metadata: data
    });
  }
  return out;
}
