import BasePageProvider, { WikiEngine, ProviderInfo } from './BasePageProvider.js';
import { PageTitleConflictError } from '../utils/pageTitleConflict.js';
import type { ActorContext } from '../context/ActorContext.js';
import {
  isPrivateStoreAttachmentsRel,
  isUnderPrivateRoot,
  LEGACY_PRIVATE_ROOT,
  formatPrivatePageName,
  isSafePathSegment,
  isSharedFolderOwner,
  isValidStoreId,
  parsePrivatePageName,
  parsePrivatePageRel,
  privatePageFilePath,
  privateUserIndexPath,
  privateUserDir,
  resolvePrivateStoreLayout,
  storePageIndexPath,
  type PrivatePageName
} from '../utils/privateStorePath.js';
import { collectUser, listPrivateOwners } from '../utils/privateStoreTakeout.js';
import { kindIsSealed, storeDirectoryIsEncrypted } from '../utils/privateStoreMeta.js';
import type { SavedPage, StoreFileLocation, StorePageEntry, PrivateStorePageRef, PrivateStorePageInfoList } from '../types/Provider.js';
import {
  PLAIN_FILE_IO,
  privateStoreIdsOf,
  storeFileIO,
  storeFileIOForPath,
  vaultMustBeSealed,
  vaultOfFile,
  type StoreFileIO
} from '../utils/privateStoreFiles.js';
import { isSealedBytes } from '../utils/privateStoreCrypto.js';
import type { StoreSearchDocument } from '../utils/storeSearchIndex.js';
import { FILE_BYTES_EXT, FILE_RECORD_EXT, listFileRecordIds, listFileRecords, readFileRecord, updateFileRecord, readFileRecordMetadata, readFileRecordBytes, removeFileRecord, writeFileRecord, type FileRecordChange, type FileRecordInput, type RecordListEntry } from '../utils/fileRecords.js';
import { migrateLegacyPrivatePages } from '../utils/migrateLegacyPrivatePages.js';
import { moveVaultRoot } from '../utils/moveVaultRoot.js';
import { userIndexFor } from '../utils/privateStoreUnlock.js';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import fs from 'fs-extra';
import path from 'path';
import type { BackupArchiveTarget, BackupPartRecord, SiteRestoreStaging, StagedRestoreAtStart } from '../managers/BaseManager.js';
import matter from 'gray-matter';
import { v4 as uuidv4 } from 'uuid';
import logger from '../utils/logger.js';
import { vanishedDuringBackup, vanishedNote, writeTreeArchive } from '../utils/treeArchive.js';
import { isSystemError } from '../utils/backupFolder.js';
import { extractPrivateArchive, placePrivateFile, privateFilePrefix, removePrivateRestoreLeftovers, removePrivateRestoreScratch, type ExtractedPrivateArchive, type PrivateArchiveReader } from './privateStoreBackup.js';
import { writeFileAtomic } from '../utils/atomicWrite.js';
import { parsePageFrontmatter, namesAsText } from '../utils/pageFrontmatter.js';
import PageNameMatcher from '../utils/PageNameMatcher.js';
import { isUuid } from '../types/guards.js';
import { WikiPage, PageFrontmatter, PageInfo, PageSaveOptions, PageListOptions } from '../types/index.js';
import type { RecentChangesOptions, RecentChangeEntry, ReidentifyPageResult } from '../types/Provider.js';
import type ConfigurationManager from '../managers/ConfigurationManager.js';
import type ValidationManager from '../managers/ValidationManager.js';
import { installCompletePath } from '../utils/configFiles.js';
import type IdentityManager from '../managers/IdentityManager.js';
import { systemContext } from '../context/bootActions.js';
import { IDENTITY_ID_PREFIX, ORPHAN_PREFIX } from '../utils/username.js';
import { rewriteFrontmatterFields } from '../utils/frontmatterFieldRewrite.js';
import { KeyedSerial } from '../utils/keyedSerial.js';

/**
 * Page cache info (internal)
 */
interface PageCacheInfo {
  title: string;
  uuid: string;
  filePath: string;
  metadata: PageFrontmatter;
  /**
   * The page lives in a private store and was found in that store's own index
   * (#1456) — never cached in, or looked up through, the process caches.
   */
  fromStore?: { owner: string; store: string };
}

/**
 * Backup data structure
 */
export interface BackupData {
  providerName: string;
  version: string;
  timestamp: string;
  encoding: string;
  pages: Array<{
    relativePath: string;
    content: string;
    size: number;
  }>;
  requiredPages: Array<{
    relativePath: string;
    content: string;
    size: number;
  }>;
  /**
   * Private stores, as bytes (#1387).
   *
   * A private store is NEVER walked with the pages above: its files are
   * ciphertext when the store is sealed, and `pages` holds decoded text, which
   * would replace every byte that is not valid UTF-8 with U+FFFD and leave a
   * file that still looks like a file and never decrypts again. These are
   * base64 so they survive the JSON document exactly as they sit on disk —
   * ciphertext stays ciphertext, and restoring needs no key, so a backup runs
   * as a job and an administrator never becomes a keyholder.
   *
   * `relativePath` is relative to the pages directory and therefore begins
   * with the private root, e.g. `private/molly/vault/uuid-1.md`.
   */
  privateFiles?: Array<{
    relativePath: string;
    /** The file's bytes, base64. */
    base64: string;
    size: number;
    mtime: string;
  }>;
  /**
   * The public space's file records and their bytes (#3273): `{uuid}.file` and
   * `{uuid}.bin` in the pages folder, as base64 bytes (a file's bytes are not
   * text, and `pages` holds decoded text). A vault's files travel in
   * `privateFiles`. Absent from a backup that holds none.
   */
  publicFiles?: Array<{
    /** A bare file name in the pages folder. */
    name: string;
    base64: string;
    size: number;
  }>;
  /** Private stores streamed into an archive beside the backup document (#3403). Entries are relative to the private root. */
  privateArchive?: BackupPartRecord;
  /** Private-store entries the streamed archive left out; PageManager passes them on as warnings (#3403). */
  privateWarnings?: string[];
  /**
   * Set when the private tree was too large to carry and was left out. A
   * backup that silently omitted it is the failure this whole field exists to
   * end, so its absence is always stated rather than implied.
   */
  privateOmitted?: {
    reason: string;
    bytes: number;
    files: number;
  };
  statistics: {
    totalPages: number;
    totalSize: number;
    /** Files and folders deleted while the backup read them (#1563): skipped, not missing. */
    vanished?: number;
  };
}

/**
 * FileSystemProvider - Markdown file-based page storage provider
 *
 * Implements page storage using filesystem with YAML frontmatter metadata.
 * Pages are stored as .md files in configurable directories with UUID-based
 * filenames for reliable identification.
 *
 * Key features:
 * - UUID-based file naming for reliable page identity
 * - Title-based lookup with case-insensitive matching
 * - Plural name matching support (e.g., "Page" matches "Pages")
 * - Dual storage locations (regular pages and required/system pages)
 * - In-memory caching with multiple lookup indexes
 * - Gray-matter for frontmatter parsing
 * - Configurable encoding support
 *
 * Configuration keys (all lowercase):
 * - ngdpbase.page.provider.filesystem.storagedir - Main pages directory (getResolvedDataPath)
 * - ngdpbase.page.provider.filesystem.requiredpagesdir - Required pages directory
 * - ngdpbase.system-category - each entry's storageLocation.privatestore names the vault folder (#1504)
 * - ngdpbase.page.provider.filesystem.encoding - File encoding (default: utf-8)
 * - ngdpbase.translator-reader.match-english-plurals - Enable plural matching
 *
 * @class FileSystemProvider
 * @extends BasePageProvider
 *
 * @see {@link BasePageProvider} for base interface
 * @see {@link PageManager} for usage
 */
class FileSystemProvider extends BasePageProvider {
  /** Path to regular pages directory */
  protected pagesDirectory: string | null;

  /** Path to required pages directory */
  protected requiredPagesDirectory: string | null;

  /** File encoding */
  protected encoding: BufferEncoding;

  /** Main page cache (keyed by title) */
  protected pageCache: Map<string, PageCacheInfo>;

  /** Title index (lowercase title -> canonical title) */
  protected titleIndex: Map<string, string>;

  /** UUID index (UUID -> canonical title) */
  protected uuidIndex: Map<string, string>;
  /** #3307: the ids of the public file records (`{uuid}.file` in the pages directory), from the page walk's listing; no record is opened. */
  private publicFileRecordIds = new Set<string>();

  /** Slug index (slug -> canonical title) */
  protected slugIndex: Map<string, string>;

  /** Page name matcher for fuzzy/plural matching */
  protected pageNameMatcher: PageNameMatcher | null;

  /** Content cache (title -> parsed content without frontmatter) */
  protected contentCache: Map<string, string>;

  /**
   * How many {@link refreshPageList} runs are rebuilding the indexes. While one
   * is, a miss is not fuzzy-matched: the indexes are part-built, so every
   * lookup of a page not yet re-read would scan every title.
   */
  private refreshesInFlight = 0;

  /** Whether installation is complete (required-pages should not be used after install) */
  public installationComplete: boolean;

  /** Prevents FileSystemProvider.initialize() from re-applying a staged restore already applied by a subclass (#3399). */
  protected stagedAppliedThisStart = false;

  /**
   * Creates a new FileSystemProvider instance
   *
   * @constructor
   * @param {WikiEngine} engine - The wiki engine instance
   */
  constructor(engine: WikiEngine) {
    super(engine);
    this.pagesDirectory = null;
    this.requiredPagesDirectory = null;
    this.installationComplete = false; // Will be set during initialize()
    this.encoding = 'utf-8';
    this.pageCache = new Map();
    this.titleIndex = new Map();
    this.uuidIndex = new Map();
    this.slugIndex = new Map();
    this.contentCache = new Map();
    this.pageNameMatcher = null;
  }

  /**
   * Initialize the provider by reading configuration and caching pages
   *
   * Loads all pages from both directories into memory for fast lookup.
   * All configuration access goes through ConfigurationManager (ALL LOWERCASE).
   *
   * @async
   * @returns {Promise<void>}
   * @throws {Error} If ConfigurationManager is not available
   */
  async initialize(): Promise<void> {
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    if (!configManager) {
      throw new Error('FileSystemProvider requires ConfigurationManager');
    }

    // Get directory configuration (ALL LOWERCASE with provider-specific keys)
    // pagesDirectory uses getResolvedDataPath to support INSTANCE_DATA_FOLDER
    this.pagesDirectory = configManager.getResolvedDataPath(
      'ngdpbase.page.provider.filesystem.storagedir',
      './data/pages'
    );

    // requiredPagesDirectory is NOT under data folder, resolve manually
    const reqCfgPath = configManager.getProperty(
      'ngdpbase.page.provider.filesystem.requiredpagesdir',
      './required-pages'
    ) as string;
    this.requiredPagesDirectory = path.isAbsolute(reqCfgPath) ? reqCfgPath : path.join(process.cwd(), reqCfgPath);

    // Get encoding configuration (ALL LOWERCASE)
    this.encoding = configManager.getProperty(
      'ngdpbase.page.provider.filesystem.encoding',
      'utf-8'
    ) as BufferEncoding;

    this.applyPrivateStoreLayout(configManager);

    // Initialize PageNameMatcher with plural matching and CamelCase config
    const matchEnglishPlurals = configManager.getProperty('ngdpbase.translator-reader.match-english-plurals', true) as boolean;
    const matchCamelCase = configManager.getProperty('ngdpbase.translator-reader.camel-case-links', false) as boolean;
    this.pageNameMatcher = new PageNameMatcher(matchEnglishPlurals, matchCamelCase);
    logger.info(`[FileSystemProvider] Plural matching: ${matchEnglishPlurals ? 'enabled' : 'disabled'}, CamelCase matching: ${matchCamelCase ? 'enabled' : 'disabled'}`);

    // Check installation status via .install-complete file (not config)
    const installCompleteFile = installCompletePath(configManager.getInstanceDataFolder());
    this.installationComplete = await fs.pathExists(installCompleteFile);
    logger.info(`[FileSystemProvider] Installation complete: ${this.installationComplete}`);

    // #3399: apply any staged site restore for PageManager before reading or touching pagesDirectory.
    if (!this.stagedAppliedThisStart) {
      // A versioned backup also stages the page index, which holds the trash (#3404).
      const indexPath = configManager.getResolvedDataPath(
        'ngdpbase.page.provider.versioning.indexfile',
        './data/page-index.json'
      );
      await this.applyStagedPagesAtStart(indexPath ? [indexPath] : []);
    }

    // Ensure directories exist
    await fs.ensureDir(this.pagesDirectory);
    logger.info(`[FileSystemProvider] Page directory: ${this.pagesDirectory}`);

    await moveVaultRoot(this.pagesDirectory, this.privateStoreLayout);
    await migrateLegacyPrivatePages(this.pagesDirectory, this.privateStoreLayout);
    await this.listPrivatePagesInStores();

    // Load all pages into cache
    await this.refreshPageList();

    this.initialized = true;
    logger.info(`[FileSystemProvider] Initialized with ${this.pageCache.size} pages.`);
  }

  /**
   * A `.md` under the private root is a page only at a store layout the
   * helpers recognise (`{privateroot}/{user}/{store}/{uuid}.md`, or the legacy
   * `{privateroot}/{user}/{uuid}.md`, with valid names). Anything else there —
   * a subfolder, a store folder that is not a valid store id — is skipped.
   * It must never fall through to being indexed as a public page.
   */
  /**
   * The store a page file sits in, read from its path; `undefined` when the
   * path is not a private store page.
   */
  protected privateStoreOf(filePath: string | undefined): string | undefined {
    if (!filePath || !this.pagesDirectory) return undefined;
    return parsePrivatePageRel(
      path.relative(this.pagesDirectory, filePath).split(path.sep),
      this.privateStoreLayout
    )?.store;
  }

  /**
   * How this caller reads and writes `file`: sealed with the store DEK when the
   * file sits in an encrypted store, refused when that DEK is not in the
   * caller's context, plain otherwise (#1415).
   */
  protected fileIOFor(ctx: ActorContext | undefined, file: string): Promise<StoreFileIO> {
    if (!this.pagesDirectory) return Promise.resolve(PLAIN_FILE_IO);
    return storeFileIOForPath(ctx, {
      pagesDirectory: this.pagesDirectory,
      file,
      layout: this.privateStoreLayout
    });
  }

  private isScannablePageFile(filePath: string): boolean {
    if (!this.pagesDirectory) return true;
    const rel = path.relative(this.pagesDirectory, filePath).split(path.sep);
    if (!isUnderPrivateRoot(rel, this.privateStoreLayout)) return true;
    if (parsePrivatePageRel(rel, this.privateStoreLayout)) return true;
    logger.warn(`[FileSystemProvider] Skipping ${filePath}: under the private root but not at a store page path`);
    return false;
  }


  /**
   * Reads all .md files from the pages directory (and required-pages during installation)
   * and populates the page cache with multiple indexes.
   *
   * After installation is complete, only pages from the main pages directory are loaded.
   * The required-pages directory is only used during installation to seed the wiki.
   */
  async refreshPageList(): Promise<void> {
    this.refreshesInFlight++;
    try {
      await this.rebuildPageList();
    } finally {
      this.refreshesInFlight--;
    }
  }

  private async rebuildPageList(): Promise<void> {
    this.pageCache.clear();
    this.titleIndex.clear();
    this.uuidIndex.clear();
    this.slugIndex.clear();
    this.contentCache.clear();

    if (!this.pagesDirectory || !this.requiredPagesDirectory) {
      throw new Error('FileSystemProvider not initialized - directories not set');
    }

    // #1405: only the page store. The shipped required-pages folder is a source
    // that PageManager seeds from at the end of start-up; listing it here served
    // pages the site has no copy of, before install and after a deletion.
    const allFiles = await this.walkDir(this.pagesDirectory);

    const publicRecords = new Set<string>();
    const pagesRoot = path.resolve(this.pagesDirectory);
    for (const f of allFiles) {
      if (!f.endsWith(FILE_RECORD_EXT) || path.resolve(path.dirname(f)) !== pagesRoot) continue;
      const id = path.basename(f, FILE_RECORD_EXT);
      if (isUuid(id)) publicRecords.add(id);
    }
    this.publicFileRecordIds = publicRecords;

    const mdFiles = allFiles.filter(f => f.toLowerCase().endsWith('.md'))
      .filter(f => this.isScannablePageFile(f));

    for (const filePath of mdFiles) {
      try {
        const fileContent = await fs.readFile(filePath, this.encoding);
        // #1381: names come back as the text written (`title: true` is 'true')
        const { data, content } = parsePageFrontmatter(fileContent);
        const metadata = data as unknown as PageFrontmatter;
        const title = metadata.title != null ? String(metadata.title).trim() : '';
        const uuid = (metadata.uuid) || path.basename(filePath, '.md');

        if (!title) {
          logger.warn(`[FileSystemProvider] Skipping file with no title in frontmatter: ${filePath}`);
          continue;
        }

        // Detect duplicate titles (first entry wins)
        const existingTitleKey = this.titleIndex.get(title.toLowerCase());
        if (existingTitleKey) {
          const existingInfo = this.pageCache.get(existingTitleKey);
          logger.warn(`[FileSystemProvider] Duplicate title "${title}" in ${path.basename(filePath)} (UUID: ${uuid}) — already indexed from ${existingInfo ? path.basename(existingInfo.filePath) : 'unknown'} (UUID: ${existingInfo?.uuid || 'unknown'}). Skipping duplicate.`);
          continue;
        }

        // Detect duplicate UUIDs (first entry wins)
        if (uuid && this.uuidIndex.has(uuid)) {
          const existingTitle = this.uuidIndex.get(uuid);
          logger.warn(`[FileSystemProvider] Duplicate UUID "${uuid}" in ${path.basename(filePath)} (title: "${title}") — already indexed for "${existingTitle}". Skipping duplicate.`);
          continue;
        }

        const pageInfo: PageCacheInfo = {
          title,
          uuid,
          filePath,
          metadata
        };

        // Use title as the canonical key for the main cache
        const canonicalKey = title;
        this.pageCache.set(canonicalKey, pageInfo);

        // Cache the content (already parsed, no extra cost)
        this.contentCache.set(canonicalKey, content);

        // Build lookup indexes
        this.titleIndex.set(title.toLowerCase(), canonicalKey);
        if (uuid) {
          this.uuidIndex.set(uuid, canonicalKey);
        }
        const slug = metadata.slug;
        if (slug) {
          this.slugIndex.set(String(slug).toLowerCase(), canonicalKey);
        }

      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        logger.error(`[FileSystemProvider] Failed to process page file: ${filePath}`, { error: errorMessage });
      }
    }
    logger.info(`[FileSystemProvider] Indexing complete. Found ${this.pageCache.size} valid pages.`);
  }

  /**
   * Recursively walk directory tree and return all file paths
   * @param {string} dir - Directory to walk
   * @returns {Promise<string[]>} Array of absolute file paths
   * @private
   */
  private async walkDir(dir: string, backup = false, root = dir): Promise<string[]> {
    const out: string[] = [];
    try {
      let entries: fs.Dirent[];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (error) {
        // #1563: for a backup, a folder deleted since its parent was listed is
        // skipped and counted; the root missing, or any other error, fails it.
        if (!backup || dir === root) throw error;
        this.skipVanished(error, dir);
        return out;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name.startsWith('.')) continue; // Skip hidden dirs
          if (entry.name === this.privateStoreLayout.versionsDir) continue; // Skip version snapshot dirs
          // #947: soft-deleted pages are relocated here. They MUST stay out of
          // the scan — this walk is what rebuilds the caches on every boot, so
          // a tombstoned file left in place would silently resurrect itself on
          // the next restart, index flag or not.
          if (entry.name === this.privateStoreLayout.deletedDir) continue;
          // #1456: private stores are self-contained — their pages are listed in
          // each store's own index, never in the process caches or the global
          // index, so the private root is not walked at all.
          if (this.pagesDirectory && dir === this.pagesDirectory && entry.name === this.privateStoreLayout.privateRoot) continue;
          // #1506: a `private/` folder left beside `vaults/` (the move refuses to
          // merge the two) still holds private pages; it must never be walked as public.
          if (this.pagesDirectory && dir === this.pagesDirectory && entry.name === LEGACY_PRIVATE_ROOT) continue;
          // #1386: a store's files are attachments, never pages — an uploaded
          // `{sha256}.md` there must not scan as a page.
          if (this.pagesDirectory && isPrivateStoreAttachmentsRel(
            path.relative(this.pagesDirectory, full).split(path.sep),
            this.privateStoreLayout
          )) continue;
          // #1385: sealed store trees stay out of the process cache and global index.
          if (await storeDirectoryIsEncrypted(full, this.privateStoreLayout.files.storemeta)) continue;
          out.push(...(await this.walkDir(full, backup, root)));
        } else if (entry.isFile()) {
          out.push(full);
        }
      }
    } catch (error) {
      if (backup) throw error;
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`[FileSystemProvider] Failed to walk directory: ${dir}`, { error: errorMessage });
    }
    return out;
  }

  /**
   * Resolve a page identifier (UUID, slug, or title) to page info
   * Tries multiple strategies:
   * 1. UUID index lookup
   * 2. Slug index lookup (URL-friendly identifiers)
   * 3. Title index (case-insensitive exact match)
   * 4. Fuzzy matching with plurals (if enabled)
   *
   * @param {string} identifier - Page UUID, slug, or title
   * @returns {PageCacheInfo|null} Page info or null if not found
   * @private
   */
  protected resolvePageInfo(identifier: string, ctx?: ActorContext): PageCacheInfo | null {
    if (!identifier || typeof identifier !== 'string') return null;

    // #1456: a private page is named by its path and found in its store's own
    // index. A plain title is always a public page.
    const privateName = parsePrivatePageName(identifier);
    if (privateName) return this.resolvePrivatePageInfo(privateName, ctx);

    // 1. Try UUID index first
    let canonicalKey = this.uuidIndex.get(identifier);
    if (canonicalKey) {
      return this.pageCache.get(canonicalKey) || null;
    }

    // 2. Try slug index (URL-friendly identifiers like "my-page-name")
    canonicalKey = this.slugIndex.get(identifier.toLowerCase());
    if (canonicalKey) {
      return this.pageCache.get(canonicalKey) || null;
    }

    // 3. Try title index (case-insensitive exact match)
    canonicalKey = this.titleIndex.get(identifier.toLowerCase());
    if (canonicalKey) {
      return this.pageCache.get(canonicalKey) || null;
    }

    // 4. Try fuzzy matching with plurals if enabled. It reads every title, so a
    // UUID (never a title's plural) does not get it, and nor does any lookup
    // while refreshPageList is rebuilding the indexes: a listing that looks up
    // each page would then do work proportional to the page set per page.
    // (`String()` keeps the guard from narrowing `identifier` to never below.)
    if (this.pageNameMatcher && !isUuid(String(identifier)) && this.refreshesInFlight === 0) {
      const allTitles = Array.from(this.pageCache.values()).map(info => info.title);
      const matchedTitle = this.pageNameMatcher.findMatch(identifier, allTitles);
      if (matchedTitle) {
        canonicalKey = this.titleIndex.get(matchedTitle.toLowerCase());
        if (canonicalKey) {
          logger.info(`[FileSystemProvider] Fuzzy match: '${identifier}' -> '${matchedTitle}'`);
          return this.pageCache.get(canonicalKey) || null;
        }
      }
    }

    return null;
  }

  /**
   * A private page from its store's own index (#1456), read as `ctx` may: an
   * encrypted store whose key `ctx` does not hold yields nothing. Access is not
   * decided here — the page door and the PIP decide who may act on it.
   */
  private resolvePrivatePageInfo(name: PrivatePageName, ctx?: ActorContext): PageCacheInfo | null {
    if (!this.pagesDirectory) return null;
    const pages = this.readStorePagesSync(this.pagesDirectory, name.owner, name.store, ctx);
    if (!pages) return null;
    const entry = BasePageProvider.findInStorePages(pages, name.title);
    if (!entry) return null;
    return {
      title: entry.title,
      uuid: entry.uuid,
      filePath: privatePageFilePath(this.pagesDirectory, name.owner, entry.filename ?? entry.uuid, name.store, this.privateStoreLayout),
      metadata: {
        title: entry.title,
        uuid: entry.uuid,
        private: true,
        author: entry.author ?? name.owner,
        ...(entry.created ? { created: entry.created } : {}),
        ...(entry.slug ? { slug: entry.slug } : {})
      } as PageFrontmatter,
      fromStore: { owner: name.owner, store: name.store }
    };
  }

  /**
   * Get page content and metadata together
   * @param {string} identifier - Page UUID or title
   * @returns {Promise<WikiPage|null>}
   */
  async getPage(identifier: string, ctx: ActorContext): Promise<WikiPage | null> {
    const info = this.resolvePageInfo(identifier, ctx);
    if (!info) {
      return null;
    }

    // Check content cache first (populated during initialization). A store
    // page is never in it — and its title may equal a public page's (#1456).
    const cachedContent = info.fromStore ? undefined : this.contentCache.get(info.title);
    if (cachedContent !== undefined) {
      return {
        content: cachedContent,
        metadata: info.metadata,
        title: info.title,
        uuid: info.uuid,
        filePath: info.filePath
      };
    }

    // Fallback to disk read (for pages added after initialization)
    try {
      const io = await this.fileIOFor(ctx, info.filePath);
      const fullContent = await io.readText(info.filePath, this.encoding);
      const { content, data: metadata } = parsePageFrontmatter(fullContent);

      if (!info.fromStore) {
        // Update caches for future requests — store full metadata so subsequent
        // getPage() calls (e.g. AJAX metadata requests) return complete frontmatter
        // instead of the stub { title, uuid } populated during fast-init.
        this.contentCache.set(info.title, content);
        this.pageCache.set(info.title, { ...info, metadata: metadata as PageFrontmatter });
      }

      return {
        content,
        metadata: metadata as PageFrontmatter,
        title: info.title,
        uuid: info.uuid,
        filePath: info.filePath
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`[FileSystemProvider] Failed to read page: ${identifier}`, { error: errorMessage });
      return null;
    }
  }

  /**
   * Get a page by its UUID (delegates to getPage — resolvePageInfo checks uuidIndex first)
   */
  async getPageByUUID(uuid: string, ctx: ActorContext): Promise<WikiPage | null> {
    return this.getPage(uuid, ctx);
  }

  /**
   * Get a page by its slug (delegates to getPage — resolvePageInfo checks slugIndex)
   */
  async getPageBySlug(slug: string, ctx: ActorContext): Promise<WikiPage | null> {
    return this.getPage(slug, ctx);
  }

  /**
   * Read the literal raw file content for a page — frontmatter YAML + body
   * markdown together, exactly as it appears on disk. Used by the admin
   * "Edit raw" UI (#689) to recover pages whose frontmatter is corrupted
   * in ways that the normal getPage() path sanitises or normalises away.
   * Returns null when the page is unknown (no page-index entry).
   */
  async getRawFile(identifier: string, ctx: ActorContext): Promise<{ filePath: string; content: string } | null> {
    const info = this.resolvePageInfo(identifier, ctx);
    if (!info) return null;
    try {
      const io = await this.fileIOFor(ctx, info.filePath);
      const content = await io.readText(info.filePath, this.encoding);
      return { filePath: info.filePath, content };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`[FileSystemProvider] Failed to read raw file: ${identifier}`, { error: errorMessage });
      return null;
    }
  }

  /**
   * Retrieves the raw markdown content of a page (without frontmatter).
   * @param {string} identifier - Page UUID or title
   * @returns {Promise<string>} The raw markdown content without frontmatter
   */
  async getPageContent(identifier: string, ctx: ActorContext): Promise<string> {
    const info = this.resolvePageInfo(identifier, ctx);
    if (!info) {
      logger.warn(`[FileSystemProvider] Not found: ${identifier}`);
      throw new Error(`Page '${identifier}' not found.`);
    }

    // Check content cache first — never for a store page (#1456)
    const cachedContent = info.fromStore ? undefined : this.contentCache.get(info.title);
    if (cachedContent !== undefined) {
      logger.info(`[FileSystemProvider] Loaded ${info.title} from cache (${cachedContent.length} bytes)`);
      return cachedContent;
    }

    // Fallback to disk read
    try {
      const io = await this.fileIOFor(ctx, info.filePath);
      const fullContent = await io.readText(info.filePath, this.encoding);
      const { content } = matter(fullContent, {});

      if (!info.fromStore) {
        this.contentCache.set(info.title, content);
      }

      // #1461: a store page is logged by its uuid — its title is its owner's.
      logger.info(`[FileSystemProvider] Loaded ${info.fromStore ? info.uuid : info.title} from ${path.basename(info.filePath)} (${content.length} bytes)`);
      return content;
    } catch (err: unknown) {
      if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        // File not found at expected path — stale cache entry (e.g. from fast init
        // using an incorrect path for a legacy page). Treat as page not found so the
        // caller can handle it gracefully rather than rendering a 500 error.
        logger.warn(`[FileSystemProvider] Page file missing (stale cache path?): ${info.fromStore ? info.uuid : info.title} at ${info.filePath}`);
        throw new Error(`Page '${identifier}' not found.`, { cause: err });
      }
      throw err;
    }
  }

  /**
   * Retrieves the metadata (frontmatter) for a given page.
   * @param {string} identifier - Page UUID or title
   * @returns {Promise<PageFrontmatter|null>} The page metadata, or null if not found
   */
  async getPageMetadata(identifier: string, ctx: ActorContext): Promise<PageFrontmatter | null> {
    const info = this.resolvePageInfo(identifier, ctx);
    if (!info) return null;
    // A store page's full frontmatter is in its file, not in any cache (#1456).
    if (info.fromStore) return (await this.getPage(identifier, ctx))?.metadata ?? info.metadata;
    return info.metadata;
  }

  /**
   * Resolve the on-disk file path for a page given its uuid, location, and optional creator.
   * Private pages are stored at: {pagesDirectory}/{privateroot}/{creator}/{store}/{uuid}.md
   * All other pages are stored at: {pagesDirectory}/{uuid}.md
   *
   * @param {string} uuid - Page UUID
   * @param {string} location - Storage location ('pages', 'required-pages', or 'private')
   * @param {string} [creator] - Username of the page creator (required when location === 'private')
   * @param {string} [store] - Private store id; defaults to `default` (#1383)
   * @returns {string} Absolute path to the page file
   */
  private resolvePageFilePath(uuid: string, location: string, creator?: string, store?: string): string {
    if (location === 'private' && creator && this.pagesDirectory) {
      return privatePageFilePath(
        this.pagesDirectory,
        creator,
        uuid,
        store ?? this.privateStoreLayout.defaultStoreId,
        this.privateStoreLayout
      );
    }
    return path.join(this.pagesDirectory || '', `${uuid}.md`);
  }

  invalidatePageCache(identifier: string): string | null {
    // Resolve title from UUID, slug, or direct title lookup
    const byUuid  = this.uuidIndex.get(identifier);
    const bySlug  = this.slugIndex.get(identifier);
    // Fall back to identifier as title only if it exists in pageCache (i.e. it IS a title)
    const resolvedTitle = byUuid ?? bySlug ?? (this.pageCache.has(identifier) ? identifier : null);

    if (!resolvedTitle) return null;

    // Only evict contentCache — pageCache stores the file path and must NOT be
    // removed here. Deleting from pageCache makes resolvePageInfo() return null,
    // causing a 404 on the next request even though the file is still on disk.
    const hadEntry = this.contentCache.has(resolvedTitle);
    this.contentCache.delete(resolvedTitle);
    if (hadEntry) logger.info(`[FileSystemProvider] Evicted page cache: ${resolvedTitle}`);
    // Always return the resolved title so PageManager can clear the rendered HTML
    // cache even when contentCache was already evicted (e.g. second mutation in a row).
    return resolvedTitle;
  }

  getPageUUID(identifier: string, ctx: ActorContext): string | null {
    return this.resolvePageInfo(identifier, ctx)?.uuid ?? null;
  }

  /**
   * Saves content to a wiki page, creating it if it doesn't exist.
   * Determines storage location based on system-category metadata.
   *
   * @param {string} pageName - The name of the page
   * @param {string} content - The new markdown content
   * @param {Partial<PageFrontmatter>} metadata - The metadata to save in the frontmatter
   * @param ctx - Who is writing (#1179/#1382): a private store's keys are reached through it
   * @param {PageSaveOptions} options - Save options
   * @returns {Promise<void>}
   */
  async savePage(
    pageName: string,
    content: string,
    metadata: Partial<PageFrontmatter> = {},
    ctx: ActorContext,
    options?: PageSaveOptions
  ): Promise<SavedPage> {
    // #1381: a caller may hand over metadata parsed with YAML's own types — a
    // boolean or Date title would reach toLowerCase() below and throw.
    metadata = namesAsText({ ...metadata });
    // #1456: a private page is named by its path; resolving through the
    // caller's context finds it in its store's own index (sealed ones included)
    // so it is saved in place rather than duplicated under a new UUID.
    // #1505: a page moving to another vault is found where it is now.
    const oldPageInfo = options?.moveFrom
      ? this.resolvePageInfo(options.moveFrom, ctx)
      : this.resolvePageInfo(pageName, ctx);
    const uuid = metadata.uuid || oldPageInfo?.uuid || uuidv4();

    if (!this.pagesDirectory || !this.requiredPagesDirectory) {
      throw new Error('FileSystemProvider not initialized - directories not set');
    }

    // A system-category with no storageLocation is never stored on the site:
    // its pages live in the repository's docs/ (#1503)
    const systemCategory = String(metadata['system-category'] ?? 'general');
    const validationManager = this.engine.getManager<ValidationManager>('ValidationManager');
    if (validationManager?.getCategoryStored(systemCategory) === 'none') {
      throw new Error(`Cannot save page with system-category '${systemCategory}' - its pages live in the repository's docs/ folder and are not stored on the site`);
    }

    // Resolve file path — private pages go under storagedir/{privateroot}/{creator}/{store}/{uuid}.md
    //
    // #802 Slice 4: `private:true` is the sole routing signal. The legacy
    // `system-location:'private'` storage hint was retired after the second
    // migration pass stripped it from every page on disk.
    const md = metadata as Record<string, unknown>;
    // #1456: a save to a private name keeps the page private unless the
    // Private box was unticked (a move to the public space); a save to a plain
    // name is public unless the box was ticked (a move into the author's
    // default store). The owner is the path's, never frontmatter's.
    const privateName = parsePrivatePageName(pageName);
    const placement = this.privatePlacement(pageName, md, uuid, oldPageInfo, ctx, options?.moveFrom, await this.authorUsername(md.author));
    const isPrivate = placement !== null;
    const pageCreator = placement?.owner;
    const pageStore = placement?.store;
    // #1384: encrypt-on write uses the session DEK from the process bag.
    if (isPrivate && pageCreator && pageStore) {
      await this.assertPrivateStoreWritable(ctx, this.pagesDirectory, pageCreator, pageStore);
    }
    // #1415: the page file is written through its store's I/O, so a page in an
    // encrypted store is ciphertext at rest — frontmatter and body alike.
    const io = isPrivate && pageCreator && pageStore
      ? await storeFileIO(ctx, {
        pagesDirectory: this.pagesDirectory,
        owner: pageCreator,
        store: pageStore,
        layout: this.privateStoreLayout
      })
      : PLAIN_FILE_IO;
    const sealed = io.sealed;

    const filePath = this.resolvePageFilePath(
      uuid,
      isPrivate ? 'private' : 'pages',
      pageCreator,
      pageStore
    );
    await fs.ensureDir(path.dirname(filePath));

    const now = (options?.preserveLastModified && metadata.lastModified)
      ? metadata.lastModified
      : new Date().toISOString();
    // Use metadata.title if provided (for renames), otherwise the page's name
    const finalTitle = metadata.title || privateName?.title || pageName;
    const storeLocation: StoreFileLocation | null = isPrivate && pageCreator && pageStore
      ? { owner: pageCreator, store: pageStore, io }
      : null;

    // A private title is unique within its store; a public one among public pages (#1456).
    const storePages = storeLocation ? await this.readStorePages(this.pagesDirectory, storeLocation) : null;
    // #2097: a vault page's author is its owner, stored as the owner's identity @id.
    const ownerRef = storeLocation ? await this.userReference(storeLocation.owner) : null;
    if (storePages) {
      const clash = Object.values(storePages).find((p) => p.uuid !== uuid && p.title.toLowerCase() === finalTitle.toLowerCase());
      // #1461: the message reaches logs, so it names no private title.
      if (clash) throw new Error('A page with this title is already in use in this store');
    } else if (this.titleExistsForDifferentPage(finalTitle, uuid)) {
      const conflictKey = this.titleIndex.get(finalTitle.toLowerCase());
      const conflictInfo = conflictKey ? this.pageCache.get(conflictKey) : null;
      throw new PageTitleConflictError(conflictInfo?.title || finalTitle, conflictInfo?.uuid || 'unknown', finalTitle);
    }

    // Check for duplicate UUID (different page already has this UUID)
    // Use the old title (from oldPageInfo) for exclusion since on rename the UUID
    // is still mapped to the old title in the index
    const existingTitleForUuid = oldPageInfo?.title || finalTitle;
    if (!storeLocation && this.uuidExistsForDifferentPage(uuid, existingTitleForUuid)) {
      const conflictTitle = this.uuidIndex.get(uuid);
      throw new Error(`UUID "${uuid}" is already assigned to page "${conflictTitle || 'unknown'}"`);
    }
    // A private save may take a public page's uuid only by moving that page (#1456).
    if (storeLocation && oldPageInfo?.uuid !== uuid && this.uuidIndex.has(uuid)) {
      throw new Error(`UUID "${uuid}" is already assigned to page "${this.uuidIndex.get(uuid)}"`);
    }
    // `created` (#754): set once on first save, preserved on every update.
    // Priority: explicit metadata.created (migration) > existing frontmatter `created` > now.
    // `metadata.created` is undefined for normal user saves (PageManager doesn't pass it),
    // so existing pages naturally fall through to the on-disk value.
    const existingCreated = oldPageInfo?.metadata?.created;
    const created = metadata.created ?? existingCreated ?? now;

    // The store is placement, and the path records it. A copy in frontmatter
    // could disagree with where the file is, so it is never written there.
    // `private` is written only on a private page (#1456); a public page carries none.
    const { store: _placement, private: _private, ...frontmatter } = metadata as Partial<PageFrontmatter> & { store?: unknown };
    const updatedMetadata: Partial<PageFrontmatter> = {
      ...frontmatter,
      title: finalTitle, // Ensure title is set after spread
      uuid: uuid,
      lastModified: now,
      created,
      // #1456: a private page's slug is `vaults--{owner}-{store}-{title}`,
      // unique among its owner's stores; the owner is the path's.
      ...(storeLocation ? {
        private: true,
        author: ownerRef ?? storeLocation.owner,
        slug: this.privateSlugFor(storeLocation, finalTitle, uuid, ctx)
      } : oldPageInfo?.fromStore ? {
        // Out of a store into the public space: a public slug again.
        slug: this.publicSlugFor(finalTitle)
      } : {})
    };

    const fileContent = matter.stringify(content, updatedMetadata);
    // #1062: temp-then-rename. Writing over the live path truncates it first,
    // so a kill mid-write left the page neither old nor new. Containers are
    // killed on deploy, OOM and eviction, so this is routine rather than rare.
    await io.writeText(filePath, fileContent, this.encoding);

    // #1456: a page that moved — between the public space and a store, or
    // between stores — leaves nothing behind where it was.
    await this.releasePreviousLocation(oldPageInfo, filePath, storeLocation, ctx);

    // #1456: a private page is listed in its store's own index — sealed when the
    // store is encrypted — and never in the process caches or a global index.
    if (storeLocation && storePages) {
      const previous = storePages[uuid];
      const entry: StorePageEntry = {
        title: finalTitle,
        uuid,
        slug: String(updatedMetadata.slug),
        filename: `${uuid}.md`,
        currentVersion: previous?.currentVersion ?? 0,
        location: 'private',
        creator: storeLocation.owner,
        store: storeLocation.store,
        lastModified: String(now),
        created: String(created),
        editor: String(updatedMetadata.editor ?? updatedMetadata.author ?? 'unknown'),
        author: ownerRef ?? storeLocation.owner,
        hasVersions: previous?.hasVersions ?? false,
        isPrivate: true,
        // #2933: a page with no category is 'general', as everywhere else.
        systemCategory: String(updatedMetadata['system-category'] ?? 'general')
      };
      await this.putStorePage(this.pagesDirectory, storeLocation, entry);
      // #1461: a store page is logged by its uuid — its title is its owner's.
      logger.info(`[FileSystemProvider] Page ${uuid} saved to ${storeLocation.owner}'s store '${storeLocation.store}'${sealed ? ' (sealed)' : ''}.`);
      return { name: formatPrivatePageName(storeLocation.owner, storeLocation.store, finalTitle), uuid };
    }

    // Handle title change: remove old cache entries
    const titleChanged = oldPageInfo && oldPageInfo.title !== finalTitle;
    if (titleChanged) {
      // Remove old title from cache and indexes
      const oldTitleStr = String(oldPageInfo.title);
      this.pageCache.delete(oldTitleStr);
      this.titleIndex.delete(oldTitleStr.toLowerCase());
      // Remove old slug from index if it existed
      const oldSlug = oldPageInfo.metadata?.slug;
      if (oldSlug) {
        this.slugIndex.delete(String(oldSlug).toLowerCase());
      }
      logger.info(`[FileSystemProvider] Page renamed from '${oldPageInfo.title}' to '${finalTitle}'`);
    }

    // Update cache with NEW title as the key
    const pageInfo: PageCacheInfo = {
      title: finalTitle,
      uuid,
      filePath,
      metadata: updatedMetadata as PageFrontmatter
    };
    this.pageCache.set(finalTitle, pageInfo);
    this.titleIndex.set(finalTitle.toLowerCase(), finalTitle);
    this.uuidIndex.set(uuid, finalTitle);
    // Update content cache
    this.contentCache.set(finalTitle, content);
    // Remove old title from content cache if renamed
    if (titleChanged && oldPageInfo) {
      this.contentCache.delete(String(oldPageInfo.title));
    }
    // Update slug index if the page has a slug
    const newSlug = updatedMetadata.slug;
    if (newSlug) {
      this.slugIndex.set(String(newSlug).toLowerCase(), finalTitle);
    }

    logger.info(`[FileSystemProvider] Page '${finalTitle}' saved successfully to ${path.basename(filePath)}.`);
    return { name: finalTitle, uuid };
  }

  /** One write at a time per page (#2097); see {@link withPageWrite}. */
  private readonly pageWriteSerial = new KeyedSerial();

  /**
   * Run `task` as the only write on page `key`, a uuid (#2097). PageManager's
   * saves, deletes and authorship conversion take it, and so do this
   * provider's restores and purges of deleted pages, so the conversion never
   * writes a file back that a purge removed or a restore moved. Not
   * re-entrant: a task never takes the same key again.
   */
  withPageWrite<T>(key: string, task: () => Promise<T>): Promise<T> {
    return this.pageWriteSerial.run(key, task);
  }

  /**
   * The public pages' stored author and editor, as the provider holds them in
   * memory (#2097): the start-up conversion's list of pages to look at. A
   * page whose metadata is not loaded yet comes back without them.
   */
  listAuthorshipRefs(): Array<{ uuid: string; author?: string; editor?: string }> {
    return [...this.pageCache.values()].map((info) => {
      const md = (info.metadata ?? {}) as { author?: unknown; editor?: unknown };
      return {
        uuid: info.uuid,
        ...(typeof md.author === 'string' ? { author: md.author } : {}),
        ...(typeof md.editor === 'string' ? { editor: md.editor } : {})
      };
    });
  }

  /**
   * Convert one page's stored `author` and `editor` (#2097), in its file and
   * in what the provider keeps about it, and nothing else: the body, every
   * other frontmatter field and `lastModified` stay byte-identical
   * ({@link rewriteFrontmatterFields}), and no version is made.
   *
   * `convert` answers what a stored value becomes (PageManager asks
   * IdentityManager); it may throw (the identity store cannot answer), and
   * then nothing of this page is written. A page whose frontmatter cannot be
   * rewritten line by line is left alone and reported `refused`.
   *
   * @param identifier - A public page's uuid or title, or a vault page's name
   * @returns What happened to the file, and the author and editor it now holds
   */
  async convertPageReferences(
    ctx: ActorContext,
    identifier: string,
    convert: (stored: string) => Promise<string>,
    convertPrincipal?: (entry: string) => Promise<string>
  ): Promise<{ file: 'changed' | 'unchanged' | 'refused' | 'missing'; author?: string; editor?: string; uuid?: string; category?: string; addon?: string; audience?: string[] }> {
    const info = this.resolvePageInfo(identifier, ctx);
    if (!info) return { file: 'missing' };
    const io = await this.fileIOFor(ctx, info.filePath);
    const outcome = await this.convertFileAuthorship(io, info.filePath, convert, convertPrincipal);
    if (outcome.file !== 'changed') return { ...outcome, uuid: info.uuid };
    const now = {
      ...(outcome.author ? { author: outcome.author } : {}),
      ...(outcome.editor ? { editor: outcome.editor } : {}),
      ...(outcome.audience ? { audience: outcome.audience } : {})
    };

    if (info.fromStore && this.pagesDirectory) {
      // A vault page's entry in its store's own index mirrors the file.
      const where: StoreFileLocation = {
        ...info.fromStore,
        io: await storeFileIO(ctx, { pagesDirectory: this.pagesDirectory, owner: info.fromStore.owner, store: info.fromStore.store, layout: this.privateStoreLayout })
      };
      const entry = await this.findStorePage(this.pagesDirectory, where, info.uuid);
      if (entry) {
        await this.putStorePage(this.pagesDirectory, where, {
          ...entry,
          ...(now.author ? { author: now.author } : {}),
          ...(now.editor ? { editor: now.editor } : {}),
          ...(outcome.category ? { systemCategory: outcome.category } : {})
        });
      }
    } else {
      const cached = this.pageCache.get(info.title);
      if (cached) cached.metadata = { ...cached.metadata, ...now };
    }
    return {
      file: 'changed', uuid: info.uuid,
      ...(now.author ? { author: now.author } : {}),
      ...(now.editor ? { editor: now.editor } : {}),
      ...(now.audience ? { audience: now.audience } : {}),
      ...(outcome.category ? { category: outcome.category } : {}),
      ...(outcome.addon ? { addon: outcome.addon } : {})
    };
  }

  /**
   * One page file's frontmatter `author` and `editor` through `convert`, and
   * the entries of its `audience` list through
   * `convertPrincipal` (#2097), rewritten line by line
   * ({@link rewriteFrontmatterFields}) and nothing else; the values it holds
   * afterwards. A file that is not there is `missing`; one whose lines cannot
   * be rewritten is left alone, `refused`.
   */
  protected async convertFileAuthorship(
    io: StoreFileIO,
    file: string,
    convert: (stored: string) => Promise<string>,
    convertPrincipal?: (entry: string) => Promise<string>
  ): Promise<{
    file: 'changed' | 'unchanged' | 'refused' | 'missing';
    author?: string; editor?: string; category?: string; addon?: string;
    audience?: string[];
  }> {
    let raw: string;
    try {
      raw = await io.readText(file, this.encoding);
    } catch {
      return { file: 'missing' };
    }
    const { data } = parsePageFrontmatter(raw);
    // Where the page came from, for the caller's report: a shipped or add-on page's author is upstream's, not a site user.
    const origin = {
      ...(typeof data['system-category'] === 'string' ? { category: data['system-category'] } : {}),
      ...(typeof data.addon === 'string' && data.addon ? { addon: data.addon } : {})
    };
    const now: { author?: string; editor?: string } = {};
    const changes: Record<string, { from: string; to: string }> = {};
    for (const field of ['author', 'editor'] as const) {
      const stored = data[field];
      if (typeof stored !== 'string' || !stored) continue;
      const to = await convert(stored);
      now[field] = to;
      if (to !== stored) changes[field] = { from: stored, to };
    }
    // The user entries of `audience` (#2097): a role or other kind is kept by `convertPrincipal`.
    const entries = new Map<string, string>();
    if (convertPrincipal && Array.isArray(data.audience)) {
      for (const entry of data.audience) {
        if (typeof entry !== 'string' || entries.has(entry)) continue;
        const to = await convertPrincipal(entry);
        if (to !== entry) entries.set(entry, to);
      }
    }
    if (Object.keys(changes).length === 0 && entries.size === 0) return { file: 'unchanged', ...now, ...origin };
    const rewritten = rewriteFrontmatterFields(raw, changes, entries);
    if (rewritten === null) {
      return {
        file: 'refused',
        ...origin,
        ...(typeof data.author === 'string' ? { author: data.author } : {}),
        ...(typeof data.editor === 'string' ? { editor: data.editor } : {})
      };
    }
    await io.writeText(file, rewritten, this.encoding);
    const written = parsePageFrontmatter(rewritten).data;
    return {
      file: 'changed', ...now, ...origin,
      ...(Array.isArray(written.audience) ? { audience: written.audience as string[] } : {})
    };
  }

  /**
   * The username a page's stored author names (#2097): an identity @id is
   * resolved through `IdentityManager.usernameOf`, an orphan names nobody,
   * a username not yet converted is itself. For the store a Private box moves
   * a page into, which is named by its owner's username.
   */
  protected async authorUsername(author: unknown): Promise<string | undefined> {
    if (typeof author !== 'string' || !author) return undefined;
    if (!author.startsWith(IDENTITY_ID_PREFIX) && !author.startsWith(ORPHAN_PREFIX)) return author;
    const name = await this.engine.getManager<IdentityManager>('IdentityManager')
      ?.usernameOf(systemContext(this.engine, 'the vault a page made private goes to: its author username (#2097)'), author);
    return name ?? undefined;
  }

  /**
   * What a page record stores for the user `username` (#2097): a vault page's
   * author (its owner), a tombstone's `deletedBy`. Their identity @id, or the
   * username when there is none or the identity store cannot answer.
   */
  protected async userReference(username: string): Promise<string> {
    const identities = this.engine.getManager<IdentityManager>('IdentityManager');
    if (typeof identities?.storedReferenceOf !== 'function') return username;
    return identities.storedReferenceOf(systemContext(this.engine, 'store a user on a page record as identity @id (#2097)'), username);
  }

  /**
   * Where a save puts a private page (#1456), or null for a public one. A page
   * at a private name is private until the save says `private: false`; a plain
   * name is public until it says `private: true` (the Private box — a move into
   * the author's store). The owner is the name's, else the author. The store
   * follows the one rule every page provider shares
   * ({@link BasePageProvider.resolvePrivatePageStore}): the store named — by the
   * page's name, else the save — else the store the page is in now, else the
   * default. "Now" is found by uuid among the owner's stores, so a save under
   * another name cannot leave a second copy of the page in a second store.
   *
   * `moveFrom` (#1505) is an explicit move from another of the same owner's
   * stores: the page's name then names the store it goes to.
   *
   * `authorName` is the username the page's author names ({@link authorUsername},
   * #2097): the author is stored as an identity @id, and a store is named by
   * its owner's username.
   */
  protected privatePlacement(
    pageName: string,
    md: Record<string, unknown>,
    uuid: string,
    previous: PageCacheInfo | null,
    ctx: ActorContext,
    moveFrom?: string,
    authorName?: string
  ): { owner: string; store: string } | null {
    const privateName = parsePrivatePageName(pageName);
    // #2125: a shared folder's page never leaves its folder for the public space.
    if (privateName && isSharedFolderOwner(privateName.owner) && md.private === false) {
      throw new Error('A shared folder\'s page stays in its folder');
    }
    const isPrivate = md.private === true || (privateName !== null && md.private !== false);
    if (!isPrivate) return null;
    const owner = privateName?.owner ?? authorName;
    if (!owner) throw new Error('A private page needs an owner');
    if (privateName && typeof md.store === 'string' && md.store && md.store !== privateName.store) {
      throw new Error(`Cannot save '${pageName}' into private store '${md.store}': a private page's store is in its name`);
    }
    const existing = previous?.fromStore?.owner === owner
      ? previous.fromStore.store
      : this.storeHoldingPage(owner, uuid, ctx);
    let moving = false;
    if (moveFrom !== undefined) {
      const from = parsePrivatePageName(moveFrom);
      if (!privateName || !from || from.owner !== privateName.owner || from.title !== privateName.title) {
        throw new Error(`Cannot move '${moveFrom}': a page moves only to another of its owner's vaults, under the same title`);
      }
      moving = true;
    }
    return { owner, store: this.resolvePrivatePageStore(privateName?.store ?? md.store, existing, moving) };
  }

  /** The owner's stores this context can read, with their page indexes (#1456). */
  protected readableStoresOf(owner: string, ctx: ActorContext): Array<{ store: string; pages: Record<string, StorePageEntry> }> {
    if (!this.pagesDirectory) return [];
    let stores: string[];
    try {
      stores = fs.readdirSync(privateUserDir(this.pagesDirectory, owner, this.privateStoreLayout), { withFileTypes: true })
        .filter((d) => d.isDirectory() && isValidStoreId(d.name))
        .map((d) => d.name);
    } catch {
      return [];
    }
    const out: Array<{ store: string; pages: Record<string, StorePageEntry> }> = [];
    for (const store of stores) {
      const pages = this.readStorePagesSync(this.pagesDirectory, owner, store, ctx);
      if (pages) out.push({ store, pages });
    }
    return out;
  }

  /**
   * The requester's own private pages, from their stores' indexes (#1456), as
   * list entries — for the lists that show a user their own pages beside the
   * public ones. Only the stores this context can read; none without one.
   */
  protected storeEntriesFor(ctx: ActorContext | undefined): RecentChangeEntry[] {
    const owner = ctx?.username;
    if (!ctx || !owner) return [];
    return this.readableStoresOf(owner, ctx).flatMap(({ store, pages }) => Object.values(pages).map((p) => ({
      title: p.title,
      name: formatPrivatePageName(owner, store, p.title),
      uuid: p.uuid,
      lastModified: p.lastModified,
      author: p.author,
      editor: p.editor,
      currentVersion: p.currentVersion,
      hasVersions: p.hasVersions,
      isPrivate: true,
      creator: owner,
      ...(p.systemCategory !== undefined ? { systemCategory: p.systemCategory } : {})
    })));
  }

  /**
   * Fill the `systemCategory` an older release left out of the requester's own
   * store indexes (#2933): each entry without one is read from its page file's
   * front matter, once, and written back under the index's lock. An entry that
   * has one is not read again, and a page whose file cannot be read stays
   * unfilled for the caller to deal with. A sealed store is filled only when
   * `ctx` holds its key, as at every other read.
   *
   * @returns How many entries were filled
   */
  async fillStoreCategories(ctx: ActorContext): Promise<number> {
    const owner = ctx.username;
    const pagesDirectory = this.pagesDirectory;
    if (!owner || !pagesDirectory) return 0;
    let filled = 0;
    for (const { store, pages } of this.readableStoresOf(owner, ctx)) {
      const lacking = Object.values(pages).filter((p) => p.systemCategory === undefined);
      if (!lacking.length) continue;
      const io = await storeFileIO(ctx, { pagesDirectory, owner, store, layout: this.privateStoreLayout });
      const found: Record<string, string> = {};
      for (const entry of lacking) {
        try {
          const file = privatePageFilePath(pagesDirectory, owner, entry.filename ?? entry.uuid, store, this.privateStoreLayout);
          const { data } = parsePageFrontmatter(await io.readText(file, this.encoding));
          found[entry.uuid] = typeof data['system-category'] === 'string' && data['system-category'] ? data['system-category'] : 'general';
        } catch {
          // Left unfilled: the caller opens it, and says so when that fails too.
        }
      }
      filled += await this.setMissingStoreCategories(pagesDirectory, { owner, store, io }, found);
    }
    if (filled) logger.info(`[FileSystemProvider] Filled system-category on ${filled} page(s) in ${owner}'s store indexes (#2933)`);
    return filled;
  }

  /**
   * Every private page this context can read, for a migration that must visit
   * them (#1457). The stores are the ones the context may already open, so a
   * sealed store contributes nothing without its key and nothing here decides
   * access.
   *
   * @param ctx - Whose reading this is (#1179)
   * @param owner - One user's container, or every user's when omitted
   */
  async listPrivateStorePages(ctx: ActorContext, owner?: string): Promise<PrivateStorePageRef[]> {
    if (!this.pagesDirectory) return [];
    const out: PrivateStorePageRef[] = [];
    for (const who of owner ? [owner] : await this.privateOwners()) {
      for (const pages of (await this.readablePrivateStores(who, ctx)).values()) out.push(...pages);
    }
    return out;
  }

  /**
   * {@link listPrivateStorePages} with each page read for its frontmatter
   * (#2514), for the upgrade clean-up. One vault whose index is damaged, one
   * encrypted vault `ctx` holds no key for, or one page whose file cannot be
   * read is counted in `unreadable` and skipped; the rest are still listed.
   * Nothing is logged here: a page's name and path are the owner's.
   *
   * @param ctx - Whose reading this is (#1179)
   * @param owner - One user's container, or every user's when omitted
   */
  async listPrivateStorePageInfo(ctx: ActorContext, owner?: string): Promise<PrivateStorePageInfoList> {
    const out: PrivateStorePageInfoList = { pages: [], unreadable: 0 };
    const pagesDirectory = this.pagesDirectory;
    if (!pagesDirectory) return out;
    for (const who of owner ? [owner] : await this.privateOwners()) {
      for (const store of await this.storeIdsOf(who)) {
        let pages: Record<string, StorePageEntry> | null;
        try {
          pages = this.readStorePagesSync(pagesDirectory, who, store, ctx);
        } catch {
          out.unreadable++;
          continue;
        }
        if (pages === null) {
          // No index at all is an empty vault; an index that cannot be opened is a closed one.
          if (fs.existsSync(storePageIndexPath(pagesDirectory, who, store, this.privateStoreLayout))) out.unreadable++;
          continue;
        }
        for (const entry of Object.values(pages)) {
          const filePath = privatePageFilePath(pagesDirectory, who, entry.filename ?? entry.uuid, store, this.privateStoreLayout);
          try {
            const io = await this.fileIOFor(ctx, filePath);
            const { data } = parsePageFrontmatter(await io.readText(filePath, this.encoding));
            out.pages.push({ title: formatPrivatePageName(who, store, entry.title), uuid: entry.uuid, filePath, metadata: data });
          } catch {
            out.unreadable++;
          }
        }
      }
    }
    return out;
  }

  /**
   * Every user with a private container, by folder name — the walk a
   * container-wide job starts from (#1457, #1459). Whether any of their stores
   * can be OPENED is a separate question the caller's context answers.
   */
  protected async privateOwners(): Promise<string[]> {
    if (!this.pagesDirectory) return [];
    const root = path.join(this.pagesDirectory, this.privateStoreLayout.privateRoot);
    if (!(await fs.pathExists(root))) return [];
    return (await fs.readdir(root, { withFileTypes: true }))
      .filter((d) => d.isDirectory() && isSafePathSegment(d.name))
      .map((d) => d.name);
  }

  /**
   * The store ids in one owner's container (#1459), readable or not.
   *
   * Unlike {@link readableStoresOf}, this does not open anything: a store with
   * no page in its index still has a trash, and a store this caller holds no
   * key for must still be VISITED so the caller can decide to skip it rather
   * than never see it.
   */
  protected async storeIdsOf(owner: string): Promise<string[]> {
    if (!this.pagesDirectory) return [];
    const dir = privateUserDir(this.pagesDirectory, owner, this.privateStoreLayout);
    if (!(await fs.pathExists(dir))) return [];
    return (await fs.readdir(dir, { withFileTypes: true }))
      .filter((d) => d.isDirectory() && isValidStoreId(d.name))
      .map((d) => d.name);
  }

  /**
   * One owner's stores as this context can read them, by store id (#1457).
   *
   * `readableStoresOf` already drops a store whose index it cannot open, and
   * keeps a readable one that is empty — so a store missing here is one this
   * reader cannot say anything about, and an empty one is a store with no
   * page in it. {@link listPrivateStorePages} is this, flattened.
   *
   * @param owner - Whose container
   * @param ctx - Whose reading this is (#1179)
   */
  async readablePrivateStores(owner: string, ctx: ActorContext): Promise<Map<string, PrivateStorePageRef[]>> {
    const out = new Map<string, PrivateStorePageRef[]>();
    if (!this.pagesDirectory) return out;
    for (const { store, pages } of this.readableStoresOf(owner, ctx)) {
      out.set(store, Object.values(pages).map((page) => ({
        owner, store, title: page.title, uuid: page.uuid
      })));
    }
    return out;
  }

  /** Which of the owner's readable stores lists the page `uuid`, if any. */
  private storeHoldingPage(owner: string, uuid: string, ctx: ActorContext): string | undefined {
    return this.readableStoresOf(owner, ctx).find((s) => s.pages[uuid])?.store;
  }

  /** A public page's slug, by the one rule ValidationManager holds (#1456). */
  private publicSlugFor(title: string): string {
    interface SlugMaker { generateSlug(title: string): string }
    const maker = this.engine.getManager<SlugMaker>('ValidationManager');
    if (!maker) throw new Error('FileSystemProvider needs ValidationManager to name a page');
    return maker.generateSlug(title);
  }

  /**
   * A private page's slug (#1456): `vaults--{owner}-{store}-{title}`, with
   * `-2`, `-3`… when another page among the owner's readable stores already
   * has it. Only the owner's own stores are consulted, so nothing about any
   * other user is revealed; a locked store is not readable and not consulted.
   */
  private privateSlugFor(location: StoreFileLocation, title: string, uuid: string, ctx: ActorContext): string {
    interface SlugMaker { generatePrivateSlug(owner: string, store: string, title: string): string }
    const maker = this.engine.getManager<SlugMaker>('ValidationManager');
    if (!maker) throw new Error('FileSystemProvider needs ValidationManager to name a private page');
    const base = maker.generatePrivateSlug(location.owner, location.store, title);
    const taken = new Set<string>();
    for (const { pages } of this.readableStoresOf(location.owner, ctx)) {
      for (const p of Object.values(pages)) {
        if (p.uuid !== uuid && p.slug) taken.add(p.slug);
      }
    }
    if (!taken.has(base)) return base;
    for (let n = 2; ; n++) {
      if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
    }
  }

  /**
   * Start-up (#1456): every private page is listed in its store's own index.
   * VersioningFileProvider does this itself once its page index is loaded, so
   * the version counts the global index held are carried over.
   */
  protected async listPrivatePagesInStores(): Promise<void> {
    await this.indexPlainStorePages();
  }

  /**
   * Start-up migration (#1456), idempotent: every page file in an unencrypted
   * store is listed in that store's own page index, whether it was in the
   * global index before or in none. Entries already listed are kept as they
   * are. An encrypted store cannot be read here; its pages move in at their
   * owner's unlock ({@link adoptUserPageCatalog}).
   *
   * @param known - What the global index said about private pages, by uuid;
   *   used for the version count, which is not in the page file
   * @returns How many entries were added
   */
  async indexPlainStorePages(known: Record<string, Partial<StorePageEntry>> = {}): Promise<number> {
    if (!this.pagesDirectory) return 0;
    const root = path.join(this.pagesDirectory, this.privateStoreLayout.privateRoot);
    if (!(await fs.pathExists(root))) return 0;
    let added = 0;
    for (const user of await fs.readdir(root, { withFileTypes: true })) {
      if (!user.isDirectory() || !isSafePathSegment(user.name)) continue;
      const userDir = path.join(root, user.name);
      for (const store of await fs.readdir(userDir, { withFileTypes: true })) {
        if (!store.isDirectory() || !isValidStoreId(store.name)) continue;
        if (await storeDirectoryIsEncrypted(path.join(userDir, store.name), this.privateStoreLayout.files.storemeta)) continue;
        // #1834: a sealed kind's vault is never indexed in the clear, opened or not.
        if (kindIsSealed(this.privateStoreLayout, store.name)) continue;
        const where: StoreFileLocation = { owner: user.name, store: store.name, io: PLAIN_FILE_IO };
        const pages = await this.readStorePages(this.pagesDirectory, where);
        const files = (await fs.readdir(path.join(userDir, store.name))).filter((f) => f.endsWith('.md'));
        const missing: StorePageEntry[] = [];
        for (const file of files) {
          const md = parsePageFrontmatter(await fs.readFile(path.join(userDir, store.name, file), this.encoding)).data;
          // YAML hands back dates as Date; everything else is read as text or not at all.
          const text = (v: unknown): string | undefined =>
            typeof v === 'string' && v ? v : v instanceof Date ? v.toISOString() : undefined;
          const uuid = text(md.uuid) ?? file.replace(/\.md$/, '');
          if (pages[uuid]) continue;
          const was = known[uuid] ?? {};
          const slug = text(md.slug);
          const created = text(md.created);
          missing.push({
            title: text(md.title) ?? was.title ?? uuid,
            uuid,
            ...(slug ? { slug } : {}),
            filename: file,
            currentVersion: was.currentVersion ?? 0,
            location: 'private',
            creator: user.name,
            store: store.name,
            lastModified: text(md.lastModified) ?? was.lastModified ?? new Date().toISOString(),
            ...(created ? { created } : {}),
            editor: text(md.editor) ?? was.editor ?? user.name,
            // #2097: the index mirrors the page's author (the owner's identity @id once converted).
            author: text(md.author) ?? user.name,
            hasVersions: was.hasVersions ?? false,
            isPrivate: true
          });
        }
        // Merged under the index's lock: a save made while the files were read stays listed (#1463).
        added += await this.addMissingStorePages(this.pagesDirectory, where, missing);
      }
    }
    if (added) logger.info(`[FileSystemProvider] Listed ${added} private page(s) in their stores' own indexes (#1456)`);
    return added;
  }

  /**
   * At unlock (#1456): the owner's sealed pages move from the user-level
   * catalog (`user-index.json`, #1385) into each encrypted store's own sealed
   * page index. Idempotent; the catalog file is removed once every entry whose
   * page still exists is in its store's index.
   *
   * @param ctx - The owner's context, holding the unlocked store keys
   * @returns How many entries were moved
   */
  async adoptUserPageCatalog(ctx: ActorContext): Promise<number> {
    const catalog = userIndexFor(ctx);
    const owner = ctx.username;
    if (!catalog || !owner || !this.pagesDirectory) return 0;
    let moved = 0;
    let left = 0;
    for (const page of Object.values(catalog.pages)) {
      if (page.creator !== owner || !isValidStoreId(page.store)) continue;
      const file = privatePageFilePath(this.pagesDirectory, owner, page.filename ?? page.uuid, page.store, this.privateStoreLayout);
      if (!(await fs.pathExists(file))) continue;
      let io: StoreFileIO;
      try {
        io = await storeFileIO(ctx, { pagesDirectory: this.pagesDirectory, owner, store: page.store, layout: this.privateStoreLayout });
      } catch {
        left++;
        continue;
      }
      const where: StoreFileLocation = { owner, store: page.store, io };
      if (await this.findStorePage(this.pagesDirectory, where, page.uuid)) continue;
      await this.putStorePage(this.pagesDirectory, where, { ...page, location: 'private', isPrivate: true });
      moved++;
    }
    if (left === 0) {
      await fs.remove(privateUserIndexPath(this.pagesDirectory, owner, this.privateStoreLayout));
    }
    if (moved) logger.info(`[FileSystemProvider] Moved ${moved} sealed page(s) into their stores' own indexes (#1456)`);
    return moved;
  }

  // ── A store's own saved search index (#1458) ──────────────────────────────
  //
  // The page door calls these after a save, a delete and a rebuild; the store's
  // bytes are the provider's, so the sealing is decided here by the location's
  // I/O and nowhere else. Every one of them takes the caller's context: a
  // sealed store is reached only through the key that context holds, and a
  // locked one simply refuses.

  /**
   * Where the private stores live, once the provider has been initialised.
   * Before that there is no store to read, and a caller asking is a bug.
   */
  private privateRootOrThrow(): string {
    if (!this.pagesDirectory) throw new Error('FileSystemProvider: no pages directory — initialize() has not run');
    return this.pagesDirectory;
  }

  /** The I/O for `owner`'s `store` as this context may use it (#1415). */
  private async storeLocation(ctx: ActorContext, owner: string, store: string): Promise<StoreFileLocation> {
    const io = await storeFileIO(ctx, {
      pagesDirectory: this.privateRootOrThrow(),
      owner,
      store,
      layout: this.privateStoreLayout
    });
    return { owner, store, io };
  }

  /** Add or replace one page's document in its store's search index. */
  async updateStoreSearchDocument(
    ctx: ActorContext,
    owner: string,
    store: string,
    document: StoreSearchDocument
  ): Promise<void> {
    await this.putStoreSearchDocument(this.privateRootOrThrow(), await this.storeLocation(ctx, owner, store), document);
  }

  /** Remove one page's document from its store's search index. */
  async removeStoreSearchDocument(ctx: ActorContext, owner: string, store: string, uuid: string): Promise<boolean> {
    return this.dropStoreSearchDocument(this.privateRootOrThrow(), await this.storeLocation(ctx, owner, store), uuid);
  }

  /**
   * One store's search documents, as this context may read them.
   *
   * A locked encrypted store throws on the way to its I/O; the caller turns
   * that into "nothing", never into a plaintext read (#1415).
   */
  async readStoreSearchDocuments(
    ctx: ActorContext,
    owner: string,
    store: string
  ): Promise<Record<string, StoreSearchDocument>> {
    return this.readStoreSearch(this.privateRootOrThrow(), await this.storeLocation(ctx, owner, store));
  }

  /** Replace a store's whole search index — what a rebuild writes. */
  async writeStoreSearchDocuments(
    ctx: ActorContext,
    owner: string,
    store: string,
    documents: Record<string, StoreSearchDocument>
  ): Promise<void> {
    await this.writeStoreSearch(this.privateRootOrThrow(), await this.storeLocation(ctx, owner, store), documents);
  }

  /** The uuid of each file record in a vault, from its folder listing alone: nothing is opened, so a sealed vault lists as an open one does (#3308). */
  async listFileRecordIds(owner: string, store: string): Promise<string[]> {
    if (!this.pagesDirectory) return [];
    return listFileRecordIds(path.dirname(privatePageFilePath(this.pagesDirectory, owner, 'x', store, this.privateStoreLayout)));
  }

  /** True when this store already has a saved search index (#1458). */
  async hasStoreSearchIndex(owner: string, store: string): Promise<boolean> {
    return this.storeSearchIndexExists(this.privateRootOrThrow(), owner, store);
  }

  /**
   * After a save that moved a page (#1456): remove the file it left behind,
   * its store-index entry when it was private, and its cache entries when it
   * was public. A save in place leaves everything as it is.
   */
  private async releasePreviousLocation(
    previous: PageCacheInfo | null,
    newFilePath: string,
    newStore: StoreFileLocation | null,
    ctx: ActorContext
  ): Promise<void> {
    if (!previous || !this.pagesDirectory) return;
    const sameStore = previous.fromStore && newStore
      && previous.fromStore.owner === newStore.owner && previous.fromStore.store === newStore.store;
    if (previous.filePath === newFilePath && (sameStore || (!previous.fromStore && !newStore))) return;
    if (previous.filePath !== newFilePath) {
      await fs.remove(previous.filePath);
    }
    if (previous.fromStore && !sameStore) {
      const io = await storeFileIO(ctx, {
        pagesDirectory: this.pagesDirectory,
        owner: previous.fromStore.owner,
        store: previous.fromStore.store,
        layout: this.privateStoreLayout
      });
      await this.dropStorePage(this.pagesDirectory, { ...previous.fromStore, io }, previous.uuid);
    } else if (!previous.fromStore && newStore) {
      this.evictFromCaches(previous);
    }
  }

  /**
   * Delete a page
   * @param {string} identifier - Page UUID or title
   * @returns {Promise<boolean>} True if deleted, false if not found
   */
  async deletePage(identifier: string, ctx: ActorContext): Promise<boolean> {
    // #1399: the context this door was handed resolves the page. Without it a
    // sealed page — which lives only in the caller's session catalogue, never
    // the shared index — could not be resolved here, so deleting one reported
    // "page not found".
    const info = this.resolvePageInfo(identifier, ctx);
    if (!info) {
      logger.warn(`[FileSystemProvider] Cannot delete - page not found: ${identifier}`);
      return false;
    }

    try {
      // Delete the file
      logger.debug(`[FileSystemProvider] Deleting file: ${info.filePath}`);
      await fs.unlink(info.filePath);

      // #1456: a private page leaves its store's own index; it was never cached.
      if (info.fromStore && this.pagesDirectory) {
        const io = await storeFileIO(ctx, {
          pagesDirectory: this.pagesDirectory,
          owner: info.fromStore.owner,
          store: info.fromStore.store,
          layout: this.privateStoreLayout
        });
        await this.dropStorePage(this.pagesDirectory, { ...info.fromStore, io }, info.uuid);
        logger.info(`[FileSystemProvider] Deleted page ${info.uuid} from ${info.fromStore.owner}'s store '${info.fromStore.store}'`);
        return true;
      }

      // Remove from all caches and indexes
      this.evictFromCaches(info);

      logger.info(`[FileSystemProvider] Deleted page '${info.title}' (${info.uuid})`);
      return true;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const errorStack = error instanceof Error ? error.stack : '';
      logger.error(`[FileSystemProvider] Failed to delete page: ${identifier} - ${errorMessage}`);
      if (errorStack) {
        logger.error(`[FileSystemProvider] Stack: ${errorStack}`);
      }
      return false;
    }
  }

  /**
   * Drop a page from every in-memory cache and lookup index, leaving the file
   * on disk untouched.
   *
   * Split out of {@link deletePage} for #947: the soft-delete path needs the
   * exact same cache teardown (so the page disappears from view, listing,
   * search and resolution) while relocating the file instead of unlinking it.
   * Keeping one implementation means a future cache can't be added to delete
   * and forgotten in soft-delete.
   *
   * @param info - Resolved page info for the page to evict
   */
  protected evictFromCaches(info: PageCacheInfo): void {
    // Ensure title is string for cache operations (YAML may have parsed as number)
    const titleStr = String(info.title);
    this.pageCache.delete(titleStr);
    this.contentCache.delete(titleStr);
    this.titleIndex.delete(titleStr.toLowerCase());
    if (info.uuid) {
      this.uuidIndex.delete(info.uuid);
    }
    // Remove slug from index if it existed
    const slug = info.metadata?.slug;
    if (slug) {
      this.slugIndex.delete(String(slug).toLowerCase());
    }
  }

  /**
   * Re-register a page in every in-memory cache and lookup index.
   *
   * The inverse of {@link evictFromCaches}, used by the #947 restore path so a
   * recovered page is immediately resolvable without a provider reload.
   *
   * @param info - Resolved page info for the page to register
   * @param content - Page body (frontmatter already stripped)
   */
  protected addToCaches(info: PageCacheInfo, content: string): void {
    const titleStr = String(info.title);
    this.pageCache.set(titleStr, info);
    this.contentCache.set(titleStr, content);
    this.titleIndex.set(titleStr.toLowerCase(), titleStr);
    if (info.uuid) {
      this.uuidIndex.set(info.uuid, titleStr);
    }
    const slug = info.metadata?.slug;
    if (slug) {
      this.slugIndex.set(String(slug).toLowerCase(), titleStr);
    }
  }

  /**
   * Whether a title or slug is currently claimed by a live page.
   *
   * Used by the #947 restore path: a tombstoned page keeps its title and slug
   * only in the tombstone record, so nothing stops a NEW page from taking them
   * while the old one sits in the trash. Restoring blind would put two pages on
   * one title, so restore checks first and refuses.
   *
   * @param title - Title to test
   * @param slug - Slug to test (optional)
   * @returns The conflicting field, or null when both are free
   */
  protected findLiveNameConflict(title: string, slug?: string): 'title' | 'slug' | null {
    if (this.uuidHoldingName('title', String(title))) return 'title';
    if (slug && this.uuidHoldingName('slug', String(slug))) return 'slug';
    return null;
  }

  /**
   * The uuid of the page that holds `name` as its title, or as its slug (#2140).
   *
   * This is the store's uniqueness rule, and the one place it is written: a
   * name is held when it is the same text ignoring case, as the title and
   * slug indexes fold it. A title is compared with titles and a slug with
   * slugs. Never plural or fuzzy matching: that is how a link finds a page
   * (`getPage`), not whether a name is taken, so "Reviews" and "review" are
   * two names. A vault page's title is matched in its own vault, as
   * `resolvePageInfo` finds it there.
   *
   * @param field - Which name: 'title' or 'slug'
   * @param name - The title or slug
   * @param ctx - Who is asking: a sealed vault's index needs its owner's key
   * @returns The holder's uuid, or null when no page holds it
   */
  uuidHoldingName(field: 'title' | 'slug', name: string, ctx?: ActorContext): string | null {
    if (!name || typeof name !== 'string') return null;
    if (field === 'title') {
      const privateName = parsePrivatePageName(name);
      if (privateName) return this.resolvePrivatePageInfo(privateName, ctx)?.uuid ?? null;
    }
    const key = (field === 'title' ? this.titleIndex : this.slugIndex).get(name.toLowerCase());
    return key ? this.pageCache.get(key)?.uuid ?? null : null;
  }

  /**
   * Check if a page exists
   * @param {string} identifier - Page UUID or title
   * @returns {boolean}
   */
  pageExists(identifier: string, ctx?: ActorContext): boolean {
    return !!this.resolvePageInfo(identifier, ctx);
  }

  /**
   * Check if a title is already in use by a different page.
   * Used to prevent duplicate titles on save/rename.
   *
   * @param {string} title - The title to check
   * @param {string} [excludeUuid] - UUID of the page being saved (excluded from conflict check)
   * @returns {boolean} True if another page already has this title
   */
  titleExistsForDifferentPage(title: string, excludeUuid?: string): boolean {
    const holder = this.uuidHoldingName('title', title);
    return holder !== null && !(excludeUuid && holder === excludeUuid);
  }

  /**
   * Check if a UUID is already assigned to a different page.
   * Used to prevent duplicate UUIDs on save.
   *
   * @param {string} uuid - The UUID to check
   * @param {string} [excludeTitle] - Title of the page being saved (excluded from conflict check)
   * @returns {boolean} True if another page already has this UUID
   */
  uuidExistsForDifferentPage(uuid: string, excludeTitle?: string): boolean {
    const canonicalKey = this.uuidIndex.get(uuid);
    if (!canonicalKey) return false;
    if (excludeTitle && canonicalKey === excludeTitle) return false;
    return true;
  }

  /**
   * Returns a list of all available page titles (sorted)
   * @returns {Promise<string[]>} An array of page titles
   */
  getAllPages(): Promise<string[]> {
    return Promise.resolve(Array.from(this.pageCache.keys()).sort((a, b) => a.localeCompare(b)));
  }

  // ── Files as records on the page path (#3273) ─────────────────────────────
  //
  // A file is `{uuid}.file` (front matter) plus `{uuid}.bin` (its bytes) in the
  // folder a page of the same place would sit in. It never enters the page
  // cache, a page index or a count, so every page list stays markdown-only by
  // construction; the listing that includes files is `getAllRecords`. Reads
  // and writes go through the place's I/O, so a sealed vault holds both sealed.

  /** `ngdpbase.files.storage`: `records` stores files here, anything else (the default `legacy`) leaves the old pool in charge. Asked on every call, so the switch is reversible. */
  protected filesStorageIsRecords(): boolean {
    const cfg = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    return cfg?.getProperty('ngdpbase.files.storage', 'legacy') === 'records';
  }

  /** Where a record lives and how it is read and written. Permissions beyond the owner come with #3274. */
  private async fileRecordTarget(ctx: ActorContext, place: FileRecordInput['place'], write: boolean): Promise<{ dir: string; io: StoreFileIO }> {
    if (!this.pagesDirectory) throw new Error('FileSystemProvider not initialized - directories not set');
    if (!place) return { dir: this.pagesDirectory, io: PLAIN_FILE_IO };
    if (ctx.username !== place.owner) throw new Error('A file record can only be placed in the caller\'s own vault');
    const dir = path.dirname(privatePageFilePath(this.pagesDirectory, place.owner, 'x', place.store, this.privateStoreLayout));
    if (write) await this.assertPrivateStoreWritable(ctx, this.pagesDirectory, place.owner, place.store);
    const io = await storeFileIO(ctx, { pagesDirectory: this.pagesDirectory, owner: place.owner, store: place.store, layout: this.privateStoreLayout });
    return { dir, io };
  }

  /**
   * Store a file: its record and its bytes. Refused unless
   * `ngdpbase.files.storage` is `records`; nothing is written in that case.
   */
  async saveFileRecord(input: FileRecordInput, ctx: ActorContext): Promise<{ uuid: string; name: string }> {
    if (!this.filesStorageIsRecords()) {
      throw new Error('File records are off: set ngdpbase.files.storage to "records" to store a file as a record');
    }
    const { dir, io } = await this.fileRecordTarget(ctx, input.place, true);
    const saved = await writeFileRecord(dir, io, this.encoding, input);
    if (!input.place) this.publicFileRecordIds.add(saved.uuid);
    return saved;
  }

  /**
   * Fill the set of public record ids from one non-recursive listing of the pages directory (#3307).
   * For a start that does not walk the tree, so the shared index's record check is not empty at the warm purge.
   */
  protected async loadPublicFileRecordIds(): Promise<void> {
    if (!this.pagesDirectory) return;
    this.publicFileRecordIds = new Set(await listFileRecordIds(this.pagesDirectory));
  }

  /** Whether a public file record with this id is in the pages directory (#3307). In memory, for the shared index's synchronous question; who may open it is not asked. */
  hasPublicFileRecord(uuid: string): boolean {
    return this.publicFileRecordIds.has(uuid);
  }

  /** Change a held record in place (#3276); refused unless `ngdpbase.files.storage` is `records`, and nothing is written then. */
  async updateFileRecord(uuid: string, change: FileRecordChange, ctx: ActorContext, place?: FileRecordInput['place']): Promise<{ before: Record<string, unknown>; after: Record<string, unknown> } | null> {
    if (!this.filesStorageIsRecords()) {
      throw new Error('File records are off: set ngdpbase.files.storage to "records" to change a file record');
    }
    const { dir, io } = await this.fileRecordTarget(ctx, place, true);
    return updateFileRecord(dir, io, this.encoding, uuid, change);
  }

  /** Remove a record and its bytes (#3276); refused unless `ngdpbase.files.storage` is `records`, and nothing is removed then. */
  async deleteFileRecord(uuid: string, ctx: ActorContext, place?: FileRecordInput['place']): Promise<boolean> {
    if (!this.filesStorageIsRecords()) {
      throw new Error('File records are off: set ngdpbase.files.storage to "records" to delete a file record');
    }
    const { dir } = await this.fileRecordTarget(ctx, place, true);
    const removed = await removeFileRecord(dir, uuid);
    if (!place) this.publicFileRecordIds.delete(uuid);
    return removed;
  }

  /** A file's front matter and bytes, or null when this place has no such record. */
  async getFileRecord(uuid: string, ctx: ActorContext, place?: FileRecordInput['place']): Promise<{ metadata: Record<string, unknown>; bytes: Buffer } | null> {
    const { dir, io } = await this.fileRecordTarget(ctx, place, false);
    return readFileRecord(dir, io, this.encoding, uuid);
  }

  /** A file's bytes alone (#3276), for a caller that has read the record's front matter and decided on it. */
  async getFileRecordBytes(uuid: string, ctx: ActorContext, place?: FileRecordInput['place']): Promise<Buffer | null> {
    const { dir, io } = await this.fileRecordTarget(ctx, place, false);
    return readFileRecordBytes(dir, io, uuid);
  }

  /** A file's front matter alone, or null when this place has no such record (#3274): what a permission decision reads. */
  async getFileRecordMetadata(uuid: string, ctx: ActorContext, place?: FileRecordInput['place']): Promise<Record<string, unknown> | null> {
    const { dir, io } = await this.fileRecordTarget(ctx, place, false);
    return readFileRecordMetadata(dir, io, this.encoding, uuid);
  }

  /**
   * Where a file is, when the caller does not say: the public space first, then
   * the caller's own vaults. A locked vault is skipped, never read in the clear;
   * another person's vault is never searched (#3274).
   */
  async findFileRecord(uuid: string, ctx: ActorContext): Promise<{ metadata: Record<string, unknown>; place?: { owner: string; store: string } } | null> {
    const inPublic = await this.getFileRecordMetadata(uuid, ctx);
    if (inPublic) return { metadata: inPublic };
    if (!this.pagesDirectory || !ctx?.username) return null;
    for (const store of await privateStoreIdsOf(this.pagesDirectory, ctx.username, this.privateStoreLayout)) {
      const place = { owner: ctx.username, store };
      try {
        const metadata = await this.getFileRecordMetadata(uuid, ctx, place);
        if (metadata) return { metadata, place };
      } catch {
        // A vault this context holds no key for: not searched.
      }
    }
    return null;
  }

  /**
   * Every page and file in a place: the public space, or one vault. Each entry
   * says which it is (`kind`) and its `encodingFormat`; pages are
   * `text/markdown`. `getAllPages` and the other page lists stay pages only.
   */
  async getAllRecords(ctx: ActorContext, place?: FileRecordInput['place']): Promise<RecordListEntry[]> {
    const { dir, io } = await this.fileRecordTarget(ctx, place, false);
    if (!this.pagesDirectory) return [];
    const files = await listFileRecords(dir, io, this.encoding);
    const pages: RecordListEntry[] = place
      ? Object.values(await this.readStorePages(this.pagesDirectory, { owner: place.owner, store: place.store, io })).map((p) => ({
        uuid: p.uuid, title: p.title, encodingFormat: 'text/markdown', kind: 'page' as const, lastModified: p.lastModified,
        // What the catalogue holds of the page's front matter: its owner is the caller, whom Tier 0 admits.
        metadata: { title: p.title, uuid: p.uuid, lastModified: p.lastModified, author: p.author, 'system-category': p.systemCategory }
      }))
      : (await this.getAllPageInfo()).map((p) => ({
        uuid: p.uuid, title: p.title, encodingFormat: 'text/markdown', kind: 'page' as const, lastModified: p.metadata?.lastModified, metadata: p.metadata
      }));
    return [...pages, ...files];
  }

  /**
   * Get all page info objects
   * @param {PageListOptions} _options - List options (unused, for future filtering)
   * @returns {Promise<PageInfo[]>} Array of page info objects
   */
  getAllPageInfo(_options?: PageListOptions): Promise<PageInfo[]> {
    const pages = Array.from(this.pageCache.values()).map(info => ({
      title: info.title,
      uuid: info.uuid,
      filePath: info.filePath,
      metadata: info.metadata
    }));

    // TODO: Apply filtering and sorting based on options
    return Promise.resolve(pages);
  }

  /**
   * Find page by various identifiers
   * @param {string} identifier - UUID, title, or slug
   * @returns {string|null} Canonical page title or null
   */
  findPage(identifier: string): string | null {
    const info = this.resolvePageInfo(identifier);
    return info ? info.title : null;
  }

  /**
   * Get provider information
   * @returns {ProviderInfo}
   */
  getProviderInfo(): ProviderInfo {
    return {
      name: 'FileSystemProvider',
      version: '1.0.0',
      description: 'Markdown file storage with YAML frontmatter',
      features: [
        'uuid-indexing',
        'title-indexing',
        'plural-matching',
        'dual-storage',
        'case-insensitive-lookup'
      ]
    };
  }

  /**
   * Default recent-changes implementation: derives entries from the in-memory
   * `pageCache` + each entry's metadata. VersioningFileProvider overrides with
   * a richer pageIndex-based version that includes editor / version info.
   *
   * #635: replaces the disk-read + per-page fs.stat() the RecentChangesPlugin
   * was doing. Honors private-page visibility based on the caller's principals.
   */
  async getRecentChanges(ctx: ActorContext, options: RecentChangesOptions = {}): Promise<RecentChangeEntry[]> {
    const limit = typeof options.limit === 'number' && options.limit > 0 ? options.limit : 50;
    const since = options.since ? new Date(options.since) : null;
    const principals = options.principals ?? [];

    const entries: RecentChangeEntry[] = [];
    for (const info of this.pageCache.values()) {
      const md = info.metadata ?? {} as PageFrontmatter;
      const lastModifiedRaw = (md as { lastModified?: string }).lastModified
        ?? (md as { 'last-modified'?: string })['last-modified']
        ?? '';
      if (!lastModifiedRaw) continue;
      if (since && new Date(lastModifiedRaw) < since) continue;

      // #635: visibility filter — match search-provider semantics.
      // #802 Slice 4: `private:true` is the sole privacy signal; legacy
      // `system-location:'private'` fallback retired after migration.
      const isPrivate = (md as { private?: boolean }).private === true;

      // #1456: no role bypasses this — a role never decides access.
      if (isPrivate) {
        const creator = (md as { creator?: string }).creator
          ?? (md as { author?: string }).author;
        const audienceRaw = (md as { audience?: unknown }).audience;
        const audience = Array.isArray(audienceRaw) ? audienceRaw.map(String) : [];
        const inAudience = audience.length > 0 && principals.some(p => audience.includes(p));
        const isCreator = creator !== undefined && principals.includes(creator);
        if (!isCreator && !inAudience) continue;
      }

      entries.push({
        title: info.title,
        uuid: info.uuid,
        lastModified: lastModifiedRaw,
        author: (md as { author?: string }).author,
        editor: (md as { editor?: string }).editor,
        isPrivate: isPrivate || undefined,
        creator: (md as { creator?: string }).creator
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
   * Lower-case and de-blank a caller-supplied system-keyword filter (#1004).
   * Returns null when there is nothing to filter on, so callers can skip the
   * per-page work entirely rather than testing against an empty set.
   */
  protected static normalizeSystemKeywordFilter(input?: string[]): Set<string> | null {
    if (!Array.isArray(input)) return null;
    const wanted = new Set(
      input.map(kw => String(kw).trim().toLowerCase()).filter(kw => kw.length > 0)
    );
    return wanted.size > 0 ? wanted : null;
  }

  /**
   * True when the page's frontmatter `system-keywords` contains at least one of
   * `wanted` (case-insensitive) — the OR semantics #1004 needs, because an
   * instance may configure several capture keywords and a page carries whichever
   * was active when it was written.
   */
  protected static hasAnySystemKeyword(
    metadata: PageFrontmatter | Record<string, unknown> | null | undefined,
    wanted: Set<string>
  ): boolean {
    const raw = (metadata as { 'system-keywords'?: unknown } | null | undefined)?.['system-keywords'];
    if (!Array.isArray(raw)) return false;
    return raw.some(kw => wanted.has(String(kw).trim().toLowerCase()));
  }

  /**
   * Pages owned by a user (#640). Base implementation: walks pageCache and
   * matches by metadata.author OR metadata.creator. VersioningFileProvider
   * overrides with the pageIndex-backed version which carries denormalised
   * fields for free.
   */
  async getPagesByCreator(
    username: string,
    ctx: ActorContext,
    options: import('../types/Provider.js').GetPagesByCreatorOptions = {}
  ): Promise<RecentChangeEntry[]> {
    if (!username) return [];

    const limit = typeof options.limit === 'number' && options.limit > 0 ? options.limit : 1000;
    const onlyPrivate = options.onlyPrivate === true;
    const sortBy = options.sortBy ?? 'lastModified-desc';
    const wantedSystemKeywords = FileSystemProvider.normalizeSystemKeywordFilter(options.systemKeywords);

    // #2097: `author` is matched against the values that name this user (their
    // identity @id, and the username on a page not yet converted).
    const references = options.references ?? [username];
    const entries: RecentChangeEntry[] = [];
    for (const info of this.pageCache.values()) {
      const md = info.metadata ?? {} as PageFrontmatter;
      const author = (md as { author?: string }).author;
      const creator = (md as { creator?: string }).creator;

      // #802 Slice 4: `private:true` is the sole privacy signal. Legacy
      // `system-location` retired. User-keywords:[private] read fallback
      // retained for now (#639 Slice E concern; out of #802 scope).
      const userKeywords = (md as { 'user-keywords'?: unknown })['user-keywords'];
      const userKeywordsArr = Array.isArray(userKeywords) ? userKeywords.map(String) : [];
      const isPrivate = (md as { private?: boolean }).private === true
        || userKeywordsArr.includes('private');
      // A private page's `creator` is its container owner, a username (#2097).
      const owned = (author !== undefined && references.includes(author)) || (isPrivate && creator === username);
      if (!owned) continue;

      if (wantedSystemKeywords && !FileSystemProvider.hasAnySystemKeyword(md, wantedSystemKeywords)) continue;
      if (onlyPrivate && !isPrivate) continue;

      const lastModified = (md as { lastModified?: string }).lastModified ?? '';
      entries.push({
        title: info.title,
        uuid: info.uuid,
        lastModified,
        author,
        editor: (md as { editor?: string }).editor,
        isPrivate: isPrivate || undefined,
        creator
      });
    }

    // #1456: the creator's private pages, when the requester is the creator.
    if (ctx.username === username) {
      await this.fillStoreCategories(ctx);
      for (const entry of this.storeEntriesFor(ctx)) {
        if (wantedSystemKeywords) {
          const md = await this.getPageMetadata(entry.name ?? entry.uuid, ctx);
          if (!FileSystemProvider.hasAnySystemKeyword(md, wantedSystemKeywords)) continue;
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
   * Pages edited by a user (#640 Phase 2). Walks pageCache, matches by
   * `metadata.editor`. VersioningFileProvider overrides with a pageIndex-
   * backed version.
   */
  async getPagesByEditor(
    username: string,
    ctx: ActorContext,
    options: import('../types/Provider.js').PagesScanOptions = {}
  ): Promise<RecentChangeEntry[]> {
    if (!username) return [];
    const limit = typeof options.limit === 'number' && options.limit > 0 ? options.limit : 1000;
    const sortBy = options.sortBy ?? 'lastModified-desc';

    const references = options.references ?? [username];
    const entries: RecentChangeEntry[] = [];
    for (const info of this.pageCache.values()) {
      const md = info.metadata ?? {} as PageFrontmatter;
      const editor = (md as { editor?: string }).editor;
      if (editor === undefined || !references.includes(editor)) continue;
      const lastModified = (md as { lastModified?: string }).lastModified ?? '';
      entries.push({
        title: info.title,
        uuid: info.uuid,
        lastModified,
        author: (md as { author?: string }).author,
        editor: (md as { editor?: string }).editor,
        isPrivate: (md as { private?: boolean }).private === true || undefined,
        creator: (md as { creator?: string }).creator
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
   * (#640 Phase 2). Walks pageCache. Excludes pages owned by any principal
   * (or, #2097, authored by one of `options.references`).
   */
  async getPagesSharedWith(
    principals: string[],
    options: import('../types/Provider.js').PagesScanOptions = {}
  ): Promise<RecentChangeEntry[]> {
    if (!principals || principals.length === 0) return [];
    const limit = typeof options.limit === 'number' && options.limit > 0 ? options.limit : 1000;
    const sortBy = options.sortBy ?? 'lastModified-desc';
    const principalSet = new Set(principals);
    const references = new Set(options.references ?? []);

    const entries: RecentChangeEntry[] = [];
    for (const info of this.pageCache.values()) {
      const md = info.metadata ?? {} as PageFrontmatter;
      const audienceRaw = (md as { audience?: unknown }).audience;
      const audience = Array.isArray(audienceRaw) ? audienceRaw.map(String) : [];
      if (audience.length === 0) continue;
      if (!audience.some((r) => principalSet.has(r))) continue;
      const author = (md as { author?: string }).author;
      const creator = (md as { creator?: string }).creator;
      if ((author && (principalSet.has(author) || references.has(author))) || (creator && principalSet.has(creator))) continue;

      const lastModified = (md as { lastModified?: string }).lastModified ?? '';
      entries.push({
        title: info.title,
        uuid: info.uuid,
        lastModified,
        author,
        editor: (md as { editor?: string }).editor,
        isPrivate: (md as { private?: boolean }).private === true || undefined,
        creator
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
   * Backup all pages to a serializable format
   *
   * Returns all page files with their content and relative paths.
   * This allows the backup to be restored to different directory locations.
   *
   * @returns {Promise<BackupData>} Backup data containing all pages
   */
  async backup(archive?: (part: string) => BackupArchiveTarget): Promise<BackupData> {
    logger.info('[FileSystemProvider] Starting backup...');

    if (!this.pagesDirectory || !this.requiredPagesDirectory) {
      throw new Error('FileSystemProvider not initialized - directories not set');
    }

    try {
      const backupData: BackupData = {
        providerName: 'FileSystemProvider',
        version: '1.0.0',
        timestamp: new Date().toISOString(),
        encoding: this.encoding,
        pages: [],
        requiredPages: [],
        statistics: {
          totalPages: 0,
          totalSize: 0
        }
      };

      this.vanishedInBackup = 0;
      // Backup regular pages
      const pagesFiles = await this.walkDir(this.pagesDirectory, true);
      const pagesMdFiles = pagesFiles.filter(f => f.toLowerCase().endsWith('.md'));

      for (const filePath of pagesMdFiles) {
        try {
          const content = await fs.readFile(filePath, this.encoding);
          const relativePath = path.relative(this.pagesDirectory, filePath);

          backupData.pages.push({
            relativePath: relativePath,
            content: content,
            size: Buffer.byteLength(content, this.encoding)
          });

          backupData.statistics.totalPages++;
          backupData.statistics.totalSize += Buffer.byteLength(content, this.encoding);
        } catch (error) {
          this.skipVanished(error, filePath);
        }
      }

      // Backup required pages
      // The pages folder is made at start, so its absence fails the backup; a site may have no required-pages folder.
      const requiredFiles = await fs.pathExists(this.requiredPagesDirectory) ? await this.walkDir(this.requiredPagesDirectory, true) : [];
      const requiredMdFiles = requiredFiles.filter(f => f.toLowerCase().endsWith('.md'));

      for (const filePath of requiredMdFiles) {
        try {
          const content = await fs.readFile(filePath, this.encoding);
          const relativePath = path.relative(this.requiredPagesDirectory, filePath);

          backupData.requiredPages.push({
            relativePath: relativePath,
            content: content,
            size: Buffer.byteLength(content, this.encoding)
          });

          backupData.statistics.totalPages++;
          backupData.statistics.totalSize += Buffer.byteLength(content, this.encoding);
        } catch (error) {
          this.skipVanished(error, filePath);
        }
      }

      // #3273: the public space's file records and their bytes, as bytes.
      const publicFiles = await this.backupPublicFiles();
      if (publicFiles.length) backupData.publicFiles = publicFiles;

      // #1387: the private tree, as bytes. `walkDir` skips it (#1456), so until
      // now an instance backup held no private store at all — a disk failure
      // lost every sealed one, and nobody found out until a restore.
      if (archive) await this.backupPrivateStoresToArchive(backupData, archive);
      else await this.backupPrivateStores(backupData);

      backupData.statistics.vanished = this.vanishedInBackup;
      logger.info(`[FileSystemProvider] Backup complete: ${backupData.statistics.totalPages} pages, ${(backupData.statistics.totalSize / 1024).toFixed(2)} KB${this.vanishedInBackup > 0 ? `; ${this.vanishedInBackup} deleted during the backup, skipped` : ''}`);

      return backupData;
    } catch (error) {
      logger.error('[FileSystemProvider] Backup failed:', error);
      throw error;
    }
  }

  /** The pages folder's own `{uuid}.file` and `{uuid}.bin` (#3273), read as bytes; a vault's travel with it. */
  private async backupPublicFiles(): Promise<NonNullable<BackupData['publicFiles']>> {
    const out: NonNullable<BackupData['publicFiles']> = [];
    if (!this.pagesDirectory) return out;
    for (const entry of await fs.readdir(this.pagesDirectory, { withFileTypes: true })) {
      if (!entry.isFile() || !(entry.name.endsWith(FILE_RECORD_EXT) || entry.name.endsWith(FILE_BYTES_EXT))) continue;
      const full = path.join(this.pagesDirectory, entry.name);
      try {
        const bytes = await fs.readFile(full);
        out.push({ name: entry.name, base64: bytes.toString('base64'), size: bytes.length });
      } catch (error) {
        this.skipVanished(error, full);
      }
    }
    return out;
  }

  /** Files and folders a running backup found deleted since they were listed (#1563); reset when a backup starts. */
  protected vanishedInBackup = 0;

  /**
   * A backup's read of `what` failed (#1563). Deleted since it was listed —
   * a page deleted while the site is backed up — it is skipped and counted,
   * never a failed backup. Any other error (EACCES, EIO, …) is rethrown, so
   * the backup is a failed one and says why.
   */
  protected skipVanished(error: unknown, what: string): void {
    if (!vanishedDuringBackup(error)) throw error;
    this.vanishedInBackup++;
    logger.debug(`[${this.constructor.name}] ${what} was deleted during the backup; skipped`);
  }

  /** #3403: stream the same private-store files the old document carried into an archive beside it. */
  private async backupPrivateStoresToArchive(backupData: BackupData, archive: (part: string) => BackupArchiveTarget): Promise<void> {
    if (!this.pagesDirectory) return;
    let created: BackupArchiveTarget | undefined;
    let owned = false;
    try {
      const L = resolvePrivateStoreLayout(this.privateStoreLayout);
      const root = L.privateRoot;
      const privateDir = path.join(this.pagesDirectory, root);
      const rootStat = await fs.lstat(privateDir).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return null;
        throw err;
      });
      if (!rootStat) return;
      // A private root that is a link to a folder was followed by earlier backups;
      // read through it, but never follow links below it.
      const actualRoot = rootStat.isSymbolicLink() ? await fs.realpath(privateDir) : privateDir;
      if (!(await fs.stat(actualRoot)).isDirectory()) throw new Error('the private-store root is not a folder');

      const readDir = async (dir: string): Promise<import('node:fs').Dirent[]> => {
        try {
          return await fs.readdir(dir, { withFileTypes: true });
        } catch (err) {
          if (vanishedDuringBackup(err)) return [];
          throw err;
        }
      };

      const selected: string[] = [];
      const omitted: string[] = [];
      const reportOmitted = (extra: string[] = []): void => {
        const all = [...omitted, ...extra];
        if (all.length === 0) return;
        backupData.privateWarnings = all.sort().map((rel) =>
          'The private-store entry ' + JSON.stringify(root + '/' + rel)
          + ' was left out of this backup. Check that entry in the site storage, then open /admin/backup and run the backup again.'
        );
      };
      for (const owner of await readDir(actualRoot)) {
        if (!owner.isDirectory()) {
          // A regular file here was never an owner's folder; links and special entries may stand for one.
          if (!owner.isFile()) omitted.push(owner.name);
          continue;
        }
        const userDir = privateUserDir(this.pagesDirectory, owner.name, this.privateStoreLayout);
        const entries = await readDir(userDir);
        for (const entry of entries) {
          if (entry.isFile() || (entry.isDirectory() && isValidStoreId(entry.name))) {
            selected.push(owner.name + '/' + entry.name);
            continue;
          }
          // #3100: a seal in progress leaves these beside the vault. Its staging copy is never a vault;
          // the pre-seal copy is stale once the vault is back, and is reported when the vault is missing.
          const transient = entry.isDirectory() ? /^(.+)\.(sealing|pre-seal)-(.+)$/.exec(entry.name) : null;
          if (transient && isValidStoreId(transient[1])
            && (transient[2] === 'sealing' || entries.some((e) => e.name === transient[1] && e.isDirectory()))) {
            continue;
          }
          omitted.push(owner.name + '/' + entry.name);
        }
      }
      reportOmitted();
      if (selected.length === 0) {
        const owners = (await readDir(actualRoot)).some((e) => e.isDirectory());
        if (!owners) return;
      }

      created = archive('private-stores');
      if (existsSync(created.path)) throw new Error(path.basename(created.path) + ' already exists; a backup never overwrites one');
      owned = true;
      const exclude = (relative: string): boolean => {
        const inner = relative.replace(/\/$/, '').split('/');
        // inner: owner / store / path within the store
        return inner.length > 2 && this.isVaultAttachmentPath(inner.slice(2).join('/'));
      };
      const outcome = await writeTreeArchive(created.path, actualRoot, {
        entries: selected,
        exclude,
        backupKey: created.backupKey
      });
      this.vanishedInBackup += outcome.vanished.length;
      if (outcome.skipped.length > 0) reportOmitted(outcome.skipped);
      backupData.privateArchive = {
        format: 1,
        archive: created.archive,
        files: outcome.files,
        bytes: outcome.bytes,
        ...(created.keyFingerprint ? { keyFingerprint: created.keyFingerprint } : {})
      };
      logger.info('[FileSystemProvider] Backed up ' + outcome.files + ' private file(s), ' + (outcome.bytes / 1024).toFixed(2) + ' KB, as stored, to ' + created.archive + vanishedNote(outcome.vanished));
    } catch (error) {
      if (owned && created) await fs.remove(created.path).catch(() => undefined);
      logger.error('[FileSystemProvider] Private stores were NOT backed up (#3403):', error);
      const detail = isSystemError(error) ? '' : ' (' + (error as Error).message + ')';
      throw new Error('The private stores could not be backed up' + detail
        + '. Check the site storage and the backup folder, then open /admin/backup and run the backup again.', { cause: error });
    }
  }

  /** The limit of a standalone, in-memory provider snapshot (#1387). Instance backups stream to an archive instead. */
  protected standalonePrivateBackupLimit = 256 * 1024 * 1024;

  /** A standalone provider snapshot carries private stores in the returned object, as older backups do (#1387). */
  private async backupPrivateStores(backupData: BackupData): Promise<void> {
    if (!this.pagesDirectory) return;

    const WARN_BYTES = 64 * 1024 * 1024;
    const HARD_BYTES = this.standalonePrivateBackupLimit;

    const owners = await listPrivateOwners(this.pagesDirectory, this.privateStoreLayout);
    if (owners.length === 0) return;

    const files: NonNullable<BackupData['privateFiles']> = [];
    let bytes = 0;

    const root = resolvePrivateStoreLayout(this.privateStoreLayout).privateRoot;
    for (const owner of owners) {
      // #1876: a vault's files and their index are AttachmentManager's, backed
      // up beside the document as stored bytes, never base64 in it — so they
      // are not even read here.
      const taken = await collectUser(this.pagesDirectory, owner, this.privateStoreLayout, (rel) => this.isVaultAttachmentPath(rel));

      const add = (relative: string, file: { bytes: Buffer; mtime: Date }): void => {
        bytes += file.bytes.length;
        files.push({
          relativePath: relative,
          base64: file.bytes.toString('base64'),
          size: file.bytes.length,
          mtime: file.mtime.toISOString()
        });
      };

      for (const file of taken.userFiles) add(`${root}/${owner}/${file.path}`, file);
      for (const store of taken.stores) {
        for (const file of store.files) add(`${root}/${owner}/${store.store}/${file.path}`, file);
      }
    }

    if (bytes > HARD_BYTES) {
      throw new Error('The private stores are too large for a standalone snapshot. Run a full backup from /admin/backup to save them as a streamed archive.');
    }

    if (bytes > WARN_BYTES) {
      logger.warn(
        `[FileSystemProvider] Private stores are ${(bytes / 1024 / 1024).toFixed(1)} MB — ` +
        'carried, but a backup is built whole in memory and base64 adds a third again (#1387).'
      );
    }

    backupData.privateFiles = files;
    logger.info(`[FileSystemProvider] Backed up ${files.length} private file(s), ${(bytes / 1024).toFixed(2)} KB, as stored`);
  }

  /**
   * The vaults a restore must treat as sealed (#1836), as `owner/store`: the
   * kind is sealed, the `store.json` on disk is, or the one in the backup is.
   * Asked of every vault the backup writes into, before anything is written.
   */
  private async vaultsSealedAfterRestore(backupData: BackupData, archived?: ExtractedPrivateArchive): Promise<Set<string>> {
    const sealed = new Set<string>();
    if (!this.pagesDirectory) return sealed;
    const archivedTargets: Array<{ relativePath: string; base64: string | undefined }> = [];
    if (archived) {
      for (const relativePath of archived.files) {
        const source = path.join(archived.root, relativePath);
        // Only the vault's store.json needs reading here, to learn whether the backup's vault is sealed.
        const meta = this.isStoreMetaFile(path.resolve(this.pagesDirectory, relativePath));
        archivedTargets.push({ relativePath, base64: meta ? (await fs.readFile(source)).toString('base64') : undefined });
      }
    }
    const targets = [
      ...archivedTargets,
      ...(Array.isArray(backupData.privateFiles) ? backupData.privateFiles : []).map((f) => ({ relativePath: f.relativePath, base64: f.base64 })),
      ...(Array.isArray(backupData.pages) ? backupData.pages : []).map((p) => ({ relativePath: p.relativePath, base64: undefined }))
    ];
    for (const { relativePath, base64 } of targets) {
      const file = path.resolve(this.pagesDirectory, relativePath);
      const vault = vaultOfFile(this.pagesDirectory, file, this.privateStoreLayout);
      if (!vault) continue;
      const key = `${vault.owner}/${vault.store}`;
      if (sealed.has(key)) continue;
      if (await vaultMustBeSealed(this.pagesDirectory, vault.owner, vault.store, this.privateStoreLayout)
        || (base64 !== undefined && this.isStoreMetaFile(file) && this.storeMetaIsSealed(Buffer.from(base64, 'base64')))) {
        sealed.add(key);
      }
    }
    return sealed;
  }

  /** A path inside a vault (relative to it) that is AttachmentManager's: its files folder or its file index (#1876). */
  private isVaultAttachmentPath(relativeToStore: string): boolean {
    const L = resolvePrivateStoreLayout(this.privateStoreLayout);
    return relativeToStore === L.files.storefiles || relativeToStore.startsWith(`${L.attachmentsDir}/`);
  }

  /** `file` is a vault's own `store.json`: `{privateroot}/{owner}/{store}/store.json`. */
  private isStoreMetaFile(file: string, rootDir: string | null = this.pagesDirectory): boolean {
    if (!rootDir) return false;
    const rel = path.relative(rootDir, file).split(path.sep);
    return rel.length === 4 && rel[3] === this.privateStoreLayout.files.storemeta;
  }

  private storeMetaIsSealed(bytes: Buffer): boolean {
    try {
      return (JSON.parse(bytes.toString('utf8')) as { encrypt?: unknown } | null)?.encrypt === true;
    } catch {
      return false;
    }
  }

  /**
   * Whether a backed-up file may go back into a sealed vault as it is (#1836):
   * every file there is sealed bytes, except `store.json`, which must itself
   * say sealed — one that does not would replace the wrapped DEK.
   */
  private isSealedRestoreFile(file: string, bytes: Buffer, rootDir: string | null = this.pagesDirectory): boolean {
    return this.isStoreMetaFile(file, rootDir) ? this.storeMetaIsSealed(bytes) : isSealedBytes(bytes);
  }

  /**
   * Resolve a backup-supplied relative path strictly inside `rootDir` (#3294, #3399).
   * Throws on empty strings, NUL bytes, absolute paths, or any path that escapes `rootDir`.
   */
  protected resolveInside(rootDir: string, relativePath: string, label: string): string {
    if (typeof relativePath !== 'string' || relativePath.length === 0 || relativePath.includes(' ') || path.isAbsolute(relativePath)) {
      throw new Error(`Refusing ${label} with unsafe path: ${String(relativePath)}`);
    }
    const base = path.resolve(rootDir);
    const resolved = path.resolve(base, relativePath);
    if (!resolved.startsWith(base + path.sep)) {
      throw new Error(`Refusing ${label} outside its target folder: ${relativePath}`);
    }
    return resolved;
  }

  /**
   * Populate a staged pages folder from `backupData` (#3399). Every path and
   * vault-sealing invariant is checked strictly; any violation throws so the
   * caller cleans up the staged tree and leaves live data untouched.
   */
  /** Read the bytes needed to apply the sealed-vault rule to one extracted private file. */
  private async archivedFileIsSealed(source: string, target: string, rootDir: string): Promise<boolean> {
    const bytes = this.isStoreMetaFile(target, rootDir) ? await fs.readFile(source) : await privateFilePrefix(source);
    return this.isSealedRestoreFile(target, bytes, rootDir);
  }

  private openPrivateArchive(backupData: BackupData, reader: PrivateArchiveReader | undefined, destination: string): Promise<ExtractedPrivateArchive> {
    return extractPrivateArchive(backupData, reader, destination, resolvePrivateStoreLayout(this.privateStoreLayout).privateRoot);
  }

  protected async populateStagedPagesDir(
    pagesStaged: string,
    backupData: BackupData,
    reader?: PrivateArchiveReader
  ): Promise<{ privateOmitted?: BackupData['privateOmitted'] }> {
    if (!backupData || backupData.privateArchive === undefined || !backupData.providerName || !this.pagesDirectory || !this.requiredPagesDirectory) {
      return this.populateStagedPagesContent(pagesStaged, backupData);
    }
    const archived = await this.openPrivateArchive(backupData, reader, pagesStaged);
    try {
      return await this.populateStagedPagesContent(pagesStaged, backupData, archived);
    } finally {
      await removePrivateRestoreScratch(archived.scratch);
    }
  }

  private async populateStagedPagesContent(
    pagesStaged: string,
    backupData: BackupData,
    archived?: ExtractedPrivateArchive
  ): Promise<{ privateOmitted?: BackupData['privateOmitted'] }> {
    if (!backupData || !backupData.providerName) {
      throw new Error('Invalid backup data: missing provider information');
    }
    if (!this.pagesDirectory || !this.requiredPagesDirectory) {
      throw new Error('FileSystemProvider not initialized - directories not set');
    }
    if (backupData.providerName !== 'FileSystemProvider') {
      logger.warn(`[FileSystemProvider] Backup is from different provider: ${backupData.providerName}`);
    }

    // #1836: decide sealed vaults before writing anything.
    const sealedVaults = await this.vaultsSealedAfterRestore(backupData, archived);

    // #3294: validate requiredPages paths even though shipped required-pages is read-only (#1405, #1693).
    if (Array.isArray(backupData.requiredPages)) {
      for (const page of backupData.requiredPages) {
        this.resolveInside(this.requiredPagesDirectory, page.relativePath, 'required page');
      }
    }

    // Public pages
    if (Array.isArray(backupData.pages)) {
      for (const page of backupData.pages) {
        const targetPath = this.resolveInside(pagesStaged, page.relativePath, 'page');
        const vault = vaultOfFile(pagesStaged, targetPath, this.privateStoreLayout);
        if (vault && sealedVaults.has(`${vault.owner}/${vault.store}`)) {
          throw new Error(`Refusing plaintext page inside sealed vault ${vault.owner}/${vault.store} (#1836)`);
        }
        await fs.ensureDir(path.dirname(targetPath));
        await writeFileAtomic(targetPath, page.content, this.encoding);
      }
    }

    // #3273: public file records and bytes
    if (Array.isArray(backupData.publicFiles)) {
      for (const file of backupData.publicFiles) {
        const ext = typeof file?.name === 'string' ? path.extname(file.name) : '';
        if (typeof file?.name !== 'string' || file.name !== path.basename(file.name)
          || !isUuid(path.basename(file.name, ext))
          || (ext !== FILE_RECORD_EXT && ext !== FILE_BYTES_EXT)) {
          throw new Error(`Refusing public file with unexpected name: ${String(file?.name)}`);
        }
        await writeFileAtomic(path.join(pagesStaged, file.name), Buffer.from(file.base64, 'base64'));
      }
    }

    // #3403: private stores streamed from the archive beside the document.
    if (archived) {
      for (const relativePath of archived.files) {
        const targetPath = this.resolveInside(pagesStaged, relativePath, 'private file');
        const source = path.join(archived.root, relativePath);
        const vault = vaultOfFile(pagesStaged, targetPath, this.privateStoreLayout);
        if (vault && sealedVaults.has(vault.owner + '/' + vault.store)
          && !await this.archivedFileIsSealed(source, targetPath, pagesStaged)) {
          throw new Error('Refusing to restore an unencrypted file inside sealed vault ' + vault.owner + '/' + vault.store
            + '. Choose a backup taken after this vault was encrypted on /admin/backup.');
        }
        await placePrivateFile(source, pagesStaged, relativePath, true);
      }
      return {};
    }

    // #1387: private vaults and shared folders, written back as raw bytes (sealed stays sealed).
    if (Array.isArray(backupData.privateFiles)) {
      for (const file of backupData.privateFiles) {
        const targetPath = this.resolveInside(pagesStaged, file.relativePath, 'private file');
        const bytes = Buffer.from(file.base64, 'base64');
        const vault = vaultOfFile(pagesStaged, targetPath, this.privateStoreLayout);
        if (vault && sealedVaults.has(`${vault.owner}/${vault.store}`)
          && !this.isSealedRestoreFile(targetPath, bytes, pagesStaged)) {
          throw new Error(`Refusing plaintext file inside sealed vault ${vault.owner}/${vault.store} (#1836)`);
        }
        await fs.ensureDir(path.dirname(targetPath));
        await writeFileAtomic(targetPath, bytes);
      }
      return {};
    }

    if (backupData.privateOmitted) {
      logger.error(
        `[FileSystemProvider] Staged restore backup carries NO private stores — ${backupData.privateOmitted.reason} ` +
        `(${backupData.privateOmitted.files} file(s), ${(backupData.privateOmitted.bytes / 1024 / 1024).toFixed(1)} MB).`
      );
      return { privateOmitted: backupData.privateOmitted };
    }

    return {};
  }

  /**
   * Stage a restore of the pages tree beside the live `pagesDirectory` for the
   * next start, all or nothing (#3399). Live files are never touched here.
   */
  async stageRestore(
    backupData: BackupData,
    siteRestore: SiteRestoreStaging,
    reader?: PrivateArchiveReader
  ): Promise<{ privateOmitted?: BackupData['privateOmitted'] }> {
    // #3404: a fresh host starts with this provider, while the backup may come
    // from the versioning provider. Keep that backup's history and trash.
    const versioned = backupData as (BackupData & { versions?: unknown; trash?: unknown }) | null;
    if (this.pagesDirectory && versioned && (Array.isArray(versioned.versions) || Array.isArray(versioned.trash))) {
      const { stageVersionedPages } = await import('./VersioningFileProvider.js');
      return await stageVersionedPages(
        { engine: this.engine, pagesDirectory: this.pagesDirectory, requiredPagesDirectory: this.requiredPagesDirectory,
          encoding: this.encoding, privateStoreLayout: this.privateStoreLayout },
        backupData, siteRestore, reader
      );
    }
    if (!this.pagesDirectory) {
      throw new Error('FileSystemProvider not initialized - directories not set');
    }
    const pagesStaged = siteRestore.stagedPathFor(this.pagesDirectory);
    rmSync(pagesStaged, { recursive: true, force: true });
    mkdirSync(pagesStaged, { recursive: true });
    try {
      const outcome = await this.populateStagedPagesDir(pagesStaged, backupData, reader);
      siteRestore.record([{ live: this.pagesDirectory, staged: pagesStaged }]);
      return outcome;
    } catch (err) {
      rmSync(pagesStaged, { recursive: true, force: true });
      throw new Error(`PageManager restore was not staged: ${(err as Error).message}`, { cause: err });
    }
  }

  /**
   * When `pagesDirectory` swaps at start, AttachmentManager has not initialized yet,
   * and its staged vault attachments live inside `<pages>/<privateRoot>/<owner>/<store>/`
   * as `<attachmentsDir>.staged` and `<storefiles>.staged`. Carry those pending staged
   * paths from `kept` (`pages.pre-restore`) into the newly swapped `live` tree so
   * AttachmentManager's start-time gate finds them at their manifest paths (#3399).
   */
  private carryOverPendingVaultAttachmentStages(keptPagesDir: string, livePagesDir: string): void {
    const layout = resolvePrivateStoreLayout(this.privateStoreLayout);
    const keptPrivateRoot = path.join(keptPagesDir, layout.privateRoot);
    if (!existsSync(keptPrivateRoot)) return;
    const names = [`${layout.attachmentsDir}.staged`, `${layout.files.storefiles}.staged`];
    for (const owner of readdirSync(keptPrivateRoot, { withFileTypes: true })) {
      if (!owner.isDirectory()) continue;
      const ownerDir = path.join(keptPrivateRoot, owner.name);
      for (const store of readdirSync(ownerDir, { withFileTypes: true })) {
        if (!store.isDirectory()) continue;
        const storeDir = path.join(ownerDir, store.name);
        for (const stagedName of names) {
          const src = path.join(storeDir, stagedName);
          if (!existsSync(src)) continue;
          const destDir = path.join(livePagesDir, layout.privateRoot, owner.name, store.name);
          mkdirSync(destDir, { recursive: true });
          const dest = path.join(destDir, stagedName);
          rmSync(dest, { recursive: true, force: true });
          renameSync(src, dest);
        }
      }
    }
  }

  /**
   * Apply any committed staged site restore for PageManager at start, before
   * reading `pagesDirectory` (#3399). Goes through BackupManager's module API (#1986).
   */
  protected async applyStagedPagesAtStart(extraLives: string[] = []): Promise<StagedRestoreAtStart | null> {
    this.stagedAppliedThisStart = true;
    if (!this.pagesDirectory) return null;
    await removePrivateRestoreLeftovers(this.pagesDirectory);
    const pagesLive = path.resolve(this.pagesDirectory);
    const allowedLives = new Set<string>([pagesLive, ...extraLives.map((p) => path.resolve(p))]);
    const allLives = [this.pagesDirectory, ...extraLives];
    const { applyStagedPartAtStart } = await import('../managers/BackupManager.js');
    const outcome = applyStagedPartAtStart(this.engine as unknown as import('../types/WikiEngine.js').WikiEngine, 'PageManager', {
      allowed: (swap) => allowedLives.has(path.resolve(swap.live)),
      mayBeStaged: () => allLives,
      put: (swap, kept) => {
        rmSync(kept, { recursive: true, force: true });
        if (existsSync(swap.live)) renameSync(swap.live, kept);
        mkdirSync(path.dirname(swap.live), { recursive: true });
        renameSync(swap.staged, swap.live);
        if (path.resolve(swap.live) === pagesLive && existsSync(kept)) {
          this.carryOverPendingVaultAttachmentStages(kept, swap.live);
        }
      }
    });
    if (outcome?.refused) {
      logger.error(`[FileSystemProvider] Staged page restore refused: ${outcome.refused}`);
    } else if (outcome && outcome.applied.length > 0) {
      logger.info(`[FileSystemProvider] Applied staged page restore (${outcome.applied.length} path(s))`);
    }
    return outcome;
  }

  /**
   * Restore pages from backup data
   *
   * Recreates all page files from the backup data.
   * Preserves directory structure and file content.
   *
   * @param {BackupData} backupData - Backup data from backup() method
   * @returns {Promise<void>}
   */
  async restore(backupData: BackupData, reader?: PrivateArchiveReader): Promise<void> {
    if (!backupData || backupData.privateArchive === undefined || !backupData.providerName || !this.pagesDirectory || !this.requiredPagesDirectory) {
      return this.restoreContent(backupData);
    }
    const archived = await this.openPrivateArchive(backupData, reader, this.pagesDirectory);
    try {
      await this.restoreContent(backupData, archived);
    } finally {
      await removePrivateRestoreScratch(archived.scratch);
    }
  }

  private async restoreContent(backupData: BackupData, archived?: ExtractedPrivateArchive): Promise<void> {
    logger.info('[FileSystemProvider] Starting restore...');

    if (!backupData || !backupData.providerName) {
      throw new Error('Invalid backup data: missing provider information');
    }

    if (backupData.providerName !== 'FileSystemProvider') {
      logger.warn(`[FileSystemProvider] Backup is from different provider: ${backupData.providerName}`);
    }

    if (!this.pagesDirectory || !this.requiredPagesDirectory) {
      throw new Error('FileSystemProvider not initialized - directories not set');
    }

    try {
      let restoredCount = 0;
      // #1836: which vaults are sealed, decided before anything is written.
      const sealedVaults = await this.vaultsSealedAfterRestore(backupData, archived);
      const refused: string[] = [];

      // Restore regular pages
      if (backupData.pages && Array.isArray(backupData.pages)) {
        for (const page of backupData.pages) {
          try {
            const targetPath = this.resolveInside(this.pagesDirectory, page.relativePath, 'page');
            const targetDir = path.dirname(targetPath);
            // A page entry is text: never written into a sealed vault (#1836).
            const vault = vaultOfFile(this.pagesDirectory, targetPath, this.privateStoreLayout);
            if (vault && sealedVaults.has(`${vault.owner}/${vault.store}`)) {
              refused.push(`${vault.owner}/${vault.store}`);
              continue;
            }

            // Ensure directory exists
            await fs.ensureDir(targetDir);

            // Write page file
            await writeFileAtomic(targetPath, page.content, this.encoding);
            restoredCount++;
          } catch (error) {
            logger.error(`[FileSystemProvider] Failed to restore page: ${page.relativePath}`, error);
          }
        }
      }

      // Restore required pages
      if (backupData.requiredPages && Array.isArray(backupData.requiredPages)) {
        for (const page of backupData.requiredPages) {
          try {
            const targetPath = this.resolveInside(this.requiredPagesDirectory, page.relativePath, 'required page');
            const targetDir = path.dirname(targetPath);

            // Ensure directory exists
            await fs.ensureDir(targetDir);

            // Write page file
            await writeFileAtomic(targetPath, page.content, this.encoding);
            restoredCount++;
          } catch (error) {
            logger.error(`[FileSystemProvider] Failed to restore required page: ${page.relativePath}`, error);
          }
        }
      }

      // #3273: the public space's file records and bytes, written back as bytes.
      for (const file of Array.isArray(backupData.publicFiles) ? backupData.publicFiles : []) {
        try {
          // A bare `{uuid}.file` or `{uuid}.bin`: a backup's name is still data.
          const ext = path.extname(file.name);
          if (file.name !== path.basename(file.name) || !isUuid(path.basename(file.name, ext)) || (ext !== FILE_RECORD_EXT && ext !== FILE_BYTES_EXT)) {
            logger.error(`[FileSystemProvider] Refusing public file with an unexpected name: ${file.name}`);
            continue;
          }
          await writeFileAtomic(path.join(this.pagesDirectory, file.name), Buffer.from(file.base64, 'base64'));
          restoredCount++;
        } catch (error) {
          logger.error(`[FileSystemProvider] Failed to restore public file: ${file.name}`, error);
        }
      }

      // #1387: private stores, written back as BYTES. Never through the text
      // path above: a sealed page is ciphertext, and an encoding round-trip
      // would leave a file that still looks like a file and never decrypts.
      let privateCount = 0;
      if (archived && this.pagesDirectory) {
        for (const relativePath of archived.files) {
          const targetPath = this.resolveInside(this.pagesDirectory, relativePath, 'private file');
          const source = path.join(archived.root, relativePath);
          const vault = vaultOfFile(this.pagesDirectory, targetPath, this.privateStoreLayout);
          if (vault && sealedVaults.has(vault.owner + '/' + vault.store)
            && !await this.archivedFileIsSealed(source, targetPath, this.pagesDirectory)) {
            refused.push(vault.owner + '/' + vault.store);
            continue;
          }
          await placePrivateFile(source, this.pagesDirectory, relativePath, false);
          privateCount++;
        }
      } else if (Array.isArray(backupData.privateFiles)) {
        for (const file of backupData.privateFiles) {
          try {
            // A backup is an operator's own file, but a relative path from one
            // is still data: join it and check it stayed inside the tree.
            const targetPath = path.resolve(this.pagesDirectory, file.relativePath);
            if (!targetPath.startsWith(path.resolve(this.pagesDirectory) + path.sep)) {
              logger.error(`[FileSystemProvider] Refusing private file outside the pages directory: ${file.relativePath}`);
              continue;
            }
            const bytes = Buffer.from(file.base64, 'base64');
            // #1836: a backup is written back as it was taken. One taken
            // before its vault was sealed is plaintext; written into the
            // vault as it is now, that is plaintext beside sealed files, and a
            // `store.json` that is not sealed would replace the wrapped DEK.
            const vault = vaultOfFile(this.pagesDirectory, targetPath, this.privateStoreLayout);
            if (vault && sealedVaults.has(`${vault.owner}/${vault.store}`)
              && !this.isSealedRestoreFile(targetPath, bytes)) {
              refused.push(`${vault.owner}/${vault.store}`);
              continue;
            }
            await fs.ensureDir(path.dirname(targetPath));
            await writeFileAtomic(targetPath, bytes);
            privateCount++;
          } catch (error) {
            logger.error(`[FileSystemProvider] Failed to restore private file: ${file.relativePath}`, error);
          }
        }
      } else if (backupData.privateOmitted) {
        // Say it plainly: this backup cannot put the private stores back.
        logger.warn(
          `[FileSystemProvider] This backup carries NO private stores — ${backupData.privateOmitted.reason} ` +
          `(${backupData.privateOmitted.files} file(s), ${(backupData.privateOmitted.bytes / 1024 / 1024).toFixed(1)} MB).`
        );
      }

      if (refused.length > 0) {
        logger.error(
          `[FileSystemProvider] ${refused.length} file(s) were NOT restored: they are not encrypted and their vault is ` +
          `(${[...new Set(refused)].join(', ')}). The backup was probably taken before the vault was sealed; ` +
          'the vault keeps what it has (#1836).'
        );
      }

      // Refresh page cache after restore
      await this.refreshPageList();

      logger.info(
        `[FileSystemProvider] Restore complete: ${restoredCount} pages restored, ` +
        `${privateCount} private file(s) restored, ${this.pageCache.size} pages in cache`
      );
    } catch (error) {
      logger.error('[FileSystemProvider] Restore failed:', error);
      throw error;
    }
  }

  /**
   * Re-identify a public page (#1464): give the page stored as `{fromUuid}.md`
   * the uuid `toUuid`, keeping its title, slug, content and version history.
   *
   * The one primitive the page door lacked: `savePage` derives a page's uuid
   * rather than taking one, and a delete keeps the history with the old uuid.
   * Called only by `PageManager.adoptUuid`, which does the index, audit and
   * shared-index work around it.
   *
   * Same steps, in the same order, as the required-pages sync's adopt loop did
   * itself before #1464:
   * 1. read `pages/{fromUuid}.md`, or else a stale `required-pages/{fromUuid}.md` copy
   * 2. write `pages/{toUuid}.md` with `uuid` rewritten to `toUuid`
   * 3. move `versions/{fromUuid}` to `versions/{toUuid}` and rewrite `manifest.json.pageId`
   * 4. remove the old page file and any stale required-pages copy
   *
   * Refused, with nothing written, when a different live page file or a
   * history tree already exists at the target uuid.
   *
   * A retry after a partial failure is resumed: if `{toUuid}.md` already
   * exists and its title and slug match the source, the earlier run wrote the
   * target and stopped before removing the old file. The remaining steps run.
   * If that target history is already in place and the source history is gone,
   * only the old file is removed. If both history trees are still present, the
   * retry is refused so neither tree is overwritten.
   */
  async reidentifyPage(fromUuid: string, toUuid: string): Promise<ReidentifyPageResult> {
    if (!this.pagesDirectory || !this.requiredPagesDirectory) {
      throw new Error('FileSystemProvider not initialized - directories not set');
    }
    if (!isSafePathSegment(fromUuid) || !isSafePathSegment(toUuid)) {
      return { status: 'refused', reason: 'a page id is not valid' };
    }
    const pagesDir = this.pagesDirectory;
    const oldDataPath = path.join(pagesDir, `${fromUuid}.md`);
    const oldRequiredPath = path.join(this.requiredPagesDirectory, `${fromUuid}.md`);
    const canonicalPath = path.join(pagesDir, `${toUuid}.md`);

    let oldPath: string | null = null;
    let removeOldData = false;
    if (await fs.pathExists(oldDataPath)) {
      oldPath = oldDataPath;
      removeOldData = true;
    } else if (await fs.pathExists(oldRequiredPath)) {
      oldPath = oldRequiredPath;
    }
    if (!oldPath) {
      return { status: 'missing', reason: `no page file for ${fromUuid}` };
    }
    const liveContent: string = await fs.readFile(oldPath, 'utf8');
    const parsed = matter(liveContent, {}) as { data: Record<string, unknown>; content: string };

    const oldVersionsDir = path.join(pagesDir, 'versions', fromUuid);
    const newVersionsDir = path.join(pagesDir, 'versions', toUuid);
    let resume = false;
    if (fromUuid !== toUuid && await fs.pathExists(canonicalPath)) {
      const targetContent: string = await fs.readFile(canonicalPath, 'utf8');
      const targetParsed = matter(targetContent, {}) as { data: Record<string, unknown>; content: string };
      const samePage =
        targetParsed.data.title === parsed.data.title &&
        targetParsed.data.slug === parsed.data.slug;
      if (!samePage) {
        return { status: 'refused', reason: `a page file already exists at ${toUuid}` };
      }
      resume = true;
    }
    if (fromUuid !== toUuid && await fs.pathExists(newVersionsDir)) {
      const sourceHistoryStillThere = await fs.pathExists(oldVersionsDir);
      if (!resume || sourceHistoryStillThere) {
        return { status: 'refused', reason: `a history tree already exists at ${toUuid}` };
      }
    }

    if (!resume) {
      parsed.data.uuid = toUuid;
      const updatedContent: string = matter.stringify(parsed.content, parsed.data);
      await fs.ensureDir(pagesDir);
      await writeFileAtomic(canonicalPath, updatedContent, 'utf8');
    } else {
      parsed.data.uuid = toUuid;
    }

    let historyMoved = false;
    if (fromUuid !== toUuid) {
      // #1107: version history is stored per uuid, so it travels with the page.
      // Moved before the old file is removed, so a failure leaves the page recoverable.
      if (await fs.pathExists(oldVersionsDir)) {
        if (await fs.pathExists(newVersionsDir)) {
          logger.warn(
            `[FileSystemProvider] refused version-history move ${fromUuid} → ${toUuid} ` +
            '— a version tree already exists at the destination; both left in place'
          );
        } else {
          await fs.move(oldVersionsDir, newVersionsDir);
          const manifestPath = path.join(newVersionsDir, 'manifest.json');
          try {
            const manifest = await fs.readJson(manifestPath) as Record<string, unknown>;
            manifest.pageId = toUuid;
            await writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
          } catch (err) {
            logger.warn(
              `[FileSystemProvider] moved version history for ${toUuid} but could not rewrite its manifest pageId:`,
              err
            );
          }
          historyMoved = true;
          logger.info(`[FileSystemProvider] moved version history ${fromUuid} → ${toUuid}`);
        }
      }

      if (removeOldData) {
        await fs.remove(oldDataPath);
        logger.info(`[FileSystemProvider] removed superseded page file ${fromUuid} (adopted as ${toUuid})`);
      }
      if (await fs.pathExists(oldRequiredPath)) {
        await fs.remove(oldRequiredPath);
        logger.info(`Adopt UUID: removed stale required-pages copy ${fromUuid}`);
      }
    }

    const title = typeof parsed.data.title === 'string' ? parsed.data.title : null;
    return {
      status: 'adopted',
      title,
      content: parsed.content,
      metadata: parsed.data,
      fromLivePage: removeOldData,
      historyMoved
    };
  }
}

export default FileSystemProvider;

