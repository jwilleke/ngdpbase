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
import type { FileVersionEntry } from '../types/Version.js';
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

/**
 * A public file's name in the shared search index (#3275): `files/{uuid}`. A
 * page is keyed by its name, so a file is keyed by its uuid under a prefix of
 * its own, and the search door walks a name of this shape as a file record,
 * never as a page.
 */
export const FILE_SEARCH_PREFIX = 'files/';

export function fileSearchKey(uuid: string): string {
  return `${FILE_SEARCH_PREFIX}${uuid}`;
}

/** The uuid a `files/{uuid}` search name stands for, or null when the name is not one. */
export function fileUuidOfSearchKey(name: string): string | null {
  if (!name.startsWith(FILE_SEARCH_PREFIX)) return null;
  const uuid = name.slice(FILE_SEARCH_PREFIX.length);
  return isUuid(uuid) ? uuid : null;
}

/**
 * What the search index holds of a file, as page data (`content` plus
 * front matter), so a file document is built by the same code as a page's:
 * its name as the title, its description and keywords, and, for a PDF only,
 * the text ICE vetting kept on the record (`bodyText`). A photo, video or zip
 * is found by name, description and keywords only (jwilleke, 2026-12-28).
 */
export function fileSearchData(metadata: Record<string, unknown>): { content: string; metadata: Record<string, unknown> } {
  const isPdf = /^application\/pdf(\s*;.*)?$/i.test(text(metadata.encodingFormat)?.trim() ?? '');
  const content = [text(metadata.description), isPdf ? text(metadata.bodyText) : undefined].filter(Boolean).join('\n\n');
  const keywords = Array.isArray(metadata.keywords) ? metadata.keywords.filter((k): k is string => typeof k === 'string') : [];
  return {
    content,
    metadata: {
      title: text(metadata.title),
      uuid: text(metadata.uuid),
      'user-keywords': keywords,
      'system-category': text(metadata['system-category']),
      lastModified: text(metadata.lastModified),
      created: text(metadata.created)
    }
  };
}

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
    lastModified: now,
    history: given.history ?? [{ version: 1, at: now, by: text(given.author) ?? 'unknown', kind: 'upload' }]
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

/** A record's bytes alone, for a caller that already read and decided on its front matter (#3276); null when no bytes are there. */
export async function readFileRecordBytes(dir: string, io: StoreFileIO, uuid: string): Promise<Buffer | null> {
  if (!isUuid(uuid)) return null;
  const file = path.join(dir, `${uuid}${FILE_BYTES_EXT}`);
  return await fs.pathExists(file) ? io.readBytes(file) : null;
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

/** A change to a held record (#3276): a new name, new bytes, or both, with the one history entry that says who did it. */
export interface FileRecordChange {
  name?: string;
  bytes?: Buffer;
  encodingFormat?: string;
  /** Front matter to set. With new bytes, `bodyText` and `needsOcr` are dropped unless given here: they describe the old bytes. */
  metadata?: Record<string, unknown>;
  history: { by: string; kind: 'rename' | 'replace'; fields: string[] };
}

/**
 * A record's history, oldest first (#3276): the entries kept on the record, or, for a record stored before
 * any were kept, a version 1 from its creation time and uploader marked `synthesized` and never written back.
 */
export function fileRecordHistory(metadata: Record<string, unknown>): FileVersionEntry[] {
  const kept = Array.isArray(metadata.history) ? metadata.history : [];
  const entries = kept.flatMap((raw): FileVersionEntry[] => {
    const e = raw as Record<string, unknown> | null;
    const at = text(e?.at);
    const by = text(e?.by);
    if (!e || typeof e.version !== 'number' || !at || !by || typeof e.kind !== 'string') return [];
    return [{
      version: e.version, at, by, kind: e.kind as FileVersionEntry['kind'],
      ...(Array.isArray(e.fields) ? { fields: e.fields.filter((f): f is string => typeof f === 'string') } : {})
    }];
  });
  if (entries.length > 0) return entries.sort((a, b) => a.version - b.version);
  return [{ version: 1, at: text(metadata.created) ?? text(metadata.lastModified) ?? new Date(0).toISOString(), by: text(metadata.author) ?? 'unknown', kind: 'upload', synthesized: true }];
}

/**
 * Change a held record in place (#3276): the same uuid, a new history entry, no copy of what it replaces. New
 * bytes land first, as on a save, so a record never describes bytes that are not there. Returns the front
 * matter before and after, or null when there is no such record.
 */
export async function updateFileRecord(
  dir: string,
  io: StoreFileIO,
  encoding: BufferEncoding,
  uuid: string,
  change: FileRecordChange
): Promise<{ before: Record<string, unknown>; after: Record<string, unknown> } | null> {
  if (!isUuid(uuid)) return null;
  const before = await readRecordMetadata(dir, io, encoding, uuid);
  if (!before) return null;
  const now = new Date().toISOString();
  const history = fileRecordHistory(before).map(({ synthesized: _s, ...entry }) => entry);
  const after: Record<string, unknown> = {
    ...before,
    ...(change.metadata ?? {}),
    ...(change.name !== undefined ? { title: change.name } : {}),
    uuid,
    lastModified: now,
    history: [...history, { version: (history[history.length - 1]?.version ?? 0) + 1, at: now, by: change.history.by, kind: change.history.kind, fields: change.history.fields }]
  };
  if (change.bytes) {
    await io.writeBytes(path.join(dir, `${uuid}${FILE_BYTES_EXT}`), change.bytes);
    after.contentSize = change.bytes.length;
    after.sha256 = createHash('sha256').update(change.bytes).digest('hex');
    if (change.encodingFormat) after.encodingFormat = change.encodingFormat;
    for (const stale of ['bodyText', 'needsOcr']) if (!(stale in (change.metadata ?? {}))) delete after[stale];
  }
  await io.writeText(path.join(dir, `${uuid}${FILE_RECORD_EXT}`), matter.stringify('', after), encoding);
  return { before, after };
}

/**
 * Remove a record and its bytes (#3276). The record goes first, so what is left after a crash between the two is bytes no
 * record names, never a record naming bytes that are gone. Nothing is read, so a sealed store's files are removed unopened.
 * True when a record was removed.
 */
export async function removeFileRecord(dir: string, uuid: string): Promise<boolean> {
  if (!isUuid(uuid)) return false;
  const record = path.join(dir, `${uuid}${FILE_RECORD_EXT}`);
  if (!await fs.pathExists(record)) return false;
  await fs.remove(record);
  await fs.remove(path.join(dir, `${uuid}${FILE_BYTES_EXT}`));
  return true;
}

/** The uuid of every record in `dir`, from the directory listing alone: nothing is opened, so a sealed store lists as an open one does (#3308). */
export async function listFileRecordIds(dir: string): Promise<string[]> {
  if (!await fs.pathExists(dir)) return [];
  const out: string[] = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(FILE_RECORD_EXT)) continue;
    const uuid = entry.name.slice(0, -FILE_RECORD_EXT.length);
    if (isUuid(uuid)) out.push(uuid);
  }
  return out;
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
