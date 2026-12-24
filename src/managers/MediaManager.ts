/**
 * MediaManager - Manages external media files (photos, videos, etc.)
 *
 * Provides browsing, searching, and thumbnail access for pre-existing
 * media files stored on external drives. Unlike AttachmentManager, this
 * manager is read-only with respect to source files and is independent
 * of wiki pages. A page's media are the items whose EXIF/XMP keywords name
 * it — there is no other link, and no per-item privacy: any subject that
 * reaches this manager sees every item, except that a share visitor is held
 * to the share's ceiling in {@link getItem} (#1427).
 *
 * STUB: Actual filesystem scanning is not yet wired up (Phase 4).
 * The manager compiles and registers cleanly; all index queries return
 * empty results until a real FileSystemMediaProvider scan is implemented.
 *
 * Enabled via config: ngdpbase.media.enabled = true
 *
 * @class MediaManager
 * @extends BaseManager
 */

import fs from 'fs-extra';
import path from 'path';
import logger from '../utils/logger.js';
import type BackgroundJobManager from './BackgroundJobManager.js';
import BaseManager from './BaseManager.js';
import type { WikiEngine } from '../types/WikiEngine.js';
import WikiContext from '../context/WikiContext.js';
import BaseMediaProvider, { MediaItem, ScanResult } from '../providers/BaseMediaProvider.js';
import FileSystemMediaProvider, { DEFAULT_MEDIA_EXTENSIONS } from '../providers/FileSystemMediaProvider.js';
import { transformImage } from '../utils/imageTransform.js';
import { enabledEntries } from '../utils/configFiles.js';
import { describeMediaFolderOverlap, findMediaFolderOverlaps, privateStorageRoots } from '../utils/mediaFolderOverlap.js';
import type ConfigurationManager from './ConfigurationManager.js';
import type PolicyInformationPoint from '../security/PolicyInformationPoint.js';
import type CatalogManager from './CatalogManager.js';
import { MEDIA_DATA_TOPIC } from '../cache/CacheDependencies.js';
import { instanceDataFolder } from '../utils/configFiles.js';
import type NotificationManager from './NotificationManager.js';
import type {
  CatalogSource,
  CatalogQuery,
  CatalogPage,
  CreativeWork,
  SchemaType,
  RebuildOpts
} from '../types/Schema.js';

class MediaManager extends BaseManager implements CatalogSource {
  /** CatalogSource identifier (Slice 3 of #755 / #758). */
  readonly sourceId = 'media';

  /** Subtypes this source produces — MIME-discriminated at item level. */
  readonly types: readonly SchemaType[] = ['ImageObject', 'VideoObject', 'AudioObject'];

  /**
   * On-disk schema version for media-index.json (Decision 6).
   * Bump when the persisted MediaIndexEntry shape changes; current v1 is
   * the post-Slice-3 (#758) shape including duration/bitrate/codecs.
   */
  static readonly CURRENT_SCHEMA_VERSION = 1;
  readonly currentSchemaVersion = MediaManager.CURRENT_SCHEMA_VERSION;
  /** Active media provider (null when not yet initialized) */
  private _provider: BaseMediaProvider | null = null;
  /** Why configured folders were refused for overlapping private storage (#2195). */
  private overlapReasons: string[] = [];
  /** The configured media folders, for the degraded-state reason (#1167). */
  private mediaFolders: string[] = [];

  /** Return the active media provider for use by AssetManager. */
  get provider(): BaseMediaProvider | null {
    return this._provider;
  }

  /** Thumbnail (and transcode) cache directory */
  private _thumbnailDir = '';

  /** Handle for the periodic rescan interval timer */

  constructor(engine: WikiEngine) {
    super(engine);
  }

  /**
   * Initialize the MediaManager.
   *
   * - Creates the thumbnail directory if it does not exist.
   * - Instantiates the FileSystemMediaProvider with config-driven settings.
   * - Loads any existing media-index.json from disk (stub: no-op).
   * - Schedules a periodic background rescan based on ngdpbase.media.scaninterval.
   *
   * @param config - Configuration overrides (passed by BaseManager pattern).
   */
  async initialize(config: Record<string, unknown> = {}): Promise<void> {
    await super.initialize(config);

    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    if (!configManager) {
      throw new Error('[MediaManager] ConfigurationManager not available during initialization');
    }

    const defaultThumbDir = path.join(instanceDataFolder(), 'media', 'thumbs');
    const thumbnailDir =
      configManager.getResolvedDataPath('ngdpbase.media.thumbnail.dir', defaultThumbDir) ||
      defaultThumbDir;

    const defaultIndexFile = path.join(instanceDataFolder(), 'media-index.json');
    const indexFile =
      configManager.getResolvedDataPath('ngdpbase.media.index.file', defaultIndexFile) ||
      defaultIndexFile;

    this._thumbnailDir = thumbnailDir;

    // Ensure thumbnail directory exists
    try {
      await fs.ensureDir(thumbnailDir);
      logger.debug(`[MediaManager] Thumbnail directory ready: ${thumbnailDir}`);
    } catch (err) {
      logger.warn(`[MediaManager] Could not create thumbnail dir ${thumbnailDir}: ${String(err)}`);
    }

    // Defensive: if stored as a legacy comma-separated string instead of a JSON array, split it.
    const rawFolders = configManager.getProperty('ngdpbase.media.folders', []);
    const folders: string[] = Array.isArray(rawFolders)
      ? (rawFolders as string[])
      : typeof rawFolders === 'string' && rawFolders.trim()
        ? rawFolders.split(',').map((f: string) => f.trim()).filter(Boolean)
        : [];
    const ignoreDirs = configManager.getProperty('ngdpbase.media.ignoredirs', ['.dtrash', '.ts']) as string[];
    const maxDepth = configManager.getProperty('ngdpbase.media.maxdepth', 5) as number;
    const thumbnailSizes = configManager.getProperty('ngdpbase.media.thumbnail.sizes', '300x300,150x150') as string;
    const metadataPriority = configManager.getProperty('ngdpbase.media.metadata.priority', ['EXIF', 'IPTC', 'XMP']) as string[];
    const extensionList = enabledEntries(configManager.getProperty('ngdpbase.media.extensions', DEFAULT_MEDIA_EXTENSIONS));
    const extensions = new Set(extensionList.map(e => e.toLowerCase().replace(/^\./, '')));

    // #2195: a folder overlapping private storage is skipped, not fatal: the
    // site still boots and its other folders are scanned.
    const storageRoots = privateStorageRoots(configManager);
    const overlaps = findMediaFolderOverlaps(folders, storageRoots);
    const allowed = folders.filter((_f, i) => !overlaps.some(o => o.position === i + 1));
    this.mediaFolders = folders;
    const fileSystemProvider = new FileSystemMediaProvider({
      folders: allowed,
      excludedRoots: storageRoots.map(r => r.path),
      ignoreDirs,
      maxDepth,
      indexFile,
      thumbnailDir,
      thumbnailSizes,
      metadataPriority,
      readonly: true,
      extensions
    });
    this._provider = fileSystemProvider;

    // Load persisted index so queries work before the first background scan
    await this._provider.initialize();

    // #1167: an unreadable configured folder is a degraded manager, visible on
    // the dashboard and in the manager status — not one boot-time warn line.
    // Checked now rather than at the first scan, which may be an hour away.
    this.overlapReasons = overlaps.map(describeMediaFolderOverlap);
    this.recordFolderState(await fileSystemProvider.unreachableFolders());
    this.surfaceOverlaps();

    // #1721: the folder rescan is a maintenance job on the scheduler — listed
    // on Admin → Scheduled Jobs, never overlapping itself. 0 turns it off.
    const scanInterval = configManager.getProperty('ngdpbase.media.scaninterval', 3600000) as number;
    this.engine.getManager<BackgroundJobManager>('BackgroundJobManager')?.registerMaintenance({
      id: 'media.folder-scan',
      displayName: 'Media: rescan folders',
      everyMs: scanInterval,
      // #2467: the last scan is still on the dashboard after a restart.
      keepLastRun: true,
      run: async () => {
        const result = await this.scanFolders();
        return `Scanned ${result.scanned}, added ${result.added}, updated ${result.updated}`;
      }
    });

    // Slice 3 of #755 (#758) — register as a CatalogSource so CatalogManager
    // can fan out cross-source queries. CatalogManager is initialised before
    // MediaManager in WikiEngine bootstrap (see WikiEngine.ts:178).
    const catalog = this.engine.getManager<CatalogManager>('CatalogManager');
    if (catalog) {
      catalog.registerSource(this);
    } else {
      logger.warn('[MediaManager] CatalogManager not available at initialize — skipping CatalogSource registration');
    }

    logger.info(`[MediaManager] Initialized (stub). Configured folders: [${folders.join(', ')}]`);
  }

  // ===========================================================================
  // CatalogSource interface (Slice 3 of #755 / #758)
  // ===========================================================================

  /**
   * CatalogSource.list — query media records and emit CreativeWork shapes.
   *
   * Currently maps `query.text` to the underlying provider's free-text search
   * and applies `types` filtering MIME-side. Cursor pagination is not yet
   * implemented (initial slice); `limit` caps the page size. Source-specific
   * filters live in `query.filters` and are ignored by this initial impl.
   */
  async list(query: CatalogQuery): Promise<CatalogPage> {
    if (!this._provider) return { items: [], total: 0 };

    let items = await this._provider.searchItems(query.text ?? '');

    if (query.types && query.types.length > 0) {
      const wanted = new Set(query.types);
      items = items.filter(item => {
        const mime = item.mimeType;
        if (mime.startsWith('image/') && wanted.has('ImageObject')) return true;
        if (mime.startsWith('video/') && wanted.has('VideoObject')) return true;
        if (mime.startsWith('audio/') && wanted.has('AudioObject')) return true;
        return false;
      });
    }

    if (query.keywords && query.keywords.length > 0) {
      const wanted = new Set(query.keywords);
      items = items.filter(item => {
        const kw = item.metadata?.keywords;
        const flat: string[] = Array.isArray(kw)
          ? (kw as unknown[]).filter((k): k is string => typeof k === 'string')
          : typeof kw === 'string' ? [kw] : [];
        return flat.some(k => wanted.has(k));
      });
    }

    const total = items.length;
    const limit = typeof query.limit === 'number' && query.limit > 0 ? query.limit : items.length;
    const sliced = items.slice(0, limit);
    return {
      items: sliced.map(item => this._provider!.toCreativeWork(item)),
      total
    };
  }

  /**
   * CatalogSource.get — fetch a single media record by stable identifier
   * (the sha256-derived media id). Returns null for not-found and for
   * ACL-filtered (linked private page the caller can't access).
   *
   * CatalogManager passes through any `WikiContext` it has via a future
   * `opts.wikiContext`; for the initial slice we accept no context and
   * therefore can't enforce private-page ACL here — callers that need
   * permission-aware access should continue using `getItem(id, ctx)`.
   */
  async get(identifier: string): Promise<CreativeWork | null> {
    if (!this._provider) return null;
    const item = await this._provider.getItem(identifier);
    if (!item) return null;
    return this._provider.toCreativeWork(item);
  }

  /**
   * CatalogSource.rebuild — full media index rebuild. Wraps `rebuildIndex()`
   * so the CatalogSource contract is honoured even though MediaManager's
   * existing admin route prefers the named method.
   */
  async rebuild(_opts?: RebuildOpts): Promise<void> {
    void _opts;
    await this.rebuildIndex();
  }

  /**
   * Every media-index write goes through here (#1751): it writes, then bumps
   * the media-data version, so cached renders that show media re-render.
   */
  private async writeMedia<T>(write: Promise<T>): Promise<T> {
    const result = await write;
    await this.engine.getManager<{ bump(topic: string): Promise<string> }>('CacheManager')?.bump(MEDIA_DATA_TOPIC);
    return result;
  }

  /**
   * Rebuild the media index from scratch.
   *
   * Clears the in-memory index, deletes the persisted index file, then runs a
   * full scan. All items on disk are re-indexed; stale entries for deleted
   * files are removed because the index starts empty.
   *
   * @returns ScanResult summary.
   */
  async rebuildIndex(onProgress?: (processed: number, total: number) => void): Promise<ScanResult> {
    if (!this.provider) {
      logger.warn('[MediaManager] rebuildIndex() called before initialization');
      return { scanned: 0, added: 0, updated: 0, errors: 0 };
    }
    logger.info('[MediaManager] rebuildIndex() — full media index rebuild');
    const result = await this.writeMedia(this.provider.rebuild(onProgress));
    logger.info(
      `[MediaManager] Rebuild complete: scanned=${result.scanned} added=${result.added} ` +
        `updated=${result.updated} errors=${result.errors} removed=${result.removed ?? 0} excluded=${result.excluded ?? 0} ` +
        `noCaptureDate=${result.noCaptureDate ?? 0} partialCaptureDate=${result.partialCaptureDate ?? 0}`
    );
    this.surfaceScanNotifications(result, 'Rebuild');
    return result;
  }

  /**
   * Degraded while any configured media folder cannot be read, ready otherwise (#1167).
   *
   * Degraded rather than a warning, even for one folder in fourteen: the
   * operator asked for those files to be indexed and they are not, which is
   * what degraded means (#1155) — configured, wanted, not working.
   */
  private recordFolderState(unreachable: string[]): void {
    if (unreachable.length === 0 && this.overlapReasons.length === 0) {
      this.markReady();
      return;
    }
    const total = Math.max(this.mediaFolders.length, unreachable.length);
    // #2354: the dashboard says it in plain words; the folders are in the log.
    const reasons: string[] = [];
    if (this.overlapReasons.length > 0) {
      reasons.push(`${this.overlapReasons.length === 1 ? 'A media folder overlaps' : `${this.overlapReasons.length} media folders overlap`} private storage, so ${this.overlapReasons.length === 1 ? 'it is' : 'they are'} not scanned. Choose ${this.overlapReasons.length === 1 ? 'a folder' : 'folders'} outside private storage.`);
    }
    if (unreachable.length > 0) {
      logger.warn(`[MediaManager] ${unreachable.length} of ${total} configured media folder(s) cannot be read: ${unreachable.join(', ')}`);
      reasons.push(`${unreachable.length} of ${total} media ${total === 1 ? 'folder' : 'folders'} cannot be read, so ${unreachable.length === 1 ? 'its' : 'their'} files are not shown. Check that the drive is connected to the server; this is done outside this page.`);
    }
    this.markDegraded(reasons.join(' '), 'ngdpbase.media.folders');
  }

  /** Log and notify admins of each folder refused for overlapping private storage (#2195). */
  private surfaceOverlaps(): void {
    const nm = this.engine.getManager<NotificationManager>('NotificationManager');
    for (const message of this.overlapReasons) {
      logger.error(`[MediaManager] ${message}`);
      nm?.notifyAdmins({ level: 'error', title: 'Media folder overlaps private storage', message }).catch(() => { /* ignore */ });
    }
  }

  /**
   * Why each of `folders` may not be a media folder, empty when all may (#2195).
   * The configuration screen asks before saving `ngdpbase.media.folders`.
   */
  checkFolders(folders: string[]): string[] {
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    if (!configManager) return [];
    return findMediaFolderOverlaps(folders, privateStorageRoots(configManager)).map(describeMediaFolderOverlap);
  }

  /** One path per line, then "and N more" when the provider capped the list (#2191). */
  private formatFileList(files: string[] | undefined, total: number): string {
    if (!files || files.length === 0) return ' ';
    const more = total - files.length;
    return `\n\n${files.join('\n')}${more > 0 ? `\nand ${more} more` : ''}\n\n`;
  }

  /**
   * Surface scan/rebuild anomalies to admins via /admin/notifications and the
   * server log (#807). Missing folders, capture-date gaps, and processing
   * errors otherwise pass silently — admins only see them if they read the log.
   *
   * One summary notification per category (not per file) to avoid flooding the
   * notification centre on a large library.
   *
   * @param result - The ScanResult returned by the provider.
   * @param label  - "Scan" or "Rebuild", for notification wording.
   */
  private surfaceScanNotifications(result: ScanResult, label: string): void {
    const nm = this.engine.getManager<NotificationManager>('NotificationManager');
    const notify = (n: { level: string; title: string; message: string }): void => {
      nm?.notifyAdmins({ ...n, level: n.level as 'info' | 'warning' | 'error' | 'success' }).catch(() => { /* ignore */ });
    };

    // #1167: every scan re-judges the folders, so a remounted volume clears the state.
    this.recordFolderState(result.missingFolders ?? []);

    if (result.missingFolders && result.missingFolders.length > 0) {
      for (const folder of result.missingFolders) {
        logger.warn(`[MediaManager] Media folder not found, skipped: ${folder}`);
        notify({
          level: 'warning',
          title: 'Media folder not found',
          message: `Configured media folder does not exist on disk and was skipped during ${label.toLowerCase()}: ${folder}`
        });
      }
    }

    if (result.partialCaptureDate && result.partialCaptureDate > 0) {
      logger.warn(
        `[MediaManager] ${label}: ${result.partialCaptureDate} media file(s) have a partial (year-only) capture date — defaulted to Jan 1`
      );
      notify({
        level: 'warning',
        title: 'Media files with a partial capture date',
        message: `${result.partialCaptureDate} media file(s) have a partial EXIF/QuickTime date (year-only, with no month/day) and were defaulted to January 1, so they sort at the start of their year.` +
          this.formatFileList(result.partialCaptureDateFiles, result.partialCaptureDate) +
          'Backfill a full capture date on the source files (e.g. with exiftool\'s DateTimeOriginal) and Reindex for accurate within-year sorting.'
      });
    }

    if (result.noCaptureDate && result.noCaptureDate > 0) {
      logger.error(
        `[MediaManager] ${label}: ${result.noCaptureDate} media file(s) have no capture date — they sort by file modification time`
      );
      notify({
        level: 'error',
        title: 'Media files without a capture date',
        message: `${result.noCaptureDate} media file(s) have no usable capture date (EXIF/QuickTime, and none parseable from the filename) and will sort by file modification time, not capture date.` +
          this.formatFileList(result.noCaptureDateFiles, result.noCaptureDate) +
          'Backfill the capture date on the source files (e.g. with exiftool\'s DateTimeOriginal) and Reindex for accurate date sorting.'
      });
    }

    if (result.errors > 0) {
      logger.error(`[MediaManager] ${label}: ${result.errors} file(s) could not be processed`);
      notify({
        level: 'error',
        title: 'Media files could not be processed',
        message: `${result.errors} file(s) could not be processed during ${label.toLowerCase()} (unreadable file or metadata extraction error). See the server log for the per-file details.`
      });
    }
  }

  /**
   * Trigger a media folder scan.
   *
   * STUB: Delegates to FileSystemMediaProvider.scan() which logs a warning and
   * returns an empty ScanResult. Real implementation comes in Phase 4.
   *
   * @param force - Pass true to force a full rescan ignoring cached mtimes.
   * @returns ScanResult summary.
   */
  async scanFolders(force?: boolean, onProgress?: (processed: number, total: number) => void): Promise<ScanResult> {
    if (!this.provider) {
      logger.warn('[MediaManager] scanFolders() called before initialization');
      return { scanned: 0, added: 0, updated: 0, errors: 0 };
    }
    logger.info(`[MediaManager] scanFolders(force=${force ?? false})`);
    const result = await this.writeMedia(this.provider.scan(force, onProgress));
    logger.info(
      `[MediaManager] Scan complete: scanned=${result.scanned} added=${result.added} ` +
        `updated=${result.updated} errors=${result.errors} removed=${result.removed ?? 0} excluded=${result.excluded ?? 0} ` +
        `noCaptureDate=${result.noCaptureDate ?? 0} partialCaptureDate=${result.partialCaptureDate ?? 0}`
    );

    // Surface missing folders, capture-date gaps, and errors to /admin/notifications (#807)
    this.surfaceScanNotifications(result, 'Scan');

    return result;
  }

  /**
   * Retrieve a single media item, held to a share visitor's ceiling.
   *
   * With a WikiContext whose subject arrived through a share, the item must
   * be covered by that share (PolicyInformationPoint.canUserAccessMediaItem);
   * a refusal returns null, treated as not found.
   *
   * @param id          - Item identifier.
   * @param wikiContext - Caller's WikiContext (pass undefined for admin/internal calls).
   * @returns The MediaItem or null.
   */
  async getItem(id: string, wikiContext?: WikiContext): Promise<MediaItem | null> {
    if (!this.provider) return null;
    const item = await this.provider.getItem(id);
    if (!item) return null;

    // #1223: the question is the evaluator's, in full. For a subject carrying
    // `viaShare`, `canUserAccessMediaItem` applies the share ceiling to the
    // item itself — so the share routes need no decision of their own.
    if (wikiContext) {
      const policyInformationPoint = this.engine.getManager<PolicyInformationPoint>('PolicyInformationPoint');
      if (policyInformationPoint) {
        const allowed = await policyInformationPoint.canUserAccessMediaItem(wikiContext.userContext ?? null, item);
        if (!allowed) return null;
      }
    }

    return item;
  }

  /**
   * Update user-editable metadata (title, description, keywords,
   * dateTimeOriginal) on a media item. Writes into the source file's
   * EXIF/IPTC/XMP and refreshes the index entry.
   *
   * Caller is responsible for the asset-edit permission check; this method
   * only enforces provider capability.
   *
   * @param id    - Item identifier.
   * @param patch - Fields to change (absent = keep, null = clear).
   * @returns The refreshed MediaItem, or null if the id is unknown (or the
   *          edit evicted the item, e.g. an ngdpbaseignore keyword).
   * @throws Error when the provider lacks the 'edit' capability, the patch is
   *         invalid, or the underlying write fails.
   */
  async updateItemMetadata(id: string, patch: import('../types/Asset.js').AssetMetadataPatch): Promise<MediaItem | null> {
    if (!this.provider) throw new Error('Media provider not configured');
    if (!this.provider.capabilities.includes('edit')) {
      throw new Error(`Provider ${this.provider.id} does not support metadata editing`);
    }
    return this.writeMedia(this.provider.updateItemMetadata(id, patch));
  }

  /**
   * Explain why one absolute path is, or is not, in the media index (#848).
   *
   * Admin-only diagnostic for "why isn't my file showing?" — #814 reported
   * media as undiscovered when in fact every missing file was correctly
   * skipped by a rule that leaves no visible trace.
   *
   * Returns null when the configured provider cannot answer, rather than
   * inventing a verdict: a different provider has different rules, and a
   * confident wrong answer here sends the operator to fix the wrong thing.
   */
  async explainPath(target: string): Promise<import('../utils/explainMediaPath.js').MediaPathExplanation | null> {
    const p = this.provider as unknown as {
      explainPath?: (t: string) => Promise<import('../utils/explainMediaPath.js').MediaPathExplanation>;
    } | null;
    if (!p?.explainPath) return null;
    return p.explainPath(target);
  }

  /**
   * The skip report from the most recent scan (#1056).
   *
   * Answers "where did my file go?" across the whole library, where
   * {@link explainPath} answers it for one path the operator can already name.
   * Both exist because an operator who cannot find a file often cannot state
   * its path either.
   *
   * Null when the provider keeps no report — the same reasoning as
   * `explainPath`: a different provider skips for different reasons, and an
   * empty report would be read as "nothing was skipped".
   */
  async getSkipReport(): Promise<import('../utils/explainMediaPath.js').MediaSkipReport | null> {
    const p = this.provider as unknown as {
      getSkipReport?: () => Promise<import('../utils/explainMediaPath.js').MediaSkipReport | null>;
    } | null;
    if (!p?.getSkipReport) return null;
    return p.getSkipReport();
  }

  /**
   * List all media items for a given year.
   *
   * @param year - Four-digit year.
   * @returns Array of MediaItem objects.
   */
  async listByYear(year: number): Promise<MediaItem[]> {
    if (!this.provider) return [];
    return this.provider.getItemsByYear(year);
  }

  /**
   * How many items the year listing covers (#1741) — the number
   * `getYears()` + `listByYear()` add up to, without listing them.
   */
  async count(): Promise<number> {
    if (!this.provider) return 0;
    return this.provider.getItemCount();
  }

  /**
   * List media items whose capture timestamp falls within [after, before],
   * ascending by capture date (#864 — Dawarich adapter). Items without a
   * capture date are excluded by the provider.
   *
   * @param after  - Inclusive lower bound (ISO-ish string), optional.
   * @param before - Inclusive upper bound (ISO-ish string), optional.
   */
  async listByDateRange(after?: string, before?: string): Promise<MediaItem[]> {
    if (!this.provider) return [];
    return this.provider.getItemsByDateRange(after, before);
  }

  /**
   * List all media items whose EXIF/XMP keywords name a wiki page.
   *
   * @param pageName - Wiki page name to match against each item's keywords.
   * @returns Array of MediaItem objects.
   */
  async listByPage(pageName: string): Promise<MediaItem[]> {
    if (!this.provider) return [];
    return this.provider.getItemsByPage(pageName);
  }

  /**
   * List all media items whose EXIF/XMP keywords contain the given keyword.
   *
   * @param keyword - Exact keyword to match (e.g. "Molly's Cooking").
   * @returns Array of MediaItem objects.
   */
  async listByKeyword(keyword: string): Promise<MediaItem[]> {
    if (!this.provider) return [];
    return this.provider.getItemsByKeyword(keyword);
  }

  /**
   * #895: all distinct media keywords with item counts, for the admin keyword
   * drift report. Aggregate counts only (no item data) — admin-only caller;
   * counts include private items.
   */
  async getAllKeywordCounts(): Promise<Record<string, number>> {
    if (!this.provider) return {};
    return this.provider.getAllKeywordCounts();
  }

  /**
   * #917: library-wide leaf→path map from hierarchical media tags
   * (HierarchicalSubject / TagsList). Empty when the provider doesn't index
   * hierarchy. Consumed by #918 to preserve digiKam tag trees on write-back.
   */
  async getKeywordLeafPaths(): Promise<Record<string, string>> {
    if (!this.provider) return {};
    return this.provider.getKeywordLeafPaths?.() ?? {};
  }

  /**
   * Search media items.
   *
   * @param query - Search query string.
   * @returns Array of MediaItem objects.
   */
  async search(query: string): Promise<MediaItem[]> {
    if (!this.provider) return [];
    return this.provider.searchItems(query);
  }

  /**
   * Find a media item by its original filename (basename).
   *
   * Used to resolve `media://filename.jpg` URIs in wiki page content.
   * No privacy filtering is applied here — the caller (resolveAttachmentSrc)
   * only uses the resulting URL; actual file delivery goes through the
   * `/media/file/:id` route which enforces access control.
   *
   * @param filename - Basename to match (e.g. "IMG_1234.jpg").
   * @returns The first matching MediaItem, or null if not found.
   */
  async findByFilename(filename: string): Promise<MediaItem | null> {
    if (!this.provider) return null;
    return this.provider.findByFilename(filename);
  }

  /**
   * Retrieve a thumbnail buffer for an item.
   *
   * @param id   - Item identifier.
   * @param size - Requested size string (e.g. "300x300").
   * @returns JPEG buffer or null.
   */
  async getThumbnailBuffer(id: string, size: string): Promise<Buffer | null> {
    if (!this.provider) return null;
    return this.provider.getThumbnailBuffer(id, size);
  }

  /**
   * Return a transcoded full-resolution buffer for a HEIC/RAW item (#514).
   * Transcoded result is cached to the thumbnail directory.
   *
   * @param id     - Item identifier.
   * @param format - Target format: 'jpeg' or 'webp'.
   * @returns Transcoded buffer, or null if unavailable.
   */
  async getTranscodedBuffer(id: string, format: 'jpeg' | 'webp'): Promise<Buffer | null> {
    if (!this.provider || !this._thumbnailDir) return null;
    const item = await this.provider.getItem(id);
    if (!item?.filePath) return null;

    const ext = format === 'webp' ? 'webp' : 'jpg';
    const cachePath = path.join(this._thumbnailDir, `${id}-fullres-${format}.${ext}`);
    if (await fs.pathExists(cachePath)) {
      return fs.readFile(cachePath);
    }

    try {
      const buffer = await transformImage(item.filePath, { format, quality: 95 });
      await fs.writeFile(cachePath, buffer);
      return buffer;
    } catch (err) {
      logger.warn(`[MediaManager] Transcode failed for ${id}: ${String(err)}`);
      return null;
    }
  }

  /**
   * Return the list of years that have at least one media item, sorted
   * descending (most recent first).
   *
   * @returns Sorted year list.
   */
  async getYears(): Promise<number[]> {
    if (!this.provider) return [];
    return this.provider.getYears();
  }

  /**
   * Shut down the MediaManager, releasing provider resources. Its rescan
   * job is stopped by BackgroundJobManager's shutdown handoff (#1721).
   */
  async shutdown(): Promise<void> {
    if (this.provider) {
      await this.provider.shutdown();
      this._provider = null;
    }
    await super.shutdown();
    logger.info('[MediaManager] Shutdown complete');
  }
}

export default MediaManager;

