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
import AttachmentManager, { AUDIT_WRITE_FAILED, type AttachmentMetadata, type PutFile, type PutOptions, type UploadOptions } from './AttachmentManager.js';
import IdentityManager from './IdentityManager.js';
import type ImportManager from './ImportManager.js';
import type PageManager from './PageManager.js';
import type SharedFolderManager from './SharedFolderManager.js';
import { systemContext } from '../context/bootActions.js';
import { IDENTITY_ID_PREFIX, ORPHAN_PREFIX } from '../utils/username.js';
import type PolicyDecisionPoint from '../security/PolicyDecisionPoint.js';
import { actorOf, isJobContext, type ActorContext } from '../context/ActorContext.js';
import { auditOwnerOf } from '../utils/auditOwner.js';
import { buildAttachmentAuditEvent, recordAuditEvent, type AttachmentDetail, type RenameNote, type AuditEventSink } from '../utils/auditEvents.js';
import { UNKNOWN_UPLOADER, type AssetQuery, type AssetRecord } from '../types/Asset.js';
import { matchesMimeCategory } from '../utils/mimeCategory.js';
import { fileSearchBound } from '../utils/fileSearchDates.js';
import { FILE_DATA_TOPIC } from '../cache/CacheDependencies.js';
import type { FileInventory, FilePlace, FileRecord, PlaceEntry } from '../types/File.js';
import type { FileVersionEntry } from '../types/Version.js';
import { pageUrl } from '../utils/pageUrl.js';
import type { WikiEngine } from '../types/WikiEngine.js';
import { isSharedFolderOwner, isValidStoreId, parsePrivatePageName, privateStoreLayoutFromConfig, SHARED_FOLDER_OWNER, systemCategoryVaults, type PrivateStoreLayout } from '../utils/privateStorePath.js';
import { privateStoreIdsOf } from '../utils/privateStoreFiles.js';
import { planClashRenames, planFileMigration, type FileMigrationReport } from '../utils/fileMigrationPlan.js';
import logger from '../utils/logger.js';
import { createHash } from 'node:crypto';
import { FileNameTaken, sameFileName } from '../utils/sameFileName.js';
import { ANONYMOUS_USERNAME } from '../context/JobContext.js';
import { assertUploadAllowed, uploadLimitsFrom } from '../utils/uploadLimits.js';
import { readVaultSealState } from '../utils/privateStoreMeta.js';
import type { RecordListEntry } from '../utils/fileRecords.js';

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
export type PutResult = AttachmentMetadata & { cleaned?: string[] };

/** A place the Upload file dialog offers (#2149): its key in the form, the words the user reads, and the place. */
export interface UploadPlace {
  key: string;
  label: string;
  place: FilePlace;
}

/** Where the Upload file dialog was opened (#2149): the page's path, and the page it shows, when there is one. */
export interface UploadWhere {
  path?: string;
  pageName?: string;
}

function samePlace(a: FilePlace, b: FilePlace): boolean {
  if (a.kind === 'vault' && b.kind === 'vault') return a.owner === b.owner && a.vault === b.vault;
  if (a.kind === 'shared-folder' && b.kind === 'shared-folder') return a.folder === b.folder;
  return a.kind === 'public' && b.kind === 'public';
}

class FileManager extends BaseManager {
  /** Set only by {@link openForOperator}: this instance answers the inventory. */
  private operatorInstance = false;

  constructor(engine: WikiEngine) {
    super(engine);
  }

  /**
   * Open the door read-only for an operator command (#1859): the site's
   * configuration and attachment index, with nothing else started and
   * nothing written. The site may be running; this process changes no file.
   */
  static async openForOperator(): Promise<FileManager> {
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
  private filesAreRecords(): boolean {
    return this.configManager()?.getProperty('ngdpbase.files.storage', 'legacy') === 'records';
  }

  /**
   * Every file record `ctx` may read, newest first, from the page path (#3276): the public place and the caller's own
   * vaults, each through the page door's walk (`PageManager.getAllRecords`). A vault that is locked is left out, never
   * read; another person's vault and a shared folder hold no records yet, so they are never listed.
   */
  private async readableRecords(ctx: ActorContext): Promise<FileRecord[]> {
    const pages = this.engine.getManager<PageManager>('PageManager');
    if (!pages || !ctx) return [];
    const out: FileRecord[] = [];
    const category = this.defaultCategory();
    for (const entry of await pages.getAllRecords(ctx, undefined, 'file')) {
      out.push(FileManager.recordAsFile(entry, { kind: 'public' }, await this.ownerOf(entryAuthor(entry)), category));
    }
    if (!ctx.username || ctx.username === ANONYMOUS_USERNAME) return FileManager.newestFirst(out);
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
        out.push(FileManager.recordAsFile(entry, { kind: 'vault', owner: ctx.username, vault }, ctx.username, this.vaultCategory(vault)));
      }
    }
    return FileManager.newestFirst(out);
  }

  private static newestFirst(files: FileRecord[]): FileRecord[] {
    return files.sort((a, b) => (b.dateCreated ?? '').localeCompare(a.dateCreated ?? ''));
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
    const pairs = await this.readablePairs(ctx);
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
      const found = [
        ...(await attachments.sharedPoolAssetRecords(query)),
        ...(await attachments.readableVaultAssetRecords(ctx, query)).flatMap((v) => v.files),
        ...(await attachments.readableFolderAssetRecords(ctx, query)).flatMap((f) => f.files)
      ];
      storeHits = new Set(found.map((a) => a.id));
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
      out.push({ key: FileManager.placeKey(place), label: this.placeLabel(place), place });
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
    // #1854: a page linking this file by name re-renders.
    await this.engine.getManager<{ bump(topic: string): Promise<string> }>('CacheManager')?.bump(FILE_DATA_TOPIC);
    // #1183, #2149: recorded here, at the owner's door, so every write path is covered.
    await this.recordFileEvent('upload', ctx, cleaned.length > 0 ? { ...stored.record, cleaned } : stored.record, options.wikiContext);
    return cleaned.length > 0 ? { ...stored.metadata, cleaned } : stored.metadata;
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
    vetted: { bytes: Buffer; mediaType: string; text?: { text: string; needsOcr: number[] } | null; removed: { detail: string }[] },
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
    if (!same) await this.recordFileEvent('upload', ctx, await this.recordedUpload(place, uuid, name, vetted.bytes.length, options, cleaned), options.wikiContext);
    const url = place.kind === 'vault'
      ? `/files/vault/${encodeURIComponent(place.owner)}/${encodeURIComponent(place.vault)}/${encodeURIComponent(name)}`
      : `/files/public/${encodeURIComponent(name)}`;
    return {
      identifier: uuid, id: uuid, name, filename: name, url,
      encodingFormat: vetted.mediaType, mimeType: vetted.mediaType,
      contentSize: vetted.bytes.length, size: vetted.bytes.length,
      description: options.description ?? '',
      ...(place.kind === 'vault' ? { isPrivate: true, creator: place.owner, store: place.vault } : {}),
      ...(cleaned.length > 0 ? { cleaned } : {})
    };
  }

  /** What the audit record of a record's upload says: a vault that is not plain by id and store only (#2048), never its name. */
  private async recordedUpload(place: FilePlace, uuid: string, name: string, size: number, options: PutOptions, cleaned: string[]): Promise<AttachmentDetail> {
    if (place.kind === 'vault') {
      const pagesDirectory = this.configManager()?.getResolvedDataPath?.('ngdpbase.page.provider.filesystem.storagedir', './data/pages');
      const plain = pagesDirectory && (await readVaultSealState(pagesDirectory, place.owner, place.vault, this.storeLayout())).state === 'plain';
      if (!plain) return { attachmentId: uuid, sealedStore: { owner: place.owner, store: place.vault }, ...(cleaned.length > 0 ? { cleaned } : {}) };
      return { attachmentId: uuid, filename: name, pageName: options.pageName ?? null, sizeBytes: size, inStore: { owner: place.owner, store: place.vault }, ...(cleaned.length > 0 ? { cleaned } : {}) };
    }
    return { attachmentId: uuid, filename: name, pageName: options.pageName ?? null, sizeBytes: size, ...(cleaned.length > 0 ? { cleaned } : {}) };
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

  /**
   * What the Upload file dialog offers `ctx` (#2149): every place
   * {@link placesWritableBy} lists, and nothing else, each with the words the
   * user reads; and the one selected at first: where they are working
   * ({@link workingPlaceKey}), else the public place, else the first. Never
   * inferred from whether a page exists. An affordance: nothing is recorded.
   */
  async uploadPlaces(ctx: ActorContext, where: UploadWhere = {}): Promise<{ places: UploadPlace[]; defaultKey: string | null }> {
    const places = (await this.placesWritableBy(ctx)).map((place) => ({ key: FileManager.placeKey(place), label: this.placeLabel(place), place }));
    const keys = places.map(p => p.key);
    const working = this.workingPlaceKey(ctx, where);
    const defaultKey = (working && keys.includes(working) ? working : null)
      ?? (keys.includes('public') ? 'public' : keys[0] ?? null);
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
   * Where the user is working, as a dialog key (#2149): a shared folder's
   * list (`/shared/<folder>`) or one of its pages is that folder; a page in
   * one of their own vaults is that vault. Read from the location, never
   * from whether a page by that name exists; anywhere else is no place.
   */
  private workingPlaceKey(ctx: ActorContext, where: UploadWhere): string | null {
    const folderPath = typeof where.path === 'string' ? /^\/shared\/([^/?#]+)/.exec(where.path) : null;
    if (folderPath) return `folder:${decodeURIComponent(folderPath[1])}`;
    const pageName = typeof where.pageName === 'string' && where.pageName ? where.pageName : null;
    if (!pageName) return null;
    const named = parsePrivatePageName(pageName);
    if (!named) return null;
    if (isSharedFolderOwner(named.owner)) return `folder:${named.store}`;
    return named.owner === ctx.username ? `vault:${named.store}` : null;
  }

  /**
   * The place today's page-tied upload goes to (#1396, #1398, #2125), until
   * #2149/#2150 move its callers to a place the user chose: an upload onto a
   * shared folder's page goes into that folder, saved or not; onto a vault
   * page into that page's vault, by someone who may edit the page; with the
   * Private tick into the uploader's own vault (`store`, or their default);
   * otherwise the public place.
   */
  async placeForPageUpload(ctx: ActorContext, options: Pick<UploadOptions, 'pageName' | 'private' | 'store'>): Promise<FilePlace> {
    const pageName = options.pageName;
    const named = pageName ? parsePrivatePageName(pageName) : null;
    if (named && isSharedFolderOwner(named.owner)) return { kind: 'shared-folder', folder: named.store };
    const pageOwner = pageName
      ? await this.engine.getManager<PageManager>('PageManager')?.getPrivatePageOwner(pageName, ctx) ?? null
      : null;
    if (pageOwner && pageName) {
      // A private container is its owner's: nobody else writes into it unless
      // the owner delegated. The page's own decision, refused before any bytes.
      const attachments = this.engine.getManager<AttachmentManager>('AttachmentManager');
      if (!attachments) throw new Error('FileManager requires AttachmentManager');
      await attachments.assertMayEditPage(ctx, pageName);
      return { kind: 'vault', owner: pageOwner.creator, vault: pageOwner.store };
    }
    if (options.private === true) {
      // A share visitor has no container of their own to put a private file in.
      if (ctx.viaShare) throw new Error('Permission denied: a shared link cannot store private files');
      return { kind: 'vault', owner: ctx.username, vault: options.store ?? this.storeLayout().defaultStoreId };
    }
    return { kind: 'public' };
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

  /** The dry run: the inventory, planned with the configured values. Writes nothing. */
  async migrationDryRun(ctx: ActorContext): Promise<FileMigrationReport> {
    const inventory = await this.inventory(ctx);
    const config = this.configManager();
    const ownerMap = config?.getProperty('ngdpbase.files.migration.owner-map', {});
    const defaultOwner = config?.getProperty('ngdpbase.files.migration.default-owner', 'admin');
    return planFileMigration(inventory, {
      ownerMap: ownerMap && typeof ownerMap === 'object' ? ownerMap as Record<string, string> : {},
      defaultOwner: typeof defaultOwner === 'string' && defaultOwner ? defaultOwner : 'admin',
      suffixDigits: this.suffixDigits()
    });
  }

  // ── The record ───────────────────────────────────────────────────────────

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
