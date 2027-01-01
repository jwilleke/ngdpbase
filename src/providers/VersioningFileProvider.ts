import FileSystemProvider, { type BackupData } from './FileSystemProvider.js';
import { IdentityStoreUnavailableError, errorClassOf } from '../utils/identityStoreUnavailable.js';
import type { JobContext } from '../context/JobContext.js';
import { AUDIT_EVENT } from '../utils/auditEventNames.js';
import { recordSystemAction, scheduleContext, systemContext } from '../context/bootActions.js';
import type IdentityManager from '../managers/IdentityManager.js';
import { mkdirSync, rmSync } from 'node:fs';
import fs from 'fs-extra';
import path from 'path';
import type { BackupArchiveTarget, SiteRestoreStaging, StagedSwap } from '../managers/BaseManager.js';
import type { PrivateArchiveReader } from './privateStoreBackup.js';
import { parsePageFrontmatter } from '../utils/pageFrontmatter.js';
import { v4 as uuidv4 } from 'uuid';
import logger from '../utils/logger.js';
import type BackgroundJobManager from '../managers/BackgroundJobManager.js';
import { writeFileAtomic } from '../utils/atomicWrite.js';
import DeltaStorage, { DiffTuple } from '../utils/DeltaStorage.js';
import PageNameMatcher from '../utils/PageNameMatcher.js';
import {
  WikiPage,
  PageFrontmatter,
  VersionContent,
  VersionDiff,
  VersionHistoryEntry,
  PageSaveOptions
} from '../types/index.js';
import { WikiEngine, ProviderInfo } from './BasePageProvider.js';
import type ConfigurationManager from '../managers/ConfigurationManager.js';
import type MetricsManager from '../managers/MetricsManager.js';
import type {
  RecentChangesOptions,
  RecentChangeEntry,
  SavedPage,
  StoreDeletedEntry,
  StoreFileLocation,
  StorePageEntry,
  StoreRestoreResult,
  ReidentifyPageResult
} from '../types/Provider.js';
import { decideFrontmatterAccess } from '../utils/frontmatterAccess.js';
import { ANONYMOUS_SUBJECT } from '../managers/UserManager.js';
import { actorOf, type ActorContext } from '../context/ActorContext.js';
import {
  formatPrivatePageName,
  nameForLog,
  parsePrivatePageName,
  privateDeletedDirectory,
  legacyPrivatePageFilePath,
  legacyPrivateVersionsRoot,
  parsePrivatePageRel,
  pathContainsPrivateRoot,
  privatePageFilePath,
  privateVersionDirectory,
  type PrivateStoreLayout
} from '../utils/privateStorePath.js';
import { moveVaultRoot, relocateLegacyVaultPath } from '../utils/moveVaultRoot.js';
import { readStoreMeta } from '../utils/privateStoreMeta.js';
import { PLAIN_FILE_IO, moveStoreFolder, storeFileIO, vaultMustBeSealed, vaultOfFile, type StoreFileIO } from '../utils/privateStoreFiles.js';
import { migrateLegacyPrivatePages, migrateLegacyPrivateVersionBlobs } from '../utils/migrateLegacyPrivatePages.js';
import { installCompletePath } from '../utils/configFiles.js';

/**
 * One entry of a record keyed by uuid, by a key that came from a REQUEST.
 * `record[key]` alone answers `Object.prototype` for `__proto__` and a
 * function for `constructor`, which is a truthy "found" for a page that is not
 * there — and every path built from it afterwards is built from a lie (#1459).
 */
function ownEntry<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

/** An error's message, for a log line or a `detail` a caller may show. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Page index entry structure
 */
interface PageIndexEntry {
  title: string;
  uuid: string;
  slug?: string;
  /** Actual basename of the page file on disk (e.g. "20d28d6a-....md").
   *  Stored because the uuid field may differ from the filename for legacy pages
   *  where the frontmatter uuid was set to the page title rather than a UUID. */
  filename?: string;
  currentVersion: number;
  location: 'pages' | 'required-pages' | 'private';
  /** Username that created the page; required when location === 'private' */
  creator?: string;
  /** Private store id (`default` for ordinary private pages). #1383 */
  store?: string;
  lastModified: string;
  /**
   * Creation timestamp (ISO 8601). Mirrors `PageFrontmatter.created` for fast
   * index-level filtering/sorting without reading the page file. Set on initial
   * save and preserved by every subsequent save. Optional because pre-#754
   * indexes were written without it; the page-frontmatter is the source of truth.
   */
  created?: string;
  /** Username that last modified the page */
  editor: string;
  /** Username that originally created the page (from metadata.author) */
  author?: string;
  hasVersions: boolean;
  /** Roles/usernames from front matter audience — for index-level access checks */
  audienceRoles?: string[];
  /** True when the page's frontmatter has `private: true` (canonical since #639 Slice E / v3.7.0) */
  isPrivate?: boolean;
  /**
   * Name of the add-on that seeded this page, mirrored from `PageFrontmatter.addon`.
   *
   * Indexed so provenance can be queried without reading every page file — the
   * orphan detector previously narrowed candidates via
   * `searchByCategory('addon')`, which missed any seeded page carrying a
   * different `system-category` (e.g. the `forms` page declaring
   * `documentation`) and returned nothing at all when SearchManager was
   * unavailable.
   *
   * Optional because indexes written before this field exists will not have it;
   * page frontmatter remains the source of truth, and entries gain it on their
   * next save. `AddonsManager` back-fills seeded pages at boot so detection is
   * not blind on existing instances.
   */
  addon?: string;
}

/**
 * Page index structure
 */
/**
 * A soft-deleted page (#947).
 *
 * Deliberately stored in its OWN map rather than as a `deleted: true` flag on
 * the live `pages` record. Better than twenty-odd call sites in this file
 * iterating `pageIndex.pages` to list, count, search and report — every one of
 * them would need a filter, and the first one anybody forgot would leak a
 * deleted page back into a listing. A separate map makes the exclusion
 * structural: existing consumers cannot see tombstones at all.
 */
interface DeletedPageEntry extends PageIndexEntry {
  /** When the page was deleted (ISO 8601) */
  deletedAt: string;
  /** Who deleted it: their identity @id (#2097); a username on a tombstone written before, or one with no account */
  deletedBy: string;
  /** Absolute path the page file occupied before deletion — where restore puts it back */
  deletedFrom: string;
}

interface PageIndex {
  version: string;
  lastUpdated: string;
  pageCount: number;
  pages: Record<string, PageIndexEntry>;
  /**
   * Soft-deleted pages awaiting restore or purge (#947). Optional because
   * indexes written before this feature have no such key.
   */
  deletedPages?: Record<string, DeletedPageEntry>;
}


/**
 * Version metadata for internal use (matches manifest structure)
 */
interface InternalVersionMetadata {
  version?: number;
  dateCreated: string;
  editor: string;
  changeType: string;
  comment: string;
  contentHash: string;
  contentSize: number;
  compressed: boolean;
  isDelta: boolean;
  isCheckpoint?: boolean;
}

/**
 * Internal manifest structure
 */
interface InternalManifest {
  pageId: string;
  pageName: string;
  currentVersion: number;
  versions: InternalVersionMetadata[];
  lastModified?: string;
  editor?: string;
  author?: string;
}

/**
 * Page cache info (internal) - matches FileSystemProvider's PageCacheInfo
 */
interface PageCacheInfo {
  title: string;
  uuid: string;
  filePath: string;
  metadata: PageFrontmatter;
}

/**
 * Extended metadata with save options (internal)
 * Includes properties from both PageFrontmatter and PageSaveOptions
 */
interface ExtendedMetadata extends Partial<PageFrontmatter> {
  comment?: string;
  changeType?: 'create' | 'update' | 'minor' | 'major' | 'created' | 'updated' | 'restored';
}

/**
 * One page's history: the folder it lives in and how its files are read and
 * written. For a page in an encrypted store the I/O seals every manifest,
 * snapshot and diff with the store DEK (#1415).
 */
interface VersionTarget {
  dir: string;
  io: StoreFileIO;
}

export interface VersionedRestoreStorage {
  engine: WikiEngine;
  pagesDirectory: string;
  requiredPagesDirectory: string | null;
  encoding: BufferEncoding;
  privateStoreLayout: PrivateStoreLayout;
}

/** One file of a page history in a backup, path relative to its versions folder. */
interface VersionBackupFile {
  relativePath: string;
  content: string;
  size: number;
}

/** FileSystemProvider's backup plus the page version histories (#1380). */
interface VersioningBackupData extends BackupData {
  versions?: VersionBackupFile[];
  requiredPagesVersions?: VersionBackupFile[];
  /** #1409: the public trash — each soft-deleted page's file and its entry. */
  trash?: TrashBackupEntry[];
}

/**
 * One soft-deleted page in a backup (#1409). `deletedFrom` is stored relative
 * to its location's folder, not as the absolute path the live index keeps, so
 * a backup restores onto a machine whose folders sit somewhere else.
 */
interface TrashBackupEntry {
  uuid: string;
  entry: Omit<DeletedPageEntry, 'deletedFrom'> & { deletedFrom: string };
  content: string;
}

/**
 * VersioningFileProvider - File-based storage with version history
 *
 * Extends FileSystemProvider to add git-style page versioning with delta storage.
 * Maintains backward compatibility - can be swapped with FileSystemProvider.
 *
 * Features:
 * - Per-page version history with delta storage (v1 = full, v2+ = diffs)
 * - Compression of old versions (gzip)
 * - Centralized page index for fast lookups (./data/page-index.json)
 * - Version metadata tracking (author, date, change type, content hash)
 * - Retention policies (maxVersions, retentionDays)
 *
 * Directory Structure:
 * ```
 * ./data/page-index.json              # Centralized index for fast lookups
 * ./pages/{uuid}.md                    # Current version of page
 * ./pages/versions/{uuid}/
 *   ├── manifest.json                  # Single source of truth for all version metadata
 *   ├── v1/content.md                  # Full content (baseline)
 *   ├── v2/content.diff                # Delta from v1
 *   └── v3/content.diff                # Delta from v2
 * ./required-pages/{uuid}.md
 * ./required-pages/versions/{uuid}/... # Same structure for system pages
 * ```
 *
 * Note: Version metadata (author, date, hash, etc.) is stored ONLY in manifest.json
 *       to avoid data inconsistency. Individual v{N}/meta.json files are no longer used.
 *
 * @extends FileSystemProvider
 */
class VersioningFileProvider extends FileSystemProvider {
  /** Path to centralized page index */
  private pageIndexPath: string | null;

  /** Maximum versions to keep per page */
  private maxVersions: number;

  /** Days to retain versions */
  private retentionDays: number;

  /** Enable gzip compression */
  private compressionEnabled: boolean;

  /** Enable delta storage (v1=full, v2+=diff) */
  private deltaStorageEnabled: boolean;

  /** Store full snapshot every N versions (performance optimization) */
  private checkpointInterval: number;

  /** Version directories (created during initialize) */
  private pagesVersionsDir: string | null;
  private requiredPagesVersionsDir: string | null;
  private privateVersionsDir: string | null;

  /** In-memory page index cache */
  protected pageIndex: PageIndex | null;

  /** Write queue to serialize page index saves and prevent race conditions */
  private pageIndexWriteQueue: Promise<void>;

  /** Version cache for performance (LRU cache) */
  private versionCache: Map<string, string>;
  private versionCacheSize: number;

  /** Days a soft-deleted page stays recoverable before purge; 0 = keep forever (#947) */
  private deleteRetentionDays: number;

  /** Hourly tick that expires tombstones past the retention window (#947) */

  /**
   * Create a new VersioningFileProvider
   * @param engine - The WikiEngine instance
   */
  constructor(engine: WikiEngine) {
    super(engine);

    // Versioning configuration
    this.pageIndexPath = null;
    this.maxVersions = 50;
    this.retentionDays = 365;
    this.compressionEnabled = true;
    this.deltaStorageEnabled = true;
    this.checkpointInterval = 10;

    // Version directories (created during initialize)
    this.pagesVersionsDir = null;
    this.requiredPagesVersionsDir = null;
    this.privateVersionsDir = null;

    // In-memory page index cache
    this.pageIndex = null;

    // Write queue to serialize page index saves
    this.pageIndexWriteQueue = Promise.resolve();

    // Version cache for performance (LRU cache)
    this.versionCache = new Map();
    this.versionCacheSize = 50;
    this.deleteRetentionDays = 30;
  }

  /**
   * Initialize the versioning provider
   *
   * Optimized startup flow:
   * 1. Load config and check for existing page index
   * 2. If page index exists with entries, populate cache from index (fast - avoids NAS dir scan)
   * 3. If no index, fall back to parent's directory scanning
   * 4. Create version directories
   * 5. Load or create page-index.json
   *
   * @returns Promise<void>
   */
  async initialize(): Promise<void> {
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    if (!configManager) {
      throw new Error('VersioningFileProvider requires ConfigurationManager');
    }

    // Load versioning configuration FIRST (to get page index path)
    await this.loadVersioningConfig(configManager);

    this.bindPageDirectories(configManager);
    // #3399: apply any staged page restore BEFORE canUseFastInitialization() reads page-index.json.
    await this.applyStagedPagesAtStart(this.pageIndexPath ? [this.pageIndexPath] : []);
    if (this.pagesDirectory) {
      await moveVaultRoot(this.pagesDirectory, this.privateStoreLayout);
      await migrateLegacyPrivatePages(this.pagesDirectory, this.privateStoreLayout);
    }

    // Check if we can use fast index-based initialization
    const canUseFastInit = await this.canUseFastInitialization();

    if (canUseFastInit) {
      // FAST PATH: Populate cache from page index (avoids slow NAS directory scanning)
      logger.info('[VersioningFileProvider] Using fast initialization from page index');
      await this.initializeFromIndex(configManager);

      // Legacy pages with non-UUID identifiers were skipped above (their actual
      // filenames can't be derived without a NAS scan). These will return 404 until
      // the page-index.json is updated the next time each page is saved.
    } else {
      // SLOW PATH: Fall back to parent's directory scanning
      logger.info('[VersioningFileProvider] Using standard initialization (directory scan)');
      await super.initialize();

    }

    // Create version directories
    await this.createVersionDirectories();

    if (this.pagesDirectory) {
      await migrateLegacyPrivateVersionBlobs(this.pagesDirectory, this.privateStoreLayout);
    }

    // Load or create page index (if not already loaded via fast init)
    if (!this.pageIndex) {
      await this.loadOrCreatePageIndex();
    }

    await this.movePrivatePagesToStores();

    // #947: expire tombstones past the retention window — once at boot, then
    // on an hourly tick so a long-running server does not sit on expired
    // tombstones until someone restarts it.
    await this.runRetentionPurge(systemContext(this.engine, 'delete-retention purge at boot: pages soft-deleted past the retention window'));
    this.startDeletePurgeScheduler();

    logger.info('[VersioningFileProvider] Initialized with versioning enabled');
    logger.info(`[VersioningFileProvider] Delta storage: ${this.deltaStorageEnabled ? 'enabled' : 'disabled'}`);
    logger.info(`[VersioningFileProvider] Compression: ${this.compressionEnabled ? 'enabled' : 'disabled'}`);
    logger.info(`[VersioningFileProvider] Max versions: ${this.maxVersions}, Retention: ${this.retentionDays} days`);
    logger.info(`[VersioningFileProvider] Deleted-page retention: ${this.deleteRetentionDays > 0 ? `${this.deleteRetentionDays} days` : 'kept forever'}`);
  }

  /**
   * Start-up migration (#1456), idempotent: private pages leave the global
   * page index. Every unencrypted store lists its pages in its own index
   * (carrying over the version count the global entry had); the global entries
   * are then removed. Sealed pages were never here — they move from the
   * owner's user-level catalog at unlock.
   */
  protected listPrivatePagesInStores(): Promise<void> {
    // Done by movePrivatePagesToStores, after the page index is loaded.
    return Promise.resolve();
  }

  private async movePrivatePagesToStores(): Promise<void> {
    const known: Record<string, PageIndexEntry> = {};
    for (const [uuid, entry] of Object.entries(this.pageIndex?.pages ?? {})) {
      if (entry.location === 'private') known[uuid] = entry;
    }
    await this.indexPlainStorePages(known as Record<string, Partial<StorePageEntry>>);
    if (this.pageIndex && Object.keys(known).length > 0) {
      for (const uuid of Object.keys(known)) delete this.pageIndex.pages[uuid];
      this.pageIndex.pageCount = Object.keys(this.pageIndex.pages).length;
      await this.savePageIndex();
      logger.info(`[VersioningFileProvider] Removed ${Object.keys(known).length} private page(s) from the global page index (#1456)`);
    }
  }

  /**
   * Check if fast index-based initialization is possible
   * @returns true if page index exists, has entries, and has valid UUIDs
   */
  private async canUseFastInitialization(): Promise<boolean> {
    if (!this.pageIndexPath) {
      return false;
    }

    try {
      if (!await fs.pathExists(this.pageIndexPath)) {
        return false;
      }

      const indexData = await fs.readFile(this.pageIndexPath, 'utf8');
      const index = JSON.parse(indexData) as PageIndex;

      // Only use fast init if index has pages
      if (index.pageCount === 0) {
        return false;
      }

      // Validate that the index has at least some UUID-format entries.
      // A valid UUID looks like: xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
      // Note: some pages legitimately use non-UUID identifiers (e.g. numeric titles like "13").
      // V8 sorts integer-keyed object properties first, so sampling only the first N entries
      // would incorrectly flag a valid mixed index as stale. Instead we check whether ANY
      // entry has a proper UUID; a truly pre-UUID index would have none.
      const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const entries = Object.values(index.pages);
      if (entries.length > 0) {
        const hasAnyValidUuid = entries.some(e => uuidPattern.test(e.uuid));
        if (!hasAnyValidUuid) {
          logger.warn('[VersioningFileProvider] Page index has stale UUIDs, will rebuild via directory scan');
          return false;
        }
      }

      // Cache the parsed index so initializeFromIndex doesn't need to re-read the file
      this.pageIndex = index;
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Pages and required-pages directories from config. Called before migrate
   * and before either init path (#1383).
   */
  private bindPageDirectories(configManager: ConfigurationManager): void {
    this.pagesDirectory = configManager.getResolvedDataPath(
      'ngdpbase.page.provider.filesystem.storagedir',
      './data/pages'
    );

    const reqCfgPath = configManager.getProperty(
      'ngdpbase.page.provider.filesystem.requiredpagesdir',
      './required-pages'
    ) as string;
    this.requiredPagesDirectory = path.isAbsolute(reqCfgPath)
      ? reqCfgPath
      : path.join(process.cwd(), reqCfgPath);

    this.applyPrivateStoreLayout(configManager);
  }

  /**
   * Initialize from page index (fast path - avoids directory scanning)
   * Populates caches directly from index entries by reading page files
   */
  private async initializeFromIndex(configManager: ConfigurationManager): Promise<void> {
    const startTime = Date.now();

    this.bindPageDirectories(configManager);

    this.encoding = configManager.getProperty(
      'ngdpbase.page.provider.filesystem.encoding',
      'utf-8'
    ) as BufferEncoding;

    // Initialize page name matcher
    const matchEnglishPlurals = configManager.getProperty(
      'ngdpbase.translator-reader.match-english-plurals',
      true
    ) as boolean;
    this.pageNameMatcher = new PageNameMatcher(matchEnglishPlurals);

    // Check installation status
    const installCompleteFile = installCompletePath(configManager.getInstanceDataFolder());
    this.installationComplete = await fs.pathExists(installCompleteFile);

    // Ensure directories exist
    if (!this.pagesDirectory) {
      throw new Error('FileSystemProvider not initialized - directories not set');
    }
    await fs.ensureDir(this.pagesDirectory);

    // #3307: the fast start walks no tree; list the public records so the shared index's record check is not empty.
    await this.loadPublicFileRecordIds();

    // Use already-cached index from canUseFastInitialization (avoid double file read)
    if (!this.pageIndex) {
      const indexData = await fs.readFile(this.pageIndexPath!, 'utf8');
      this.pageIndex = JSON.parse(indexData) as PageIndex;
    }

    // Clear caches
    this.pageCache.clear();
    this.titleIndex.clear();
    this.uuidIndex.clear();
    this.slugIndex.clear();
    this.contentCache.clear();

    // Populate metadata caches from index only — no NAS reads.
    // Content is loaded on-demand when pages are first accessed.
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const entries = Object.values(this.pageIndex.pages);
    logger.info(`[VersioningFileProvider] Loading ${entries.length} pages from index (metadata only)...`);

    let loadedCount = 0;
    let skippedCount = 0;
    const seenTitles = new Map<string, string>(); // titleLower → uuid
    const staleUuids: string[] = [];
    for (const entry of entries) {
      // #1456: a private page is listed in its store's own index, never the
      // process caches; any left in the global index move out after start-up.
      if (entry.location === 'private') continue;
      const baseDir = entry.location === 'required-pages'
        ? this.requiredPagesDirectory
        : this.pagesDirectory;

      if (!baseDir) continue;

      // Determine the actual filename on disk.
      // - If the index stores an explicit filename, use it (most reliable).
      // - If uuid is a proper UUID format, the file is named {uuid}.md (correct for new pages).
      // - Otherwise the uuid is a legacy title-based identifier and the actual file is
      //   named with a proper UUID we don't know yet; skip and let the background NAS
      //   scan populate these entries with correct filePaths.
      let basename: string;
      if (entry.filename) {
        basename = entry.filename;
      } else if (uuidPattern.test(entry.uuid)) {
        basename = `${entry.uuid}.md`;
      } else {
        // Legacy page: cannot derive correct filename without NAS scan.
        // Background scan will add this to the cache when it finds the actual file.
        skippedCount++;
        continue;
      }

      let filePath = path.join(baseDir, basename);
      // #1371: a 'required-pages' entry is a page whose history is still in the
      // required-pages folder (the #1375 repair moves it) — its live file is in
      // the pages directory, where every save writes. The live copy always wins
      // over the source copy; the source copy is used only when the instance has
      // no live copy at all. Only these entries pay for an existence check; the
      // rest of fast init reads no files.
      if (entry.location === 'required-pages' && this.pagesDirectory) {
        const live = path.join(this.pagesDirectory, basename);
        if (await fs.pathExists(live)) filePath = live;
      }
      const title = entry.title;

      // Duplicate-title detection (#587) — keep the newer entry
      const titleLower = title.toLowerCase();
      const priorUuid = seenTitles.get(titleLower);
      if (priorUuid) {
        const priorTime = new Date(this.pageIndex.pages[priorUuid]?.lastModified ?? 0).getTime();
        const thisTime  = new Date(entry.lastModified ?? 0).getTime();
        if (thisTime >= priorTime) {
          logger.warn(`[VersioningFileProvider] Duplicate title for ${nameForLog(title, { private: entry.isPrivate })}: retiring UUID ${priorUuid} in favour of ${entry.uuid}`);
          staleUuids.push(priorUuid);
          const priorTitle = this.uuidIndex.get(priorUuid);
          if (priorTitle) {
            this.pageCache.delete(priorTitle);
            this.titleIndex.delete(priorTitle.toLowerCase());
          }
          this.uuidIndex.delete(priorUuid);
          seenTitles.set(titleLower, entry.uuid);
        } else {
          logger.warn(`[VersioningFileProvider] Duplicate title for ${nameForLog(title, { private: entry.isPrivate })}: skipping UUID ${entry.uuid} (${priorUuid} is newer)`);
          staleUuids.push(entry.uuid);
          continue;
        }
      } else {
        seenTitles.set(titleLower, entry.uuid);
      }

      const pageInfo: PageCacheInfo = {
        title,
        uuid: entry.uuid,
        filePath,
        metadata: { title, uuid: entry.uuid } as PageFrontmatter
      };

      this.pageCache.set(title, pageInfo);
      this.titleIndex.set(title.toLowerCase(), title);
      this.uuidIndex.set(entry.uuid, title);

      if (entry.slug) {
        this.slugIndex.set(entry.slug.toLowerCase(), title);
      }

      loadedCount++;
    }

    // Remove stale duplicate entries and self-heal the index file (#587)
    if (staleUuids.length > 0) {
      for (const stale of staleUuids) {
        delete this.pageIndex.pages[stale];
        this.pageIndex.pageCount = Math.max(0, (this.pageIndex.pageCount ?? 1) - 1);
      }
      await this.savePageIndex();
      logger.warn(`[VersioningFileProvider] Removed ${staleUuids.length} duplicate index entr${staleUuids.length === 1 ? 'y' : 'ies'} and saved corrected index`);
    }

    // #1405: the shipped required-pages folder is not scanned for pages. It is a
    // source PageManager seeds from at the end of start-up; serving a source file
    // the site has no copy of brought deleted and purged required pages back.

    if (this.pagesDirectory && await fs.pathExists(this.pagesDirectory)) {
      try {
        const dirFiles = await fs.readdir(this.pagesDirectory);
        const missingFiles = dirFiles.filter((f: string) => {
          if (!f.toLowerCase().endsWith('.md')) return false;
          const uuid = f.slice(0, -3);
          return uuidPattern.test(uuid) && !this.uuidIndex.has(uuid);
        });

        if (missingFiles.length > 0) {
          logger.warn(`[VersioningFileProvider] Found ${missingFiles.length} page(s) on disk missing from index — recovering (likely from unclean shutdown)`);
          let recoveredCount = 0;
          for (const filename of missingFiles) {
            const filePath = path.join(this.pagesDirectory, filename);
            try {
              const fileContent = await fs.readFile(filePath, this.encoding || 'utf-8');
              const parsed = parsePageFrontmatter(fileContent);
              const title = typeof parsed.data.title === 'string' ? parsed.data.title : ''; // #1381: already text
              if (!title) continue;
              if (this.titleIndex.has(title.toLowerCase())) continue;
              const uuid = path.basename(filename, '.md');
              const slug = typeof parsed.data.slug === 'string' && parsed.data.slug ? parsed.data.slug : undefined;
              const pageInfo: PageCacheInfo = {
                title,
                uuid,
                filePath,
                metadata: { title, uuid, ...parsed.data } as PageFrontmatter
              };
              this.pageCache.set(title, pageInfo);
              this.titleIndex.set(title.toLowerCase(), title);
              this.uuidIndex.set(uuid, title);
              if (slug) this.slugIndex.set(slug.toLowerCase(), title);
              loadedCount++;
              recoveredCount++;
            } catch {
              // skip unreadable files
            }
          }
          if (recoveredCount > 0) {
            logger.warn(`[VersioningFileProvider] Recovered ${recoveredCount} page(s) into cache. Page index will be updated on next save, or run Admin → Reindex.`);
          }
        }
      } catch (err) {
        logger.warn('[VersioningFileProvider] Failed to scan pagesDirectory for missing pages:', err);
      }
    }

    const elapsed = Date.now() - startTime;
    logger.info(`[VersioningFileProvider] Fast init complete: ${loadedCount} pages in ${elapsed}ms (${skippedCount} legacy pages deferred to background scan)`);

    this.initialized = true;
  }

  /**
   * Load versioning configuration from ConfigurationManager
   * @param configManager - ConfigurationManager instance
   */
  private loadVersioningConfig(configManager: ConfigurationManager): Promise<void> {
    // Page index location - uses getResolvedDataPath to support INSTANCE_DATA_FOLDER
    this.pageIndexPath = configManager.getResolvedDataPath(
      'ngdpbase.page.provider.versioning.indexfile',
      './data/page-index.json'
    );

    // Version retention settings
    this.maxVersions = configManager.getProperty(
      'ngdpbase.page.provider.versioning.maxversions',
      50
    ) as number;

    this.retentionDays = configManager.getProperty(
      'ngdpbase.page.provider.versioning.retentiondays',
      365
    ) as number;

    // #947: how long a soft-deleted page stays recoverable before purge.
    // 0 means keep tombstones forever.
    this.deleteRetentionDays = configManager.getProperty(
      'ngdpbase.page.delete.retentiondays',
      30
    ) as number;

    // Storage optimization settings
    const compressionSetting = configManager.getProperty(
      'ngdpbase.page.provider.versioning.compression',
      'gzip'
    ) as string;
    this.compressionEnabled = compressionSetting === 'gzip';

    this.deltaStorageEnabled = configManager.getProperty(
      'ngdpbase.page.provider.versioning.deltastorage',
      true
    ) as boolean;

    // Performance optimization settings
    this.checkpointInterval = configManager.getProperty(
      'ngdpbase.page.provider.versioning.checkpointinterval',
      10
    ) as number;

    this.versionCacheSize = configManager.getProperty(
      'ngdpbase.page.provider.versioning.cachesize',
      50
    ) as number;

    // Validate configuration
    if (this.maxVersions < 1) {
      logger.warn('[VersioningFileProvider] Invalid maxVersions, using default: 50');
      this.maxVersions = 50;
    }

    if (this.retentionDays < 1) {
      logger.warn('[VersioningFileProvider] Invalid retentionDays, using default: 365');
      this.retentionDays = 365;
    }

    if (this.checkpointInterval < 5) {
      logger.warn('[VersioningFileProvider] Invalid checkpointInterval, using default: 10');
      this.checkpointInterval = 10;
    }

    return Promise.resolve();
  }

  /**
   * Create version directories if they don't exist
   */
  private async createVersionDirectories(): Promise<void> {
    if (!this.pagesDirectory || !this.requiredPagesDirectory) {
      throw new Error('FileSystemProvider not initialized - directories not set');
    }

    // Create versions subdirectory under pages
    this.pagesVersionsDir = path.join(this.pagesDirectory, this.privateStoreLayout.versionsDir);
    await fs.ensureDir(this.pagesVersionsDir);

    // Legacy history under required-pages is READ if present, never created
    // (#1693): the shipped required-pages folder is image content, read-only to
    // the server, and every save writes its history under pages (#1371).
    this.requiredPagesVersionsDir = path.join(
      this.requiredPagesDirectory,
      this.privateStoreLayout.versionsDir
    );

    // Legacy private versions dir = join(versionsdir, privateroot)
    this.privateVersionsDir = legacyPrivateVersionsRoot(
      this.pagesDirectory,
      this.privateStoreLayout
    );
    await fs.ensureDir(this.privateVersionsDir);

    // Create data directory for page index
    if (this.pageIndexPath) {
      const dataDir = path.dirname(this.pageIndexPath);
      await fs.ensureDir(dataDir);
    }

    logger.info('[VersioningFileProvider] Version directories created');
    logger.info(`[VersioningFileProvider]   - ${this.pagesVersionsDir}`);
    logger.info(`[VersioningFileProvider]   - ${this.requiredPagesVersionsDir}`);
    logger.info(`[VersioningFileProvider]   - ${this.privateVersionsDir}`);

    return Promise.resolve();
  }

  /**
   * Load existing page index or create new one
   * If index is empty but pages exist, auto-migrate them
   */
  private async loadOrCreatePageIndex(): Promise<void> {
    if (!this.pageIndexPath) {
      throw new Error('Page index path not set');
    }

    if (await fs.pathExists(this.pageIndexPath)) {
      try {
        const indexData = await fs.readFile(this.pageIndexPath, 'utf8');
        this.pageIndex = JSON.parse(indexData) as PageIndex;
        logger.info(`[VersioningFileProvider] Loaded page index: ${this.pageIndex?.pageCount} pages`);
        await this.migratePageIndexEntries();
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        logger.error('[VersioningFileProvider] Failed to load page index, creating new:', errorMessage);
        await this.createEmptyPageIndex();
      }
    } else {
      logger.info('[VersioningFileProvider] No page index found, creating new');
      await this.createEmptyPageIndex();
    }

    // Auto-migrate if index is empty but pages exist
    if (this.pageIndex && this.pageIndex.pageCount === 0 && this.pageCache && this.pageCache.size > 0) {
      logger.info(`[VersioningFileProvider] Auto-migrating ${this.pageCache.size} existing pages...`);
      await this.autoMigrateExistingPages();

      // If still empty after migration, rebuild index from existing manifests
      if (this.pageIndex.pageCount === 0) {
        logger.info('[VersioningFileProvider] Rebuilding page index from existing version manifests...');
        await this.rebuildPageIndexFromManifests();
      }
    }
  }

  /**
   * Create empty page index structure
   */
  private createEmptyPageIndex(): Promise<void> {
    this.pageIndex = {
      version: '1.0.0',
      lastUpdated: new Date().toISOString(),
      pageCount: 0,
      pages: {}
    };
    return this.savePageIndex();
  }

  /**
   * Migrate existing page index entries to add missing location and creator fields.
   * Runs once on first boot after upgrade; subsequent boots are a no-op.
   */
  private async migratePageIndexEntries(): Promise<void> {
    if (!this.pageIndex) return;
    let migrated = 0;
    for (const entry of Object.values(this.pageIndex.pages)) {
      if (!entry.location) {
        entry.location = 'pages';
        migrated++;
      }
      if (!entry.creator) {
        entry.creator = entry.location === 'required-pages' ? 'system' : 'jim';
        migrated++;
      }
    }
    if (migrated > 0) {
      logger.info(`[VersioningFileProvider] Migrated ${migrated} index entries (added location/creator)`);
      await this.savePageIndex();
    }
  }

  /**
   * The public pages' stored author and editor, from the page index (#2097).
   * A legacy `private` entry (a private page from before vaults, still
   * waiting to move into its owner's vault) is left out: the move finds its
   * old folder by the author's username.
   */
  override listAuthorshipRefs(): Array<{ uuid: string; author?: string; editor?: string }> {
    if (!this.pageIndex) return super.listAuthorshipRefs();
    return Object.values(this.pageIndex.pages).filter((entry) => entry.location !== 'private').map((entry) => ({
      uuid: entry.uuid,
      ...(entry.author ? { author: entry.author } : {}),
      ...(entry.editor ? { editor: entry.editor } : {})
    }));
  }

  /**
   * {@link FileSystemProvider.convertPageReferences}, plus what this provider
   * keeps about the page (#2097): its page index entry (saved by
   * {@link finishAuthorshipConversion}) or its vault's index entry, and its
   * version history's editors (`manifest.json`), rewritten in place: no
   * version is added, and every other field of every version is kept.
   * `versions` counts the version editors converted.
   */
  override async convertPageReferences(
    ctx: ActorContext,
    identifier: string,
    convert: (stored: string) => Promise<string>,
    convertPrincipal?: (entry: string) => Promise<string>
  ): Promise<{ file: 'changed' | 'unchanged' | 'refused' | 'missing'; author?: string; editor?: string; uuid?: string; category?: string; addon?: string; audience?: string[]; versions?: number }> {
    const info = this.resolvePageInfo(identifier, ctx);
    const result = await super.convertPageReferences(ctx, identifier, convert, convertPrincipal);
    if (!info || result.file === 'missing') return result;

    const entry = info.fromStore ? undefined : this.pageIndex?.pages[info.uuid];
    if (entry && result.file !== 'refused') {
      if (result.author) entry.author = result.author;
      if (result.editor) entry.editor = result.editor;
      // A file with no `author`/`editor` of its own: the index keeps the value
      // it took from the history (the last version's editor), converted the same way.
      if (!result.author && entry.author) entry.author = await convert(entry.author);
      if (!result.editor && entry.editor) entry.editor = await convert(entry.editor);
      // The index's copy of the audience (a fallback for a private page) follows the file.
      if (result.audience && entry.audienceRoles) entry.audienceRoles = result.audience;
    }

    const location: 'pages' | 'required-pages' | 'private' = info.fromStore ? 'private' : (entry?.location ?? 'pages');
    const versions = await this.versionTarget(info.uuid, location, ctx, info.fromStore?.owner, info.fromStore?.store);
    return { ...result, versions: await this.convertHistoryEditors(info.uuid, location, versions, convert) };
  }

  /**
   * A page's version history editors (#2097): each version's `editor` and the
   * manifest's own `editor`/`author`, rewritten in place; no version is added
   * and every other field is kept. Returns how many values changed.
   */
  private async convertHistoryEditors(
    uuid: string,
    location: 'pages' | 'required-pages' | 'private',
    versions: VersionTarget,
    convert: (stored: string) => Promise<string>
  ): Promise<number> {
    const manifest = await this.loadManifest(uuid, location, versions);
    if (!manifest) return 0;
    let changed = 0;
    for (const version of manifest.versions) {
      if (typeof version.editor !== 'string' || !version.editor) continue;
      const to = await convert(version.editor);
      if (to !== version.editor) { version.editor = to; changed++; }
    }
    for (const field of ['editor', 'author'] as const) {
      const stored = manifest[field];
      if (typeof stored !== 'string' || !stored) continue;
      const to = await convert(stored);
      if (to !== stored) { manifest[field] = to; changed++; }
    }
    if (changed > 0) await this.saveManifest(uuid, location, manifest, versions);
    return changed;
  }

  /**
   * The public tombstones' `author`, `editor` and `deletedBy` (#2097), on the
   * full pass also each deleted page's file and history, then the page index,
   * saved once. Each tombstone is converted as the only write on its page
   * ({@link withPageWrite}), and only when it is still there, so a restore or
   * a purge meanwhile is never undone. A tombstone that fails for its own
   * reason is skipped and its error class counted; the identity store not
   * answering (`IdentityStoreUnavailableError`) stops the pass.
   */
  async finishAuthorshipConversion(
    convert: (stored: string) => Promise<string>,
    opts: { full?: boolean } = {}
  ): Promise<{ changed: number; skipped: number; errors: string[] }> {
    const outcome = { changed: 0, skipped: 0, errors: [] as string[] };
    if (!this.pageIndex) return outcome;
    for (const uuid of Object.keys(this.pageIndex.deletedPages ?? {})) {
      try {
        outcome.changed += await this.withPageWrite(uuid, async () => {
          const entry = this.pageIndex?.deletedPages?.[uuid];
          if (!entry) return 0; // restored or purged meanwhile
          let changed = 0;
          for (const field of ['author', 'editor', 'deletedBy'] as const) {
            const stored = entry[field];
            if (typeof stored !== 'string' || !stored) continue;
            const to = await convert(stored);
            if (to !== stored) { entry[field] = to; changed++; }
          }
          // The deleted page's file and history, so a restore brings it back
          // converted: on the full pass only (they are read, not in memory).
          // A legacy private tombstone (a private page deleted before vaults,
          // with an owner but no store) has no file or history this provider
          // can name: its index fields are all there is to convert.
          const legacyPrivate = entry.location === 'private' && !(entry.creator && entry.store);
          if (opts.full && !legacyPrivate) {
            const trashFile = path.join(this.getDeletedDirectory(entry.location), `${entry.uuid}.md`);
            if ((await this.convertFileAuthorship(PLAIN_FILE_IO, trashFile, convert)).file === 'changed') changed++;
            changed += await this.convertHistoryEditors(entry.uuid, entry.location, await this.versionTarget(entry.uuid, entry.location), convert);
          }
          return changed;
        });
      } catch (error) {
        if (error instanceof IdentityStoreUnavailableError) throw error;
        outcome.skipped++;
        outcome.errors.push(errorClassOf(error));
      }
    }
    await this.savePageIndex();
    return outcome;
  }

  /**
   * The tombstones in one owner's vaults this context can open (#2097):
   * `author`, `editor` and `deletedBy`, each deleted page's file and history.
   * A vault this context holds no key for is skipped. Each tombstone is
   * converted as the only write on its page, re-read from the vault's trash
   * index inside that lock and written only when it is still there. A
   * tombstone that fails for its own reason is skipped and counted.
   */
  async convertStoreDeletedReferences(
    ctx: ActorContext,
    owner: string,
    convert: (stored: string) => Promise<string>
  ): Promise<{ changed: number; skipped: number; errors: string[] }> {
    const outcome = { changed: 0, skipped: 0, errors: [] as string[] };
    if (!this.pagesDirectory) return outcome;
    const pagesDirectory = this.pagesDirectory;
    for (const store of await this.storeIdsOf(owner)) {
      let location: StoreFileLocation;
      try {
        location = await this.storeTrashLocation(ctx, owner, store);
      } catch {
        continue; // sealed, and this context holds no key for it
      }
      for (const uuid of Object.keys(await this.readStoreDeleted(pagesDirectory, location))) {
        try {
          outcome.changed += await this.withPageWrite(uuid, async () => {
            const deleted = await this.readStoreDeleted(pagesDirectory, location);
            const entry = deleted[uuid] as unknown as Record<string, unknown> | undefined;
            if (!entry) return 0; // restored or purged meanwhile
            let changed = 0;
            for (const field of ['author', 'editor', 'deletedBy'] as const) {
              const stored = entry[field];
              if (typeof stored !== 'string' || !stored) continue;
              const to = await convert(stored);
              if (to !== stored) { entry[field] = to; changed++; }
            }
            if (changed > 0) await this.writeStoreDeleted(pagesDirectory, location, deleted);
            const trashFile = path.join(privateDeletedDirectory(pagesDirectory, owner, store, this.privateStoreLayout), `${uuid}.md`);
            if ((await this.convertFileAuthorship(location.io, trashFile, convert)).file === 'changed') changed++;
            const versions = await this.versionTarget(uuid, 'private', ctx, owner, store);
            changed += await this.convertHistoryEditors(uuid, 'private', versions, convert);
            return changed;
          });
        } catch (error) {
          if (error instanceof IdentityStoreUnavailableError) throw error;
          outcome.skipped++;
          outcome.errors.push(errorClassOf(error));
        }
      }
    }
    return outcome;
  }

  /**
   * Await any pending page-index writes. Call before process exit to prevent data loss.
   */
  async flushWriteQueue(): Promise<void> {
    await this.pageIndexWriteQueue;
  }

  /**
   * Recent-changes implementation backed by the in-memory pageIndex (#635).
   *
   * Overrides FileSystemProvider's pageCache-based version with a richer one
   * that includes editor / currentVersion / hasVersions — fields the
   * RecentChangesPlugin's "full" format needs. Same visibility rules.
   */
  /**
   * Every indexed page carrying an `addon` provenance stamp.
   *
   * Reads the in-memory page index — no disk I/O and no dependency on
   * SearchManager. That matters: the orphan detector used to narrow candidates
   * with `searchByCategory('addon')`, which both missed seeded pages carrying a
   * different `system-category` and returned nothing at all when search was
   * unavailable.
   *
   * Entries written before `addon` was indexed simply will not appear;
   * `AddonsManager` back-fills seeded pages at boot.
   */
  getAddonSeededIndexEntries(): Array<{ uuid: string; addon: string; slug?: string; title: string }> {
    if (!this.pageIndex) return [];
    const out: Array<{ uuid: string; addon: string; slug?: string; title: string }> = [];
    for (const entry of Object.values(this.pageIndex.pages)) {
      if (typeof entry.addon === 'string' && entry.addon.length > 0) {
        out.push({ uuid: entry.uuid, addon: entry.addon, slug: entry.slug, title: entry.title });
      }
    }
    return out;
  }

  /**
   * Set the `addon` stamp on an existing index entry without rewriting the page.
   * Used by the boot-time back-fill so detection works on instances whose pages
   * were seeded before the field existed.
   *
   * Returns true when the entry was found and changed.
   */
  async setIndexAddon(uuid: string, addonName: string): Promise<boolean> {
    if (!this.pageIndex) return false;
    const entry = this.pageIndex.pages[uuid];
    if (!entry || entry.addon === addonName) return false;
    entry.addon = addonName;
    await this.savePageIndex();
    return true;
  }

  async getRecentChanges(ctx: ActorContext, options: RecentChangesOptions = {}): Promise<RecentChangeEntry[]> {
    if (!this.pageIndex) {
      return [];
    }

    const limit = typeof options.limit === 'number' && options.limit > 0 ? options.limit : 50;
    const since = options.since ? new Date(options.since) : null;
    const principals = options.principals ?? [];

    const entries: RecentChangeEntry[] = [];
    for (const idx of Object.values(this.pageIndex.pages)) {
      if (!idx.lastModified) continue;
      if (since && new Date(idx.lastModified) < since) continue;

      // #635 / #1054: visibility filter — must agree with PolicyInformationPoint, or this
      // lists pages the viewer gets a 403 on.
      //
      // It did not. The audience test was nested inside `if (idx.isPrivate)`,
      // so a page that is not private but carries an `audience` was never
      // tested — the common case, since 0 pages in the corpus set
      // `private: true` while 347 set `audience`. And the `audienceRoles` it
      // read is denormalised AT WRITE TIME, so any page not re-saved since #754
      // shows an empty list regardless (347 with audience frontmatter, 2 in the
      // index). Either defect alone leaked all 347.
      //
      // Tier 1 now reads real frontmatter through the shared evaluator.
      // getPageMetadata resolves from the in-memory page cache — a map lookup,
      // not a disk read (same basis as the #1004 keyword filter above) — so
      // this stays affordable on a path that runs per page render.
      // #1456: no role bypasses this — a role never decides access. The
      // `admin` principal used to list every private page (#1116 kept it).
      const isCreator = idx.creator !== undefined && principals.includes(idx.creator);
      // Lists read the public index; a sealed page is not in it.
      const md = await this.getPageMetadata(idx.uuid, ANONYMOUS_SUBJECT);
      const tier1 = decideFrontmatterAccess(md, principals, 'view');

      if (tier1.decided) {
        // Frontmatter states a rule, so it decides — including granting a
        // private page to an audience member, and denying a non-private one
        // to everybody else. That second half is the leak this fixes.
        if (!tier1.allowed) continue;
      } else if (idx.isPrivate) {
        // No readable frontmatter rule. Private remains a hard constraint,
        // and the index's denormalised copy is the fallback so an audience
        // grant still works where metadata is unavailable. Only a FALLBACK:
        // trusting it first is what made the listing disagree with the ACL.
        const audience = idx.audienceRoles ?? [];
        const inAudience = audience.length > 0 && principals.some(p => audience.includes(p));
        if (!isCreator && !inAudience) continue;
      }

      entries.push({
        title: idx.title,
        uuid: idx.uuid,
        lastModified: idx.lastModified,
        author: idx.author,
        editor: idx.editor,
        currentVersion: idx.currentVersion,
        hasVersions: idx.hasVersions,
        isPrivate: idx.isPrivate || undefined,
        creator: idx.creator
      });
    }

    // #1456: the requester's own private pages, from their stores.
    for (const entry of this.storeEntriesFor(ctx)) {
      if (!since || new Date(entry.lastModified) >= since) entries.push(entry);
    }

    entries.sort((a, b) => new Date(b.lastModified).getTime() - new Date(a.lastModified).getTime());
    return entries.slice(0, limit);
  }

  /**
   * Pages owned by a user — backed by pageIndex (#640). Match by `author`
   * (canonical; any of `options.references`, #2097) OR, on a private page,
   * `creator` (its container owner's username). Visibility filter intentionally
   * skipped — caller is asking about their own pages.
   */
  async getPagesByCreator(
    username: string,
    ctx: ActorContext,
    options: import('../types/Provider.js').GetPagesByCreatorOptions = {}
  ): Promise<RecentChangeEntry[]> {
    if (!this.pageIndex || !username) {
      return [];
    }

    const limit = typeof options.limit === 'number' && options.limit > 0 ? options.limit : 1000;
    const onlyPrivate = options.onlyPrivate === true;
    const sortBy = options.sortBy ?? 'lastModified-desc';
    const wantedSystemKeywords = VersioningFileProvider.normalizeSystemKeywordFilter(options.systemKeywords);

    // #2097: `author` is matched against the values that name this user (their
    // identity @id, and the username on a page not yet converted); `creator`,
    // a private page's container owner, is a username and counts only there.
    const references = options.references ?? [username];
    const entries: RecentChangeEntry[] = [];
    for (const idx of Object.values(this.pageIndex.pages)) {
      const isPrivateEntry = idx.isPrivate === true || idx.location === 'private';
      const matches = (idx.author !== undefined && references.includes(idx.author)) || (isPrivateEntry && idx.creator === username);
      if (!matches) continue;
      if (onlyPrivate && !idx.isPrivate) continue;

      // #1004: the index carries no system-keywords column, so the keyword
      // filter reads frontmatter. getPageMetadata resolves from the in-memory
      // page cache, so this is a map lookup per candidate, not a disk read —
      // and the candidate set is already narrowed to one user's own pages.
      if (wantedSystemKeywords) {
        // Lists read the public index; a sealed page is not in it.
        const md = await this.getPageMetadata(idx.uuid, ANONYMOUS_SUBJECT);
        if (!VersioningFileProvider.hasAnySystemKeyword(md, wantedSystemKeywords)) continue;
      }

      entries.push({
        title: idx.title,
        uuid: idx.uuid,
        lastModified: idx.lastModified,
        author: idx.author,
        editor: idx.editor,
        currentVersion: idx.currentVersion,
        hasVersions: idx.hasVersions,
        isPrivate: idx.isPrivate || undefined,
        creator: idx.creator
      });
    }

    // #1456: the creator's private pages, when the requester is the creator.
    if (ctx.username === username) {
      await this.fillStoreCategories(ctx);
      for (const entry of this.storeEntriesFor(ctx)) {
        if (wantedSystemKeywords) {
          const md = await this.getPageMetadata(entry.name ?? entry.uuid, ctx);
          if (!VersioningFileProvider.hasAnySystemKeyword(md, wantedSystemKeywords)) continue;
        }
        entries.push(entry);
      }
    }

    if (sortBy === 'title-asc') {
      entries.sort((a, b) => a.title.localeCompare(b.title));
    } else {
      entries.sort((a, b) => new Date(b.lastModified).getTime() - new Date(a.lastModified).getTime());
    }
    return entries.slice(0, limit);
  }

  /**
   * Pages most recently edited by a user (#640 Phase 2). Backed by pageIndex.
   */
  async getPagesByEditor(
    username: string,
    ctx: ActorContext,
    options: import('../types/Provider.js').PagesScanOptions = {}
  ): Promise<RecentChangeEntry[]> {
    if (!this.pageIndex || !username) return [];
    const limit = typeof options.limit === 'number' && options.limit > 0 ? options.limit : 1000;
    const sortBy = options.sortBy ?? 'lastModified-desc';

    const references = options.references ?? [username];
    const entries: RecentChangeEntry[] = [];
    for (const idx of Object.values(this.pageIndex.pages)) {
      if (!references.includes(idx.editor)) continue;
      entries.push({
        title: idx.title,
        uuid: idx.uuid,
        lastModified: idx.lastModified,
        author: idx.author,
        editor: idx.editor,
        currentVersion: idx.currentVersion,
        hasVersions: idx.hasVersions,
        isPrivate: idx.isPrivate || undefined,
        creator: idx.creator
      });
    }

    // #1456: the editor's own private pages, when the requester is the editor.
    if (ctx.username === username) {
      entries.push(...this.storeEntriesFor(ctx).filter((e) => e.editor !== undefined && references.includes(e.editor)));
    }

    if (sortBy === 'title-asc') {
      entries.sort((a, b) => a.title.localeCompare(b.title));
    } else {
      entries.sort((a, b) => new Date(b.lastModified).getTime() - new Date(a.lastModified).getTime());
    }
    return entries.slice(0, limit);
  }

  /**
   * Pages whose frontmatter audience contains any of the given principals
   * (#640 Phase 2). Excludes pages owned by any of those principals — the
   * intent is "shared WITH me", not "mine via audience".
   *
   * #1054: reads real frontmatter through the shared Tier 1 evaluator, not
   * `pageIndex.audienceRoles`. That field is denormalised AT WRITE TIME, so any
   * page not re-saved since #754 carries an empty list — 347 pages in the
   * corpus have an audience, 2 have a populated index entry. Backed by the
   * index, this method silently omitted 345 of the pages it exists to show.
   *
   * It failed the opposite way to getRecentChanges, which over-listed on the
   * same stale data. Under-reporting here was harmless, but the two disagreed
   * about what an audience means, which is the disagreement #1054 removed.
   */
  async getPagesSharedWith(
    principals: string[],
    options: import('../types/Provider.js').PagesScanOptions = {}
  ): Promise<RecentChangeEntry[]> {
    if (!this.pageIndex || !principals || principals.length === 0) return [];
    const limit = typeof options.limit === 'number' && options.limit > 0 ? options.limit : 1000;
    const sortBy = options.sortBy ?? 'lastModified-desc';
    const principalSet = new Set(principals);
    const references = new Set(options.references ?? []);

    const entries: RecentChangeEntry[] = [];
    for (const idx of Object.values(this.pageIndex.pages)) {
      // Exclude pages the user already owns first — cheap, index-only, and it
      // avoids a metadata read for every page the caller would discard anyway
      // (avoids duplication with /my/pages). #2097: an author stored as the
      // user's identity @id is theirs too.
      if ((idx.author && (principalSet.has(idx.author) || references.has(idx.author)))
        || (idx.creator && principalSet.has(idx.creator))) continue;

      // A page is "shared with me" when frontmatter states a view rule AND the
      // viewer matches it — `decided && allowed`. Same evaluator PolicyInformationPoint and
      // getRecentChanges use, so all three agree on what an audience means.
      const md = await this.getPageMetadata(idx.uuid, ANONYMOUS_SUBJECT);
      const decision = decideFrontmatterAccess(md, principals, 'view');
      if (!decision.decided || !decision.allowed) continue;

      entries.push({
        title: idx.title,
        uuid: idx.uuid,
        lastModified: idx.lastModified,
        author: idx.author,
        editor: idx.editor,
        currentVersion: idx.currentVersion,
        hasVersions: idx.hasVersions,
        isPrivate: idx.isPrivate || undefined,
        creator: idx.creator
      });
    }

    if (sortBy === 'title-asc') {
      entries.sort((a, b) => a.title.localeCompare(b.title));
    } else {
      entries.sort((a, b) => new Date(b.lastModified).getTime() - new Date(a.lastModified).getTime());
    }
    return entries.slice(0, limit);
  }

  /**
   * Rewrite `page-index.json` from the pages on disk (#1374).
   *
   * The index is otherwise only updated one entry at a time (save, delete,
   * restore, UUID rename) and rebuilt wholesale only when it is empty, so a
   * wrong entry — a stale location, a page whose file is gone — survived every
   * Reindex and Rebuild: both refresh the in-memory page list, and the next
   * restart's fast init read the old index again.
   *
   * Call after `refreshPageList()`, whose disk scan this reads. Each scanned page
   * gets an entry whose location is where its file actually is: `private` (with
   * the owner from `private/<owner>/`) or `pages`. One exception, until the #1375
   * repair moves them: a page whose history is still only in the required-pages
   * folder keeps `required-pages`, so its history stays reachable (fast init
   * loads the live file regardless, #1371).
   *
   * An entry is dropped only when its file is gone from disk; one whose file
   * exists but the scan skipped (a duplicate title or UUID) is kept as it was.
   * Deleted-page tombstones are untouched.
   */
  async rebuildPageIndexFromDisk(): Promise<{ pages: number; changed: number; removed: string[]; keptUnscanned: number; historyInRequiredPages: number }> {
    if (!this.pageIndex || !this.pagesDirectory) {
      throw new Error('Page index not initialized');
    }
    const pagesDirectory = this.pagesDirectory;
    const previous = this.pageIndex.pages;
    const next: Record<string, PageIndexEntry> = {};
    let changed = 0;
    let historyInRequiredPages = 0;

    for (const info of this.pageCache.values()) {
      const uuid = info.uuid;
      if (!uuid) continue;
      const parts = path.relative(pagesDirectory, info.filePath).split(path.sep);
      let location: 'pages' | 'required-pages' | 'private' = 'pages';
      let creator: string | undefined;
      let store: string | undefined;
      const privateRel = parsePrivatePageRel(parts, this.privateStoreLayout);
      if (privateRel) {
        location = 'private';
        creator = privateRel.creator;
        store = privateRel.store;
      } else if (parts[0] === '..') {
        location = 'required-pages'; // install mode: the scan also reads the source folder
      }
      if (location === 'pages'
        && !(await fs.pathExists(this.getVersionDirectory(uuid, 'pages')))
        && await fs.pathExists(this.getVersionDirectory(uuid, 'required-pages'))) {
        location = 'required-pages';
        historyInRequiredPages++;
      }

      const prev = previous[uuid];
      const md = info.metadata as Record<string, unknown>;
      // Frontmatter values as text: YAML turns an unquoted date into a Date.
      const text = (v: unknown): string | undefined =>
        typeof v === 'string' && v ? v
          : v instanceof Date ? v.toISOString()
            : typeof v === 'number' ? String(v)
              : undefined;
      const currentVersion = await this.getCurrentVersion(uuid, location);
      const audience = md.audience;
      const entry: PageIndexEntry = {
        ...prev,
        title: info.title,
        uuid,
        slug: text(md.slug) ?? prev?.slug,
        filename: path.basename(info.filePath),
        currentVersion,
        location,
        creator: location === 'private' ? creator : prev?.creator,
        store: location === 'private' ? (store ?? this.privateStoreLayout.defaultStoreId) : prev?.store,
        lastModified: text(md.lastModified) ?? prev?.lastModified ?? new Date().toISOString(),
        created: text(md.created) ?? prev?.created,
        editor: text(md.editor) ?? prev?.editor ?? text(md.author) ?? 'unknown',
        author: text(md.author) ?? prev?.author,
        hasVersions: currentVersion > 0,
        audienceRoles: Array.isArray(audience) && audience.length ? (audience as string[]) : undefined,
        isPrivate: md.private === true
      };
      for (const key of Object.keys(entry) as Array<keyof PageIndexEntry>) {
        if (entry[key] === undefined) delete entry[key];
      }
      if (!prev || prev.location !== entry.location || prev.filename !== entry.filename || prev.title !== entry.title) {
        changed++;
      }
      next[uuid] = entry;
    }

    const removed: string[] = [];
    let keptUnscanned = 0;
    for (const [uuid, prev] of Object.entries(previous)) {
      if (next[uuid]) continue;
      if (prev.location === 'private' && prev.creator) {
        const meta = await readStoreMeta(
          pagesDirectory,
          prev.creator,
          prev.store ?? this.privateStoreLayout.defaultStoreId,
          this.privateStoreLayout
        );
        if (meta.encrypt) {
          removed.push(prev.title);
          continue;
        }
      }
      const basename = prev.filename ?? `${uuid}.md`;
      const candidates = [
        path.join(pagesDirectory, basename),
        ...(prev.creator ? [
          legacyPrivatePageFilePath(pagesDirectory, prev.creator, basename, this.privateStoreLayout),
          privatePageFilePath(
            pagesDirectory,
            prev.creator,
            basename,
            prev.store ?? this.privateStoreLayout.defaultStoreId,
            this.privateStoreLayout
          )
        ] : []),
        ...(this.requiredPagesDirectory ? [path.join(this.requiredPagesDirectory, basename)] : [])
      ];
      let onDisk = false;
      for (const c of candidates) {
        if (await fs.pathExists(c)) { onDisk = true; break; }
      }
      if (onDisk) {
        next[uuid] = prev;
        keptUnscanned++;
      } else {
        removed.push(prev.title);
      }
    }

    this.pageIndex.pages = next;
    this.pageIndex.pageCount = Object.keys(next).length;
    await this.savePageIndex();
    logger.info(`[VersioningFileProvider] Page index rewritten from disk: ${this.pageIndex.pageCount} pages, ${changed} changed, ${removed.length} removed, ${keptUnscanned} kept (on disk, not scanned), ${historyInRequiredPages} with history still in required-pages`);
    return { pages: this.pageIndex.pageCount, changed, removed, keptUnscanned, historyInRequiredPages };
  }

  /**
   * Save page index to disk (atomic write, serialized via queue)
   * Uses a write queue to prevent concurrent saves from conflicting.
   */
  private savePageIndex(): Promise<void> {
    if (!this.pageIndex || !this.pageIndexPath) {
      throw new Error('Page index not initialized');
    }

    this.pageIndex.lastUpdated = new Date().toISOString();

    // Serialize writes through the queue to prevent race conditions
    const indexPath = this.pageIndexPath;
    const data = JSON.stringify(this.pageIndex, null, 2);
    const _metricsStart = Date.now();

    const next = this.pageIndexWriteQueue.then(async () => {
      // #1062: was a hand-rolled temp-then-rename here. Same rule, one
      // implementation — and it now fsyncs, which this copy never did, so the
      // index survives a power loss rather than only a process kill.
      try {
        await writeFileAtomic(indexPath, data, 'utf8');
        this.engine.getManager<MetricsManager>('MetricsManager')?.recordPageIndexSave?.(Date.now() - _metricsStart);
      } catch (err) {
        this.engine.getManager<MetricsManager>('MetricsManager')?.recordPageIndexSave?.(Date.now() - _metricsStart);
        throw err;
      }
    });

    // #1112: the caller sees its own failure; the QUEUE must not inherit it.
    // Storing `next` directly meant one rejection left the chain permanently
    // rejected — every later save chained off it, never ran, and rejected with
    // the STALE error. page-index.json then froze on disk while the in-memory
    // index kept changing, and the next restart fast-inited from the stale
    // file. Silent, and the blast radius is every page.
    this.pageIndexWriteQueue = next.catch(() => {});

    return next;
  }

  /**
   * Auto-migrate existing pages to versioning
   * Creates v1 for all pages that don't have versions yet
   */
  private async autoMigrateExistingPages(): Promise<void> {
    let migratedCount = 0;
    let errorCount = 0;

    for (const [, pageData] of this.pageCache.entries()) {
      // pageCache is keyed by title — use pageData.uuid for the actual UUID
      const uuid = (pageData).uuid;
      // #2178: a private page (by its frontmatter or its vault folder) by its uuid, never its title.
      const isPrivateForLog = pageData.metadata?.private === true ||
        Boolean(this.pagesDirectory && pageData.filePath &&
          pathContainsPrivateRoot(this.pagesDirectory, pageData.filePath, this.privateStoreLayout));
      const logName = nameForLog(pageData.title, { private: isPrivateForLog, uuid });
      try {
        // #806: determine location FIRST so the manifest check probes the
        // correct version tree. The original code defaulted to
        // `getVersionDirectory(uuid)` (location='pages') which never found
        // manifests for required-pages or private pages — autoMigrate would
        // then fall through to "create v1", redundantly creating spurious v1
        // files for every already-versioned page on jimstest.
        if (!this.pagesDirectory || !this.requiredPagesDirectory) {
          continue;
        }
        const pagesPath = path.join(this.pagesDirectory, `${uuid}.md`);
        const requiredPath = path.join(this.requiredPagesDirectory, `${uuid}.md`);
        const author = ((pageData).metadata as Record<string, unknown> | undefined)?.['author'] as string | undefined;
        const privatePath = author
          ? privatePageFilePath(
            this.pagesDirectory,
            author,
            `${uuid}.md`,
            this.privateStoreLayout.defaultStoreId,
            this.privateStoreLayout
          )
          : null;

        let location: 'pages' | 'required-pages' | 'private' = 'pages';
        let pagePath = pagesPath;
        let creator: string | undefined;
        let store: string | undefined;

        // Where the scan found the file is the truth for a private page: its
        // owner and store come from that path. Probing only the default store
        // missed a page in a named store, fell through to "create v1", and
        // overwrote the real history's manifest.
        const scannedPath = (pageData).filePath;
        const scannedPrivate = scannedPath
          ? parsePrivatePageRel(path.relative(this.pagesDirectory, scannedPath).split(path.sep), this.privateStoreLayout)
          : null;

        if (scannedPrivate && scannedPath && await fs.pathExists(scannedPath)) {
          location = 'private';
          pagePath = scannedPath;
          creator = scannedPrivate.creator;
          store = scannedPrivate.store;
        } else if (await fs.pathExists(requiredPath)) {
          location = 'required-pages';
          pagePath = requiredPath;
        } else if (privatePath && await fs.pathExists(privatePath)) {
          location = 'private';
          pagePath = privatePath;
          creator = author;
          store = this.privateStoreLayout.defaultStoreId;
        }

        // Now check if THIS LOCATION's version tree has a manifest. Pages
        // whose manifest lives in the correct tree are indexed without
        // re-creating v1.
        const versionDir = this.getVersionDirectory(uuid, location, creator, store);
        const manifestPath = path.join(versionDir, 'manifest.json');

        if (await fs.pathExists(manifestPath)) {
          await this.indexExistingVersionedPage(uuid, pageData, manifestPath);
          migratedCount++;
          continue;
        }

        // Read current page content
        let content = '';
        let metadata: Partial<PageFrontmatter> = {};

        if (await fs.pathExists(pagePath)) {
          const fileContent = await fs.readFile(pagePath, 'utf8');
          const parsed = parsePageFrontmatter(fileContent);
          content = parsed.content;
          metadata = parsed.data;
        } else {
          // {uuid}.md not found — the page may have a slug-based filename on disk,
          // OR may live under pages/vaults/{author}/{uuid}.md.
          // pageCache.filePath holds the actual path discovered during directory scan.
          const actualFilePath = (pageData).filePath;
          if (actualFilePath && await fs.pathExists(actualFilePath)) {
            // Correct location based on which directory the file actually lives in.
            // #806: also handle the private subdir so private pages don't get
            // renamed into the regular pile by the rename below.
            if (actualFilePath.startsWith(this.requiredPagesDirectory + path.sep)) {
              location = 'required-pages';
              pagePath = requiredPath;
            } else if (pathContainsPrivateRoot(this.pagesDirectory, actualFilePath, this.privateStoreLayout)) {
              location = 'private';
              const parsed = parsePrivatePageRel(
                path.relative(this.pagesDirectory, actualFilePath).split(path.sep),
                this.privateStoreLayout
              );
              creator = parsed?.creator ?? author;
              store = parsed?.store ?? this.privateStoreLayout.defaultStoreId;
              pagePath = actualFilePath; // already correctly placed; don't rename
            } else {
              location = 'pages';
              pagePath = pagesPath;
            }
            const fileContent = await fs.readFile(actualFilePath, 'utf8');
            const parsed = parsePageFrontmatter(fileContent);
            content = parsed.content;
            metadata = parsed.data;
            // Rename the slug-named file to its proper UUID filename — but
            // ONLY if pagePath actually differs (i.e. file was slug-named).
            // Private files already at private/{author}/{uuid}.md don't move.
            if (actualFilePath !== pagePath) {
              await fs.rename(actualFilePath, pagePath);
              // #2178: a private page's slug-named file holds its title.
              logger.info(
                '[VersioningFileProvider] Auto-migration: renamed slug-named file ' +
                (isPrivateForLog ? '' : `"${path.basename(actualFilePath)}" `) +
                `→ "${path.basename(pagePath)}" for ${logName}`
              );
            }
          } else {
            logger.warn(
              `[VersioningFileProvider] Auto-migration: file not found for ${logName}; ` +
              `expected "${pagePath}"` +
              (actualFilePath && !isPrivateForLog ? `, also checked "${actualFilePath}"` : '') +
              ' — creating v1 with empty content'
            );
          }
        }

        // Create v1
        await this.createInitialVersion(uuid, (pageData).title, content, metadata, location);

        // Update page index. #806: include slug + filename + (when private)
        // creator so slug-based URL lookups work after an auto-migration pass.
        const slugFromMeta = typeof (metadata as Record<string, unknown>)['slug'] === 'string'
          ? ((metadata as Record<string, unknown>)['slug'] as string)
          : undefined;
        const filename = path.basename(pagePath);
        await this.updatePageInIndex(uuid, {
          title:    (pageData).title,
          uuid,
          currentVersion: 1,
          location,
          lastModified: new Date().toISOString(),
          editor: 'system',
          hasVersions: true,
          slug:     slugFromMeta,
          filename,
          ...(creator ? { creator } : {}),
          ...(location === 'private' ? { store: store ?? this.privateStoreLayout.defaultStoreId } : {})
        });

        migratedCount++;

        if (migratedCount % 10 === 0) {
          logger.info(`[VersioningFileProvider] Migrated ${migratedCount}/${this.pageCache.size} pages...`);
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const errorStack = error instanceof Error ? error.stack : undefined;
        logger.error(`[VersioningFileProvider] Failed to migrate ${logName}: ${errorMessage}`);
        if (errorStack) {
          logger.debug(errorStack);
        }
        errorCount++;
      }
    }

    logger.info(`[VersioningFileProvider] Auto-migration complete: ${migratedCount} pages migrated, ${errorCount} errors`);
  }

  /**
   * #806 — Index a page that already has a version manifest (no v1 creation
   * needed). Called by `autoMigrateExistingPages` when scanning a pageCache
   * entry whose manifest already exists. Pulls currentVersion/lastModified/
   * editor from the manifest, slug/filename from frontmatter + disk, and
   * detects location across `pages/`, `pages/vaults/{author}/`, and
   * `required-pages/`.
   */
  private async indexExistingVersionedPage(
    uuid: string,
    info: PageCacheInfo,
    manifestPath: string
  ): Promise<void> {
    if (!this.pagesDirectory || !this.requiredPagesDirectory) return;

    const md = (info.metadata ?? {}) as PageFrontmatter & Record<string, unknown>;
    const filePathFromCache = info.filePath ?? '';
    const author = typeof md['author'] === 'string' ? (md['author']) : undefined;

    let location: 'pages' | 'required-pages' | 'private';
    let creator: string | undefined;
    let store: string | undefined;

    if (filePathFromCache.startsWith(this.requiredPagesDirectory + path.sep)) {
      location = 'required-pages';
    } else if (this.pagesDirectory && pathContainsPrivateRoot(this.pagesDirectory, filePathFromCache, this.privateStoreLayout)) {
      location = 'private';
      const parsed = parsePrivatePageRel(
        path.relative(this.pagesDirectory, filePathFromCache).split(path.sep),
        this.privateStoreLayout
      );
      creator = parsed?.creator;
      store = parsed?.store;
    } else if (filePathFromCache.startsWith(this.pagesDirectory + path.sep)) {
      location = 'pages';
    } else {
      // Probe candidate locations on disk as a fallback.
      const requiredProbe = path.join(this.requiredPagesDirectory, `${uuid}.md`);
      const privateProbe = author && this.pagesDirectory
        ? privatePageFilePath(
          this.pagesDirectory,
          author,
          `${uuid}.md`,
          this.privateStoreLayout.defaultStoreId,
          this.privateStoreLayout
        )
        : null;
      if (await fs.pathExists(requiredProbe)) {
        location = 'required-pages';
      } else if (privateProbe && await fs.pathExists(privateProbe)) {
        location = 'private';
        creator = author;
      } else {
        location = 'pages';
      }
    }

    const manifestData = await fs.readFile(manifestPath, 'utf8');
    const manifest = JSON.parse(manifestData) as InternalManifest;

    const slugFromMeta = typeof md['slug'] === 'string' ? (md['slug']) : undefined;
    const filename = filePathFromCache ? path.basename(filePathFromCache) : `${uuid}.md`;

    await this.updatePageInIndex(uuid, {
      title:    info.title,
      uuid,
      currentVersion: manifest.currentVersion ?? 1,
      location,
      lastModified: manifest.lastModified ?? (md['lastModified']) ?? new Date().toISOString(),
      editor:   manifest.editor ?? manifest.author ?? (md['author']) ?? 'unknown',
      hasVersions: true,
      slug:     slugFromMeta,
      filename,
      ...(creator ? { creator } : {}),
      ...(location === 'private' ? { store: store ?? this.privateStoreLayout.defaultStoreId } : {})
    });
  }

  /**
   * Rebuild page index from existing version manifests
   * Used when index is lost but versions exist
   */
  private async rebuildPageIndexFromManifests(): Promise<void> {
    let rebuiltCount = 0;
    let errorCount = 0;
    let manifestlessCount = 0;

    for (const [, pageData] of this.pageCache.entries()) {
      // pageCache is keyed by title — use pageData.uuid for the actual UUID
      const info = pageData;
      const uuid = info.uuid;
      try {
        // Determine location from disk:
        //   - required-pages/{uuid}.md          → 'required-pages'
        //   - pages/vaults/{author}/{uuid}.md   → 'private'
        //   - pages/{uuid}.md                   → 'pages'
        // Prefer the cached filePath (set by FSP.refreshPageList during the
        // slow-path init walk). If it's not present, fall back to probing
        // candidate locations on disk so the rebuild stays correct even for
        // pages that reached pageCache through a different code path.
        if (!this.pagesDirectory || !this.requiredPagesDirectory) {
          continue;
        }

        let location: 'pages' | 'required-pages' | 'private';
        let creator: string | undefined;
        let store: string | undefined;
        const md = (info.metadata ?? {}) as PageFrontmatter & Record<string, unknown>;
        const filePathFromCache = info.filePath ?? '';

        // Author from frontmatter — used both to compute the candidate private
        // path and as the creator value when location resolves to 'private'.
        const author = typeof md['author'] === 'string' ? (md['author']) : undefined;

        // Try cached path first.
        if (filePathFromCache.startsWith(this.requiredPagesDirectory + path.sep)
          || filePathFromCache === this.requiredPagesDirectory + path.sep + `${uuid}.md`) {
          location = 'required-pages';
        } else if (pathContainsPrivateRoot(this.pagesDirectory, filePathFromCache, this.privateStoreLayout)) {
          location = 'private';
          const parsed = parsePrivatePageRel(
            path.relative(this.pagesDirectory, filePathFromCache).split(path.sep),
            this.privateStoreLayout
          );
          creator = parsed?.creator;
          store = parsed?.store;
        } else if (filePathFromCache.startsWith(this.pagesDirectory + path.sep)) {
          location = 'pages';
        } else {
          // No useful filePath — probe candidates on disk.
          const requiredProbe = path.join(this.requiredPagesDirectory, `${uuid}.md`);
          const privateProbe = author
            ? privatePageFilePath(
              this.pagesDirectory,
              author,
              `${uuid}.md`,
              this.privateStoreLayout.defaultStoreId,
              this.privateStoreLayout
            )
            : null;
          if (await fs.pathExists(requiredProbe)) {
            location = 'required-pages';
          } else if (privateProbe && await fs.pathExists(privateProbe)) {
            location = 'private';
            creator = author;
            store = this.privateStoreLayout.defaultStoreId;
          } else {
            location = 'pages';
          }
        }

        // Extract slug + filename for the index entry. The index entry shape
        // expected by initializeFromIndex includes these (#806).
        const slugFromMeta = typeof md['slug'] === 'string' ? (md['slug']) : undefined;
        const filename = filePathFromCache ? path.basename(filePathFromCache) : `${uuid}.md`;

        // Load manifest if present (gives us currentVersion + lastModified +
        // editor). If absent, the page has no version history yet — write a
        // pre-versioning entry so the page is still discoverable. Before #806
        // the manifest check was a hard gate that silently dropped every
        // pre-versioning page (~17K → 138 entries on jimstest).
        const versionDir = this.getVersionDirectory(uuid, location, creator, store);
        const manifestPath = path.join(versionDir, 'manifest.json');
        const hasManifest = await fs.pathExists(manifestPath);

        let currentVersion = 1;
        let lastModified = (md['lastModified'] as string | undefined) ?? new Date().toISOString();
        let editor = (md['editor']) ?? (md['author']) ?? 'unknown';
        let hasVersions = false;

        if (hasManifest) {
          const manifestData = await fs.readFile(manifestPath, 'utf8');
          const manifest = JSON.parse(manifestData) as InternalManifest;
          currentVersion = manifest.currentVersion ?? currentVersion;
          lastModified = manifest.lastModified ?? lastModified;
          editor = manifest.editor ?? manifest.author ?? editor;
          hasVersions = true;
        } else {
          manifestlessCount++;
        }

        await this.updatePageInIndex(uuid, {
          title:    info.title,
          uuid,
          currentVersion,
          location,
          lastModified,
          editor,
          hasVersions,
          slug:     slugFromMeta,
          filename,
          ...(creator ? { creator } : {}),
          ...(location === 'private' ? { store: store ?? this.privateStoreLayout.defaultStoreId } : {})
        });

        rebuiltCount++;
        if (rebuiltCount % 1000 === 0) {
          logger.info(`[VersioningFileProvider] Rebuilt ${rebuiltCount}/${this.pageCache.size} index entries...`);
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        logger.error(`[VersioningFileProvider] Failed to rebuild index for ${nameForLog(info.title, { ...info.metadata, uuid })}: ${errorMessage}`);
        errorCount++;
      }
    }

    // Sanity check: surface large divergence between rebuilt count and on-disk
    // file count so a regression in the walk path is loud.
    logger.info(`[VersioningFileProvider] Page index rebuild complete: ${rebuiltCount} entries rebuilt (${manifestlessCount} without version manifest), ${errorCount} errors`);
    if (rebuiltCount === 0 && this.pageCache.size > 0) {
      logger.error(`[VersioningFileProvider] Rebuild produced 0 entries from ${this.pageCache.size} cached pages — index will be unusable for slug/title lookups`);
    }
  }

  /**
   * Update a single page entry in the index
   * @param uuid - Page UUID
   * @param data - Page data to update
   */
  private updatePageInIndex(uuid: string, data: PageIndexEntry): Promise<void> {
    if (!this.pageIndex) {
      throw new Error('Page index not initialized');
    }

    // Remove any existing entry with the same title but a different UUID (#587)
    const incomingTitle = data.title?.toLowerCase();
    if (incomingTitle) {
      for (const [existingUuid, existingEntry] of Object.entries(this.pageIndex.pages)) {
        if (existingUuid !== uuid && existingEntry.title?.toLowerCase() === incomingTitle) {
          // #2178: by uuid only; an entry being migrated does not yet say whether it is private.
          logger.warn(
            `[VersioningFileProvider] Removing index entry ${existingUuid}: its title duplicates ${uuid}'s, which replaces it`
          );
          delete this.pageIndex.pages[existingUuid];
          this.pageIndex.pageCount = Math.max(0, (this.pageIndex.pageCount ?? 1) - 1);
        }
      }
    }

    if (!this.pageIndex.pages[uuid]) {
      this.pageIndex.pageCount++;
    }

    this.pageIndex.pages[uuid] = {
      ...this.pageIndex.pages[uuid],
      ...data,
      uuid: uuid
    };

    return this.savePageIndex();
  }

  /**
   * Rename a UUID in the page index (used by adopt-UUID operations that move a file to a new UUID).
   * Updates the index entry key and uuid field, then persists the index.
   * No-op if oldUuid is not in the index.
   */
  /**
   * Re-identify a page and its history (#1464), then re-point its page-index
   * entry from the old uuid to the new one. Called only by `PageManager.adoptUuid`.
   */
  async reidentifyPage(fromUuid: string, toUuid: string): Promise<ReidentifyPageResult> {
    const result = await super.reidentifyPage(fromUuid, toUuid);
    if (result.status === 'adopted' && fromUuid !== toUuid) {
      try {
        await this.renamePageInIndex(fromUuid, toUuid);
      } catch (err) {
        logger.warn(`Adopt UUID: failed to update page index for ${fromUuid} → ${toUuid}:`, err);
      }
    }
    return result;
  }

  public async renamePageInIndex(oldUuid: string, newUuid: string): Promise<void> {
    if (!this.pageIndex) return;
    const entry = this.pageIndex.pages[oldUuid];
    if (entry) {
      this.pageIndex.pages[newUuid] = { ...entry, uuid: newUuid, filename: `${newUuid}.md` };
      delete this.pageIndex.pages[oldUuid];
      logger.info(`[VersioningFileProvider] Renamed page index entry ${oldUuid} → ${newUuid}`);
      await this.savePageIndex();
    }
  }

  /**
   * Get version directory for a page
   * @param uuid - Page UUID
   * @param location - 'pages' or 'required-pages'
   * @returns Version directory path
   */
  /** Public alias for external tools (VersioningMaintenance, VersioningAnalytics) */
  public _getVersionDirectory(uuid: string, location: 'pages' | 'required-pages' | 'private' = 'pages'): string {
    return this.getVersionDirectory(uuid, location);
  }

  /** Public alias for external tools (VersioningAnalytics) */
  public _resolveIdentifier(
    identifier: string,
    ctx: ActorContext = ANONYMOUS_SUBJECT
  ): Promise<{ uuid: string; location: 'pages' | 'required-pages' | 'private'; owner?: string; store?: string } | null> {
    return this.resolveIdentifier(identifier, ctx);
  }

  private getVersionDirectory(
    uuid: string,
    location: 'pages' | 'required-pages' | 'private' = 'pages',
    creator?: string,
    store?: string
  ): string {
    if (location === 'private') {
      if (!this.pagesDirectory) {
        throw new Error('FileSystemProvider not initialized - directories not set');
      }
      // #1456: a private page's owner and store come from its name (or the
      // caller who knows them) — never guessed. The global index holds no
      // private page, and 'anonymous/default' put history in the wrong place.
      const entry = this.pageIndex?.pages[uuid];
      const who = creator ?? entry?.creator;
      const bag = store ?? entry?.store;
      if (!who || !bag) {
        throw new Error(`A private page's history needs its owner and store (${uuid})`);
      }
      return privateVersionDirectory(
        this.pagesDirectory,
        who,
        uuid,
        bag,
        this.privateStoreLayout
      );
    }

    const baseDir = location === 'required-pages'
      ? this.requiredPagesVersionsDir
      : this.pagesVersionsDir;

    if (!baseDir) {
      throw new Error('Version directories not initialized');
    }

    return path.join(baseDir, uuid);
  }

  /**
   * A page's history folder and the I/O for it (#1415). A private page's
   * history sits in its store, so it is read and written as that store is:
   * sealed with the store DEK in `ctx` when the store is encrypted, refused
   * when `ctx` does not hold it. Without a context an encrypted store's
   * history is refused rather than read as plaintext.
   */
  private async versionTarget(
    uuid: string,
    location: 'pages' | 'required-pages' | 'private',
    ctx?: ActorContext,
    creator?: string,
    store?: string
  ): Promise<VersionTarget> {
    const dir = this.getVersionDirectory(uuid, location, creator, store);
    if (location !== 'private') return { dir, io: PLAIN_FILE_IO };
    return { dir, io: await this.fileIOFor(ctx, dir) };
  }

  // ============================================================================
  // Manifest.json Management
  // ============================================================================

  /**
   * Load manifest for a page
   * @param uuid - Page UUID
   * @param location - 'pages' or 'required-pages'
   * @returns Manifest data or null if doesn't exist
   */
  private async loadManifest(
    uuid: string,
    location: 'pages' | 'required-pages' | 'private',
    target?: VersionTarget
  ): Promise<InternalManifest | null> {
    const { dir, io } = target ?? await this.versionTarget(uuid, location);
    const manifestPath = path.join(dir, 'manifest.json');
    if (!await fs.pathExists(manifestPath)) {
      return null;
    }
    try {
      return JSON.parse(await io.readText(manifestPath)) as InternalManifest;
    } catch (error) {
      // A sealed manifest that does not open is not "no history": answering
      // null would let the next save start v1 over the real one.
      if (io.sealed) throw error;
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`[VersioningFileProvider] Failed to load manifest for ${uuid}:`, errorMessage);
      return null;
    }
  }

  /**
   * Save manifest for a page (atomic write)
   * @param uuid - Page UUID
   * @param location - 'pages' or 'required-pages'
   * @param manifest - Manifest data
   */
  private async saveManifest(
    uuid: string,
    location: 'pages' | 'required-pages' | 'private',
    manifest: InternalManifest,
    target?: VersionTarget
  ): Promise<void> {
    const { dir, io } = target ?? await this.versionTarget(uuid, location);
    // #1062: was a hand-rolled temp-then-rename with a FIXED temp name, so two
    // concurrent manifest writes for the same page could stage into the same
    // file and publish a mixture. `writeFileAtomic` (behind the I/O) makes the
    // temp name unique per writer.
    await fs.ensureDir(dir);
    await io.writeText(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  }

  /**
   * Create initial manifest for a new page
   * @param uuid - Page UUID
   * @param pageName - Page title
   * @returns Initial manifest
   */
  private createInitialManifest(uuid: string, pageName: string): InternalManifest {
    return {
      pageId: uuid,
      pageName: pageName,
      currentVersion: 0,
      versions: []
    };
  }

  /**
   * Add version entry to manifest
   * @param manifest - Manifest object
   * @param versionData - Version metadata
   */
  private addVersionToManifest(manifest: InternalManifest, versionData: InternalVersionMetadata): void {
    manifest.currentVersion++;
    manifest.versions.push({
      version: manifest.currentVersion,
      ...versionData
    });
  }

  // ============================================================================
  // Version Creation
  // ============================================================================

  /**
   * Override savePage to create versions
   *
   * Algorithm:
   * 1. Check if page exists (new vs update)
   * 2. If update: create diff and new version
   * 3. If new: create initial version (v1 with full content)
   * 4. Update manifest.json
   * 5. Call parent savePage() for current content
   * 6. Update page-index.json
   *
   * @param pageName - Page title
   * @param content - New content
   * @param metadata - Page metadata
   * @returns Promise<void>
   */
  async savePage(
    pageName: string,
    content: string,
    metadata: Partial<PageFrontmatter> = {},
    ctx: ActorContext,
    options?: PageSaveOptions
  ): Promise<SavedPage> {
    // Check if page exists using public method. #1415: through the caller's
    // context, so the owner's unlocked sealed page is found in their session
    // catalog — without it every save of a sealed page looked like a new page.
    // #1505: a page moving to another vault is found where it is now.
    const currentName = options?.moveFrom ?? pageName;
    const pageExists = this.pageExists(currentName, ctx);

    // Get existing page info if it exists
    let pageInfo: WikiPage | null = null;
    if (pageExists) {
      try {
        pageInfo = await this.getPage(currentName, ctx);
      } catch {
        // Page might exist but not be readable, treat as new
        pageInfo = null;
      }
    }

    // Determine UUID (existing or new)
    const uuid = pageInfo?.uuid || metadata.uuid || uuidv4();

    // Determine location — where the live file actually is (#1371). Every live
    // page, required pages included, is stored in the instance's pages directory
    // (`private/<creator>/` for private pages); `source: shipped` on a
    // category says the page's SOURCE is the GitHub required-pages set, not that
    // the live copy, its history or its deleted record belong in that folder.
    // Deriving 'required-pages' from the category put history and deleted
    // records into the required-pages folder (the git working tree on a dev
    // install, the image on Docker) and made pages 404 after a restart.
    // #1456: the same rule as FileSystemProvider.savePage — a private page is
    // named by its path, which gives its owner and store; the Private box moves
    // a page into (ticked) or out of (unticked) a store.
    const md = metadata as Record<string, unknown>;
    const privateName = parsePrivatePageName(pageName);
    // Where the page is now: its store (found through the caller's context) or
    // the public index. The global index holds no private page.
    const previous = this.resolvePageInfo(currentName, ctx);
    const placement = this.privatePlacement(pageName, md, uuid, previous, ctx, options?.moveFrom, await this.authorUsername(md.author));
    const isPrivate = placement !== null;
    const newCreator = placement?.owner;
    const location: 'pages' | 'private' = isPrivate ? 'private' : 'pages';
    const currentEntry = previous?.fromStore ? undefined : this.pageIndex?.pages[uuid];
    const from = previous?.fromStore
      ? { location: 'private' as const, creator: previous.fromStore.owner, store: previous.fromStore.store }
      : currentEntry ? { location: currentEntry.location, creator: undefined, store: undefined } : null;
    // The store is decided once, here, and handed to FileSystemProvider below —
    // so the page file, its history and the encryption check name one store.
    const store = placement?.store;

    if (store && newCreator && this.pagesDirectory) {
      await this.assertPrivateStoreWritable(ctx, this.pagesDirectory, newCreator, store);
    }

    // A page that changes place takes its history with it. The page file is
    // moved by FileSystemProvider.savePage (#1456).
    const to = { location, creator: isPrivate ? newCreator : undefined, store };
    if (from && (from.location !== to.location || from.creator !== to.creator || from.store !== to.store)) {
      // #1836: each side's I/O first, outside the try — a vault that refuses
      // (locked, or sealed and not open) refuses the whole save, before the
      // page or its history moves, rather than leaving the history behind.
      const fromDir = this.getVersionDirectory(uuid, from.location, from.creator, from.store);
      const toDir = this.getVersionDirectory(uuid, to.location, to.creator, to.store);
      const fromIO = await this.fileIOFor(ctx, fromDir);
      const toIO = await this.fileIOFor(ctx, toDir);
      try {
        await this.moveVersionDirectory(fromDir, toDir, fromIO, toIO);
        logger.info(`[VersioningFileProvider] Moved history of page ${uuid} from '${from.location}' to '${location}'`);
      } catch (moveError) {
        const errorMessage = moveError instanceof Error ? moveError.message : String(moveError);
        logger.error(`[VersioningFileProvider] Failed to move history for page ${uuid}:`, errorMessage);
      }
    }

    // `created` (#754): set once on initial save and preserved by every update.
    // Priority: explicit metadata.created (migration) > existing index entry > existing
    // frontmatter > now. Computed here so both the on-disk write (via super.savePage)
    // and the page-index write below use the SAME value.
    const indexCreated = currentEntry?.created;
    const frontmatterCreated = pageInfo?.metadata?.created;
    const created = metadata.created ?? indexCreated ?? frontmatterCreated ?? new Date().toISOString();

    // Call parent to save current content (uses FileSystemProvider path logic).
    // #908 B2: super.savePage() runs FileSystemProvider's UUID-uniqueness guard,
    // which THROWS if this UUID is already assigned to a different page. It must
    // run BEFORE version creation so a conflict doesn't leave an orphan version
    // artifact behind (the failure the addon-seed re-save exposed). Safe to
    // reorder: createNewVersion() diffs against the version-history dir, not the
    // {uuid}.md page file super.savePage() writes, so its baseline is unaffected.
    // #1325: pass options through — FileSystemProvider already honours
    // `preserveLastModified` for the on-disk frontmatter; dropping it here meant
    // a migration could not keep a page's date.
    const saved = await super.savePage(pageName, content, { ...metadata, uuid, created, ...(store ? { store } : {}) }, ctx, options);

    // #1415: the history goes to the page's own store, named here rather than
    // looked up — a sealed page is in no global index entry to look it up
    // from, and the lookup's fallback was `anonymous/default`, in the clear.
    const versions = await this.versionTarget(
      uuid,
      location,
      ctx,
      location === 'private' ? newCreator : undefined,
      store
    );

    try {
      if (pageInfo || versions.io.sealed) {
        // Existing page: create new version with diff. A sealed page always
        // comes this way: createNewVersion starts v1 only when there is no
        // manifest, so a page file that failed to open cannot reset history.
        await this.createNewVersion(uuid, saved.name, content, metadata, location, pageInfo, versions);
      } else {
        // New page: create initial version
        await this.createInitialVersion(uuid, saved.name, content, metadata, location, versions);
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`[VersioningFileProvider] Failed to create version for ${nameForLog(saved.name, { ...metadata, uuid })}:`, errorMessage);
      // Page content is already persisted; a versioning failure is non-fatal.
    }

    const currentVersion = await this.getCurrentVersion(uuid, location, versions);
    if (isPrivate && store && newCreator && this.pagesDirectory) {
      // #1456: a private page's entry is in its store's own index — written
      // there by FileSystemProvider.savePage; here it gains its version count.
      // A page that came from the public space leaves the global index.
      const where = { owner: newCreator, store, io: versions.io };
      const saved = await this.findStorePage(this.pagesDirectory, where, uuid);
      if (saved) {
        await this.putStorePage(this.pagesDirectory, where, { ...saved, currentVersion, hasVersions: true });
      }
      if (this.pageIndex?.pages[uuid]) {
        delete this.pageIndex.pages[uuid];
        this.pageIndex.pageCount = Object.keys(this.pageIndex.pages).length;
        await this.savePageIndex();
      }
    } else {
      // Update page index — always store filename so fast init uses the correct path
      const ar = metadata.audience;
      await this.updatePageInIndex(uuid, {
        title: (metadata.title as string) || privateName?.title || pageName,
        uuid: uuid,
        slug: metadata.slug ? String(metadata.slug) : undefined,
        filename: `${uuid}.md`,
        currentVersion,
        location: location,
        creator: currentEntry?.creator,
        lastModified: options?.preserveLastModified && metadata.lastModified
          ? String(metadata.lastModified)
          : new Date().toISOString(),
        created,
        editor: metadata.editor || metadata.author || 'unknown',
        author: metadata.author ? String(metadata.author) : undefined,
        hasVersions: true,
        audienceRoles: Array.isArray(ar) && ar.length ? ar : undefined,
        isPrivate: false,
        addon: typeof md.addon === 'string' ? md.addon : undefined
      });
    }

    // #1520: the page's own name, which for a private page is its vault name
    // (redacted in every log line), never the bare title a caller saved it under.
    logger.info(`[VersioningFileProvider] Saved ${nameForLog(saved.name, { ...metadata, uuid })} with versioning`);
    return saved;
  }

  /**
   * Move a version directory from one location to another.
   * Used when the page's privacy status changes.
   *
   * #1836: through each side's store I/O, never a bare `fs.move` across a
   * seal: history moved into a sealed vault is sealed with its DEK, history
   * moved out of one is opened, and a move between two sealed vaults is
   * re-sealed. Two plain sides are a rename, as before.
   */
  private async moveVersionDirectory(
    fromDir: string,
    toDir: string,
    fromIO: StoreFileIO,
    toIO: StoreFileIO
  ): Promise<void> {
    if (fromDir === toDir) return;

    if (await fs.pathExists(fromDir)) {
      // Never replace a history that is already there — two histories for one
      // page need a person to reconcile (#1371, #1375), not an overwrite.
      if (await fs.pathExists(toDir)) {
        logger.error(`[VersioningFileProvider] Not moving version directory ${fromDir}: ${toDir} already exists — reconcile by hand (#1375)`);
        return;
      }
      if (toIO.sealed) {
        await this.carryHistoryIntoSealedVault(fromDir, toDir, fromIO, toIO);
      } else {
        await moveStoreFolder(fromDir, toDir, fromIO, toIO);
      }
      logger.info(`[VersioningFileProvider] Moved version directory: ${fromDir} → ${toDir}`);
    }
  }

  /**
   * What happens to a page's history when the page moves INTO a sealed vault
   * (#1836): the one place that decides it. Today every version is carried
   * over, re-sealed with the new vault's DEK. A move out of a sealed vault, or
   * between plain places, never comes here; a vault that refuses (locked, or
   * not opened) has already refused the save before this is reached.
   */
  private async carryHistoryIntoSealedVault(
    fromDir: string,
    toDir: string,
    fromIO: StoreFileIO,
    toIO: StoreFileIO
  ): Promise<void> {
    await moveStoreFolder(fromDir, toDir, fromIO, toIO);
  }

  /**
   * Soft-delete a page (#947).
   *
   * Before this change a delete was the one destructive content action with no
   * undo: the page file, every stored version AND the index entry were removed
   * outright, so `POST /api/page/:identifier/restore/:version` had nothing left
   * to restore from and no way to resolve the identifier. Recovery depended
   * entirely on whatever backup retention a deployment happened to have.
   *
   * Now the page file is MOVED into a `deleted/` directory beside its storage
   * root, the version directory is left completely untouched, and the index
   * entry moves from `pages` to `deletedPages` with the metadata restore needs.
   *
   * The file has to move rather than stay put: the boot scan
   * (`FileSystemProvider.walkDir`) rebuilds the caches from disk, so a file
   * left in `pages/` would be re-indexed on the next restart and the page would
   * silently come back to life. `walkDir` skips `deleted/` for that reason.
   *
   * Purging for real happens in {@link purgeExpiredDeletedPages} once the
   * retention window expires.
   *
   * @param identifier - Page UUID or title
   * @returns True if deleted, false if not found
   */
  async deletePage(identifier: string, ctx: ActorContext): Promise<boolean> {
    // #2097: the tombstone names who deleted it by identity @id (the username
    // when there is none); the log line keeps naming the acting user as before.
    const deleter = actorOf(ctx).user;
    const deletedBy = await this.userReference(deleter);
    // Get page info before deleting
    const pageData = await this.getPage(identifier, ctx);
    if (!pageData) {
      logger.warn(`[VersioningFileProvider] Cannot delete - page not found: ${nameForLog(identifier)}`);
      return false;
    }

    const uuid = pageData.uuid;
    // #2178: a private page by its uuid in every line below, never its title.
    const logName = nameForLog(identifier, { ...pageData.metadata, uuid });
    // #1371: the deleted record goes beside the live file. Never the
    // required-pages folder, whatever a stale index entry or the category says.
    const location = 'pages' as const;

    try {
      const info = this.resolvePageInfo(identifier, ctx);
      if (!info) {
        logger.warn(`[VersioningFileProvider] Cannot delete - unresolvable: ${logName}`);
        return false;
      }

      // #1456: a private page's deleted file stays in its own store, and it
      // leaves the store's page index. Nothing about it enters the shared
      // trash or page index.
      //
      // #1459: the store also records the tombstone, in its own
      // `deleted-index.json`, through the same I/O — so it is sealed exactly
      // when the store is, and the owner's /my/trash has something to list and
      // restore from. Before this there was no record at all: the file was in
      // `{store}/deleted/` and nothing anywhere said it existed.
      if (info.fromStore && this.pagesDirectory) {
        const location: StoreFileLocation = {
          ...info.fromStore,
          io: await storeFileIO(ctx, {
            pagesDirectory: this.pagesDirectory,
            owner: info.fromStore.owner,
            store: info.fromStore.store,
            layout: this.privateStoreLayout
          })
        };
        // Read the entry BEFORE dropping it: the tombstone is that entry plus
        // who removed it and when, so a restore puts back exactly what was there.
        const entry = await this.findStorePage(this.pagesDirectory, location, uuid);
        const storeTrash = privateDeletedDirectory(
          this.pagesDirectory, info.fromStore.owner, info.fromStore.store, this.privateStoreLayout
        );
        await fs.ensureDir(storeTrash);
        await fs.move(info.filePath, path.join(storeTrash, `${uuid}.md`), { overwrite: true });
        await this.dropStorePage(this.pagesDirectory, location, uuid);
        if (entry) {
          await this.putStoreDeleted(this.pagesDirectory, location, {
            ...entry,
            deletedAt: new Date().toISOString(),
            deletedBy
          });
        } else {
          // The page resolved but its store index had no entry for it — the
          // file is safe in the store's `deleted/`, but there is nothing to
          // restore it FROM. Say so rather than report a clean delete.
          logger.warn(`[VersioningFileProvider] Deleted private page ${uuid} had no store index entry; no tombstone was recorded (#1459)`);
        }
        // #1461: a private page is logged by uuid, never by title.
        logger.info(`[VersioningFileProvider] Deleted private page ${uuid} by ${deleter}; kept in its store's own trash (#1459)`);
        return true;
      }

      const sourcePath = info.filePath;
      const trashDir = this.getDeletedDirectory(location);
      const trashPath = path.join(trashDir, `${uuid}.md`);

      await fs.ensureDir(trashDir);
      await fs.move(sourcePath, trashPath, { overwrite: true });

      // Same cache teardown the hard delete used to do — the page must vanish
      // from view, listing, search and identifier resolution immediately.
      this.evictFromCaches(info);

      // Move the index entry into the tombstone map. The version directory is
      // deliberately NOT touched: it is the whole point of the exercise.
      const existing = this.pageIndex?.pages[uuid];
      if (this.pageIndex && existing) {
        this.pageIndex.deletedPages ??= {};
        this.pageIndex.deletedPages[uuid] = {
          ...existing,
          deletedAt: new Date().toISOString(),
          deletedBy,
          deletedFrom: sourcePath
        };
        delete this.pageIndex.pages[uuid];
        this.pageIndex.pageCount = Object.keys(this.pageIndex.pages).length;
        await this.savePageIndex();
      }

      logger.info(
        `[VersioningFileProvider] Soft-deleted page ${logName} by ${deleter}; ` +
        'versions retained for restore'
      );
      return true;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`[VersioningFileProvider] Failed to delete page: ${logName}`, { error: errorMessage });
      return false;
    }
  }

  /**
   * Run the retention purge, swallowing any failure (#947).
   *
   * Purge is housekeeping: it must never take down startup or kill the
   * scheduler tick. Nothing is lost when it fails — the tombstones are still
   * on disk and the next run will pick them up.
   *
   * @param trigger - Where the run came from, for the log line
   */
  private async runRetentionPurge(ctx: JobContext): Promise<void> {
    try {
      await this.purgeExpiredDeletedPages(ctx);
    } catch (error) {
      logger.error(`[VersioningFileProvider] Delete-retention purge failed (${ctx.origin}: ${ctx.reason ?? ''})`, { error: messageOf(error) });
    }
    // #1459: the private stores expire on the same clock. Separately, because
    // this pass can only reach what this context holds a key for — an
    // unencrypted store here, a sealed store in its owner's session — and one
    // failing must not take the other down with it.
    try {
      await this.recordPrivateRetentionPurge(ctx, await this.purgeExpiredStoreTrash(ctx));
    } catch (error) {
      logger.error(`[VersioningFileProvider] Private-store trash retention purge failed (${ctx.origin}: ${ctx.reason ?? ''})`, { error: messageOf(error) });
    }
  }

  /**
   * Audit a private retention purge (#1459). #1461: the page is named by uuid
   * and the store by id — never by title, which is the owner's alone.
   */
  private async recordPrivateRetentionPurge(ctx: JobContext, purged: StoreDeletedEntry[]): Promise<void> {
    for (const entry of purged) {
      // #2041: the owner is named by identity @id; a name with no account as written.
      const owner = (await this.engine.getManager<IdentityManager>('IdentityManager')
        ?.identityIdOf(systemContext(this.engine, 'record a vault trash purge: the owner identity @id (#2041)'), entry.creator)) ?? entry.creator;
      await recordSystemAction(this.engine, ctx, {
        eventType: AUDIT_EVENT.PAGE_DELETE,
        action: 'purge',
        resource: entry.uuid,
        resourceType: 'page',
        result: 'success',
        severity: 'medium',
        metadata: {
          uuid: entry.uuid,
          owner,
          ownerUser: entry.creator,
          store: entry.store,
          deletedAt: entry.deletedAt,
          retentionDays: this.deleteRetentionDays
        }
      });
    }
    if (purged.length > 0) {
      logger.info(`[VersioningFileProvider] Purged ${purged.length} private tombstone(s) past the ${this.deleteRetentionDays}-day delete retention (#1459)`);
    }
  }

  /**
   * The hourly tombstone-expiry job (#947, #1721).
   *
   * Hourly because the work is time-window based, not time-of-day based: a
   * page expiring up to an hour late is meaningless against a retention
   * measured in days. With retention 0 the job has no schedule, so nothing
   * recurs.
   */
  private startDeletePurgeScheduler(): void {
    const jobs = this.engine?.getManager?.<BackgroundJobManager>('BackgroundJobManager');
    if (!jobs) return;
    const on = this.deleteRetentionDays > 0;
    // #1721: a maintenance job on the scheduler. Retention 0 registers it
    // without a schedule, so no purge recurs.
    jobs.registerMaintenance({
      id: 'pages.delete-retention',
      displayName: 'Pages: purge deleted pages past retention',
      everyMs: on ? 60 * 60 * 1000 : 0,
      run: async (ctx) => { await this.runRetentionPurge(ctx); }
    });
    if (on) logger.info(`[VersioningFileProvider] Delete-retention purge scheduled hourly (${this.deleteRetentionDays}-day window)`);
  }

  /**
   * Shut down the provider. Its retention job is stopped by
   * BackgroundJobManager's shutdown handoff (#1721).
   */
  shutdown(): void {
    super.shutdown();
  }

  /**
   * Directory holding soft-deleted page files for a storage location (#947).
   *
   * Private pages land in the same `pages/deleted/` directory as public ones
   * rather than keeping their `private/{creator}/` nesting — the tombstone
   * records the original path in `deletedFrom`, so restore puts the file back
   * exactly where it came from without the trash layout having to mirror the
   * live one.
   */
  private getDeletedDirectory(_location: 'pages' | 'required-pages' | 'private'): string {
    // #1693: trash is a write, so it is always under pages — never the shipped
    // required-pages folder, which is read-only image content. A page indexed
    // at 'required-pages' (install mode reads the shipped folder) trashes there too.
    const base = this.pagesDirectory;

    if (!base) {
      throw new Error('Storage directories not initialized');
    }

    return path.join(base, this.privateStoreLayout.deletedDir);
  }

  /**
   * List soft-deleted pages, newest deletion first (#947).
   *
   * @returns Tombstone records awaiting restore or purge
   */
  getDeletedPages(): DeletedPageEntry[] {
    const deleted = this.pageIndex?.deletedPages;
    if (!deleted) return [];
    // Tie-break on title: two pages deleted in the same millisecond are common
    // (a script, or a user clearing several pages) and an unstable sort makes
    // the trash listing jump around between requests for no visible reason.
    return Object.values(deleted).sort((a, b) => {
      const delta = new Date(b.deletedAt).getTime() - new Date(a.deletedAt).getTime();
      return delta !== 0 ? delta : String(a.title).localeCompare(String(b.title));
    });
  }

  /**
   * Restore a soft-deleted page, with its full version history (#947).
   *
   * Refuses when the page's title or slug has been claimed by a live page since
   * the delete. Restoring anyway would put two pages on one title and corrupt
   * the lookup indexes, and picking a new name silently is worse — the caller
   * gets a clear conflict and decides.
   *
   * @param uuid - UUID of the deleted page
   * @returns Result describing success, or why the restore was refused
   */
  /**
   * Whether a page uuid is in the trash (#1403).
   *
   * @param uuid - Page UUID
   * @returns True if the uuid has a trash entry
   */
  isPageDeleted(uuid: string): boolean {
    return Boolean(this.pageIndex?.deletedPages?.[uuid]);
  }

  /**
   * Where a trashed page would come back to, and its frontmatter (#1815,
   * security review L5): the place {@link restoreDeletedPageNow} puts it,
   * read the same way, so PageManager decides the restore as a create there.
   *
   * @param uuid - UUID of the deleted page
   * @returns Its name (the vault name when it goes back into a vault) and metadata, or null
   */
  async deletedPageForRestore(uuid: string): Promise<{ name: string; metadata: PageFrontmatter } | null> {
    const entry = this.pageIndex?.deletedPages?.[uuid];
    if (!entry) return null;
    const trashPath = path.join(this.getDeletedDirectory(entry.location), `${uuid}.md`);
    const metadata = await fs.readFile(trashPath, this.encoding)
      .then((raw) => parsePageFrontmatter(raw).data as PageFrontmatter)
      .catch(() => ({ title: entry.title, uuid } as PageFrontmatter));
    const restorePath = this.pagesDirectory
      ? relocateLegacyVaultPath(this.pagesDirectory, entry.deletedFrom, this.privateStoreLayout)
      : entry.deletedFrom;
    const vault = this.pagesDirectory ? vaultOfFile(this.pagesDirectory, restorePath, this.privateStoreLayout) : null;
    const name = vault ? formatPrivatePageName(vault.owner, vault.store, entry.title) : entry.title;
    return { name, metadata };
  }

  /** {@link restoreDeletedPageNow} as the only write on the page (#2097, {@link withPageWrite}). */
  async restoreDeletedPage(uuid: string): Promise<{ ok: true; title: string } | { ok: false; reason: 'not-found' | 'title-conflict' | 'slug-conflict' | 'file-missing' | 'error'; detail?: string }> {
    return this.withPageWrite(uuid, () => this.restoreDeletedPageNow(uuid));
  }

  /**
   * #2178: a trash entry's name for a log line. An entry written before
   * `isPrivate` was recorded (auto-migration does not) is private when its
   * deleted file's frontmatter says so.
   */
  private async deletedPageLogName(uuid: string, entry: PageIndexEntry, trashPath: string): Promise<string> {
    let isPrivate = entry.isPrivate === true || entry.location === 'private';
    if (!isPrivate) {
      isPrivate = await fs.readFile(trashPath, this.encoding)
        .then((raw) => parsePageFrontmatter(raw).data.private === true)
        .catch(() => false);
    }
    return nameForLog(entry.title, { private: isPrivate, uuid });
  }

  private async restoreDeletedPageNow(uuid: string): Promise<{ ok: true; title: string } | { ok: false; reason: 'not-found' | 'title-conflict' | 'slug-conflict' | 'file-missing' | 'error'; detail?: string }> {
    const entry = this.pageIndex?.deletedPages?.[uuid];
    if (!entry || !this.pageIndex) {
      return { ok: false, reason: 'not-found' };
    }

    const trashPath = path.join(this.getDeletedDirectory(entry.location), `${uuid}.md`);
    const logName = await this.deletedPageLogName(uuid, entry, trashPath);
    const conflict = this.findLiveNameConflict(entry.title, entry.slug);
    if (conflict) {
      // #2178: a private page's title and slug both hold its title.
      const inUse = logName.startsWith('a private page') ? '' : ` '${conflict === 'title' ? entry.title : entry.slug}'`;
      logger.warn(`[VersioningFileProvider] Cannot restore ${logName}: its ${conflict}${inUse} is in use by a live page`);
      return {
        ok: false,
        reason: conflict === 'title' ? 'title-conflict' : 'slug-conflict',
        detail: conflict === 'title' ? entry.title : entry.slug
      };
    }

    if (!(await fs.pathExists(trashPath))) {
      logger.error(`[VersioningFileProvider] Tombstone for ${uuid} has no file at ${trashPath}`);
      return { ok: false, reason: 'file-missing', detail: 'The deleted copy of this page is no longer in the trash, so it cannot be restored.' };
    }

    // #1506: a page deleted while vaults lived in `pages/private/` goes back into `pages/vaults/`.
    const restorePath = this.pagesDirectory
      ? relocateLegacyVaultPath(this.pagesDirectory, entry.deletedFrom, this.privateStoreLayout)
      : entry.deletedFrom;
    // #1836: a public tombstone's file is plaintext. One left from before
    // #1456 can point into a vault; if that vault is sealed now, putting the
    // file back would be plaintext in it, and this path holds no DEK.
    const vault = this.pagesDirectory ? vaultOfFile(this.pagesDirectory, restorePath, this.privateStoreLayout) : null;
    if (vault && this.pagesDirectory && await vaultMustBeSealed(this.pagesDirectory, vault.owner, vault.store, this.privateStoreLayout)) {
      logger.error(`[VersioningFileProvider] Not restoring ${uuid}: it was deleted from ${vault.owner}'s vault '${vault.store}', which is encrypted, and its deleted copy is not (#1836)`);
      return { ok: false, reason: 'error', detail: `This page was deleted from the encrypted vault '${vault.store}' and its deleted copy is not encrypted, so it cannot be put back there. Nothing was restored.` };
    }
    try {
      await fs.ensureDir(path.dirname(restorePath));
      await fs.move(trashPath, restorePath, { overwrite: false });

      // Re-register in the live caches so the page resolves immediately,
      // without waiting for a provider reload.
      const raw = await fs.readFile(restorePath, this.encoding);
      const parsed = parsePageFrontmatter(raw);
      this.addToCaches(
        {
          title: entry.title,
          uuid,
          filePath: restorePath,
          metadata: parsed.data as PageFrontmatter
        },
        parsed.content
      );

      const { deletedAt: _deletedAt, deletedBy: _deletedBy, deletedFrom: _deletedFrom, ...live } = entry;
      this.pageIndex.pages[uuid] = live;
      delete this.pageIndex.deletedPages?.[uuid];
      this.pageIndex.pageCount = Object.keys(this.pageIndex.pages).length;
      await this.savePageIndex();

      logger.info(`[VersioningFileProvider] Restored page ${logName} with version history`);
      return { ok: true, title: entry.title };
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      logger.error(`[VersioningFileProvider] Failed to restore ${uuid}`, { error: why });
      // #2494: the reason stays in the log; the person is told what to do, not the file system's words.
      return { ok: false, reason: 'error', detail: 'The page could not be put back. Try again in a moment.' };
    }
  }

  /**
   * Permanently destroy a soft-deleted page: file, versions and tombstone (#947).
   *
   * This is the only path that still does what the old `deletePage` did. It is
   * never reached by a normal delete — only by an explicit purge or by
   * retention expiry.
   *
   * When the uuid is also a live page, the version directory is that page's
   * history and is kept: only the trash file and the tombstone go (#1403).
   *
   * @param uuid - UUID of the deleted page
   * @returns True when something was purged
   */
  /** {@link purgeDeletedPageNow} as the only write on the page (#2097, {@link withPageWrite}). */
  async purgeDeletedPage(uuid: string): Promise<boolean> {
    return this.withPageWrite(uuid, () => this.purgeDeletedPageNow(uuid));
  }

  private async purgeDeletedPageNow(uuid: string): Promise<boolean> {
    const entry = this.pageIndex?.deletedPages?.[uuid];
    if (!entry || !this.pageIndex) return false;

    try {
      const trashPath = path.join(this.getDeletedDirectory(entry.location), `${uuid}.md`);
      const logName = await this.deletedPageLogName(uuid, entry, trashPath);
      await fs.remove(trashPath);
      if (this.pageIndex.pages[uuid]) {
        logger.warn(
          `[VersioningFileProvider] Purging trash entry ${logName} whose uuid is also a live page; ` +
          'its version history belongs to the live page and is kept (#1403)'
        );
      } else {
        await fs.remove(this.getVersionDirectory(uuid, entry.location, entry.creator, entry.store));
      }
      delete this.pageIndex.deletedPages?.[uuid];
      await this.savePageIndex();
      logger.info(`[VersioningFileProvider] Purged deleted page ${logName} and its versions`);
      return true;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`[VersioningFileProvider] Failed to purge ${uuid}`, { error: errorMessage });
      return false;
    }
  }

  /**
   * Purge soft-deleted pages past the retention window (#947).
   *
   * A retention of 0 disables purging entirely — tombstones are kept until an
   * admin removes them explicitly.
   *
   * @returns Number of pages purged
   */
  async purgeExpiredDeletedPages(
    ctx: JobContext = scheduleContext(this.engine, 'delete-retention purge: pages soft-deleted past the retention window')
  ): Promise<number> {
    if (!this.deleteRetentionDays || this.deleteRetentionDays <= 0) return 0;

    const cutoff = Date.now() - this.deleteRetentionDays * 24 * 60 * 60 * 1000;
    let purged = 0;
    // #1196 / #1197: the purge ACTS — pages are destroyed for good. The caller
    // says who is purging and why: `systemContext` at boot, `scheduleContext`
    // on the hourly tick. Each purged page is recorded under that context, so
    // a retention purge is no longer "deleted by nobody". The `trigger`
    // string this used to take said WHEN; the context says WHO and WHY.
    const purger = ctx;

    for (const entry of this.getDeletedPages()) {
      if (new Date(entry.deletedAt).getTime() < cutoff) {
        if (await this.purgeDeletedPage(entry.uuid)) {
          purged++;
          void recordSystemAction(this.engine, purger, {
            eventType: AUDIT_EVENT.PAGE_DELETE,
            action: 'purge',
            resource: entry.title,
            resourceType: 'page',
            result: 'success',
            severity: 'medium',
            metadata: { uuid: entry.uuid, deletedAt: entry.deletedAt, retentionDays: this.deleteRetentionDays }
          });
        }
      }
    }

    if (purged > 0) {
      logger.info(`[VersioningFileProvider] Purged ${purged} page(s) past the ${this.deleteRetentionDays}-day delete retention`);
    }
    return purged;
  }

  // ── A store's own trash (#1459) ───────────────────────────────────────────
  //
  // A private page is deleted, restored and purged inside its own store. The
  // tombstone is in `{store}/deleted-index.json` and the file in
  // `{store}/deleted/`, both written through the store's I/O, so both are
  // ciphertext at rest when the store is sealed. Its version history is not
  // moved: it already lives in the store and stays where it is, which is why a
  // restore brings the history back for free and only a purge destroys it.
  //
  // Every method here takes the caller's context and reaches the store's key
  // through it (P1). Who MAY ask is not decided here — the page door does that
  // before calling, as it does for the store search index (#1458).

  /** The store's I/O for this caller: plain, sealed with its DEK, or a refusal. */
  private async storeTrashLocation(ctx: ActorContext, owner: string, store: string): Promise<StoreFileLocation> {
    if (!this.pagesDirectory) throw new Error('VersioningFileProvider: no pages directory');
    return {
      owner,
      store,
      io: await storeFileIO(ctx, {
        pagesDirectory: this.pagesDirectory,
        owner,
        store,
        layout: this.privateStoreLayout
      })
    };
  }

  /**
   * One owner's deleted private pages, from the stores `ctx` can open (#1459).
   *
   * A store whose key this context does not hold contributes nothing — a
   * locked store's trash reads as no entries, never in the clear. Newest
   * deletion first, with a uuid tie-break so a listing does not reorder itself
   * between two requests (the title is not used: #1461 keeps private titles
   * out of ordering decisions that end up in logs).
   */
  async listStoreDeletedPages(ctx: ActorContext, owner: string): Promise<StoreDeletedEntry[]> {
    if (!this.pagesDirectory) return [];
    const out: StoreDeletedEntry[] = [];
    for (const store of await this.storeIdsOf(owner)) {
      let location: StoreFileLocation;
      try {
        location = await this.storeTrashLocation(ctx, owner, store);
      } catch {
        continue; // sealed, and this context holds no key for it
      }
      try {
        for (const entry of Object.values(await this.readStoreDeleted(this.pagesDirectory, location))) {
          // The FOLDER says whose store this is, not the stored fields: a
          // listing spans stores, so where it was read from decides.
          out.push({ ...entry, creator: owner, store });
        }
      } catch (error) {
        logger.warn(`[VersioningFileProvider] Could not read the trash of a private store of ${owner}: ${messageOf(error)}`);
      }
    }
    return out.sort((a, b) => {
      const delta = new Date(b.deletedAt).getTime() - new Date(a.deletedAt).getTime();
      return delta !== 0 ? delta : a.uuid.localeCompare(b.uuid);
    });
  }

  /**
   * Bring one page back from its store's trash (#1459).
   *
   * Refused when the title (or slug) is taken by a live page in that store
   * since the delete: two pages on one title would make the store's index
   * ambiguous, and renaming silently is worse than saying so — the same rule
   * the public trash applies, scoped to the store, because titles are unique
   * per store and not across the site (operator, 2026-09-22).
   *
   * The file moves back and the store's page index regains its entry. The
   * store's search index is put back by the page door, which is the one place
   * a page change reconciles its indexes (#1462).
   */
  /** {@link restoreStorePageNow} as the only write on the page (#2097, {@link withPageWrite}). */
  async restoreStorePage(ctx: ActorContext, owner: string, store: string, uuid: string): Promise<StoreRestoreResult> {
    return this.withPageWrite(uuid, () => this.restoreStorePageNow(ctx, owner, store, uuid));
  }

  private async restoreStorePageNow(ctx: ActorContext, owner: string, store: string, uuid: string): Promise<StoreRestoreResult> {
    if (!this.pagesDirectory) return { ok: false, reason: 'error', detail: 'not initialized' };
    let location: StoreFileLocation;
    try {
      location = await this.storeTrashLocation(ctx, owner, store);
    } catch (error) {
      return { ok: false, reason: 'error', detail: messageOf(error) };
    }

    const entry = ownEntry(await this.readStoreDeleted(this.pagesDirectory, location), uuid);
    if (!entry) return { ok: false, reason: 'not-found' };

    if (await this.findStorePage(this.pagesDirectory, location, entry.title)) {
      // #1461: the refusal names the page by uuid in the log; the title goes
      // only to the owner, who may see it, as `detail`.
      logger.warn(`[VersioningFileProvider] Cannot restore private page ${uuid}: its title is in use in that store`);
      return { ok: false, reason: 'title-conflict', detail: entry.title };
    }

    const trashPath = path.join(
      privateDeletedDirectory(this.pagesDirectory, owner, store, this.privateStoreLayout),
      `${uuid}.md`
    );
    if (!(await fs.pathExists(trashPath))) {
      logger.error(`[VersioningFileProvider] The tombstone for private page ${uuid} has no file`);
      return { ok: false, reason: 'file-missing' };
    }

    try {
      const back = privatePageFilePath(
        this.pagesDirectory, owner, entry.filename ?? uuid, store, this.privateStoreLayout
      );
      await fs.ensureDir(path.dirname(back));
      await fs.move(trashPath, back, { overwrite: false });

      const { deletedAt: _deletedAt, deletedBy: _deletedBy, ...page } = entry;
      await this.putStorePage(this.pagesDirectory, location, page);
      await this.dropStoreDeleted(this.pagesDirectory, location, uuid);

      logger.info(`[VersioningFileProvider] Restored private page ${uuid} into its store, with its history (#1459)`);
      return { ok: true, title: entry.title, name: formatPrivatePageName(owner, store, entry.title) };
    } catch (error) {
      return { ok: false, reason: 'error', detail: messageOf(error) };
    }
  }

  /**
   * Destroy one page in a store's trash for good (#1459): the file, its
   * version history in the store, and the tombstone. Nothing else in the store
   * refers to it — it left the page index and the search index at delete.
   */
  /** {@link purgeStorePageNow} as the only write on the page (#2097, {@link withPageWrite}). */
  async purgeStorePage(ctx: ActorContext, owner: string, store: string, uuid: string): Promise<boolean> {
    return this.withPageWrite(uuid, () => this.purgeStorePageNow(ctx, owner, store, uuid));
  }

  private async purgeStorePageNow(ctx: ActorContext, owner: string, store: string, uuid: string): Promise<boolean> {
    if (!this.pagesDirectory) return false;
    let location: StoreFileLocation;
    try {
      location = await this.storeTrashLocation(ctx, owner, store);
    } catch {
      return false;
    }
    if (!ownEntry(await this.readStoreDeleted(this.pagesDirectory, location), uuid)) return false;
    try {
      await fs.remove(path.join(
        privateDeletedDirectory(this.pagesDirectory, owner, store, this.privateStoreLayout),
        `${uuid}.md`
      ));
      await fs.remove(privateVersionDirectory(this.pagesDirectory, owner, uuid, store, this.privateStoreLayout));
      await this.dropStoreDeleted(this.pagesDirectory, location, uuid);
      logger.warn(`[VersioningFileProvider] Purged private page ${uuid}, its history and its tombstone (#1459)`);
      return true;
    } catch (error) {
      logger.error(`[VersioningFileProvider] Failed to purge private page ${uuid}: ${messageOf(error)}`);
      return false;
    }
  }

  /**
   * Expire the private tombstones past the retention window (#1459).
   *
   * THE SPLIT (the same one #1457's link migration and #1458's index build
   * make): a background job holds no key, so the boot and hourly runs reach
   * the UNENCRYPTED stores only. A sealed store's trash expires in its owner's
   * own session, where the key is — `WikiRoutes.adoptSealedPages`, after an
   * unlock. A sealed store therefore keeps its tombstones until its owner next
   * signs in, which is the only moment anything can open them at all.
   *
   * Returns what it purged so the caller can record it; the provider does not
   * decide how a purge is audited.
   */
  async purgeExpiredStoreTrash(ctx: ActorContext, owner?: string): Promise<StoreDeletedEntry[]> {
    if (!this.deleteRetentionDays || this.deleteRetentionDays <= 0) return [];
    if (!this.pagesDirectory) return [];
    const cutoff = Date.now() - this.deleteRetentionDays * 24 * 60 * 60 * 1000;
    const purged: StoreDeletedEntry[] = [];
    for (const who of owner ? [owner] : await this.privateOwners()) {
      for (const entry of await this.listStoreDeletedPages(ctx, who)) {
        if (new Date(entry.deletedAt).getTime() >= cutoff) continue;
        if (await this.purgeStorePage(ctx, who, entry.store, entry.uuid)) purged.push(entry);
      }
    }
    return purged;
  }

  /**
   * Create initial version (v1) for a new page
   * @param uuid - Page UUID
   * @param pageName - Page title
   * @param content - Page content
   * @param metadata - Page metadata
   * @param location - 'pages' or 'required-pages'
   */
  private async createInitialVersion(
    uuid: string,
    pageName: string,
    content: string,
    metadata: Partial<PageFrontmatter>,
    location: 'pages' | 'required-pages' | 'private',
    target?: VersionTarget
  ): Promise<void> {
    const versions = target ?? await this.versionTarget(uuid, location);
    const v1Dir = path.join(versions.dir, 'v1');
    await fs.ensureDir(v1Dir);

    // Write full content for v1
    // #1062: version snapshots are the recovery path the rest of the
    // durability story leans on — a truncated snapshot corrupts the history
    // that #1061 points people at.
    await versions.io.writeText(path.join(v1Dir, 'content.md'), content);

    // Create version metadata (stored in manifest.json only - single source of truth)
    const versionMetadata: InternalVersionMetadata = {
      version: 1,
      dateCreated: new Date().toISOString(),
      editor: metadata.editor || metadata.author || 'unknown',
      changeType: 'created',
      comment: (metadata as ExtendedMetadata).comment || 'Initial version',
      contentHash: DeltaStorage.calculateHash(content),
      contentSize: Buffer.byteLength(content, 'utf8'),
      compressed: false,
      isDelta: false
    };

    // Create and save manifest
    const manifest = this.createInitialManifest(uuid, pageName);
    this.addVersionToManifest(manifest, versionMetadata);
    await this.saveManifest(uuid, location, manifest, versions);

    logger.info(`[VersioningFileProvider] Created v1 for ${nameForLog(pageName, { ...metadata, uuid })}`);
  }

  /**
   * Create new version for existing page
   * @param uuid - Page UUID
   * @param pageName - Page title
   * @param newContent - New content
   * @param metadata - Page metadata
   * @param location - 'pages' or 'required-pages'
   * @param pageInfo - Current page info
   */
  private async createNewVersion(
    uuid: string,
    pageName: string,
    newContent: string,
    metadata: Partial<PageFrontmatter>,
    location: 'pages' | 'required-pages' | 'private',
    _pageInfo: WikiPage | null,
    target?: VersionTarget
  ): Promise<void> {
    const versions = target ?? await this.versionTarget(uuid, location);
    // Load manifest
    const manifest = await this.loadManifest(uuid, location, versions);
    if (!manifest) {
      // #1408: a live page with no history (written around versioning, e.g. by
      // a seed before #1405) starts it here: this save is its v1. Going through
      // the version-diff path instead read a v1 that did not exist and logged a
      // false "Failed to read current content" error for every such page.
      logger.info(`[VersioningFileProvider] ${nameForLog(pageName, { ...metadata, uuid })} has no version history; this save starts it as v1`);
      await this.createInitialVersion(uuid, pageName, newContent, metadata, location, versions);
      return;
    }

    // #1407: a version records page content (the body; frontmatter is never
    // versioned). A save whose body matches the current version adds nothing to
    // history, so no version is written — the page file, the index and the audit
    // record still reflect the save. Repeated Required Pages Sync runs used to
    // stack identical versions.
    const latest = manifest.versions[manifest.versions.length - 1];
    if (latest?.contentHash && latest.contentHash === DeltaStorage.calculateHash(newContent)) {
      logger.debug(`[VersioningFileProvider] Content of ${nameForLog(pageName, { ...metadata, uuid })} unchanged since v${manifest.currentVersion}; no new version`);
      return;
    }

    const nextVersion = manifest.currentVersion + 1;
    const versionDir = versions.dir;
    const vNextDir = path.join(versionDir, `v${nextVersion}`);
    await fs.ensureDir(vNextDir);

    // Read current content from previous version file (not from pageInfo)
    // This ensures we're comparing the exact content we saved, not parsed content.
    // #1415: in an encrypted store both sides are opened with the store DEK and
    // the diff is taken between plaintexts; only the stored diff is sealed.
    let currentContent: string;
    try {
      const currentVersion = manifest.currentVersion;
      if (currentVersion === 1) {
        // Read from v1/content.md
        const v1Path = path.join(versionDir, 'v1', 'content.md');
        currentContent = await versions.io.readText(v1Path);
      } else {
        // Reconstruct from v1 + diffs
        currentContent = await this.reconstructVersion(uuid, location, currentVersion, versions);
      }
    } catch (error) {
      // A sealed history that does not open must not gain a diff taken
      // against an empty baseline.
      if (versions.io.sealed) throw error;
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error('[VersioningFileProvider] Failed to read current content:', errorMessage);
      currentContent = '';
    }

    // Create version based on delta storage setting and checkpoints
    let versionMetadata: InternalVersionMetadata;
    const isCheckpoint = (nextVersion % this.checkpointInterval === 0);

    if (this.deltaStorageEnabled && nextVersion > 1 && !isCheckpoint) {
      // Create and save diff (unless this is a checkpoint)
      const diff = DeltaStorage.createDiff(currentContent, newContent);
      await versions.io.writeText(path.join(vNextDir, 'content.diff'), JSON.stringify(diff));

      versionMetadata = {
        dateCreated: new Date().toISOString(),
        editor: metadata.editor || metadata.author || 'unknown',
        changeType: (metadata as ExtendedMetadata).changeType || 'updated',
        comment: (metadata as ExtendedMetadata).comment || `Update to version ${nextVersion}`,
        contentHash: DeltaStorage.calculateHash(newContent),
        contentSize: Buffer.byteLength(JSON.stringify(diff), 'utf8'),
        compressed: false,
        isDelta: true,
        isCheckpoint: false
      };
    } else {
      // Store full content (v1, delta storage disabled, or checkpoint)
      await versions.io.writeText(path.join(vNextDir, 'content.md'), newContent);

      const comment = isCheckpoint
        ? `Checkpoint at version ${nextVersion}`
        : ((metadata as ExtendedMetadata).comment || `Update to version ${nextVersion}`);

      versionMetadata = {
        dateCreated: new Date().toISOString(),
        editor: metadata.editor || metadata.author || 'unknown',
        changeType: (metadata as ExtendedMetadata).changeType || 'updated',
        comment: comment,
        contentHash: DeltaStorage.calculateHash(newContent),
        contentSize: Buffer.byteLength(newContent, 'utf8'),
        compressed: false,
        isDelta: false,
        isCheckpoint: isCheckpoint
      };

      if (isCheckpoint) {
        logger.info(`[VersioningFileProvider] Created checkpoint at v${nextVersion} for ${nameForLog(pageName, { ...metadata, uuid })}`);
      }
    }

    // Update manifest (single source of truth for metadata)
    // Note: No longer writing individual v{N}/meta.json files
    this.addVersionToManifest(manifest, versionMetadata);
    await this.saveManifest(uuid, location, manifest, versions);

    logger.info(`[VersioningFileProvider] Created v${nextVersion} for ${nameForLog(pageName, { ...metadata, uuid })}`);
  }

  /**
   * Get current version number for a page
   * @param uuid - Page UUID
   * @param location - 'pages' or 'required-pages'
   * @returns Current version number (0 if no versions)
   */
  private async getCurrentVersion(
    uuid: string,
    location: 'pages' | 'required-pages' | 'private',
    target?: VersionTarget
  ): Promise<number> {
    const manifest = await this.loadManifest(uuid, location, target);
    return manifest ? manifest.currentVersion : 0;
  }

  /**
   * Reconstruct content for a specific version by applying diffs
   *
   * Performance optimized: Uses nearest checkpoint instead of always starting from v1.
   *
   * @param uuid - Page UUID
   * @param location - 'pages' or 'required-pages'
   * @param targetVersion - Version to reconstruct
   * @returns Reconstructed content
   */
  private async reconstructVersion(
    uuid: string,
    location: 'pages' | 'required-pages' | 'private',
    targetVersion: number,
    target?: VersionTarget
  ): Promise<string> {
    const { dir: versionDir, io } = target ?? await this.versionTarget(uuid, location);
    // #1415: a sealed page's text is never kept in the process-wide cache —
    // it would outlive the session that opened it, keyed by page id alone.
    const cacheable = !io.sealed;

    // Check cache first
    const cacheKey = `${uuid}:${targetVersion}`;
    if (cacheable && this.versionCache.has(cacheKey)) {
      this.updateCacheAccess(cacheKey);
      return this.versionCache.get(cacheKey) as string;
    }

    // Find nearest checkpoint at or before target version
    let startVersion = 1;
    for (let v = targetVersion; v >= 1; v--) {
      if (v === 1 || (v % this.checkpointInterval === 0)) {
        // Check if this checkpoint exists
        const checkpointPath = path.join(versionDir, `v${v}`, 'content.md');
        if (await fs.pathExists(checkpointPath)) {
          startVersion = v;
          break;
        }
      }
    }

    // Read from nearest checkpoint
    const startPath = path.join(versionDir, `v${startVersion}`, 'content.md');
    if (!await fs.pathExists(startPath)) {
      throw new Error(`Checkpoint v${startVersion} not found: ${startPath}`);
    }
    let content = await io.readText(startPath);

    // If we're at the target version, we're done
    if (targetVersion === startVersion) {
      if (cacheable) this.addToCache(cacheKey, content);
      return content;
    }

    // Apply diffs sequentially from checkpoint + 1 to target version
    for (let v = startVersion + 1; v <= targetVersion; v++) {
      const diffPath = path.join(versionDir, `v${v}`, 'content.diff');
      if (!await fs.pathExists(diffPath)) {
        throw new Error(`Diff file not found for v${v}: ${diffPath}`);
      }

      const diffData = await io.readText(diffPath);
      const diff = JSON.parse(diffData) as DiffTuple[];
      content = DeltaStorage.applyDiff(content, diff);
    }

    // Add to cache
    if (cacheable) this.addToCache(cacheKey, content);

    return content;
  }

  /**
   * Add content to version cache (LRU eviction)
   * @param key - Cache key
   * @param content - Content to cache
   */
  private addToCache(key: string, content: string): void {
    // Remove oldest entry if cache is full
    if (this.versionCache.size >= this.versionCacheSize) {
      const firstKey = this.versionCache.keys().next().value;
      if (firstKey !== undefined) {
        this.versionCache.delete(firstKey);
      }
    }

    this.versionCache.set(key, content);
  }

  /**
   * Update cache access (move to end for LRU)
   * @param key - Cache key
   */
  private updateCacheAccess(key: string): void {
    const content = this.versionCache.get(key);
    if (content !== undefined) {
      this.versionCache.delete(key);
      this.versionCache.set(key, content);
    }
  }

  // ============================================================================
  // Version Retrieval Methods
  // ============================================================================

  /**
   * Resolve identifier (UUID or title) to UUID and location
   * @param identifier - Page UUID or title
   * @returns UUID and location, or null if not found
   */
  /** #2178: a page found by `identifier`, named for a log line by its uuid when private. */
  private nameForLogOf(identifier: string, ctx: ActorContext): string {
    const info = this.resolvePageInfo(identifier, ctx);
    return info ? nameForLog(info.title, { ...info.metadata, uuid: info.uuid }) : nameForLog(identifier);
  }

  private resolveIdentifier(
    identifier: string,
    ctx: ActorContext = ANONYMOUS_SUBJECT
  ): Promise<{ uuid: string; location: 'pages' | 'required-pages' | 'private'; owner?: string; store?: string } | null> {
    // #1456: a private page is named by its path; its owner and store come
    // from the name, and it is found in its store's own index.
    const privateName = parsePrivatePageName(identifier);
    if (privateName) {
      const info = this.resolvePageInfo(identifier, ctx);
      return Promise.resolve(info
        ? { uuid: info.uuid, location: 'private', owner: privateName.owner, store: privateName.store }
        : null);
    }

    // Check if identifier is already a UUID (in page index)
    if (this.pageIndex && this.pageIndex.pages[identifier]) {
      return Promise.resolve({
        uuid: identifier,
        location: this.pageIndex.pages[identifier].location || 'pages'
      });
    }

    // Try slug index before title lookup (handles URL-friendly slugs like 'volcanoes-and-earthquakes')
    const slugKey = this.slugIndex.get(identifier.toLowerCase());
    if (slugKey) {
      return this.getPage(slugKey, ctx)
        .then(pageInfo => {
          if (pageInfo && pageInfo.uuid) {
            const location = this.pageIndex?.pages[pageInfo.uuid]?.location || 'pages';
            return { uuid: pageInfo.uuid, location };
          }
          return null;
        })
        .catch(error => {
          const errorMessage = error instanceof Error ? error.message : String(error);
          logger.warn(`[VersioningFileProvider] Failed to resolve slug of ${this.nameForLogOf(slugKey, ctx)}:`, errorMessage);
          return null;
        });
    }

    // Try to find by title using pageExists and getPage
    if (this.pageExists(identifier, ctx)) {
      return this.getPage(identifier, ctx)
        .then(pageInfo => {
          if (pageInfo && pageInfo.uuid) {
            // Determine location from page index or default to 'pages'
            const location = this.pageIndex?.pages[pageInfo.uuid]?.location || 'pages';
            return {
              uuid: pageInfo.uuid,
              location: location
            };
          }
          return null;
        })
        .catch(error => {
          const errorMessage = error instanceof Error ? error.message : String(error);
          logger.warn(`[VersioningFileProvider] Failed to resolve ${this.nameForLogOf(identifier, ctx)}:`, errorMessage);
          return null;
        });
    }

    return Promise.resolve(null);
  }

  /**
   * Get version history for a page
   *
   * Returns an array of version metadata sorted by version number (newest first).
   * Each entry includes: version, dateCreated, editor, changeType, comment, contentHash, contentSize.
   *
   * @param identifier - Page UUID or title
   * @param limit - Maximum number of versions to return (optional)
   * @returns Array of version metadata (empty array if no versions)
   * @throws {Error} If page not found
   * @example
   * const history = await provider.getVersionHistory('Main');
   * // [
   * //   { version: 3, timestamp: '2024-01-03T...', author: 'john', ... },
   * //   { version: 2, timestamp: '2024-01-02T...', author: 'jane', ... },
   * //   { version: 1, timestamp: '2024-01-01T...', author: 'admin', ... }
   * // ]
   */
  async getVersionHistory(identifier: string, ctx: ActorContext, limit?: number): Promise<VersionHistoryEntry[]> {
    // Resolve identifier to UUID and location
    const resolved = await this.resolveIdentifier(identifier, ctx);
    if (!resolved) {
      throw new Error(`Page not found: ${identifier}`);
    }

    const { uuid, location } = resolved;

    // Load manifest — a private page's history is in its store (#1456)
    const manifest = await this.loadManifest(
      uuid, location, await this.versionTarget(uuid, location, ctx, resolved.owner, resolved.store)
    );
    if (!manifest || !manifest.versions || manifest.versions.length === 0) {
      return [];
    }

    // Convert to VersionHistoryEntry and return in reverse order (newest first)
    let versions = [...manifest.versions].reverse().map(v => ({
      version: v.version ?? 0,
      author: v.editor,
      timestamp: v.dateCreated,
      changeType: v.changeType as 'create' | 'update' | 'minor' | 'major',
      message: v.comment,
      contentSize: v.contentSize,
      compressed: v.compressed
    }));

    // Apply limit if specified
    if (limit && limit > 0) {
      versions = versions.slice(0, limit);
    }

    return versions;
  }

  /**
   * Get specific version content for a page
   *
   * Reconstructs the content for a specific version by:
   * 1. Reading v1 (full content)
   * 2. If version > 1 and delta storage enabled: apply diffs sequentially
   * 3. If version > 1 and delta storage disabled: read full content directly
   *
   * @param identifier - Page UUID or title
   * @param version - Version number to retrieve
   * @returns Version content and metadata
   * @throws {Error} If page/version not found or reconstruction fails
   * @example
   * const { content, metadata } = await provider.getPageVersion('Main', 2);
   * console.log(content); // Content at version 2
   * console.log(metadata.author); // Editor of version 2
   */
  async getPageVersion(identifier: string, version: number, ctx: ActorContext): Promise<VersionContent> {
    if (typeof version !== 'number' || version < 1) {
      throw new Error(`Invalid version number: ${version}`);
    }

    // Resolve identifier to UUID and location
    const resolved = await this.resolveIdentifier(identifier, ctx);
    if (!resolved) {
      throw new Error(`Page not found: ${identifier}`);
    }

    const { uuid, location } = resolved;
    const versions = await this.versionTarget(uuid, location, ctx, resolved.owner, resolved.store);

    // Load manifest
    const manifest = await this.loadManifest(uuid, location, versions);
    if (!manifest) {
      throw new Error(`No version history found for: ${identifier}`);
    }

    if (version > manifest.currentVersion) {
      throw new Error(`Version ${version} does not exist (current: ${manifest.currentVersion})`);
    }

    // Get version metadata
    const versionMetadata = manifest.versions.find(v => v.version === version);
    if (!versionMetadata) {
      throw new Error(`Version ${version} metadata not found in manifest`);
    }

    const versionDir = versions.dir;

    // Reconstruct content based on delta storage setting
    let content: string;
    if (this.deltaStorageEnabled) {
      // Use delta reconstruction (works for all versions including v1)
      content = await this.reconstructVersion(uuid, location, version, versions);
    } else {
      // Delta storage disabled: read full content directly
      const vPath = path.join(versionDir, `v${version}`, 'content.md');
      if (!await fs.pathExists(vPath)) {
        throw new Error(`Version ${version} content file not found: ${vPath}`);
      }
      content = await versions.io.readText(vPath);
    }

    // Convert to VersionContent format
    return {
      version: version,
      content: content,
      metadata: {
        version: versionMetadata.version ?? version,
        author: versionMetadata.editor,
        timestamp: versionMetadata.dateCreated,
        changeType: versionMetadata.changeType as 'create' | 'update' | 'minor' | 'major',
        message: versionMetadata.comment,
        contentHash: versionMetadata.contentHash,
        contentSize: versionMetadata.contentSize,
        compressed: versionMetadata.compressed,
        isDelta: versionMetadata.isDelta,
        baseVersion: undefined,
        compressionRatio: undefined
      }
    };
  }

  /**
   * Compare two versions of a page
   *
   * Returns a diff showing changes between two versions.
   * Uses DeltaStorage to compute the diff.
   *
   * @param identifier - Page UUID or title
   * @param v1 - First version number (older)
   * @param v2 - Second version number (newer)
   * @returns Comparison result with diff and stats
   * @throws {Error} If page/versions not found
   * @example
   * const comparison = await provider.compareVersions('Main', 2, 5);
   * console.log(comparison.stats); // { additions: 10, deletions: 3, unchanged: 100 }
   * console.log(comparison.diff); // Array of diff operations
   */
  async compareVersions(identifier: string, v1: number, v2: number, ctx: ActorContext): Promise<VersionDiff> {
    if (typeof v1 !== 'number' || typeof v2 !== 'number') {
      throw new Error('Version numbers must be integers');
    }

    if (v1 < 1 || v2 < 1) {
      throw new Error('Version numbers must be >= 1');
    }

    // Get content for both versions
    const version1Data = await this.getPageVersion(identifier, v1, ctx);
    const version2Data = await this.getPageVersion(identifier, v2, ctx);

    // Calculate diff from version1 to version2
    const diff = DeltaStorage.createDiff(version1Data.content, version2Data.content);
    const stats = DeltaStorage.getDiffStats(diff);

    return {
      fromVersion: v1,
      toVersion: v2,
      fromMetadata: version1Data.metadata,
      toMetadata: version2Data.metadata,
      diff: diff,
      stats: stats
    };
  }

  // ============================================================================
  // Maintenance Methods
  // ============================================================================

  /**
   * Purge old versions of a page
   *
   * Removes old versions based on retention policies:
   * - Keep versions newer than retentionDays
   * - Keep last keepLatest versions (minimum)
   * - Optionally keep milestone versions (v1, every 10th version)
   *
   * @param identifier - Page UUID or title
   * @param options - Purge options (keepLatest, retentionDays, keepMilestones, dryRun)
   * @returns PurgeResult with versionsRemoved count, purged version numbers, dryRun flag, and message
   * @throws {Error} If page not found or purge fails
   * @example
   * const result = await provider.purgeOldVersions('Main', { keepLatest: 20 });
   * console.log(`Removed ${result.versionsRemoved} versions`);
   */
  async purgeOldVersions(identifier: string, options: { keepLatest?: number; retentionDays?: number; keepMilestones?: boolean; dryRun?: boolean } = {}): Promise<{ versionsRemoved: number; versionsPurged: number[]; dryRun: boolean; spaceFreed: number; message: string }> {
    const keepLatest = options.keepLatest ?? this.maxVersions;
    const retentionDays = options.retentionDays ?? this.retentionDays;
    const keepMilestones = options.keepMilestones ?? true;
    const dryRun = options.dryRun ?? false;

    // Resolve identifier to UUID and location
    const resolved = await this.resolveIdentifier(identifier);
    if (!resolved) {
      throw new Error(`Page not found: ${identifier}`);
    }

    const { uuid, location } = resolved;
    const target = await this.versionTarget(uuid, location, undefined, resolved.owner, resolved.store);

    // Load manifest
    const manifest = await this.loadManifest(uuid, location, target);
    if (!manifest || manifest.versions.length === 0) {
      return { versionsRemoved: 0, versionsPurged: [], dryRun, spaceFreed: 0, message: 'No versions meet purge criteria' };
    }

    // Calculate cutoff date for retention
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - retentionDays);

    const versionDir = target.dir;
    const versionsToPurge: number[] = [];

    // Determine which versions to purge
    for (const versionMeta of manifest.versions) {
      const versionNum = versionMeta.version;
      if (versionNum === undefined) {
        continue;
      }

      // Always keep the last keepLatest versions
      const versionsFromEnd = manifest.currentVersion - versionNum + 1;
      if (versionsFromEnd <= keepLatest) {
        continue;
      }

      // Check retention date (skip if retentionDays is 0 — purge by count only)
      if (retentionDays > 0) {
        const versionDate = new Date(versionMeta.dateCreated);
        if (versionDate >= cutoffDate) {
          continue; // Too recent to purge
        }
      }

      // Keep milestones (v1, every 10th version)
      if (keepMilestones && (versionNum === 1 || versionNum % 10 === 0)) {
        continue;
      }

      // Mark for purging
      versionsToPurge.push(versionNum);
    }

    if (versionsToPurge.length === 0) {
      return { versionsRemoved: 0, versionsPurged: [], dryRun, spaceFreed: 0, message: 'No versions meet purge criteria' };
    }

    if (dryRun) {
      return { versionsRemoved: versionsToPurge.length, versionsPurged: versionsToPurge, dryRun: true, spaceFreed: 0, message: `Dry run: would remove ${versionsToPurge.length} versions` };
    }

    let spaceFreed = 0;

    // Perform purge
    for (const versionNum of versionsToPurge) {
      try {
        const vPath = path.join(versionDir, `v${versionNum}`);
        try {
          const stat = await fs.stat(vPath);
          spaceFreed += stat.size;
        } catch { /* ignore stat errors */ }
        await fs.remove(vPath);
        logger.info(`[VersioningFileProvider] Purged version ${versionNum} of page ${uuid}`);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        logger.error(`[VersioningFileProvider] Failed to purge v${versionNum}: ${errorMessage}`);
      }
    }

    // Update manifest (remove purged versions)
    manifest.versions = manifest.versions.filter(v => v.version !== undefined && !versionsToPurge.includes(v.version));
    await this.saveManifest(uuid, location, manifest);

    logger.info(`[VersioningFileProvider] Purged ${versionsToPurge.length} versions from page ${uuid}`);
    return { versionsRemoved: versionsToPurge.length, versionsPurged: versionsToPurge, dryRun: false, spaceFreed, message: `Purged ${versionsToPurge.length} versions` };
  }

  /**
   * Back up pages and their version histories (#1380).
   *
   * The parent walk skips every `versions/` directory, so each file under
   * `pages/versions/` and `required-pages/versions/` is added here, and the
   * public trash (#1409). Private stores travel whole, trash and history
   * included, through the parent's private-store backup (#1387).
   */
  async backup(archive?: (part: string) => BackupArchiveTarget): Promise<VersioningBackupData> {
    const backupData: VersioningBackupData = await super.backup(archive);
    backupData.versions = await this.readVersionFiles(this.pagesVersionsDir);
    backupData.requiredPagesVersions = await this.readVersionFiles(this.requiredPagesVersionsDir);
    backupData.trash = await this.readTrash();
    backupData.statistics.vanished = this.vanishedInBackup;
    logger.info(`[VersioningFileProvider] Backup includes ${backupData.versions.length + backupData.requiredPagesVersions.length} version files and ${backupData.trash.length} trashed page(s)${this.vanishedInBackup > 0 ? `; ${this.vanishedInBackup} file(s) or folder(s) deleted during the backup, skipped` : ''}`);
    return backupData;
  }

  /**
   * The public trash, for a backup (#1409): each `deletedPages` entry with the
   * page file it points at. A private page's trash is its store's own
   * (#1459) and travels with the store (#1387); an old `private` entry here is
   * left to that path. An entry whose file is gone is skipped — it cannot be
   * restored from the trash anyway.
   */
  private async readTrash(): Promise<TrashBackupEntry[]> {
    const out: TrashBackupEntry[] = [];
    for (const [uuid, entry] of Object.entries(this.pageIndex?.deletedPages ?? {})) {
      if (entry.location === 'private') continue;
      const base = entry.location === 'required-pages' ? this.requiredPagesDirectory : this.pagesDirectory;
      if (!base) continue;
      const file = path.join(this.getDeletedDirectory(entry.location), `${uuid}.md`);
      try {
        if (!await fs.pathExists(file)) continue;
        out.push({
          uuid,
          entry: { ...entry, deletedFrom: path.relative(base, entry.deletedFrom) },
          content: await fs.readFile(file, 'utf8')
        });
      } catch (error) {
        this.skipVanished(error, file);
      }
    }
    return out;
  }

  /**
   * Put the trash back after a restore (#1409). A uuid that is live again is
   * not trashed a second time (#1403). Every path is resolved and checked to
   * stay inside its folder — a backup is the operator's file, but its paths
   * are still data.
   */
  private async writeTrash(trash: TrashBackupEntry[] | undefined): Promise<number> {
    if (!Array.isArray(trash) || !this.pageIndex) return 0;
    let written = 0;
    for (const item of trash) {
      const { uuid, entry, content } = item;
      if (!/^[A-Za-z0-9_-]+$/.test(uuid) || entry.location === 'private') continue;
      if (this.pageIndex.pages[uuid]) continue;
      const base = entry.location === 'required-pages' ? this.requiredPagesDirectory : this.pagesDirectory;
      if (!base) continue;
      const deletedFrom = path.resolve(base, entry.deletedFrom);
      if (!deletedFrom.startsWith(path.resolve(base) + path.sep)) {
        logger.warn(`[VersioningFileProvider] Skipping trashed page ${uuid}: its path leaves ${base}`);
        continue;
      }
      try {
        const trashDir = this.getDeletedDirectory(entry.location);
        await fs.ensureDir(trashDir);
        await writeFileAtomic(path.join(trashDir, `${uuid}.md`), content, 'utf8');
        this.pageIndex.deletedPages ??= {};
        this.pageIndex.deletedPages[uuid] = { ...entry, deletedFrom };
        written++;
      } catch (error) {
        logger.error(`[VersioningFileProvider] Failed to restore trashed page ${uuid}`, error);
      }
    }
    if (written > 0) await this.savePageIndex();
    return written;
  }

  /** Configure an uninitialized instance used only to stage history and trash for a plain file provider (#3404). */
  async stageWithoutVersioningProvider(storage: VersionedRestoreStorage, backupData: BackupData, siteRestore: SiteRestoreStaging, reader?: PrivateArchiveReader): Promise<{ privateOmitted?: BackupData['privateOmitted'] }> {
    const config = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    if (!config) throw new Error('VersioningFileProvider requires ConfigurationManager');
    this.bindPageDirectories(config);
    this.pagesDirectory = storage.pagesDirectory;
    this.requiredPagesDirectory = storage.requiredPagesDirectory;
    this.encoding = storage.encoding;
    this.privateStoreLayout = storage.privateStoreLayout;
    this.pageIndexPath = config.getResolvedDataPath('ngdpbase.page.provider.versioning.indexfile', './data/page-index.json');
    return await this.stageRestore(backupData, siteRestore, reader);
  }

  /**
   * Stage a restore of pages, version histories, public trash, private vaults,
   * shared folders, public file records, and a fresh `page-index.json` (with
   * `pageCount: 0` so the next start scans the restored pages, while preserving
   * restored trash tombstones) (#3399).
   */
  override async stageRestore(
    backupData: VersioningBackupData,
    siteRestore: SiteRestoreStaging,
    reader?: PrivateArchiveReader
  ): Promise<{ privateOmitted?: VersioningBackupData['privateOmitted'] }> {
    if (!this.pagesDirectory || !this.requiredPagesDirectory) {
      throw new Error('VersioningFileProvider not initialized - directories not set');
    }
    const pagesStaged = siteRestore.stagedPathFor(this.pagesDirectory);
    const indexStaged = this.pageIndexPath ? siteRestore.stagedPathFor(this.pageIndexPath) : null;
    rmSync(pagesStaged, { recursive: true, force: true });
    if (indexStaged) rmSync(indexStaged, { force: true });
    mkdirSync(pagesStaged, { recursive: true });
    try {
      const outcome = await this.populateStagedPagesDir(pagesStaged, backupData, reader);

      // Version histories under pages/<versionsDir>
      if (Array.isArray(backupData.versions)) {
        const versionsStaged = path.join(pagesStaged, this.privateStoreLayout.versionsDir);
        for (const file of backupData.versions) {
          const target = this.resolveInside(versionsStaged, file.relativePath, 'version file');
          await fs.ensureDir(path.dirname(target));
          await writeFileAtomic(target, file.content, 'utf8');
        }
      }

      // Validate legacy requiredPagesVersions paths even though shipped required-pages is read-only (#1693)
      if (Array.isArray(backupData.requiredPagesVersions)) {
        const reqVersionsBase = this.requiredPagesVersionsDir ?? path.join(this.requiredPagesDirectory, this.privateStoreLayout.versionsDir);
        for (const file of backupData.requiredPagesVersions) {
          this.resolveInside(reqVersionsBase, file.relativePath, 'required-page version file');
        }
      }

      // Public trash (#1409): write trashed .md files into <pagesStaged>/deleted/ and collect tombstones
      const deletedPages: Record<string, DeletedPageEntry> = {};
      if (Array.isArray(backupData.trash)) {
        for (const item of backupData.trash) {
          const { uuid, entry, content } = item;
          if (typeof uuid !== 'string' || !/^[A-Za-z0-9_-]+$/.test(uuid)) {
            throw new Error(`Refusing trashed page with invalid uuid: ${String(uuid)}`);
          }
          if (entry.location === 'private') continue;
          const base = entry.location === 'required-pages' ? this.requiredPagesDirectory : this.pagesDirectory;
          const deletedFrom = this.resolveInside(base, entry.deletedFrom, 'trashed page');
          const trashDir = path.join(pagesStaged, 'deleted');
          await fs.ensureDir(trashDir);
          await writeFileAtomic(path.join(trashDir, `${uuid}.md`), content, 'utf8');
          deletedPages[uuid] = { ...entry, deletedFrom };
        }
      }

      const swaps: StagedSwap[] = [{ live: this.pagesDirectory, staged: pagesStaged }];
      if (indexStaged && this.pageIndexPath) {
        const stagedIndex: PageIndex = {
          version: '1.0.0',
          lastUpdated: new Date().toISOString(),
          pageCount: 0,
          pages: {},
          ...(Object.keys(deletedPages).length > 0 ? { deletedPages } : {})
        };
        await fs.ensureDir(path.dirname(indexStaged));
        await writeFileAtomic(indexStaged, JSON.stringify(stagedIndex, null, 2), 'utf8');
        swaps.push({ live: this.pageIndexPath, staged: indexStaged });
      }

      siteRestore.record(swaps);
      return outcome;
    } catch (err) {
      rmSync(pagesStaged, { recursive: true, force: true });
      if (indexStaged) rmSync(indexStaged, { force: true });
      throw new Error(`PageManager restore was not staged: ${(err as Error).message}`, { cause: err });
    }
  }

  /**
   * Restore pages, then write their version histories back (#1380). A backup
   * made before #1380 has no history and restores pages only.
   */
  async restore(backupData: VersioningBackupData, reader?: PrivateArchiveReader): Promise<void> {
    await super.restore(backupData, reader);
    const written = await this.writeVersionFiles(this.pagesVersionsDir, backupData.versions)
      + await this.writeVersionFiles(this.requiredPagesVersionsDir, backupData.requiredPagesVersions);
    this.versionCache.clear();
    const trashed = await this.writeTrash(backupData.trash);
    logger.info(`[VersioningFileProvider] Restored ${written} version files and ${trashed} trashed page(s)`);
  }

  /**
   * Every version file under `dir`, for a backup. Walked folder by folder,
   * not with one recursive `readdir`, which fails whole when any page's
   * folder goes away mid-walk (#1563): a page deleted while the site is
   * backed up has its folder or files skipped and counted (`skipVanished`).
   * Any other error fails the backup.
   */
  private async readVersionFiles(dir: string | null): Promise<VersionBackupFile[]> {
    if (!dir || !(await fs.pathExists(dir))) return [];
    const files: VersionBackupFile[] = [];
    const walk = async (current: string): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = await fs.readdir(current, { withFileTypes: true });
      } catch (error) {
        if (current === dir) throw error;
        this.skipVanished(error, current);
        return;
      }
      for (const entry of entries) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
          continue;
        }
        if (!entry.isFile() || entry.name.startsWith('.')) continue;
        try {
          const content = await fs.readFile(full, 'utf8');
          files.push({ relativePath: path.relative(dir, full), content, size: Buffer.byteLength(content, 'utf8') });
        } catch (error) {
          this.skipVanished(error, full);
        }
      }
    };
    await walk(dir);
    return files;
  }

  private async writeVersionFiles(dir: string | null, files: VersionBackupFile[] | undefined): Promise<number> {
    if (!dir || !Array.isArray(files)) return 0;
    let written = 0;
    for (const file of files) {
      const target = path.resolve(dir, file.relativePath);
      if (!target.startsWith(path.resolve(dir) + path.sep)) {
        logger.warn(`[VersioningFileProvider] Skipping version file outside ${dir}: ${file.relativePath}`);
        continue;
      }
      try {
        await fs.ensureDir(path.dirname(target));
        await writeFileAtomic(target, file.content, 'utf8');
        written++;
      } catch (error) {
        logger.error(`[VersioningFileProvider] Failed to restore version file: ${file.relativePath}`, error);
      }
    }
    return written;
  }

  /**
   * Get provider information
   * @returns Provider metadata
   */
  getProviderInfo(): ProviderInfo {
    return {
      name: 'VersioningFileProvider',
      version: '1.0.0',
      description: 'File storage with version history and delta storage',
      features: [
        'uuid-indexing',
        'title-indexing',
        'plural-matching',
        'dual-storage',
        'case-insensitive-lookup',
        'version-history',
        'delta-storage',
        'compression',
        'page-index',
        'version-purging'
      ]
    };
  }
}

export async function stageVersionedPages(storage: VersionedRestoreStorage, backupData: BackupData, siteRestore: SiteRestoreStaging, reader?: PrivateArchiveReader): Promise<{ privateOmitted?: BackupData['privateOmitted'] }> {
  const provider = new VersioningFileProvider(storage.engine);
  return await provider.stageWithoutVersioningProvider(storage, backupData, siteRestore, reader);
}

export default VersioningFileProvider;

