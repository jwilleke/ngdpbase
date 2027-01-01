/**
 * FileManager — the one door for files (#1852, epic #1851).
 *
 * It reads today's attachments as file records (src/types/File.ts): the
 * shared pool as the public place, and every vault the requester may read.
 * It writes through one door, `put` (#2148): a file goes into the place the
 * caller chose, after the permission for that place, with AttachmentManager
 * as the storage underneath; `placesWritableBy` lists the places a user may
 * write to. Rename, move, delete and per-place indexes are later steps
 * (docs/guides/storage-developer-guide.md).
 *
 * Read access is the existing rules, asked at this door:
 * - the public place needs `asset-read`, from the PDP;
 * - a vault is read through AttachmentManager's own vault reads, so the
 *   container rule (owner or delegate, never a role, admin included) decides
 *   exactly as it does for a vault page's files.
 *
 * The operator inventory (the migration dry run, #1859) is not on the
 * engine's door: only an instance opened by {@link FileManager.openForOperator},
 * from the command line, answers it.
 */

import BaseManager from './BaseManager.js';
import ConfigurationManager from './ConfigurationManager.js';
import AttachmentManager, { AUDIT_WRITE_FAILED, type AttachmentMetadata, type PutFile, type PutOptions, type RenamePageResult } from './AttachmentManager.js';
import IdentityManager from './IdentityManager.js';
import type ImportManager from './ImportManager.js';
import type PageManager from './PageManager.js';
import type SearchManager from './SearchManager.js';
import type SharedFolderManager from './SharedFolderManager.js';
import { systemContext } from '../context/bootActions.js';
import { IDENTITY_ID_PREFIX, ORPHAN_PREFIX } from '../utils/username.js';
import type PolicyDecisionPoint from '../security/PolicyDecisionPoint.js';
import { actorOf, isJobContext, type ActorContext } from '../context/ActorContext.js';
import { auditOwnerOf } from '../utils/auditOwner.js';
import { buildAttachmentAuditEvent, recordAuditEvent, type AttachmentDetail, type RenameNote, type AuditEventSink } from '../utils/auditEvents.js';
import { AUDIT_EVENT } from '../utils/auditEventNames.js';
import { bindAuditEvents } from '../utils/auditRegistry.js';
import type { StoreFileEntry } from '../types/Provider.js';
import fs from 'fs-extra';
import { statfs } from 'node:fs/promises';
import { UNKNOWN_UPLOADER, type AssetQuery, type AssetRecord } from '../types/Asset.js';
import { matchesMimeCategory } from '../utils/mimeCategory.js';
import { fileSearchBound } from '../utils/fileSearchDates.js';
import { ATTACHMENT_DATA_TOPIC, FILE_DATA_TOPIC } from '../cache/CacheDependencies.js';
import type { FileInventory, FilePlace, FileRecord, PlaceEntry } from '../types/File.js';
import type { FileVersionEntry } from '../types/Version.js';
import { pageUrl } from '../utils/pageUrl.js';
import type { WikiEngine } from '../types/WikiEngine.js';
import { isSharedFolderOwner, isValidStoreId, parsePrivatePageName, privateStoreLayoutFromConfig, SHARED_FOLDER_OWNER, systemCategoryVaults, type PrivateStoreLayout } from '../utils/privateStorePath.js';
import { privateStoreIdsOf } from '../utils/privateStoreFiles.js';
import { planClashRenames, planFileMigration, planPublicCopies, type FileCopyReport, type FileMigrationReport, type FileMigrationOptions, type SkippedVault } from '../utils/fileMigrationPlan.js';
import logger from '../utils/logger.js';
import { createHash } from 'node:crypto';
import { FileNameTaken, sameFileName } from '../utils/sameFileName.js';
import { ANONYMOUS_USERNAME } from '../context/JobContext.js';
import { assertUploadAllowed, uploadLimitsFrom } from '../utils/uploadLimits.js';
import { readVaultSealState } from '../utils/privateStoreMeta.js';
import { fileRecordHistory, type RecordListEntry } from '../utils/fileRecords.js';
import { AttachmentRenameError, checkNewName, rewriteAttachmentRefs, rewriteFileNameLinks, type RenameCode } from '../utils/attachmentRename.js';

const CANNOT_CHANGE_PAGE = 'You may not change this page.';
const PAGE_NOT_SAVED = 'The page could not be saved. Open it and change the file name there by hand.';

/** What a rename of a file record did: the pages it rewrote or left, by name (#3276). */
export interface FileRenameResult {
  id: string;
  from: string;
  to: string;
  pages: RenamePageResult[];
}

const SYSTEM_CATEGORY_KEY = 'ngdpbase.system-category';

/** The owner a public record names: its uploader, unless that is no user (`Unknown`, empty, an email used as a name). */
function recordedOwner(author: string | undefined): string | null {
  if (!author || author === UNKNOWN_UPLOADER || author.includes('@')) return null;
  return author;
}

/** The uploader a file record names, or undefined. */
function entryAuthor(entry: RecordListEntry): string | undefined {
  const author = entry.metadata?.author;
  return typeof author === 'string' ? author : undefined;
}

/**
 * What `put` hands back (#2149): the stored file's metadata, and, when
 * vetting cleaned it, what was removed (one note per kind), so the uploader
 * can be told.
 */
export type PutResult = AttachmentMetadata & {
  cleaned?: string[];
  warnings?: string[];
  /** The name the untouched upload was kept under beside the cleaned copy, when the site keeps originals (#2166). */
  originalKept?: string;
};

/** A place the Upload file dialog offers (#2149, #3466): its key in the form, the words the user reads, whether it is encrypted, and the place. */
export interface UploadPlace {
  key: string;
  label: string;
  place: FilePlace;
  encrypted: boolean;
}

/** Where the Upload file dialog was opened (#2149, #3466): only container paths (e.g. /shared/<folder>), never a page. */
export interface UploadWhere {
  path?: string;
}

function samePlace(a: FilePlace, b: FilePlace): boolean {
  if (a.kind === 'vault' && b.kind === 'vault') return a.owner === b.owner && a.vault === b.vault;
  if (a.kind === 'shared-folder' && b.kind === 'shared-folder') return a.folder === b.folder;
  return a.kind === 'public' && b.kind === 'public';
}

class FileManager extends BaseManager {
  /** Set only by {@link openForOperator}: this instance answers the inventory. */
  private operatorInstance = false;
  /** Set only by {@link openForOperator} with `copy`: this instance may write the migration's copies (#1859). */
  private copyInstance = false;

  constructor(engine: WikiEngine) {
    super(engine);
  }

  /**
   * Open the door read-only for an operator command (#1859): the site's
   * configuration and attachment index, with nothing else started and
   * nothing written. The site may be running; this process changes no file.
   *
   * With `copy` (#1859) it also opens what writing a file record needs: the page door, ICE vetting and the audit sink,
   * and sets `ngdpbase.files.storage` to `records` for this process only (never saved), so the site's own setting
   * stays as it is. `copy.audit` stands in for the audit manager, for a test.
   */
  static async openForOperator(options: { copy?: { audit?: AuditEventSink } } = {}): Promise<FileManager> {
    const managers = new Map<string, unknown>();
    const engine = { getManager: (name: string) => managers.get(name) ?? null } as unknown as WikiEngine;
    const config = new ConfigurationManager(engine);
    managers.set('ConfigurationManager', config);
    await config.initialize();
    // #2097: uploaders are stored as identity @ids; the dry run names owners by username.
    const identities = new IdentityManager(engine);
    managers.set('IdentityManager', identities);
    await identities.initialize({ readOnly: true });
    const attachments = new AttachmentManager(engine);
    managers.set('AttachmentManager', attachments);
    await attachments.initialize({ readOnly: true });
    const files = new FileManager(engine);
    files.operatorInstance = true;
    managers.set('FileManager', files);
    if (options.copy) {
      // A copy process has no other writer of its settings: this value is in memory only.
      config.setRuntimeProperty('ngdpbase.files.storage', 'records');
      bindAuditEvents((key, fallback) => config.getProperty(key, fallback));
      const { default: AuditManager } = await import('./AuditManager.js');
      const audit = options.copy.audit ?? new AuditManager(engine);
      managers.set('AuditManager', audit);
      if (!options.copy.audit) await (audit as InstanceType<typeof AuditManager>).initialize();
      const { default: ImportManager } = await import('./ImportManager.js');
      const imports = new ImportManager(engine);
      managers.set('ImportManager', imports);
      await imports.initialize();
      const { default: PageManager } = await import('./PageManager.js');
      const pages = new PageManager(engine);
      managers.set('PageManager', pages);
      await pages.initialize({ operator: true });
      files.copyInstance = true;
    }
    await files.initialize();
    return files;
  }

  // ── The viewer's door ────────────────────────────────────────────────────

  /** Every file `ctx` may read, newest first; `place` narrows it to one place. */
  async list(ctx: ActorContext, filter: { place?: FilePlace } = {}): Promise<FileRecord[]> {
    const all = await this.readable(ctx);
    return filter.place ? all.filter((f) => samePlace(f.place, filter.place as FilePlace)) : all;
  }

  /** The file with this id, when `ctx` may read it. */
  async get(id: string, ctx: ActorContext): Promise<FileRecord | null> {
    return (await this.readable(ctx)).find((f) => f.id === id) ?? null;
  }

  /**
   * A file's versions, oldest first (#1853): its upload, then each user edit
   * of its metadata, with who and when. Readable by whoever may read the file
   * (the public place, the requester's own vaults, a shared folder they may
   * read), through the same rule {@link get} applies.
   *
   * A file stored before versions were kept shows a version 1 marked
   * `synthesized`, from its upload time and uploader; it is never written back.
   * A page linking to the file is not a version. No bytes are kept: this is a
   * list of who changed what, not of copies.
   *
   * It refuses, never answers with an empty list: a file `ctx` may not read,
   * or that is not there, throws `Permission denied`, and so does a vault of
   * `ctx`'s that is locked. Pass `place` to name the vault asked about, so a
   * locked one is told apart from a file that is not there.
   *
   * @throws Error 'Permission denied: …' when the file is not readable by `ctx`, or its vault is locked
   */
  async history(id: string, ctx: ActorContext, place?: FilePlace): Promise<FileVersionEntry[]> {
    if (this.filesAreRecords()) return this.recordHistory(id, ctx, place);
    const attachments = this.engine.getManager<AttachmentManager>('AttachmentManager');
    if (!attachments) throw new Error('FileManager requires AttachmentManager');
    if (place && FileManager.isPlace(place) && (await this.lockedPlacesFor(ctx)).some((p) => samePlace(p.place, place))) {
      throw new Error('Permission denied: this vault is locked, so its files\' history cannot be read');
    }
    let found: FilePlace | undefined = (await this.readablePairs(ctx)).find((p) => p.file.id === id)?.file.place;
    if (!found) {
      const folder = (await attachments.readableFolderAssetRecords(ctx)).find((f) => f.files.some((a) => a.id === id));
      if (folder) found = { kind: 'shared-folder', folder: folder.folder };
    }
    const versions = found ? await attachments.fileVersionsIn(ctx, found, id) : null;
    if (!versions) throw new Error('Permission denied: you cannot read this file, or it does not exist');
    return versions;
  }

  /**
   * {@link history} on the page path (#3276): the entries kept on the record, one per upload, rename and replace,
   * with no bytes of an older version (jwilleke, 2026-12-29). The page walk decides, asked `asset-read`; a record
   * that is absent, refused, in a vault that is locked, or in another person's vault is one error.
   */
  private async recordHistory(id: string, ctx: ActorContext, place?: FilePlace): Promise<FileVersionEntry[]> {
    const pages = this.engine.getManager<PageManager>('PageManager');
    const where = place?.kind === 'vault' ? { owner: place.owner, store: place.vault } : undefined;
    const found = !pages || !ctx || place?.kind === 'shared-folder' ? null : await pages.readFileRecordFor(id, ctx, where);
    if (!found) {
      logger.info(`[FileManager] file.history.refused id=${id}`);
      throw new Error('Permission denied: you cannot read this file, or it does not exist');
    }
    const versions = fileRecordHistory(found.metadata);
    logger.debug(`[FileManager] file.history.read id=${id} versions=${versions.length}`);
    return versions;
  }

  /**
   * The files named `filename` that `ctx` may read: one per place at most,
   * since a name is unique within a place (today's pool can hold more than
   * one, which is what the migration's suffixes are for). `place` narrows it.
   * Names compare in Unicode NFC, case kept (#1854), so a macOS NFD file name
   * and the name typed find the same file.
   */
  async findByName(filename: string, ctx: ActorContext, place?: FilePlace): Promise<FileRecord[]> {
    const name = filename.normalize('NFC');
    return (await this.list(ctx, place ? { place } : {})).filter((f) => f.filename.normalize('NFC') === name);
  }

  /**
   * The username a public record's uploader names (#2097): the uploader is
   * stored as an identity @id, resolved through IdentityManager; an orphan,
   * an @id with no account, `Unknown` or an email names no owner.
   */
  private async ownerOf(author: string | undefined): Promise<string | null> {
    const recorded = recordedOwner(author);
    if (!recorded || (!recorded.startsWith(IDENTITY_ID_PREFIX) && !recorded.startsWith(ORPHAN_PREFIX))) return recorded;
    const identities = this.engine.getManager<IdentityManager>('IdentityManager');
    if (!identities) return null;
    return identities.usernameOf(systemContext(this.engine, 'a file record owner: the uploader username (#2097)'), recorded);
  }

  private async readable(ctx: ActorContext): Promise<FileRecord[]> {
    if (this.filesAreRecords()) return this.readableRecords(ctx);
    return (await this.readablePairs(ctx)).map((p) => p.file);
  }

  /**
   * `ngdpbase.files.storage` is `records` (#3276): the door reads and writes files as records on the page path.
   * Asked on every call, so setting it back to `legacy` returns every call to the old pool unchanged.
   */
  filesAreRecords(): boolean {
    return this.configManager()?.getProperty('ngdpbase.files.storage', 'legacy') === 'records';
  }

  /**
   * Every file record `ctx` may read, newest first, from the page path (#3276): the public place and the caller's own
   * vaults, each through the page door's walk (`PageManager.getAllRecords`). A vault that is locked is left out, never
   * read; another person's vault and a shared folder hold no records yet, so they are never listed.
   */
  private async readableRecords(ctx: ActorContext): Promise<FileRecord[]> {
    return (await this.readableRecordPairs(ctx)).map((p) => p.file);
  }

  /** {@link readableRecords} with the list entry each file came from, so a caller builds the asset row without a second read (#3306). */
  private async readableRecordPairs(ctx: ActorContext): Promise<Array<{ file: FileRecord; entry: RecordListEntry }>> {
    const pages = this.engine.getManager<PageManager>('PageManager');
    if (!pages || !ctx) return [];
    const out: Array<{ file: FileRecord; entry: RecordListEntry }> = [];
    const category = this.defaultCategory();
    for (const entry of await pages.getAllRecords(ctx, undefined, 'file')) {
      out.push({ file: FileManager.recordAsFile(entry, { kind: 'public' }, await this.ownerOf(entryAuthor(entry)), category), entry });
    }
    if (!ctx.username || ctx.username === ANONYMOUS_USERNAME) return FileManager.newestPairsFirst(out);
    for (const vault of await this.ownVaultIds(ctx)) {
      let entries: RecordListEntry[];
      try {
        entries = await pages.getAllRecords(ctx, { owner: ctx.username, store: vault }, 'file');
      } catch (err) {
        // A vault this context holds no key for: left out, as the old door leaves it out.
        logger.debug('[FileManager] a vault is left out of a listing: it could not be read', { vault, error: err instanceof Error ? err.message : String(err) });
        continue;
      }
      for (const entry of entries) {
        out.push({ file: FileManager.recordAsFile(entry, { kind: 'vault', owner: ctx.username, vault }, ctx.username, this.vaultCategory(vault)), entry });
      }
    }
    return FileManager.newestPairsFirst(out);
  }

  private static newestPairsFirst<T extends { file: FileRecord }>(pairs: T[]): T[] {
    return pairs.sort((a, b) => (b.file.dateCreated ?? '').localeCompare(a.file.dateCreated ?? ''));
  }

  /** A file record's front matter as the door's {@link FileRecord}: its uuid is the id, its title the file name. */
  private static recordAsFile(entry: RecordListEntry, place: FilePlace, owner: string | null, fallbackCategory: string | null): FileRecord {
    const m = entry.metadata ?? {};
    const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : v instanceof Date ? v.toISOString() : undefined);
    const created = str(m.created);
    const modified = str(m.lastModified);
    const name = entry.title;
    const url = place.kind === 'vault'
      ? `/files/vault/${encodeURIComponent(place.owner)}/${encodeURIComponent(place.vault)}/${encodeURIComponent(name)}`
      : `/files/public/${encodeURIComponent(name)}`;
    return {
      id: entry.uuid,
      filename: name,
      ...(str(m.description) ? { description: str(m.description) } : {}),
      keywords: Array.isArray(m.keywords) ? m.keywords.filter((k): k is string => typeof k === 'string') : [],
      encodingFormat: entry.encodingFormat,
      ...(typeof m.contentSize === 'number' ? { contentSize: m.contentSize } : {}),
      url,
      mentions: [],
      ...(created ? { dateCreated: created } : {}),
      ...(str(m.author) ? { author: str(m.author) } : {}),
      ...(modified && modified !== created ? { dateModified: modified } : {}),
      place,
      owner,
      systemCategory: str(m['system-category']) ?? fallbackCategory
    };
  }

  /** Every readable public and vault file with the stored record it came from, newest first. */
  private async readablePairs(ctx: ActorContext): Promise<Array<{ file: FileRecord; asset: AssetRecord }>> {
    const attachments = this.engine.getManager<AttachmentManager>('AttachmentManager');
    if (!attachments || !ctx) return [];
    const out: Array<{ file: FileRecord; asset: AssetRecord }> = [];
    if (await this.mayReadPublic(ctx)) {
      const category = this.defaultCategory();
      for (const asset of await attachments.sharedPoolAssetRecords()) {
        out.push({ file: FileManager.toFileRecord(asset, { kind: 'public' }, await this.ownerOf(asset.author), category), asset });
      }
    }
    for (const v of await attachments.readableVaultAssetRecords(ctx)) {
      const category = this.vaultCategory(v.vault);
      for (const asset of v.files) {
        out.push({ file: FileManager.toFileRecord(asset, { kind: 'vault', owner: v.owner, vault: v.vault }, v.owner, category), asset });
      }
    }
    return out.sort((a, b) => (b.file.dateCreated ?? '').localeCompare(a.file.dateCreated ?? ''));
  }

  /**
   * One search over every file `ctx` may read (#1857): the public place,
   * the requester's own vaults and the shared folders they may read, through
   * the same read rules {@link list} applies, with no new rule. Each hit is
   * the file record and the stored asset record it came from, so a caller
   * that shows asset rows keeps their shape.
   *
   * `text` matches any part of the file name, title, description, keywords,
   * media type or owner, any case, and a PDF's own text. `type` is `file`, or
   * the start of a media type; `page` finds no file. `since` and `until` compare
   * the date the file was created, both ends included; a date alone as
   * `until` runs to the end of that day (UTC). `owner` may be several
   * usernames, any of which matches; `keywords` keeps a file carrying any of
   * them, any case (#2302). Newest first.
   */
  async search(
    ctx: ActorContext,
    filter: { text?: string; type?: string; category?: string; owner?: string | string[]; keywords?: string[]; since?: string; until?: string; place?: FilePlace; mimeCategory?: NonNullable<AssetQuery['mimeCategory']> } = {}
  ): Promise<Array<{ file: FileRecord; asset: AssetRecord }>> {
    if (!ctx || filter.type === 'page') return [];
    const attachments = this.engine.getManager<AttachmentManager>('AttachmentManager');
    if (!attachments) return [];
    const records = this.filesAreRecords();
    // #3306: on records the public and vault files come from the page path, not from a scan of the pool.
    const pairs = records
      ? (await this.readableRecordPairs(ctx)).map(({ file, entry }) => ({ file, asset: FileManager.recordAsAsset(file, entry.metadata ?? {}) }))
      : await this.readablePairs(ctx);
    const folders = await attachments.readableFolderAssetRecords(ctx);
    for (const f of folders) {
      const place: FilePlace = { kind: 'shared-folder', folder: f.folder };
      for (const asset of f.files) pairs.push({ file: FileManager.toFileRecord(asset, place, await this.ownerOf(asset.author), null), asset });
    }
    const text = (filter.text ?? '').trim().toLowerCase();
    // Metadata and a PDF's own text, as the store matches them: the ids it finds, among files already readable.
    let storeHits: Set<string> | null = null;
    if (text) {
      const query: AssetQuery = { query: filter.text?.trim() };
      const folderFound = (await attachments.readableFolderAssetRecords(ctx, query)).flatMap((f) => f.files);
      if (records) {
        // A PDF's text is in the page search index; the shared-folder read above is the one legacy read that stays.
        const indexed = await this.engine.getManager<SearchManager>('SearchManager')?.searchFileIds(ctx, filter.text?.trim() ?? '');
        storeHits = new Set([...(indexed ?? []), ...folderFound.map((a) => a.id)]);
      } else {
        const found = [
          ...(await attachments.sharedPoolAssetRecords(query)),
          ...(await attachments.readableVaultAssetRecords(ctx, query)).flatMap((v) => v.files),
          ...folderFound
        ];
        storeHits = new Set(found.map((a) => a.id));
      }
    }
    const since = fileSearchBound(filter.since, 'start');
    const until = fileSearchBound(filter.until, 'end');
    const type = (filter.type ?? '').toLowerCase();
    const owners = new Set((Array.isArray(filter.owner) ? filter.owner : [filter.owner ?? '']).map((o) => o.toLowerCase()).filter(Boolean));
    const keywords = (filter.keywords ?? []).map((k) => k.toLowerCase()).filter(Boolean);
    const hits = pairs.filter(({ file }) => {
      if (filter.place && !samePlace(file.place, filter.place)) return false;
      if (type && type !== 'file' && !file.encodingFormat.toLowerCase().startsWith(type)) return false;
      if (filter.category && file.systemCategory !== filter.category) return false;
      if (owners.size > 0 && !owners.has((file.owner ?? '').toLowerCase())) return false;
      if (keywords.length > 0 && !(file.keywords ?? []).some((k) => keywords.includes(k.toLowerCase()))) return false;
      if (filter.mimeCategory && !matchesMimeCategory(file.encodingFormat, filter.mimeCategory)) return false;
      if (since !== null || until !== null) {
        const created = file.dateCreated ? Date.parse(file.dateCreated) : NaN;
        if (Number.isNaN(created) || (since !== null && created < since) || (until !== null && created > until)) return false;
      }
      if (text) {
        const haystack = [file.filename, file.name, file.description, ...(file.keywords ?? []), file.encodingFormat, file.owner]
          .filter(Boolean).join('\n').toLowerCase();
        if (!haystack.includes(text) && !storeHits?.has(file.id)) return false;
      }
      return true;
    });
    return hits.sort((a, b) => (b.file.dateCreated ?? '').localeCompare(a.file.dateCreated ?? ''));
  }

  // ── The read side of /files (#2150) ──────────────────────────────────────

  /**
   * The places `ctx` can open now (#2150): the public place when the PDP
   * grants `asset-read`; each of the user's own vaults the container rule
   * lets them read and whose key this context holds (a locked sealed vault is
   * left out, never shown empty); each shared folder they may read
   * (`shared-folder-read`). Another user's vault is never one. Every vault
   * kind is a place, an add-on's (`phr`) included (operator, 2026-12-11). An
   * affordance: nothing is recorded.
   */
  async placesReadableBy(ctx: ActorContext): Promise<FilePlace[]> {
    const attachments = this.engine.getManager<AttachmentManager>('AttachmentManager');
    if (!ctx || !attachments) return [];
    const out: FilePlace[] = (await this.mayReadPublic(ctx)) ? [{ kind: 'public' }] : [];
    const vaults = await attachments.readableVaultAssetRecords(ctx);
    for (const v of vaults.sort((a, b) => a.vault.localeCompare(b.vault))) out.push({ kind: 'vault', owner: v.owner, vault: v.vault });
    const folders = await this.engine.getManager<SharedFolderManager>('SharedFolderManager')?.foldersReadableBy(ctx) ?? [];
    for (const folder of [...folders].sort()) out.push({ kind: 'shared-folder', folder });
    return out;
  }

  /**
   * The sealed vaults of `ctx`'s own that are locked in this session (#2150,
   * slice 3): the container rule lets them reach the vault and its key is not
   * held. Only the place, its key and the words for it, never a page or file
   * name, and nothing for anyone else's vault: an admin, an anonymous or share
   * visitor gets an empty list. Not readable: {@link placesReadableBy} and
   * {@link contents} still leave the vault out, so this is the one place it is
   * named, to its owner, so the page can offer to unlock it.
   */
  async lockedPlacesFor(ctx: ActorContext): Promise<UploadPlace[]> {
    const attachments = this.engine.getManager<AttachmentManager>('AttachmentManager');
    if (!ctx || !attachments) return [];
    const out: UploadPlace[] = [];
    for (const vault of await attachments.lockedVaultIds(ctx)) {
      const place: FilePlace = { kind: 'vault', owner: ctx.username, vault };
      out.push({ key: FileManager.placeKey(place), label: this.placeLabel(place), place, encrypted: true });
    }
    return out;
  }

  /**
   * What is in `place`, as `ctx` may see it (#2150): its pages and its files
   * in one list, by title. Empty for a place {@link placesReadableBy} does not
   * offer `ctx`, whatever the caller asked for. `type` is `page`, `file` or
   * the start of a media type (`image`, `application/pdf`); `name` matches any
   * part of a title or file name, any case.
   *
   * Public pages come through `PageManager.listPageRefs`, kept as the
   * reader's own page rules allow (`filterPagesFor`); a vault's or folder's
   * through `listVaultPages`.
   */
  async contents(ctx: ActorContext, place: FilePlace, filter: { type?: string; name?: string } = {}): Promise<PlaceEntry[]> {
    if (!FileManager.isPlace(place)) return [];
    if (!(await this.placesReadableBy(ctx)).some((p) => samePlace(p, place))) return [];
    const pageManager = this.engine.getManager<PageManager>('PageManager');
    const pages: Array<{ name: string; title: string }> = !pageManager ? []
      : place.kind === 'public'
        ? (await pageManager.filterPagesFor(ctx, (await pageManager.listPageRefs()).map((p) => p.name).filter((name) => !parsePrivatePageName(name))))
          .map((name) => ({ name, title: name }))
        : await pageManager.listVaultPages(ctx, place.kind === 'vault' ? place.owner : SHARED_FOLDER_OWNER, place.kind === 'vault' ? place.vault : place.folder);
    const entries: PlaceEntry[] = [
      ...pages.map((p) => ({ type: 'page' as const, title: p.title, url: pageUrl(p.name), encodingFormat: 'text/markdown', place, pageName: p.name })),
      ...(await this.filesIn(ctx, place)).map((f) => ({ type: 'file' as const, title: f.filename, url: f.url, encodingFormat: f.encodingFormat, place, file: f }))
    ];
    const type = filter.type ?? '';
    const name = (filter.name ?? '').toLowerCase();
    return entries
      .filter((e) => !type || e.type === type || (type !== 'page' && type !== 'file' && e.encodingFormat.startsWith(type)))
      .filter((e) => !name || e.title.toLowerCase().includes(name))
      .sort((a, b) => a.title.localeCompare(b.title));
  }

  /** The files in one place `ctx` may read: the public pool and own vaults through {@link list}, a shared folder's through its store. */
  private async filesIn(ctx: ActorContext, place: FilePlace): Promise<FileRecord[]> {
    if (place.kind !== 'shared-folder') return this.list(ctx, { place });
    const attachments = this.engine.getManager<AttachmentManager>('AttachmentManager');
    const found = (await attachments?.readableFolderAssetRecords(ctx))?.find((f) => f.folder === place.folder);
    return (found?.files ?? []).map((asset) => FileManager.toFileRecord(asset, place, null, null));
  }

  /** `asset-read` for the public place, from the PDP. No PDP, no answer: closed. */
  private async mayReadPublic(ctx: ActorContext): Promise<boolean> {
    const pdp = this.engine.getManager<PolicyDecisionPoint>('PolicyDecisionPoint');
    if (!pdp) return false;
    return pdp.permits(ctx, 'asset-read');
  }

  // ── The write door (#2148) ───────────────────────────────────────────────

  /**
   * The places `ctx` may put a file in (#2148, operator 2026-10-30): the
   * public place when the PDP grants `asset-upload`; each of the user's own
   * vaults the vault rule lets them upload to (the default vault, and every
   * vault they already have); each shared folder where they hold
   * `shared-folder-file`. A place they may not write to is never listed.
   *
   * Each place is asked exactly as {@link put} asks it, so what is offered is
   * what the door allows. An affordance: nothing is recorded.
   */
  async placesWritableBy(ctx: ActorContext): Promise<FilePlace[]> {
    if (!ctx) return [];
    const candidates: FilePlace[] = [{ kind: 'public' }];
    for (const vault of await this.ownVaultIds(ctx)) candidates.push({ kind: 'vault', owner: ctx.username, vault });
    for (const folder of this.engine.getManager<SharedFolderManager>('SharedFolderManager')?.folderNames() ?? []) {
      candidates.push({ kind: 'shared-folder', folder });
    }
    const out: FilePlace[] = [];
    for (const place of candidates) {
      if (await this.mayPut(ctx, place)) out.push(place);
    }
    return out;
  }

  /**
   * Put a file in `place` (#2148): the one write door. The permission for
   * that place is asked first, and a refusal stores nothing. Then ICE vets
   * the file (#2149): its type from its bytes, and its format's shim cleans
   * it; the cleaned copy is the one kept. AttachmentManager stores it as the
   * place requires (sealed in a sealed vault or shared folder), and this door
   * records the upload with what vetting removed (a sealed place's file by
   * id only, #2048). No page decides the place: `options.pageName` is only
   * the page that shows it.
   *
   * @throws Error 'Permission denied: …' when `ctx` may not write there, or
   *   is nobody (#1926); a route answers it 401 or 403.
   * @throws IceVetRefused when the file could not be checked; nothing is stored
   * @throws FileNameTaken when the place already holds a different file of this name (#3246); nothing is stored
   */
  async put(ctx: ActorContext, place: FilePlace, file: PutFile, options: PutOptions = {}): Promise<PutResult> {
    const attachments = this.engine.getManager<AttachmentManager>('AttachmentManager');
    if (!attachments) throw new Error('FileManager requires AttachmentManager');
    if (!ctx) throw new Error('Permission denied: no context supplied');
    if (!place) throw new Error('Choose where this file goes before uploading.');
    if (!FileManager.isPlace(place)) throw new Error('Not a place a file can be put in');
    if (!(await this.mayPut(ctx, place))) {
      logger.warn(`📎 Permission denied: ${ctx.username} may not put a file in ${FileManager.describePlace(place)}`);
      throw new Error('Permission denied: You do not have permission to upload attachments');
    }
    const imports = this.engine.getManager<ImportManager>('ImportManager');
    if (!imports) throw new Error('FileManager requires ImportManager: every file is vetted before it is kept (#2149)');
    const vetted = await imports.vetFile({
      name: file.info.originalName,
      bytes: file.bytes,
      ...(file.info.mimeType ? { mediaType: file.info.mimeType } : {})
    }, ctx, options.importRun);
    if (this.filesAreRecords()) return this.putRecord(ctx, place, file.info.originalName, vetted, options);
    // #3246: after vetting, since the cleaned bytes are what is kept and what the pool hashes.
    await this.assertNameFree(ctx, place, file.info.originalName, vetted.bytes);
    const stored = await attachments.storeInPlace(ctx, place, {
      bytes: vetted.bytes,
      // A cleaned file is the size of what is kept; otherwise the size given, as before.
      info: { ...file.info, mimeType: vetted.mediaType, ...(vetted.removed.length > 0 ? { size: vetted.bytes.length } : {}) }
    }, options, vetted.text ? { text: vetted.text.text, needsOcr: vetted.text.needsOcr } : undefined);
    const cleaned = vetted.removed.map(r => r.detail);
    const warnings = (vetted.warnings ?? []).map(w => w.detail);
    // #1854: a page linking this file by name re-renders.
    await this.engine.getManager<{ bump(topic: string): Promise<string> }>('CacheManager')?.bump(FILE_DATA_TOPIC);
    // #1183, #2149: recorded here, at the owner's door, so every write path is covered.
    await this.recordFileEvent('upload', ctx, { ...stored.record, ...(cleaned.length > 0 ? { cleaned } : {}), ...(warnings.length > 0 ? { warnings } : {}) }, options.wikiContext);
    const original = await this.keepOriginal(ctx, place, file.info.originalName, vetted, async (copyName, bytes) => {
      await this.assertNameFree(ctx, place, copyName, bytes);
      const copy = await attachments.storeInPlace(ctx, place, { bytes, info: { ...file.info, originalName: copyName, mimeType: vetted.mediaType, size: bytes.length } }, options);
      await this.engine.getManager<{ bump(topic: string): Promise<string> }>('CacheManager')?.bump(FILE_DATA_TOPIC);
      await this.recordFileEvent('upload', ctx, copy.record, options.wikiContext);
    });
    const told = [...warnings, ...original.warnings];
    return {
      ...stored.metadata,
      ...(cleaned.length > 0 ? { cleaned } : {}),
      ...(told.length > 0 ? { warnings: told } : {}),
      ...(original.kept ? { originalKept: original.kept } : {})
    };
  }

  /**
   * Keep the untouched upload beside the cleaned copy (#2166), when vetting handed it back because the site keeps
   * originals of cleaned spreadsheets. `store` puts one file in the same place by the same door as the cleaned copy, so
   * its readers are the cleaned copy's. The copy is named `<name> (original)<ext>`. It is an extra: when it cannot be
   * stored (its name is taken, a disk error) the cleaned copy stays stored and the uploader is told, in words, that the
   * original was not kept. Logged by reason, never by file name.
   */
  private async keepOriginal(
    ctx: ActorContext,
    place: FilePlace,
    name: string,
    vetted: { original?: Buffer },
    store: (copyName: string, bytes: Buffer) => Promise<void>
  ): Promise<{ kept?: string; warnings: string[] }> {
    if (!vetted.original) return { warnings: [] };
    const copyName = FileManager.originalCopyName(name);
    try {
      await store(copyName, vetted.original);
      return { kept: copyName, warnings: [] };
    } catch (err) {
      const taken = err instanceof FileNameTaken;
      logger.warn(`📎 The original of a cleaned spreadsheet was not kept for ${ctx.username} in ${FileManager.describePlace(place)}: ${taken ? 'its name is taken' : err instanceof Error ? err.name : 'store failed'}`);
      return {
        warnings: [taken
          ? `The original was not kept beside the cleaned copy: a file named "${copyName}" is already here. Rename or delete it and upload the file again to keep the original too.`
          : 'The original was not kept beside the cleaned copy: it could not be stored.']
      };
    }
  }

  /** `Budget.xlsx` → `Budget (original).xlsx`. */
  private static originalCopyName(name: string): string {
    const dot = name.lastIndexOf('.');
    return dot > 0 ? `${name.slice(0, dot)} (original)${name.slice(dot)}` : `${name} (original)`;
  }

  /**
   * Refuse a file whose name `place` already holds, unless the held file of
   * that name has the same bytes (the stores keep one copy of identical bytes
   * and return its record, so nothing new would be stored). Names compare as
   * {@link sameFileName} does. The place is listed without the caller's read
   * permission, so a write-only uploader is refused too; if it cannot be
   * listed the error propagates and nothing is stored. Logged by place only,
   * never the name.
   *
   * @throws FileNameTaken when a different file of this name is there
   */
  private async assertNameFree(ctx: ActorContext, place: FilePlace, name: string, bytes: Buffer): Promise<void> {
    const attachments = this.engine.getManager<AttachmentManager>('AttachmentManager');
    const held = (await attachments?.heldFilesIn(ctx, place)) ?? [];
    const fingerprint = createHash('sha256').update(bytes).digest('hex');
    if (!held.some((f) => sameFileName(f.name, name)) || held.some((f) => f.fingerprint === fingerprint)) return;
    this.refuseTakenName(ctx, place, name);
  }

  /** @throws FileNameTaken always; logged by place only, never the name. */
  private refuseTakenName(ctx: ActorContext, place: FilePlace, name: string): never {
    logger.warn(`📎 File name taken: a file of that name is already in ${FileManager.describePlace(place)}, upload by ${ctx.username} refused`);
    const where = place.kind === 'public' ? 'the public place'
      : place.kind === 'shared-folder' ? `the shared folder '${place.folder}'`
        : `your vault '${place.vault}'`;
    throw new FileNameTaken(`A file named "${name}" is already in ${where}. Rename or delete the first file, then upload this one again.`);
  }

  /**
   * `put` on the page path (#3276): the file is a record plus bytes, never in the old pool. What the old pool enforces at
   * store time holds here too (not empty, the size limit, the allowed types, a signed-in uploader), and a name is unique
   * within its place: the same bytes under the same name is the file already held, any other file of that name is refused.
   * The same bytes under another name is a second record. Only the public place and the caller's own vault hold records
   * yet; a shared folder, or a delegate's upload into another person's vault, is refused and nothing is stored.
   * The record is recorded as the old path records an upload, a vault's by id only (#2048).
   */
  private async putRecord(
    ctx: ActorContext,
    place: FilePlace,
    name: string,
    vetted: { bytes: Buffer; mediaType: string; text?: { text: string; needsOcr: number[] } | null; removed: { detail: string }[]; warnings?: { detail: string }[]; original?: Buffer },
    options: PutOptions
  ): Promise<PutResult> {
    const pages = this.engine.getManager<PageManager>('PageManager');
    if (!pages) throw new Error('FileManager requires PageManager to keep a file as a record');
    if (place.kind === 'shared-folder') {
      throw new Error(`Files in a shared folder are not kept as records yet: set ngdpbase.files.storage to "legacy" to upload into '${place.folder}'`);
    }
    if (!ctx.username || ctx.username === ANONYMOUS_USERNAME) throw new Error('Permission denied: you must be signed in to upload a file');
    const config = this.configManager();
    assertUploadAllowed({ mimeType: vetted.mediaType, size: vetted.bytes.length }, uploadLimitsFrom((key, fallback) => config ? config.getProperty(key, fallback) : fallback));
    const where = place.kind === 'vault' ? { owner: place.owner, store: place.vault } : undefined;
    const sha256 = createHash('sha256').update(vetted.bytes).digest('hex');
    const taken = (await pages.heldFileRecords(ctx, where)).filter(held => sameFileName(held.name, name));
    const same = taken.find(held => held.sha256 === sha256);
    if (taken.length > 0 && !same) this.refuseTakenName(ctx, place, name);
    const cleaned = vetted.removed.map(r => r.detail);
    const warnings = (vetted.warnings ?? []).map(w => w.detail);
    const category = place.kind === 'vault' ? this.vaultCategory(place.vault) : this.defaultCategory();
    const author = await this.engine.getManager<IdentityManager>('IdentityManager')
      ?.storedReferenceOf(systemContext(this.engine, 'store a file uploader as identity @id (#2097)'), ctx.username) ?? ctx.username;
    const uuid = same ? same.uuid : (await pages.saveFileRecord({
      name,
      bytes: vetted.bytes,
      encodingFormat: vetted.mediaType,
      metadata: {
        author,
        ...(options.description ? { description: options.description } : {}),
        ...(category ? { 'system-category': category } : {}),
        ...(vetted.text ? { bodyText: vetted.text.text, needsOcr: vetted.text.needsOcr } : {})
      },
      ...(where ? { place: where } : {})
    }, ctx)).uuid;
    await this.engine.getManager<{ bump(topic: string): Promise<string> }>('CacheManager')?.bump(FILE_DATA_TOPIC);
    if (!same) await this.recordFileEvent('upload', ctx, await this.recordedUpload(place, uuid, name, vetted.bytes.length, options, cleaned, warnings), options.wikiContext);
    const url = place.kind === 'vault'
      ? `/files/vault/${encodeURIComponent(place.owner)}/${encodeURIComponent(place.vault)}/${encodeURIComponent(name)}`
      : `/files/public/${encodeURIComponent(name)}`;
    // #2166: the untouched upload beside the cleaned copy, a record of its own in the same place.
    const original = await this.keepOriginal(ctx, place, name, vetted, async (copyName, bytes) => {
      await this.putRecord(ctx, place, copyName, { bytes, mediaType: vetted.mediaType, text: null, removed: [] }, options);
    });
    const told = [...warnings, ...original.warnings];
    return {
      identifier: uuid, id: uuid, name, filename: name, url,
      encodingFormat: vetted.mediaType, mimeType: vetted.mediaType,
      contentSize: vetted.bytes.length, size: vetted.bytes.length,
      description: options.description ?? '',
      ...(place.kind === 'vault' ? { isPrivate: true, creator: place.owner, store: place.vault } : {}),
      ...(cleaned.length > 0 ? { cleaned } : {}),
      ...(told.length > 0 ? { warnings: told } : {}),
      ...(original.kept ? { originalKept: original.kept } : {})
    };
  }

  /** Where a record is kept, as the page door names it: the public space, or the caller's own vault. */
  private static whereOf(place: FilePlace): { owner: string; store: string } | undefined {
    return place.kind === 'vault' ? { owner: place.owner, store: place.vault } : undefined;
  }

  /** The reference a record's history names the actor by: their identity @id, the username when there is none (#2097). */
  private async actorReference(ctx: ActorContext): Promise<string> {
    return await this.engine.getManager<IdentityManager>('IdentityManager')
      ?.storedReferenceOf(systemContext(this.engine, 'store a file change actor as identity @id (#2097)'), ctx.username ?? '') ?? ctx.username ?? 'unknown';
  }

  private async bumpFileTopics(topics: string[]): Promise<void> {
    const cache = this.engine.getManager<{ bump(topic: string): Promise<string> }>('CacheManager');
    for (const topic of topics) await cache?.bump(topic);
  }

  /**
   * Whether `id` is a file kept as a record that `ctx` may open (#3276): false with `ngdpbase.files.storage` at
   * `legacy`, for an id the old pool owns, and for a record `ctx` may not read, so the caller gets the old path's
   * answer and not one that tells the record is there. The read is the page walk's `view` decision on the record's
   * front matter (no bytes, no audit entry). The rename route asks it to pick the door; the decision to rename
   * stays in {@link rename}.
   */
  async hasRecord(id: string, ctx: ActorContext): Promise<boolean> {
    if (!this.filesAreRecords()) return false;
    const pages = this.engine.getManager<PageManager>('PageManager');
    return !!ctx && !!pages && pages.mayActOnFileRecord(id, 'view', ctx, undefined, false);
  }

  /**
   * The bytes of a file kept as a record (#3276, #3308), with its name and type, when the page walk lets `ctx` view it
   * (the public place, then the caller's own vaults); null when it is absent, refused, in a vault that is locked or in
   * another person's vault, which no caller can tell apart. The bytes are read only after that decision. Null with
   * `ngdpbase.files.storage` at `legacy`. Logs `file.read.served` or `file.read.refused` by id and place kind, never by name.
   */
  async readBytes(id: string, ctx: ActorContext): Promise<{ name: string; encodingFormat: string; bytes: Buffer; place: FilePlace } | null> {
    if (!this.filesAreRecords()) return null;
    const pages = this.engine.getManager<PageManager>('PageManager');
    const located = pages && ctx ? await pages.readFileRecordFor(id, ctx) : null;
    const found = located && pages ? await pages.getFileRecord(id, ctx, located.place) : null;
    if (!located || !found) {
      logger.info(`[FileManager] file.read.refused id=${id} store=records`);
      return null;
    }
    const place: FilePlace = located.place ? { kind: 'vault', owner: located.place.owner, vault: located.place.store } : { kind: 'public' };
    const type = found.metadata.encodingFormat;
    const title = found.metadata.title;
    logger.info(`[FileManager] file.read.served id=${id} place=${place.kind} store=records`);
    return {
      name: typeof title === 'string' ? title : '',
      encodingFormat: typeof type === 'string' && type ? type : 'application/octet-stream',
      bytes: found.bytes,
      place
    };
  }

  /**
   * Rename a file kept as a record (#3276, #3217): the same uuid, a new name, one history entry, and the by-name
   * links in the pages of the same place rewritten. The page walk decides, asked `asset-edit`, as for a page: a
   * record that is absent, refused or in a locked vault is one `FORBIDDEN`, and nothing is read or changed.
   * The new name keeps the extension, holds no slash or quote, and is free in the place in any letter case.
   *
   * What is rewritten, in the pages `ctx` may open and change of the file's own place (the public pages for a
   * public file, the vault's pages for a vault file): a bracket link (`[Harbour.png]`, `[text|Harbour.png]`) and the
   * `src` of an `Image` or `ATTACH` plugin that names the file. A page `ctx` may open but not change is left alone
   * and listed as skipped; a page `ctx` may not open is never read.
   *
   * Recorded in the audit log before anything changes, which must succeed (an `AUDIT_WRITE_FAILED` error, nothing
   * changed), and again with the outcome, which may not. A sealed vault's file is recorded by id and store only,
   * and no log line or message carries a file name.
   *
   * @throws AttachmentRenameError FORBIDDEN, BAD_NAME, EXTENSION, UNCHANGED, NAME_TAKEN or NOT_RENAMED
   */
  async rename(id: string, newName: string, ctx: ActorContext, wikiContext?: { request?: { ip?: string } | null }): Promise<FileRenameResult> {
    if (!this.filesAreRecords()) {
      throw new Error('Rename on the file door needs ngdpbase.files.storage set to "records"; the old pool renames through AttachmentManager.renameAttachment');
    }
    const pages = this.engine.getManager<PageManager>('PageManager');
    if (!pages) throw new Error('FileManager requires PageManager to keep a file as a record');
    const refuse = (code: RenameCode, message: string): never => {
      logger.info(`[FileManager] file.rename.refused id=${id} code=${code}`);
      throw new AttachmentRenameError(code, message);
    };
    const found = ctx && await pages.mayActOnFileRecord(id, 'edit', ctx) ? await pages.readFileRecordFor(id, ctx) : null;
    if (!found) return refuse('FORBIDDEN', 'You may not change this file.');
    const from = typeof found.metadata.title === 'string' ? found.metadata.title : '';
    const where = found.place;
    const place: FilePlace = where ? { kind: 'vault', owner: where.owner, vault: where.store } : { kind: 'public' };
    let to: string;
    try {
      to = checkNewName(from, newName);
    } catch (err) {
      return err instanceof AttachmentRenameError ? refuse(err.code, err.message) : (() => { throw err; })();
    }
    const held = await pages.heldFileRecords(ctx, where);
    if (held.some((f) => f.uuid !== id && sameFileName(f.name, to))) {
      return refuse('NAME_TAKEN', 'Another file in this place already has that name, in some letter case. Choose a different name.');
    }
    const sealed = place.kind === 'vault' && !(await this.isPlainVault(place));
    const plan = await this.planRecordRename(pages, place, from, to, ctx);
    const recorded = (note: RenameNote): AttachmentDetail & { rename: RenameNote } => sealed && where
      ? { attachmentId: id, sealedStore: where, rename: note }
      : { attachmentId: id, filename: to, ...(where ? { inStore: where } : {}), rename: note.phase === 'start' ? { ...note, from } : note };
    try {
      await this.recordFileEvent('rename', ctx, recorded({ phase: 'start', pagesPlanned: plan.willChange.length }), wikiContext);
    } catch (err) {
      logger.error(`[FileManager] file.rename.failed id=${id} stage=audit`);
      throw err;
    }
    try {
      await pages.updateFileRecord(id, { name: to, history: { by: await this.actorReference(ctx), kind: 'rename', fields: ['filename'] } }, ctx, where);
    } catch (err) {
      logger.error(`[FileManager] file.rename.failed id=${id} stage=swap error=${err instanceof Error ? err.name : 'unknown'}`);
      await this.recordRenameOutcome(ctx, recorded({ phase: 'outcome', outcome: 'failed' }), wikiContext);
      if (err instanceof FileNameTaken) return refuse('NAME_TAKEN', 'Another file in this place already has that name, in some letter case. Choose a different name.');
      throw new AttachmentRenameError('NOT_RENAMED', 'The file was not renamed, and no page was changed. Try again in a moment, and tell an administrator if it keeps failing.');
    }
    const results: RenamePageResult[] = plan.notChangeable.map((name) => ({ name, result: 'skipped', reason: CANNOT_CHANGE_PAGE }));
    for (const page of plan.willChange) {
      try {
        await pages.savePage(page.name, page.rewritten, page.metadata, ctx);
        results.push({ name: page.name, result: 'updated' });
      } catch (err) {
        const refused = (err as { name?: string } | null)?.name === 'PageWriteRefusedError';
        logger.warn(`[FileManager] file.rename.page-skipped id=${id} error=${err instanceof Error ? err.name : 'unknown'}`);
        results.push({ name: page.name, result: 'skipped', reason: refused ? (err as Error).message : PAGE_NOT_SAVED });
      }
    }
    await this.bumpFileTopics([FILE_DATA_TOPIC, ATTACHMENT_DATA_TOPIC]);
    const updated = results.filter((r) => r.result === 'updated').length;
    await this.recordRenameOutcome(ctx, recorded({ phase: 'outcome', outcome: 'done', pagesChanged: updated, pagesNotUpdated: results.length - updated }), wikiContext);
    logger.info(`[FileManager] file.rename.applied id=${id} updated=${updated} skipped=${results.length - updated}`);
    return { id, from, to, pages: results };
  }

  /**
   * Delete a file record and its bytes (#3276), as `PageManager.deletePage` deletes a page: through the page path, the
   * walk deciding `asset-delete`. Returns true when the file was deleted, and false when there is no such file to
   * delete: an id that never existed, a file already deleted, another person's vault, and a vault that is locked, which
   * a page that is not there answers alike. A file the walk refuses throws, naming a next step. Needs
   * `ngdpbase.files.storage` set to `records`; the old pool deletes through AttachmentManager.deleteAttachment.
   *
   * Recorded in the audit log before anything is removed, which must succeed (an `AUDIT_WRITE_FAILED` error, nothing
   * removed). A sealed vault's file is recorded by id and store only and is removed unopened; no log line or message
   * carries a file name. The file is removed outright: it has no trash. Its search document is removed with it (#3307).
   *
   * @throws Error 'Permission denied: …' when the walk refuses; an `AUDIT_WRITE_FAILED` error when the record cannot be written
   */
  async delete(id: string, ctx: ActorContext, wikiContext?: { request?: { ip?: string } | null }): Promise<boolean> {
    if (!this.filesAreRecords()) {
      throw new Error('Delete on the file door needs ngdpbase.files.storage set to "records"; the old pool deletes through AttachmentManager.deleteAttachment');
    }
    const pages = this.engine.getManager<PageManager>('PageManager');
    if (!pages) throw new Error('FileManager requires PageManager to keep a file as a record');
    if (!ctx) throw new Error('FileManager.delete requires an ActorContext');
    let deleted: boolean;
    try {
      deleted = await pages.deleteFileRecord(id, ctx, {
        beforeDelete: async ({ metadata, place: where }) => {
          const place: FilePlace = where ? { kind: 'vault', owner: where.owner, vault: where.store } : { kind: 'public' };
          const sealed = place.kind === 'vault' && !(await this.isPlainVault(place));
          const size = typeof metadata.contentSize === 'number' ? metadata.contentSize : undefined;
          const detail: AttachmentDetail = sealed && where
            ? { attachmentId: id, sealedStore: where }
            : { attachmentId: id, filename: typeof metadata.title === 'string' ? metadata.title : '', ...(size !== undefined ? { sizeBytes: size } : {}), ...(where ? { inStore: where } : {}) };
          await this.recordFileEvent('delete', ctx, detail, wikiContext);
        }
      });
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Permission denied')) {
        logger.info(`[FileManager] file.delete.refused id=${id}`);
        throw new Error('Permission denied: you may not delete this file. Ask an administrator, or the file\'s owner, for delete access.', { cause: err });
      }
      logger.error(`[FileManager] file.delete.failed id=${id} error=${err instanceof Error ? err.name : 'unknown'}`);
      throw err;
    }
    if (!deleted) {
      logger.info(`[FileManager] file.delete.notfound id=${id}`);
      return false;
    }
    await this.bumpFileTopics([FILE_DATA_TOPIC, ATTACHMENT_DATA_TOPIC]);
    logger.info(`[FileManager] file.delete.applied id=${id}`);
    return true;
  }

  /** The second record of a rename, written after the fact: a failure is logged and never undoes it. */
  private async recordRenameOutcome(ctx: ActorContext, detail: AttachmentDetail & { rename: RenameNote }, wikiContext?: { request?: { ip?: string } | null }): Promise<void> {
    try {
      await this.recordFileEvent('rename', ctx, detail, wikiContext);
    } catch (err) {
      logger.error(`[FileManager] file.rename.outcome-not-recorded id=${detail.attachmentId} error=${err instanceof Error ? err.name : 'unknown'}`);
    }
  }

  /** Whether a vault is held in the clear: the one place a record may name the file (#2048). */
  private async isPlainVault(place: Extract<FilePlace, { kind: 'vault' }>): Promise<boolean> {
    const pagesDirectory = this.configManager()?.getResolvedDataPath?.('ngdpbase.page.provider.filesystem.storagedir', './data/pages');
    return Boolean(pagesDirectory) && (await readVaultSealState(pagesDirectory as string, place.owner, place.vault, this.storeLayout())).state === 'plain';
  }

  /**
   * The pages a rename of `from` to `to` rewrites (#3276): of the file's own place only, since a name is unique
   * per place, and only those `ctx` may open. A page that names the file is one the rewrite changes; of those,
   * the ones `ctx` may edit are rewritten and the rest are listed, never changed.
   */
  private async planRecordRename(pages: PageManager, place: FilePlace, from: string, to: string, ctx: ActorContext): Promise<{
    willChange: Array<{ name: string; rewritten: string; metadata: Record<string, unknown> }>;
    notChangeable: string[];
  }> {
    const openable = place.kind === 'vault'
      ? await pages.filterPagesFor(ctx, (await pages.listVaultPages(ctx, place.owner, place.vault)).map((p) => p.name), 'view')
      : await pages.listPagesFor(ctx as unknown as Parameters<PageManager['listPagesFor']>[0], 'view');
    const found: Array<{ name: string; rewritten: string; metadata: Record<string, unknown> }> = [];
    for (const name of openable) {
      const page = await pages.getPage(name, ctx);
      const content = page?.content ?? '';
      if (!content) continue;
      const refs = new Set([...AttachmentManager.extractLocalAttachmentRefs(content)].filter((ref) => ref === from || AttachmentManager.basenameOf(ref) === from));
      const rewritten = rewriteFileNameLinks(rewriteAttachmentRefs(content, from, to, refs), from, to);
      if (rewritten !== content) found.push({ name, rewritten, metadata: page?.metadata ?? {} });
    }
    const editable = new Set(found.length > 0 ? await pages.filterPagesFor(ctx, found.map((f) => f.name), 'edit') : []);
    return { willChange: found.filter((f) => editable.has(f.name)), notChangeable: found.filter((f) => !editable.has(f.name)).map((f) => f.name) };
  }

  /**
   * Replace a file kept as a record, by name (#3276, #1855): `file` becomes a new version of the file `place` holds
   * under that name, with the same uuid and the stored name. History keeps who and when; the old bytes are not kept
   * (jwilleke, 2026-12-29). The same bytes are no change and make no version. The page walk decides, asked
   * `asset-edit`, and the file is vetted and held to the site's upload limits as a put is.
   *
   * @throws Error 'Permission denied: …' when `ctx` may not change that file, is nobody, or the place is not one a record is kept in
   * @throws Error 'Not found: …' when the place holds no file of that name; a new file is a `put`
   * @throws IceVetRefused when the file could not be checked; nothing is changed
   */
  async replace(ctx: ActorContext, place: FilePlace, file: PutFile, options: PutOptions = {}): Promise<PutResult> {
    if (!this.filesAreRecords()) {
      throw new Error('Replace on the file door needs ngdpbase.files.storage set to "records"; the old pool keeps a file as one copy');
    }
    const pages = this.engine.getManager<PageManager>('PageManager');
    if (!pages) throw new Error('FileManager requires PageManager to keep a file as a record');
    const refuse = (code: string, message: string): never => {
      logger.info(`[FileManager] file.replace.refused code=${code}`);
      throw new Error(message);
    };
    if (!ctx || !ctx.username || ctx.username === ANONYMOUS_USERNAME) return refuse('FORBIDDEN', 'Permission denied: you must be signed in to replace a file');
    if (!FileManager.isPlace(place) || place.kind === 'shared-folder' || (place.kind === 'vault' && place.owner !== ctx.username)) {
      return refuse('FORBIDDEN', 'Permission denied: files in that place are not kept as records');
    }
    const where = FileManager.whereOf(place);
    // A locked vault throws on the way to its files: refused, as history is, and not a server error. Any other failure stands (#3376).
    const holding = await pages.heldFileRecords(ctx, where).catch(async (err: unknown) => {
      if (place.kind !== 'vault') throw err;
      if (!(await this.lockedPlacesFor(ctx)).some((p) => samePlace(p.place, place))) {
        // Name and code only: the message can name a path in the vault.
        const e = err as { name?: unknown; code?: unknown } | null;
        logger.debug(`[FileManager] file.replace.read-failed name=${String(e?.name)} code=${String(e?.code)}`);
        throw err;
      }
      return refuse('FORBIDDEN', 'Permission denied: this vault is locked, so its files cannot be changed');
    });
    const held = holding.find((f) => sameFileName(f.name, file.info.originalName));
    // heldFileRecords decides nothing about reading: a caller who may not open the file is told what an unknown name is told.
    if (!held || !(await pages.mayActOnFileRecord(held.uuid, 'view', ctx, where, false))) {
      return refuse('NOT_FOUND', 'Not found: that place holds no file of that name. Upload it as a new file instead.');
    }
    if (!(await pages.mayActOnFileRecord(held.uuid, 'edit', ctx, where))) return refuse('FORBIDDEN', 'Permission denied: you may not change this file');
    const imports = this.engine.getManager<ImportManager>('ImportManager');
    if (!imports) throw new Error('FileManager requires ImportManager: every file is vetted before it is kept (#2149)');
    const vetted = await imports.vetFile({
      name: file.info.originalName,
      bytes: file.bytes,
      ...(file.info.mimeType ? { mediaType: file.info.mimeType } : {})
    }, ctx, options.importRun);
    const config = this.configManager();
    assertUploadAllowed({ mimeType: vetted.mediaType, size: vetted.bytes.length }, uploadLimitsFrom((key, fallback) => config ? config.getProperty(key, fallback) : fallback));
    const cleaned = vetted.removed.map((r) => r.detail);
    const warnings = (vetted.warnings ?? []).map((w) => w.detail);
    const sha256 = createHash('sha256').update(vetted.bytes).digest('hex');
    let name = held.name;
    if (sha256 === held.sha256) {
      logger.info(`[FileManager] file.replace.unchanged id=${held.uuid}`);
    } else {
      const changed = await pages.updateFileRecord(held.uuid, {
        bytes: vetted.bytes,
        encodingFormat: vetted.mediaType,
        metadata: vetted.text ? { bodyText: vetted.text.text, needsOcr: vetted.text.needsOcr } : {},
        history: { by: await this.actorReference(ctx), kind: 'replace', fields: ['content'] }
      }, ctx, where);
      name = typeof changed.after.title === 'string' ? changed.after.title : held.name;
      const version = Array.isArray(changed.after.history) ? changed.after.history.length : 0;
      await this.bumpFileTopics([FILE_DATA_TOPIC]);
      await this.recordFileEvent('upload', ctx, await this.recordedUpload(place, held.uuid, name, vetted.bytes.length, options, cleaned, warnings), options.wikiContext);
      logger.info(`[FileManager] file.replace.applied id=${held.uuid} version=${version}`);
    }
    const url = place.kind === 'vault'
      ? `/files/vault/${encodeURIComponent(place.owner)}/${encodeURIComponent(place.vault)}/${encodeURIComponent(name)}`
      : `/files/public/${encodeURIComponent(name)}`;
    const size = vetted.bytes.length;
    return {
      identifier: held.uuid, id: held.uuid, name, filename: name, url,
      encodingFormat: vetted.mediaType, mimeType: vetted.mediaType,
      contentSize: size, size,
      description: options.description ?? '',
      ...(place.kind === 'vault' ? { isPrivate: true, creator: place.owner, store: place.vault } : {}),
      ...(cleaned.length > 0 ? { cleaned } : {}),
      ...(warnings.length > 0 ? { warnings } : {})
    };
  }

  /** What the audit record of a record's upload says: a vault that is not plain by id and store only (#2048), never its name. */
  private async recordedUpload(place: FilePlace, uuid: string, name: string, size: number, options: PutOptions, cleaned: string[], warnings: string[]): Promise<AttachmentDetail> {
    // #2149, #2166: what vetting removed and what it could not check, in either form: notes only, nothing of the file.
    const notes = { ...(cleaned.length > 0 ? { cleaned } : {}), ...(warnings.length > 0 ? { warnings } : {}) };
    if (place.kind === 'vault') {
      const pagesDirectory = this.configManager()?.getResolvedDataPath?.('ngdpbase.page.provider.filesystem.storagedir', './data/pages');
      const plain = pagesDirectory && (await readVaultSealState(pagesDirectory, place.owner, place.vault, this.storeLayout())).state === 'plain';
      if (!plain) return { attachmentId: uuid, sealedStore: { owner: place.owner, store: place.vault }, ...notes };
      return { attachmentId: uuid, filename: name, pageName: options.pageName ?? null, sizeBytes: size, inStore: { owner: place.owner, store: place.vault }, ...notes };
    }
    return { attachmentId: uuid, filename: name, pageName: options.pageName ?? null, sizeBytes: size, ...notes };
  }

  /**
   * An unsealed vault file's record (#1825): its owner by identity @id with the
   * username beside it, and the store, so the owner's access view lists it
   * whoever acted. A container that is nobody's (a shared folder) names no owner.
   */
  private async withNamedOwner(detail: Extract<AttachmentDetail, { filename: string }>, inStore: { owner: string; store: string }): Promise<AttachmentDetail> {
    const named = await auditOwnerOf(this.engine, inStore.owner);
    const { inStore: _unnamed, ...rest } = detail;
    return named.owner ? { ...rest, inStore: { owner: named.owner, ownerUser: named.ownerUser, store: inStore.store } } : rest;
  }

  /**
   * Record a file stored, deleted or renamed (#2149: moved here from AttachmentManager,
   * which stores and records nothing itself). An upload is `continue`: a
   * failed record is logged, never fatal. A delete or a rename is critical: it rethrows,
   * tagged `AUDIT_WRITE_FAILED`, so the delete does not happen unrecorded and
   * a caller can tell an unwritable record from a failed delete. A rename's
   * second record, the outcome (#2558), is declared the same way; its caller
   * catches that one, since the rename it describes has already happened.
   *
   * A sealed store's file is recorded by id and store only (#2048), its
   * owner by identity @id with the username beside it (#2041).
   * AttachmentManager's delete door calls this until deleting is FileManager's.
   */
  async recordFileEvent(
    op: 'upload' | 'delete' | 'rename',
    context: ActorContext,
    detail: AttachmentDetail & { rename?: RenameNote },
    wikiContext?: { request?: { ip?: string } | null }
  ): Promise<void> {
    // Lazily resolved: absent during early boot, which recordAuditEvent treats as a configuration state, not a failure.
    const sink = this.engine?.getManager?.('AuditManager') as AuditEventSink | null;
    if (!sink) return;

    // #1179: read from the context — who, and the address it came from. The
    // WikiContext's request IP remains as the fallback for a caller whose
    // subject predates the address riding on it.
    const who = actorOf(context);
    // #2041: a sealed store's owner is named by identity @id in the record; a
    // name with no account as given.
    const named: AttachmentDetail = 'sealedStore' in detail
      ? {
        ...detail,
        sealedStore: {
          ...detail.sealedStore,
          owner: (await this.engine.getManager<IdentityManager>('IdentityManager')
            ?.identityIdOf(systemContext(this.engine, 'record a sealed-store file change: the owner identity @id (#2041)'), detail.sealedStore.owner)) ?? detail.sealedStore.owner,
          ownerUser: detail.sealedStore.owner
        }
      }
      : 'inStore' in detail && detail.inStore
        ? await this.withNamedOwner(detail, detail.inStore)
        : detail;
    const event = buildAttachmentAuditEvent({
      op,
      username: who.user,
      ipAddress: who.ipAddress ?? wikiContext?.request?.ip,
      ...named,
      // Forwarded, never rebuilt — the delegation rides on the caller's
      // context (P1). Without it a token-driven upload records as its owner
      // with no sign a token was involved.
      viaToken: context.viaToken,
      viaProxy: context.viaProxy,
      ...(detail.rename ? { rename: detail.rename } : {})
    });

    if (op !== 'upload') {
      try {
        await recordAuditEvent(sink, event);
      } catch (err) {
        const tagged = err instanceof Error ? err : new Error(String(err));
        (tagged as Error & { code?: string }).code = AUDIT_WRITE_FAILED;
        throw tagged;
      }
    } else {
      await recordAuditEvent(sink, event, (err) =>
        logger.warn(`Audit log failed for attachment.${op} of '${'filename' in detail ? detail.filename : detail.attachmentId}':`, err)
      );
    }
  }

  // ── The Upload file dialog (#2149) ───────────────────────────────────────

  /** Whether files stored in `place` are encrypted on disk (#3466). */
  private async isPlaceEncrypted(place: FilePlace): Promise<boolean> {
    if (place.kind === 'public') return false;
    if (place.kind === 'shared-folder') {
      const folders = this.engine?.getManager?.<SharedFolderManager>('SharedFolderManager');
      return Boolean(await folders?.isEncrypted?.(place.folder));
    }
    const pagesDirectory = this.engine ? this.configManager()?.getResolvedDataPath?.('ngdpbase.page.provider.filesystem.storagedir', './data/pages') : undefined;
    if (!pagesDirectory) return false;
    const seal = await readVaultSealState(pagesDirectory, place.owner, place.vault, this.storeLayout());
    return seal.state === 'sealed';
  }

  /**
   * What the Upload file dialog offers `ctx` (#2149, #3466): every place
   * {@link placesWritableBy} lists, and nothing else, each with the words the
   * user reads and whether it is encrypted. Never selects a destination from a
   * page being viewed or edited, and never falls back to the public pool:
   * `defaultKey` is set only when opened from a shared folder's own view
   * (`/shared/<folder>`), otherwise `null` so the user explicitly chooses.
   * An affordance: nothing is recorded.
   */
  async uploadPlaces(ctx: ActorContext, where: UploadWhere = {}): Promise<{ places: UploadPlace[]; defaultKey: string | null }> {
    const writable = await this.placesWritableBy(ctx);
    const places: UploadPlace[] = [];
    for (const place of writable) {
      places.push({
        key: FileManager.placeKey(place),
        label: this.placeLabel(place),
        place,
        encrypted: await this.isPlaceEncrypted(place)
      });
    }
    const keys = places.map(p => p.key);
    const working = this.workingPlaceKey(where);
    const defaultKey = working && keys.includes(working) ? working : null;
    return { places, defaultKey };
  }

  /** The place a dialog key names, when it is one `ctx` may write to (#2149); null otherwise. Never a place it was not offered. */
  async placeForKey(ctx: ActorContext, key: string): Promise<FilePlace | null> {
    if (typeof key !== 'string' || !key) return null;
    return (await this.placesWritableBy(ctx)).find(place => FileManager.placeKey(place) === key) ?? null;
  }

  /** A place's key in the dialog: `public`, `vault:<id>` (always the user's own) or `folder:<name>`. */
  static placeKey(place: FilePlace): string {
    if (place.kind === 'public') return 'public';
    if (place.kind === 'shared-folder') return `folder:${place.folder}`;
    return `vault:${place.vault}`;
  }

  /** The words the user reads for a place. */
  placeLabel(place: FilePlace): string {
    if (place.kind === 'public') return 'Public files';
    if (place.kind === 'shared-folder') return `Shared folder: ${place.folder}`;
    if (place.vault === this.storeLayout().defaultStoreId) return 'Your private files';
    const category = this.vaultCategory(place.vault);
    const categories = this.configManager()?.getProperty(SYSTEM_CATEGORY_KEY, null) as Record<string, { label?: unknown } | null> | null;
    const label = category ? categories?.[category]?.label : null;
    return typeof label === 'string' && label ? `Your ${label} vault` : `Your vault: ${place.vault}`;
  }

  /**
   * Container path context for the Upload file dialog (#2149, #3466): only a
   * shared folder's own view (`/shared/<folder>`) selects that folder. Never
   * infers a destination from a page being viewed or edited.
   */
  private workingPlaceKey(where: UploadWhere): string | null {
    const folderPath = typeof where.path === 'string' ? /^\/shared\/([^/?#]+)/.exec(where.path) : null;
    if (folderPath) return `folder:${decodeURIComponent(folderPath[1])}`;
    return null;
  }

  /** May `ctx` put a file in `place`? The existing rule for each kind, asked of its owner. */
  private async mayPut(ctx: ActorContext, place: FilePlace): Promise<boolean> {
    if (place.kind === 'public') {
      const pdp = this.engine.getManager<PolicyDecisionPoint>('PolicyDecisionPoint');
      return pdp ? pdp.permits(ctx, 'asset-upload') : false;
    }
    if (place.kind === 'shared-folder') {
      const folders = this.engine.getManager<SharedFolderManager>('SharedFolderManager');
      return folders ? folders.mayInFolder(ctx, 'asset-upload', place.folder) : false;
    }
    const attachments = this.engine.getManager<AttachmentManager>('AttachmentManager');
    return attachments ? attachments.mayInVault(ctx, 'asset-upload', place.owner, place.vault, 'upload') : false;
  }

  /** The user's own vaults a file may go in: their default vault, and every vault they already have. */
  private async ownVaultIds(ctx: ActorContext): Promise<string[]> {
    const username = ctx.username;
    const pagesDirectory = this.configManager()?.getResolvedDataPath?.('ngdpbase.page.provider.filesystem.storagedir', './data/pages');
    if (!username || !pagesDirectory) return [];
    const layout = this.storeLayout();
    return [...new Set([layout.defaultStoreId, ...await privateStoreIdsOf(pagesDirectory, username, layout)])];
  }

  private storeLayout(): PrivateStoreLayout {
    const config = this.configManager();
    return privateStoreLayoutFromConfig((key, fallback) => config ? config.getProperty(key, fallback) : fallback);
  }

  /** A well-formed place: a vault is a user's (never the shared folders' container), with valid ids. */
  private static isPlace(place: FilePlace | null | undefined): boolean {
    if (!place || typeof place !== 'object') return false;
    if (place.kind === 'public') return true;
    if (place.kind === 'shared-folder') return typeof place.folder === 'string' && isValidStoreId(place.folder);
    if (place.kind === 'vault') {
      return typeof place.owner === 'string' && place.owner.length > 0 && !isSharedFolderOwner(place.owner)
        && typeof place.vault === 'string' && isValidStoreId(place.vault);
    }
    return false;
  }

  /** A place in a log line. Ids only, never a file's name. */
  private static describePlace(place: FilePlace): string {
    if (place.kind === 'public') return 'the public place';
    if (place.kind === 'shared-folder') return `shared folder '${place.folder}'`;
    return `${place.owner}'s vault '${place.vault}'`;
  }

  // ── The operator's inventory (#1859) ─────────────────────────────────────

  /**
   * Everything kept as files, for the migration dry run: the public files in
   * full and each vault as counts (files, bytes, clash renames), never its
   * names. Only on an instance opened by {@link openForOperator}, for an
   * operator's context.
   */
  async inventory(ctx: ActorContext): Promise<FileInventory> {
    if (!this.operatorInstance || !ctx || !isJobContext(ctx) || ctx.origin !== 'operator') {
      throw new Error('FileManager.inventory is for the operator command only (npm run files:migration:dry)');
    }
    const attachments = this.engine.getManager<AttachmentManager>('AttachmentManager');
    if (!attachments) return { publicFiles: [], vaults: [] };
    const category = this.defaultCategory();
    const publicFiles: FileRecord[] = [];
    for (const asset of await attachments.sharedPoolAssetRecords()) {
      publicFiles.push(FileManager.toFileRecord(asset, { kind: 'public' }, await this.ownerOf(asset.author), category));
    }
    const digits = this.suffixDigits();
    const vaults = (await attachments.vaultFileInventory()).map((v) => ({
      owner: v.owner,
      vault: v.vault,
      systemCategory: this.vaultCategory(v.vault),
      readable: v.readable,
      files: v.entries ? v.entries.length : v.filesOnDisk,
      bytes: v.entries ? v.entries.reduce((sum, e) => sum + e.contentSize, 0) : v.bytesOnDisk,
      clashes: v.entries
        ? planClashRenames(v.entries.map((e) => ({ id: e.id, filename: e.name, dateCreated: e.dateCreated })), digits).size
        : null
    }));
    logger.info(`[FileManager] Inventory for ${ctx.username}: ${publicFiles.length} public file(s), ${vaults.length} vault(s) with files`);
    return { publicFiles, vaults };
  }

  /**
   * May `ctx` edit or delete a legacy attachment (#3317)? It has no category, so it is walked as a file of the
   * default category, `general` unless the site names another: an editor holds the delete a general page gives it.
   */
  async mayActOnLegacyFile(ctx: ActorContext, filename: string, verb: 'edit' | 'delete'): Promise<boolean> {
    const pages = this.engine.getManager<PageManager>('PageManager');
    if (typeof pages?.mayActOnLegacyFile !== 'function') return false;
    return pages.mayActOnLegacyFile(filename, this.defaultCategory() ?? 'general', verb, ctx, false);
  }

  /**
   * Who owns a legacy attachment whose record names `uploadedBy` (#3317), as the migration dry run decides it: the
   * owner-map first, then the uploader when it names a user, else `ngdpbase.files.migration.default-owner`.
   */
  async legacyOwnerName(uploadedBy: unknown): Promise<string> {
    const config = this.configManager();
    const author = typeof uploadedBy === 'string' && uploadedBy ? uploadedBy : undefined;
    const ownerMap = config?.getProperty('ngdpbase.files.migration.owner-map', {});
    const mapped = author && ownerMap && typeof ownerMap === 'object' ? (ownerMap as Record<string, unknown>)[author] : undefined;
    if (typeof mapped === 'string' && mapped) return mapped;
    const owner = await this.ownerOf(author);
    if (owner) return owner;
    const defaultOwner = config?.getProperty('ngdpbase.files.migration.default-owner', 'admin');
    return typeof defaultOwner === 'string' && defaultOwner ? defaultOwner : 'admin';
  }

  /** The configured values the plan applies. */
  private migrationOptions(): FileMigrationOptions {
    const config = this.configManager();
    const ownerMap = config?.getProperty('ngdpbase.files.migration.owner-map', {});
    const defaultOwner = config?.getProperty('ngdpbase.files.migration.default-owner', 'admin');
    return {
      ownerMap: ownerMap && typeof ownerMap === 'object' ? ownerMap as Record<string, string> : {},
      defaultOwner: typeof defaultOwner === 'string' && defaultOwner ? defaultOwner : 'admin',
      suffixDigits: this.suffixDigits()
    };
  }

  /** The dry run: the inventory, planned with the configured values. Writes nothing. */
  async migrationDryRun(ctx: ActorContext): Promise<FileMigrationReport> {
    return planFileMigration(await this.inventory(ctx), this.migrationOptions());
  }

  // ── The copy (#1859, slice 5) ─────────────────────────────────────────────

  /**
   * Copy the old pool and the operator's own unsealed vaults into file records, for `npm run files:migration:copy`.
   * Originals are only read. Names and owners come from the plan the dry run reports ({@link planPublicCopies},
   * {@link planClashRenames}). Another person's vault and a sealed vault are skipped and listed, and there is no path
   * from a vault's file to the public place. A file already copied (its `legacyId` is on a record in its place) is
   * skipped, so a second run copies nothing. With `dry` nothing is written.
   *
   * @throws Error before any write when a planned owner has no account, the operator has none, the copy would not
   *   fit on the disk, or the start of the run cannot be audited; each names the next step
   */
  async copyLegacyFiles(ctx: ActorContext, options: { dry?: boolean } = {}): Promise<FileCopyReport> {
    if (!this.copyInstance || !ctx || !isJobContext(ctx) || ctx.origin !== 'operator') {
      throw new Error('FileManager.copyLegacyFiles is for the operator command only (npm run files:migration:copy)');
    }
    const attachments = this.engine.getManager<AttachmentManager>('AttachmentManager');
    if (!attachments) throw new Error('FileManager requires AttachmentManager');
    const dry = options.dry === true;
    const inventory = await this.inventory(ctx);
    const migration = this.migrationOptions();
    const publicPlan = planPublicCopies(inventory.publicFiles, migration);
    const publicById = new Map(inventory.publicFiles.map((f) => [f.id, f]));

    const skipped: SkippedVault[] = [];
    const own: Array<{ vault: string; entries: StoreFileEntry[]; names: Map<string, string> }> = [];
    for (const v of await attachments.vaultFileInventory()) {
      if (!v.entries) skipped.push({ owner: v.owner, vault: v.vault, files: v.filesOnDisk, bytes: v.bytesOnDisk, reason: 'sealed, no key' });
      else if (v.owner !== ctx.username) skipped.push({ owner: v.owner, vault: v.vault, files: v.entries.length, bytes: v.entries.reduce((n, e) => n + e.contentSize, 0), reason: 'another person\'s vault' });
      else own.push({ vault: v.vault, entries: v.entries, names: planClashRenames(v.entries.map((e) => ({ id: e.id, filename: e.name, dateCreated: e.dateCreated })), migration.suffixDigits) });
    }

    // Everyone the copy names must have an account, before the first write.
    const identities = this.engine.getManager<IdentityManager>('IdentityManager');
    const asSystem = systemContext(this.engine, 'the files migration copy: look up an owner (#1859)');
    const identityOf = new Map<string, string>();
    for (const name of new Set([ctx.username, ...publicPlan.map((p) => p.owner)])) {
      const id = await identities?.identityIdOf(asSystem, name);
      if (id) identityOf.set(name, id);
    }
    const missing = [...new Set([ctx.username, ...publicPlan.map((p) => p.owner)])].filter((n) => !identityOf.has(n));
    if (missing.length > 0) {
      throw new Error(`No account for: ${missing.join(', ')}. Nothing was written. Create the account, or map those uploaders to an existing user in ngdpbase.files.migration.owner-map (or set ngdpbase.files.migration.default-owner), then run the copy again.`);
    }
    const operatorId = identityOf.get(ctx.username) as string;

    const planned = publicPlan.length + own.reduce((n, v) => n + v.entries.length, 0);
    const plannedBytes = inventory.publicFiles.reduce((n, f) => n + (f.contentSize ?? 0), 0) + own.reduce((n, v) => n + v.entries.reduce((m, e) => m + e.contentSize, 0), 0);
    const report: FileCopyReport = { dry, planned, copied: 0, alreadyCopied: 0, failed: [], skipped, readyToSwitch: false };
    if (dry) return { ...report, readyToSwitch: skipped.length === 0 };

    const pagesDirectory = this.configManager()?.getResolvedDataPath?.('ngdpbase.page.provider.filesystem.storagedir', './data/pages');
    if (pagesDirectory) {
      await fs.ensureDir(pagesDirectory);
      const free = await statfs(pagesDirectory);
      if (free.bavail * free.bsize < plannedBytes * 1.1) {
        throw new Error(`The copy needs about ${Math.ceil(plannedBytes * 1.1)} bytes and the data folder has ${free.bavail * free.bsize} free. Nothing was written. Free space, then run the copy again.`);
      }
    }

    await this.recordCopyEvent(ctx, { phase: 'start', planned, skippedVaults: skipped.length });
    const fail = (file: string, err: unknown): void => {
      report.failed.push({ file, reason: err instanceof Error ? err.message : String(err) });
    };
    const done = (outcome: 'copied' | 'already'): void => {
      if (outcome === 'copied') report.copied++;
      else report.alreadyCopied++;
    };
    const pool = new Map<string, Awaited<ReturnType<AttachmentManager['getAttachment']>>>();
    for (const item of publicPlan) {
      const file = publicById.get(item.id) as FileRecord;
      try {
        const legacy = await attachments.getAttachment(item.id);
        if (!legacy) throw new Error('its bytes are not in the old pool');
        if (legacy.metadata.isPrivate) throw new Error('a private file in the shared pool, left for the boot move into its vault');
        pool.set(item.id, legacy);
        done(await this.copyLegacyFile(ctx, {
          place: { kind: 'public' }, legacyId: item.id, name: item.filename, bytes: legacy.buffer, mediaType: file.encodingFormat,
          author: identityOf.get(item.owner) as string, description: file.description, keywords: file.keywords, created: file.dateCreated
        }));
      } catch (err) {
        fail(item.filename, err);
      } finally {
        pool.delete(item.id);
      }
    }
    for (const v of own) {
      for (const entry of v.entries) {
        const name = v.names.get(entry.id) ?? entry.name;
        try {
          const legacy = await attachments.readPlainVaultFile(ctx.username, v.vault, entry.id);
          if (!legacy) throw new Error('its bytes are not in the vault');
          done(await this.copyLegacyFile(ctx, {
            place: { kind: 'vault', owner: ctx.username, vault: v.vault }, legacyId: entry.id, name, bytes: legacy.bytes, mediaType: entry.encodingFormat,
            author: operatorId, description: entry.description, created: entry.dateCreated
          }));
        } catch (err) {
          fail(`${v.vault}/${name}`, err);
        }
      }
    }
    await this.engine.getManager<{ bump(topic: string): Promise<string> }>('CacheManager')?.bump(FILE_DATA_TOPIC);
    report.readyToSwitch = skipped.length === 0 && report.failed.length === 0;
    await this.recordCopyEvent(ctx, { phase: 'end', copied: report.copied, alreadyCopied: report.alreadyCopied, skippedFiles: skipped.reduce((n, v) => n + v.files, 0), failed: report.failed.length });
    logger.info(`[FileManager] Files migration copy: ${report.copied} copied, ${report.alreadyCopied} already copied, ${skipped.length} vault(s) skipped, ${report.failed.length} failed`);
    return report;
  }

  /**
   * One file of the migration as a record (#1859). Vetted by ICE and held to the upload limits as an upload is, and
   * kept under the name the plan chose. Returns `already` when the place holds a record with this `legacyId` (its
   * bytes written again if they are gone), and marks a record already holding the same name and bytes as the copy
   * instead of adding a second. The author is given, never the operator. Operator command only.
   *
   * @throws Error when the file is refused, its name is taken by other bytes, or the record names another legacyId
   */
  async copyLegacyFile(
    ctx: ActorContext,
    file: {
      place: Extract<FilePlace, { kind: 'public' | 'vault' }>;
      legacyId: string;
      name: string;
      bytes: Buffer;
      mediaType: string;
      /** The owner's identity @id. */
      author: string;
      description?: string | undefined;
      keywords?: string[] | undefined;
      created?: string | undefined;
    }
  ): Promise<'copied' | 'already'> {
    if (!this.copyInstance || !ctx || !isJobContext(ctx) || ctx.origin !== 'operator') {
      throw new Error('FileManager.copyLegacyFile is for the operator command only (npm run files:migration:copy)');
    }
    const pages = this.engine.getManager<PageManager>('PageManager');
    const imports = this.engine.getManager<ImportManager>('ImportManager');
    if (!pages || !imports) throw new Error('FileManager requires PageManager and ImportManager to copy a file');
    const where = FileManager.whereOf(file.place);
    const legacySha256 = createHash('sha256').update(file.bytes).digest('hex');
    const by = await this.actorReference(ctx);
    const held = await pages.heldFileRecords(ctx, where);

    const earlier = held.find((h) => h.legacyId === file.legacyId);
    if (earlier) {
      if (await pages.fileRecordHasBytes(earlier.uuid, ctx, where)) return 'already';
      const vetted = await imports.vetFile({ name: file.name, bytes: file.bytes, mediaType: file.mediaType }, ctx);
      await pages.recordLegacyCopy(earlier.uuid, { legacyId: file.legacyId, legacySha256, bytes: vetted.bytes, by }, ctx, where);
      return 'copied';
    }

    const vetted = await imports.vetFile({ name: file.name, bytes: file.bytes, mediaType: file.mediaType }, ctx);
    const config = this.configManager();
    assertUploadAllowed({ mimeType: vetted.mediaType, size: vetted.bytes.length }, uploadLimitsFrom((key, fallback) => config ? config.getProperty(key, fallback) : fallback));
    const sha256 = createHash('sha256').update(vetted.bytes).digest('hex');
    const taken = held.filter((h) => sameFileName(h.name, file.name));
    const same = taken.find((h) => h.sha256 === sha256);
    if (taken.length > 0 && !same) this.refuseTakenName(ctx, file.place, file.name);
    if (same) {
      if (same.legacyId && same.legacyId !== file.legacyId) {
        throw new Error('The place already holds this name and these bytes as the copy of another file. Nothing was written. Look at the two files by hand.');
      }
      await pages.recordLegacyCopy(same.uuid, { legacyId: file.legacyId, legacySha256, by }, ctx, where);
      return 'copied';
    }
    const category = file.place.kind === 'vault' ? this.vaultCategory(file.place.vault) : this.defaultCategory();
    await pages.saveFileRecord({
      name: file.name,
      bytes: vetted.bytes,
      encodingFormat: vetted.mediaType,
      metadata: {
        author: file.author,
        legacyId: file.legacyId,
        legacySha256,
        ...(file.created ? { created: file.created } : {}),
        ...(file.description ? { description: file.description } : {}),
        ...(file.keywords && file.keywords.length > 0 ? { keywords: file.keywords } : {}),
        ...(category ? { 'system-category': category } : {}),
        ...(vetted.text ? { bodyText: vetted.text.text, needsOcr: vetted.text.needsOcr } : {})
      },
      ...(where ? { place: where } : {})
    }, ctx);
    return 'copied';
  }

  /** The run's start and end, by the operator's attribution: counts, never a file's name. The start must be written. */
  private async recordCopyEvent(ctx: ActorContext, metadata: Record<string, unknown>): Promise<void> {
    const sink = this.engine.getManager?.('AuditManager') as AuditEventSink | null;
    const who = actorOf(ctx);
    const outcome = await recordAuditEvent(sink, {
      eventType: AUDIT_EVENT.FILE_MIGRATION_COPY,
      ...who,
      action: 'copy',
      result: 'success',
      severity: 'medium',
      metadata: { ...who.metadata, ...metadata }
    });
    if (outcome !== 'recorded' && metadata.phase === 'start') {
      throw new Error('The start of the copy could not be written to the audit log. Nothing was copied. Check the audit settings, then run the copy again.');
    }
  }

  // ── The record ───────────────────────────────────────────────────────────

  /**
   * A file record as the asset row a legacy file has (#3306), the inverse of {@link toFileRecord}: built from the
   * record's own front matter, with no read of the pool. `providerId` is `local`, as legacy rows carry.
   */
  static recordAsAsset(file: FileRecord, front: Record<string, unknown>): AssetRecord {
    const editor = typeof front.editor === 'string' && front.editor ? front.editor : undefined;
    return {
      id: file.id,
      providerId: 'local',
      filename: file.filename,
      ...(file.name ? { name: file.name } : {}),
      ...(file.description ? { description: file.description } : {}),
      keywords: file.keywords,
      encodingFormat: file.encodingFormat,
      ...(file.contentSize !== undefined ? { contentSize: file.contentSize } : {}),
      url: file.url,
      ...(file.dateCreated ? { dateCreated: file.dateCreated } : {}),
      ...(file.author ? { author: file.author } : {}),
      ...(file.dateModified ? { dateModified: file.dateModified } : {}),
      ...(editor ? { editor } : {}),
      mentions: [],
      metadata: {},
      insertSnippet: file.encodingFormat.startsWith('image/') ? `[{Image src='${file.filename}'}]` : `[{ATTACH src='${file.filename}'}]`
    };
  }

  /** An asset record as a file record: the same fields, plus place, owner and system-category. */
  static toFileRecord(asset: AssetRecord, place: FilePlace, owner: string | null, systemCategory: string | null): FileRecord {
    return {
      id: asset.id,
      filename: asset.filename,
      ...(asset.name ? { name: asset.name } : {}),
      ...(asset.description ? { description: asset.description } : {}),
      keywords: asset.keywords,
      encodingFormat: asset.encodingFormat,
      ...(asset.contentSize !== undefined ? { contentSize: asset.contentSize } : {}),
      url: asset.url,
      mentions: asset.mentions,
      ...(asset.dateCreated ? { dateCreated: asset.dateCreated } : {}),
      ...(asset.author ? { author: asset.author } : {}),
      ...(asset.dateModified ? { dateModified: asset.dateModified } : {}),
      ...(asset.editor ? { editor: asset.editor } : {}),
      place,
      owner,
      systemCategory
    };
  }

  private configManager(): ConfigurationManager | undefined {
    return this.engine.getManager<ConfigurationManager>('ConfigurationManager');
  }

  /** The public place's category today: the default entry of `ngdpbase.system-category`. */
  private defaultCategory(): string | null {
    const categories = this.configManager()?.getProperty(SYSTEM_CATEGORY_KEY, null);
    if (!categories || typeof categories !== 'object') return null;
    const entry = Object.entries(categories as Record<string, { default?: unknown } | null>).find(([, e]) => e?.default === true);
    return entry ? entry[0] : null;
  }

  /** The category that declares this vault, or null when none does. */
  private vaultCategory(vault: string): string | null {
    return systemCategoryVaults(this.configManager()?.getProperty(SYSTEM_CATEGORY_KEY, null)).find((v) => v.vaultId === vault)?.key ?? null;
  }

  private suffixDigits(): number {
    const n = Number(this.configManager()?.getProperty('ngdpbase.files.migration.clash-suffix-digits', 3));
    return Number.isInteger(n) && n > 0 ? n : 3;
  }
}

export default FileManager;
