import BaseAttachmentProvider, { FileInfo, User, AttachmentResult } from './BaseAttachmentProvider.js';
import type { ProviderInfo, StoreFileEntry, StoreFileInput, StoreFileLocation } from '../types/Provider.js';
import { AttachmentMetadata } from '../types/index.js';
import type { AssetProvider, AssetRecord, AssetQuery, AssetPage, AssetInput, AssetMetadata, AssetMetadataPatch } from '../types/Asset.js';
import { UNKNOWN_UPLOADER } from '../types/Asset.js';
import type { FileVersionEntry } from '../types/Version.js';
import { appendFileVersion, fileHistory, firstFileVersion } from '../utils/fileVersions.js';
import type { CreativeWork, DigitalDocument } from '../types/Schema.js';
import sharp from 'sharp';
import { ExifTool } from 'exiftool-vendored';
import { transformImage, parseSize } from '../utils/imageTransform.js';
import fs from 'fs-extra';
import * as path from 'path';
import * as crypto from 'crypto';
import logger from '../utils/logger.js';
import { matchesMimeCategory } from '../utils/mimeCategory.js';
import { pdfTextLimits } from '../ice/pdfText.js';
import { isSealedBytes } from '../utils/privateStoreCrypto.js';
import type { ActorContext } from '../context/ActorContext.js';
import type AttachmentManager from '../managers/AttachmentManager.js';
import type { WikiEngine } from '../types/WikiEngine.js';
import type ConfigurationManager from '../managers/ConfigurationManager.js';
import type { BackupArchiveTarget, ManagerRestoreOptions, SiteRestoreStaging, StagedRestoreAtStart } from '../managers/BaseManager.js';
import { migrateLegacyPrivateAttachments } from '../utils/migrateLegacyPrivateAttachments.js';
import {
  applyAttachmentFilesAtStart,
  backupAttachmentFiles,
  stageAttachmentFiles,
  type AttachmentFilePlaces,
  type AttachmentFilesBackupData,
  type AttachmentFilesBackupOutcome
} from './attachmentFilesBackup.js';
import {
  DEFAULT_PRIVATE_STORE_LAYOUT,
  isRestorableFileId,
  parsePrivatePageName,
  privateStoreFilePath,
  storeFileIndexPath,
  privateStoreLayoutFromConfig,
  type PrivateStoreLayout
} from '../utils/privateStorePath.js';

/**
 * Schema.org Person metadata
 */
interface SchemaPerson {
  '@type': 'Person';
  name: string;
  email?: string;
}

/**
 * Schema.org mention reference
 */
interface SchemaMention {
  '@type'?: 'Thing';
  name?: string;
  url?: string;
}

/**
 * Schema.org CreativeWork metadata for attachments
 */
interface SchemaCreativeWork {
  '@context': 'https://schema.org';
  '@type': 'CreativeWork';
  identifier: string;
  name: string;
  description?: string;
  author?: SchemaPerson;
  editor?: SchemaPerson;
  dateCreated: string;
  dateModified: string;
  encodingFormat: string;
  contentSize: number;
  url: string;
  storageLocation: string;
  isFamilyFriendly?: boolean;
  isBasedOn?: string;
  mentions: SchemaMention[];
  /** Whether this attachment belongs to a private page */
  isPrivate?: boolean;
  /** Username of the page creator; set when isPrivate is true */
  creator?: string;
  /** Private-store id when the file lives in the page store (#1386) */
  store?: string;
  /** Structured metadata extracted at upload time (EXIF via sharp) — Phase 5 #405 */
  assetMetadata?: AssetMetadata;
  // --- PDF / docx embedded document metadata (Slice 5 of #755 / #759) ---
  /** Title embedded in the document (PDF /Info Title; docx core.xml dc:title). Distinct from the uploaded filename. */
  documentTitle?: string;
  /** Author embedded in the document (PDF /Info Author; docx dc:creator). Distinct from the uploader's user. */
  documentAuthor?: string;
  /** Subject / abstract embedded in the document (PDF /Info Subject; docx dc:description). */
  documentSubject?: string;
  /** Keywords / tags embedded in the document (PDF /Info Keywords; docx dc:subject). String array, deduplicated. */
  documentKeywords?: string[];
  /** Document's own CreationDate (when the file was first authored). Distinct from upload time. */
  documentDateCreated?: string;
  /** Document's own ModDate (last edit before upload). Distinct from upload time. */
  documentDateModified?: string;
  /** BCP-47 language tag from the document (PDF /Lang; docx core.xml dc:language). */
  inLanguage?: string;
  /** A PDF's embedded text (#2767), matched by a search and never shown; pages joined by a form feed. */
  bodyText?: string;
  /** Pages of that PDF with too little text to read, left for OCR (#2767). */
  needsOcr?: number[];
  /** The file's recorded versions (#1853); absent on a file stored before they were kept. */
  versions?: FileVersionEntry[];
}

/**
 * Options passed to storeAttachmentInternal for privacy-aware storage.
 *
 * #1460: a private destination is now REFUSED here rather than honoured — a
 * private file belongs in its store's own index ({@link
 * BasicAttachmentProvider.storeFileInStore}). These fields say which
 * destination was asked for, so the refusal can be specific.
 */
interface StoreAttachmentOptions {
  /** Whether the linked page is private */
  isPrivatePage?: boolean;
  /** Username of the private page creator */
  pageCreator?: string;
  /** Private-store id; destination is `{pages}/{privateroot}/{user}/{store}/` */
  store?: string;
  /** The content id (SHA-256) when the caller already computed it (#2130): the bytes are hashed once. */
  attachmentId?: string;
}

/**
 * Metadata file structure
 */
interface MetadataFile {
  '@context': 'https://schema.org';
  '@type': 'ItemList';
  name: string;
  description: string;
  attachments: SchemaCreativeWork[];
}

/**
 * Backup data structure
 */
interface BackupData extends Record<string, unknown> {
  providerName: string;
  timestamp: string;
  metadataFile: string;
  storageDirectory: string;
  attachments: Array<[string, SchemaCreativeWork]>;
}

/**
 * MIME type lookup table for disk-scan orphan fallback.
 * Used only when an attachment file exists on disk but has no metadata record.
 */
const EXTENSION_MIME_MAP: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.zip': 'application/zip'
};

/**
 * The extension to store a file under, given what the uploader called it and
 * what they said it was.
 *
 * A stored file is named `{generated-id}{ext}`. The id is ours; the extension
 * used to be whatever `path.extname()` returned for the uploaded name — and
 * that function does not promise an extension, it promises everything after
 * the last dot in the basename. For `photo.jpg` that is `.jpg`. For a name
 * written by hand in the request, such as `x.\..\..\etc\passwd`, it is
 * `.\etc\passwd`, and we pasted it onto the id without ever asking whether it
 * looked like an extension. Harmless on Linux, where `\` is an ordinary
 * character — but it is untrusted text in a filename we construct, which it
 * should never have been.
 *
 * So an extension is now defined rather than inherited: a short run of letters
 * and digits, and nothing else. It comes from
 *
 *   1. the uploaded name, when that already matches the definition — which is
 *      every real file, and keeps `.docx`, `.heic` and the rest that no table
 *      here lists; or
 *   2. the declared MIME type through the table above, a closed set we own; or
 *   3. nowhere, and the file is stored as the bare id, exactly as an
 *      extensionless upload has always been.
 *
 * Nothing downstream depends on this: a download's Content-Type comes from the
 * recorded `encodingFormat`, and the only reader of the stored extension is the
 * orphan-recovery scan, which maps it back through this same table.
 */
export function safeStoredExtension(originalName: string, mimeType?: string): string {
  const raw = path.extname(String(originalName ?? '')).replace(/^\./, '').toLowerCase();
  if (/^[a-z0-9]{1,8}$/.test(raw)) return `.${raw}`;

  const declared = String(mimeType ?? '').toLowerCase().split(';')[0].trim();
  const known = Object.entries(EXTENSION_MIME_MAP).find(([, mime]) => mime === declared);
  return known ? known[0] : '';
}

/**
 * Basic image details via sharp: dimensions, colour space, orientation, DPI
 * (#405). Non-critical — a failure never blocks the upload.
 */
async function extractImageMetadata(buffer: Buffer): Promise<AssetMetadata | null> {
  try {
    const sm = await sharp(buffer).metadata();
    const assetMeta: AssetMetadata = {};
    if (sm.orientation) assetMeta.orientation = sm.orientation;
    if (sm.space) assetMeta.colorSpace = sm.space;
    if (sm.width || sm.height) {
      assetMeta['imageWidth'] = sm.width;
      assetMeta['imageHeight'] = sm.height;
    }
    if (sm.density) assetMeta['dpi'] = sm.density;
    return Object.keys(assetMeta).length > 0 ? assetMeta : null;
  } catch {
    return null;
  }
}

/**
 * BasicAttachmentProvider - Filesystem-based attachment storage
 *
 * Implements attachment storage using filesystem with Schema.org CreativeWork metadata.
 * Attachments are stored in a shared directory structure, not tied to individual pages.
 * Page references are tracked via the "mentions" array in metadata.
 *
 * Based on JSPWiki's BasicAttachmentProvider:
 * https://github.com/apache/jspwiki/blob/master/jspwiki-main/src/main/java/org/apache/wiki/providers/BasicAttachmentProvider.java
 *
 * Features:
 * - Filesystem storage with SHA-256 content hashing
 * - Schema.org CreativeWork metadata format
 * - Shared storage model with page mentions tracking
 * - Automatic metadata persistence
 * - Backup/restore support
 */
class BasicAttachmentProvider extends BaseAttachmentProvider implements AssetProvider {
  private storageDirectory: string | null;
  /** What the start did with a staged restore of the files (#1876). */
  private restoreAtStart: StagedRestoreAtStart | null = null;
  /** Pre-#1386 attachments/{legacyprivateroot}/{user}/ — migrate-FROM and read fallback only. */
  private legacyPrivateDir: string | null;
  private pagesDirectory: string | null;
  private privateStoreLayout: PrivateStoreLayout;
  private thumbDir: string | null;
  private metadataFile: string | null;
  private attachmentMetadata: Map<string, SchemaCreativeWork>;
  private maxFileSize: number;
  private allowedMimeTypes: string[];
  private hashMethod: string;

  /**
   * Lazily-instantiated ExifTool worker (Slice 5 of #755 / #759).
   * Used to extract embedded document metadata from PDFs / docx at upload
   * time. Created on first use to avoid spawning a perl process when the
   * provider initialises but never sees a PDF or docx upload.
   */
  private _exiftool: ExifTool | null = null;
  private exiftool(): ExifTool {
    if (!this._exiftool) {
      this._exiftool = new ExifTool({ taskTimeoutMillis: 15000, maxProcs: 1 });
    }
    return this._exiftool;
  }

  /**
   * MIME types that carry extractable document metadata.
   * exiftool reads both via its PDF / OOXML modules.
   */
  private static readonly DOC_METADATA_MIME_TYPES: ReadonlySet<string> = new Set([
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document', // .docx
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',       // .xlsx
    'application/vnd.openxmlformats-officedocument.presentationml.presentation' // .pptx
  ]);

  constructor(engine: WikiEngine) {
    super(engine);
    this.storageDirectory = null;
    this.legacyPrivateDir = null;
    this.pagesDirectory = null;
    this.privateStoreLayout = DEFAULT_PRIVATE_STORE_LAYOUT;
    this.thumbDir = null;
    this.metadataFile = null;
    this.attachmentMetadata = new Map();
    this.maxFileSize = 10 * 1024 * 1024; // 10MB default
    this.allowedMimeTypes = []; // Empty = allow all
    this.hashMethod = 'sha256';
  }

  /**
   * Initialize the provider
   * All configuration access via ConfigurationManager
   *
   * @param options.readOnly - Open for reading only (#1852): load the index and
   *   change nothing on disk. No staged restore is applied, no folder is
   *   created, and neither start-up migration (legacy private files, stale
   *   paths) runs. For an operator report such as the files dry run.
   */
  async initialize(options: { readOnly?: boolean } = {}): Promise<void> {
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    if (!configManager) {
      throw new Error('BasicAttachmentProvider requires ConfigurationManager');
    }

    // Get storage directory configuration (ALL LOWERCASE)
    // Uses getResolvedDataPath to support INSTANCE_DATA_FOLDER
    this.storageDirectory = configManager.getResolvedDataPath(
      'ngdpbase.attachment.provider.basic.storagedir',
      './data/attachments'
    );
    if (!this.storageDirectory) {
      throw new Error('Storage directory not initialized');
    }

    // Get metadata file location (ALL LOWERCASE)
    // Uses getResolvedDataPath to support INSTANCE_DATA_FOLDER
    this.metadataFile = configManager.getResolvedDataPath(
      'ngdpbase.attachment.metadatafile',
      './data/attachments/attachment-metadata.json'
    );

    // Get size limits and allowed types from shared config (ALL LOWERCASE)
    const maxSizeBytes: number = configManager.getProperty(
      'ngdpbase.attachment.maxsize',
      10485760
    ) as number;
    this.maxFileSize = maxSizeBytes;

    const allowedTypesStr: string = configManager.getProperty(
      'ngdpbase.attachment.allowedtypes',
      ''
    ) as string;
    this.allowedMimeTypes = allowedTypesStr
      ? allowedTypesStr.split(',').map((t: string) => t.trim())
      : [];

    // Get provider-specific settings (ALL LOWERCASE)
    this.hashMethod = configManager.getProperty(
      'ngdpbase.attachment.provider.basic.hashmethod',
      'sha256'
    ) as string;

    this.pagesDirectory = configManager.getResolvedDataPath(
      'ngdpbase.page.provider.filesystem.storagedir',
      './data/pages'
    );
    this.privateStoreLayout = privateStoreLayoutFromConfig((key, fallback) =>
      configManager.getProperty(key, fallback)
    );
    const legacyRootRaw = configManager.getProperty(
      'ngdpbase.attachment.provider.basic.legacyprivateroot',
      'private'
    );
    const legacyRoot = typeof legacyRootRaw === 'string' && legacyRootRaw.length > 0
      ? legacyRootRaw
      : 'private';
    this.legacyPrivateDir = path.join(this.storageDirectory, legacyRoot);
    this.thumbDir = path.join(this.storageDirectory, '.thumbs');

    if (options.readOnly) {
      await this.loadMetadata();
      this.initialized = true;
      logger.info(`[BasicAttachmentProvider] Opened read-only with ${this.attachmentMetadata.size} attachments.`);
      return;
    }

    // #1876: a staged site restore goes in before the metadata is read.
    this.restoreAtStart = await applyAttachmentFilesAtStart(this.engine, this.filePlaces());
    if (this.restoreAtStart?.refused) logger.error(`[BasicAttachmentProvider] A staged restore of the attachment files was NOT applied: ${this.restoreAtStart.refused} (#1876)`);
    for (const a of this.restoreAtStart?.applied ?? []) logger.warn(`[BasicAttachmentProvider] Restore applied: ${a.live} (previous kept as ${path.basename(a.kept)}) (#1876)`);

    // Ensure directories exist. Do not create attachments/private — that is
    // migrate-FROM only; live private writes go to the page store (#1386).
    await fs.ensureDir(this.storageDirectory);
    await fs.ensureDir(path.dirname(this.metadataFile));

    logger.info(`[BasicAttachmentProvider] Storage directory: ${this.storageDirectory}`);
    logger.info(`[BasicAttachmentProvider] Metadata file: ${this.metadataFile}`);
    logger.info(`[BasicAttachmentProvider] Max file size: ${this.formatSize(this.maxFileSize)}`);
    logger.info(`[BasicAttachmentProvider] Hash method: ${this.hashMethod}`);

    // Load metadata
    await this.loadMetadata();

    if (this.pagesDirectory && this.legacyPrivateDir) {
      await migrateLegacyPrivateAttachments({
        attachmentsPrivateDir: this.legacyPrivateDir,
        pagesDirectory: this.pagesDirectory,
        layout: this.privateStoreLayout
      });
    }

    // Auto-correct stale storageLocation paths after a data migration.
    // If any entry's directory no longer matches the configured storageDirectory,
    // rewrite it in place and persist — prevents 404s without any manual intervention.
    await this.migrateStaleStoragePaths();

    this.initialized = true;
    logger.info(`[BasicAttachmentProvider] Initialized with ${this.attachmentMetadata.size} attachments.`);
  }


  /**
   * Verify that the attachment storage directory is accessible.
   *
   * Returns false when the directory cannot be read — e.g. a NAS or SLOW_STORAGE
   * volume that has been unmounted or an SMB share that has dropped.  AssetManager
   * uses this to skip the provider during fan-out rather than surfacing I/O errors
   * to end users.
   */
  async healthCheck(): Promise<boolean> {
    if (!this.storageDirectory) {
      // Not yet initialized — report degraded so the manager skips us
      return false;
    }
    try {
      await fs.access(this.storageDirectory, fs.constants.R_OK);
      return true;
    } catch (err) {
      logger.warn(`[BasicAttachmentProvider] healthCheck failed — storage directory unreachable: ${this.storageDirectory}`, err);
      return false;
    }
  }

  /**
   * Format bytes to human-readable size
   * @param bytes - Size in bytes
   * @returns Formatted size
   * @private
   */
  private formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  /**
   * Rewrite stale storageLocation paths after a data migration.
   *
   * Compares each entry's directory against the current storageDirectory.
   * If they differ, the absolute path is replaced with the correct one
   * (preserving the basename/hash filename) and metadata is saved once.
   * Private attachments are corrected to the page store (legacy leftovers
   * stay at attachments/{legacyprivateroot} until the file itself moves).
   */
  private async migrateStaleStoragePaths(): Promise<void> {
    if (!this.storageDirectory) return;

    let migrated = 0;
    for (const [, entry] of this.attachmentMetadata) {
      const basename = path.basename(entry.storageLocation);
      const expectedPath = await this.resolveAttachmentFilePath(entry, basename, { preferCanonical: true });

      if (entry.storageLocation !== expectedPath) {
        entry.storageLocation = expectedPath;
        migrated++;
      }
    }

    if (migrated > 0) {
      logger.warn(`[BasicAttachmentProvider] Migrated ${migrated} stale attachment path(s) to ${this.storageDirectory}`);
      await this.saveMetadata();
    }
  }

  /**
   * On-disk path for an attachment. Private files live in the page store;
   * a leftover under attachments/{legacyprivateroot} is read fallback only.
   */
  private async resolveAttachmentFilePath(
    entry: Pick<SchemaCreativeWork, 'isPrivate' | 'creator' | 'store' | 'storageLocation'>,
    basename: string,
    opts: { preferCanonical?: boolean } = {}
  ): Promise<string> {
    if (entry.isPrivate && entry.creator && this.pagesDirectory) {
      const storeId = entry.store ?? this.privateStoreLayout.defaultStoreId;
      const storePath = privateStoreFilePath(
        this.pagesDirectory,
        entry.creator,
        basename,
        storeId,
        this.privateStoreLayout
      );
      const legacyPath = this.legacyPrivateDir
        ? path.join(this.legacyPrivateDir, entry.creator, basename)
        : null;
      if (opts.preferCanonical) {
        if (legacyPath && await fs.pathExists(legacyPath) && !await fs.pathExists(storePath)) {
          return legacyPath;
        }
        return storePath;
      }
      if (await fs.pathExists(storePath)) return storePath;
      if (legacyPath && await fs.pathExists(legacyPath)) return legacyPath;
      return storePath;
    }
    if (!this.storageDirectory) {
      return entry.storageLocation;
    }
    return path.join(this.storageDirectory, basename);
  }

  /**
   * Load metadata from JSON file
   * @private
   */
  private async loadMetadata(): Promise<void> {
    try {
      if (!this.metadataFile) {
        throw new Error('Metadata file path not initialized');
      }

      if (!await fs.pathExists(this.metadataFile)) {
        this.attachmentMetadata = new Map();
        logger.info('[BasicAttachmentProvider] No existing metadata file, starting fresh');
        return;
      }

      const data = await fs.readFile(this.metadataFile, 'utf8' as BufferEncoding);
      const json: MetadataFile = JSON.parse(data) as MetadataFile;

      // Validate Schema.org format
      if (!json['@context'] || json['@context'] !== 'https://schema.org') {
        throw new Error('Invalid metadata file: missing or incorrect @context');
      }

      if (!json.attachments || !Array.isArray(json.attachments)) {
        throw new Error('Invalid metadata file: missing or invalid attachments array');
      }

      // Load into Map
      this.attachmentMetadata.clear();
      for (const attachment of json.attachments) {
        if (attachment.identifier) {
          this.attachmentMetadata.set(attachment.identifier, attachment);
        }
      }

      logger.info(`[BasicAttachmentProvider] Loaded ${this.attachmentMetadata.size} attachment metadata entries`);
    } catch (error: unknown) {
      logger.error('[BasicAttachmentProvider] Failed to load metadata:', error);
      this.attachmentMetadata = new Map();
    }
  }

  /**
   * Save metadata to JSON file
   * @private
   */
  private async saveMetadata(): Promise<void> {
    try {
      if (!this.metadataFile) {
        throw new Error('Metadata file path not initialized');
      }

      const json: MetadataFile = {
        '@context': 'https://schema.org',
        '@type': 'ItemList',
        'name': 'ngdpbase Attachments',
        'description': 'Metadata for all attachments in the wiki',
        'attachments': Array.from(this.attachmentMetadata.values())
      };

      await fs.writeFile(this.metadataFile, JSON.stringify(json, null, 2), 'utf8' as BufferEncoding);
      logger.info('[BasicAttachmentProvider] Metadata saved successfully');
    } catch (error: unknown) {
      logger.error('[BasicAttachmentProvider] Failed to save metadata:', error);
      throw error;
    }
  }

  /**
   * The shared pool's uploaders and editors (#2097): each record's
   * `author.name` and `editor.name` become what `convert` answers (the
   * identity @id), and the metadata file is written once when anything
   * changed. `convert` may throw (the identity store cannot answer); then
   * nothing is written. Returns how many values changed.
   */
  async convertPoolReferences(convert: (stored: string) => Promise<string>): Promise<number> {
    const updates: Array<() => void> = [];
    for (const record of this.attachmentMetadata.values()) {
      for (const field of ['author', 'editor'] as const) {
        const person = record[field];
        const stored = person?.name;
        if (!person || typeof stored !== 'string' || !stored) continue;
        const to = await convert(stored);
        if (to !== stored) updates.push(() => { person.name = to; });
      }
    }
    if (updates.length === 0) return 0;
    for (const apply of updates) apply();
    await this.saveMetadata();
    return updates.length;
  }

  /**
   * One vault's uploaders (#2097): each entry's `author` in the vault's own
   * files index, through the vault's I/O. Written once when anything
   * changed; nothing when `convert` throws. Returns how many values changed.
   */
  async convertStoreReferences(location: StoreFileLocation, convert: (stored: string) => Promise<string>): Promise<number> {
    const files = await this.readStoreIndex(location);
    const updates: Array<() => void> = [];
    for (const entry of Object.values(files)) {
      const stored = entry.author;
      if (typeof stored !== 'string' || !stored) continue;
      const to = await convert(stored);
      if (to !== stored) updates.push(() => { entry.author = to; });
    }
    if (updates.length === 0) return 0;
    for (const apply of updates) apply();
    await this.writeStoreIndex(location, files);
    return updates.length;
  }

  /**
   * Generate unique attachment ID using SHA-256 hash of content
   * @param buffer - File data
   * @returns Attachment ID (hash)
   * @private
   */
  private generateAttachmentId(buffer: Buffer): string {
    return crypto.createHash('sha256').update(buffer).digest('hex');
  }

  /**
   * Validate file against constraints
   * @param fileInfo - File information
   * @param alsoAllowed - Types allowed beyond the site's list: only an import's kept original into its receiver's own vault (#2061)
   * @private
   */
  private validateFile(fileInfo: FileInfo, alsoAllowed: readonly string[] = []): void {
    if (!fileInfo.size || fileInfo.size === 0) {
      throw new Error('File is empty');
    }

    if (fileInfo.size > this.maxFileSize) {
      throw new Error(`File too large. Maximum size: ${this.formatSize(this.maxFileSize)}`);
    }

    // Check MIME type if restrictions are configured
    if (this.allowedMimeTypes.length > 0) {
      const isAllowed = this.allowedMimeTypes.some((pattern: string) => {
        if (pattern.endsWith('/*')) {
          const prefix = pattern.slice(0, -2);
          return fileInfo.mimeType.startsWith(prefix);
        }
        return fileInfo.mimeType === pattern;
      }) || alsoAllowed.includes(fileInfo.mimeType.toLowerCase());

      if (!isAllowed) {
        throw new Error(`File type '${fileInfo.mimeType}' not allowed. Allowed types: ${this.allowedMimeTypes.join(', ')}`);
      }
    }
  }

  /**
   * Store an attachment with metadata (internal method using Schema.org format)
   * @param fileBuffer - File data
   * @param fileInfo - { originalName, mimeType, size }
   * @param metadata - Schema.org CreativeWork metadata
   * @param user - The uploader: `username` is recorded as author and editor (#1926)
   * @param options - Privacy-aware storage options
   * @returns Complete attachment metadata
   * @private
   */
  private async storeAttachmentInternal(
    fileBuffer: Buffer,
    fileInfo: FileInfo,
    metadata: Partial<SchemaCreativeWork> = {},
    user: User | null = null,
    options: StoreAttachmentOptions = {}
  ): Promise<SchemaCreativeWork> {
    // #1926: a new record names its uploader by username — never an email,
    // never 'Unknown'. AttachmentManager refuses an upload with nobody signed
    // in; this refuses a caller that hands no username, before anything is written.
    const uploader = user?.username;
    if (!uploader) {
      throw new Error('[BasicAttachmentProvider] an upload must name its uploader\'s username (#1926)');
    }

    // Validate file
    this.validateFile(fileInfo);

    // Generate content-based ID (once: a caller that already has it passes it, #2130)
    const attachmentId = options.attachmentId ?? this.generateAttachmentId(fileBuffer);

    // Check if attachment already exists (deduplication)
    const existing = this.attachmentMetadata.get(attachmentId);
    if (existing) {
      // #764 — when the existing record is a doc MIME, re-run exiftool on its
      // stored file and refresh the seven Slice-5 fields. Makes "re-upload to
      // refresh metadata" work for the per-file case (the bulk equivalent is
      // the attachments.rebuild job from Slice 5b / #763). Non-doc MIMEs
      // continue to short-circuit — image/video re-uploads shouldn't pay for
      // a perl process spawn.
      const existingMime = (existing.encodingFormat ?? '');
      const existingPath = (existing.storageLocation ?? '');
      if (BasicAttachmentProvider.DOC_METADATA_MIME_TYPES.has(existingMime) && existingPath) {
        try {
          const docMetadata = await this.extractDocMetadata(existingPath, existingMime);
          if (this.applyDocMetadataFields(existing, docMetadata)) {
            await this.saveMetadata();
            logger.info(`[BasicAttachmentProvider] Attachment dedup hit refreshed embedded metadata: ${attachmentId} (${fileInfo.originalName})`);
            return existing;
          }
        } catch (err) {
          // Non-fatal — re-extract failure should not block the dedup return.
          logger.warn(`[BasicAttachmentProvider] dedup re-extract failed for ${attachmentId} (${existingPath}): ${String(err)}`);
        }
      }
      logger.info(`[BasicAttachmentProvider] Attachment already exists: ${attachmentId} (${fileInfo.originalName})`);
      return existing;
    }

    if (!this.storageDirectory) {
      throw new Error('Storage directory not initialized');
    }

    // #1460: this is the SHARED POOL, and nothing private goes in it. A
    // private file belongs to its store — {@link storeFileInStore}, whose
    // index is the store's own — so a private destination here is refused
    // rather than written. It used to be honoured: the file went to the store
    // folder but its ORIGINAL NAME went into `attachment-metadata.json`, which
    // is the leak this issue closes. #1386 put the bytes in the right place
    // and left the name behind; the store's own index now carries both.
    if (options.isPrivatePage) {
      throw new Error(
        '[BasicAttachmentProvider] a private file belongs in its store, not the shared pool — use storeFileInStore (#1460)'
      );
    }

    const targetDir = this.storageDirectory;

    // Ensure target directory exists
    await fs.ensureDir(targetDir);

    // #1387: a defined extension, never raw text from the uploaded name.
    const ext = safeStoredExtension(fileInfo.originalName, fileInfo.mimeType);
    const fileName = `${attachmentId}${ext}`;
    const filePath = path.join(targetDir, fileName);

    // Write file to storage
    await fs.writeFile(filePath, fileBuffer);

    // Slice 5 of #755 (#759) — extract embedded document metadata for PDFs / docx.
    // Non-critical: failures log and continue without the embedded fields.
    const docMetadata = await this.extractDocMetadata(filePath, fileInfo.mimeType);

    // Create Schema.org CreativeWork metadata
    const now = new Date().toISOString();
    const author: SchemaPerson = { '@type': 'Person', 'name': uploader };

    const attachmentMetadata: SchemaCreativeWork = {
      '@context': 'https://schema.org',
      '@type': 'CreativeWork',
      'identifier': attachmentId,
      'name': fileInfo.originalName,
      'description': metadata.description || '',
      'author': author,
      'editor': author, // Initially same as author
      'dateCreated': now,
      'dateModified': now,
      'encodingFormat': fileInfo.mimeType,
      'contentSize': fileInfo.size,
      'url': `/attachments/${attachmentId}`,
      'storageLocation': filePath,
      'isFamilyFriendly': metadata.isFamilyFriendly !== undefined ? metadata.isFamilyFriendly : true,
      'isBasedOn': metadata.isBasedOn,
      'mentions': [], // Array of pages using this attachment
      // #1853: version 1 is the upload, recorded now.
      'versions': firstFileVersion(uploader, now),
      // #1460: a shared-pool record is public by construction — the private
      // branch above is refused, so these are no longer decided here.
      'isPrivate': false,
      'assetMetadata': (metadata).assetMetadata,
      // Slice 5 of #755 (#759) — embedded document metadata, spread only when present.
      ...(docMetadata?.title ? { documentTitle: docMetadata.title } : {}),
      ...(docMetadata?.author ? { documentAuthor: docMetadata.author } : {}),
      ...(docMetadata?.subject ? { documentSubject: docMetadata.subject } : {}),
      ...(docMetadata?.keywords ? { documentKeywords: docMetadata.keywords } : {}),
      ...(docMetadata?.dateCreated ? { documentDateCreated: docMetadata.dateCreated } : {}),
      ...(docMetadata?.dateModified ? { documentDateModified: docMetadata.dateModified } : {}),
      ...(docMetadata?.inLanguage ? { inLanguage: docMetadata.inLanguage } : {}),
      // #2767: the PDF's text layer, handed down by the door; #2771: kept while the pool is under the site's total.
      ...(metadata.needsOcr && this.roomForText(this.heldTextChars(this.attachmentMetadata.values()), (metadata.bodyText ?? '').length, 'the shared pool')
        ? { bodyText: metadata.bodyText ?? '', needsOcr: metadata.needsOcr }
        : {})
    };

    this.attachmentMetadata.set(attachmentId, attachmentMetadata);
    await this.saveMetadata();

    logger.info(`[BasicAttachmentProvider] Stored attachment: ${fileInfo.originalName} (${attachmentId})`);
    return attachmentMetadata;
  }

  /**
   * Store an attachment with metadata (BaseAttachmentProvider interface method)
   * @param fileBuffer - File data
   * @param fileInfo - { originalName, mimeType, size }
   * @param metadata - Attachment metadata
   * @param user - User object
   * @returns Attachment metadata
   */
  async storeAttachment(
    fileBuffer: Buffer,
    fileInfo: FileInfo,
    metadata: Partial<AttachmentMetadata> = {},
    user: User | null = null
  ): Promise<AttachmentMetadata> {
    // Image details for every upload through the door, not only store() (#1629).
    if (fileInfo.mimeType.startsWith('image/') && !metadata['assetMetadata']) {
      const assetMetadata = await extractImageMetadata(fileBuffer);
      if (assetMetadata) metadata = { ...metadata, assetMetadata };
    }

    // Extract privacy options from metadata (passed by AttachmentManager)
    const storeOptions: StoreAttachmentOptions = {
      isPrivatePage: metadata.isPrivatePage as boolean | undefined,
      pageCreator: metadata.pageCreator as string | undefined,
      store: metadata.store as string | undefined
    };

    // #2130: whether these bytes were already held, so the door's audit record
    // tells the truth. The id is computed once and handed on, never hashed twice.
    const attachmentId = this.generateAttachmentId(fileBuffer);
    const alreadyHeld = this.attachmentMetadata.has(attachmentId);
    const schemaMetadata = await this.storeAttachmentInternal(
      fileBuffer,
      fileInfo,
      metadata,
      user,
      { ...storeOptions, attachmentId }
    );

    // Convert Schema.org format to AttachmentMetadata
    const attachmentMetadata: AttachmentMetadata = {
      identifier: schemaMetadata.identifier,
      id: schemaMetadata.identifier,
      name: schemaMetadata.name,
      filename: schemaMetadata.name,
      pageUuid: metadata.pageUuid || '',
      encodingFormat: schemaMetadata.encodingFormat,
      mimeType: schemaMetadata.encodingFormat,
      contentSize: schemaMetadata.contentSize,
      size: schemaMetadata.contentSize,
      url: `/attachments/${schemaMetadata.identifier}`,
      uploadedAt: schemaMetadata.dateCreated,
      uploadedBy: schemaMetadata.author?.name || UNKNOWN_UPLOADER,
      filePath: schemaMetadata.storageLocation,
      description: schemaMetadata.description,
      isPrivate: schemaMetadata.isPrivate,
      creator: schemaMetadata.creator,
      ...(alreadyHeld ? { alreadyHeld: true } : {})
    };

    // Add page mention if pageUuid is provided
    if (metadata.pageUuid) {
      const pageMention: SchemaMention = {
        '@type': 'Thing',
        name: metadata.pageUuid,
        url: `/pages/${metadata.pageUuid}`
      };

      if (!schemaMetadata.mentions.some(m => m.name === metadata.pageUuid)) {
        schemaMetadata.mentions.push(pageMention);
        await this.saveMetadata();
      }
    }

    return attachmentMetadata;
  }

  /**
   * Get attachment file and metadata
   *
   * Falls back to a disk scan when metadata is missing but a file matching
   * `{attachmentId}.*` exists in the storage directory (orphaned file). This
   * handles the case where attachment metadata was lost without requiring a
   * data repair before the file can be served. A warning is logged so operators
   * know the metadata repair is still needed.
   *
   * @param attachmentId - Attachment identifier
   * @returns File buffer and metadata or null
   */
  async getAttachment(attachmentId: string): Promise<AttachmentResult | null> {
    const metadata = this.attachmentMetadata.get(attachmentId);
    if (!metadata) {
      return this.getOrphanedAttachment(attachmentId);
    }

    const basename = path.basename(metadata.storageLocation);
    const filePath = await this.resolveAttachmentFilePath(metadata, basename);

    try {
      const buffer = await fs.readFile(filePath);

      // Convert to AttachmentResult with AttachmentMetadata format
      const attachmentMetadata: AttachmentMetadata = {
        identifier: metadata.identifier,
        id: metadata.identifier,
        name: metadata.name,
        filename: metadata.name,
        pageUuid: metadata.mentions[0]?.name || '',
        encodingFormat: metadata.encodingFormat,
        mimeType: metadata.encodingFormat,
        contentSize: metadata.contentSize,
        size: metadata.contentSize,
        url: `/attachments/${metadata.identifier}`,
        uploadedAt: metadata.dateCreated,
        uploadedBy: metadata.author?.name || UNKNOWN_UPLOADER,
        filePath,
        description: metadata.description
      };

      return { buffer, metadata: attachmentMetadata };
    } catch (error: unknown) {
      logger.error(`[BasicAttachmentProvider] Failed to read attachment file: ${attachmentId} at ${filePath}`, error);
      return null;
    }
  }

  /**
   * Disk-scan fallback for orphaned attachment files (file on disk, no metadata record).
   * @param attachmentId - Attachment identifier (SHA-256 hash)
   * @returns File buffer and synthetic metadata, or null if not found
   * @private
   */
  private async getOrphanedAttachment(attachmentId: string): Promise<AttachmentResult | null> {
    if (!this.storageDirectory) {
      logger.warn(`[BasicAttachmentProvider] Attachment not found: ${attachmentId}`);
      return null;
    }

    try {
      const files = await fs.readdir(this.storageDirectory);
      const match = files.find(f => f.startsWith(attachmentId + '.') || f === attachmentId);
      if (!match) {
        logger.warn(`[BasicAttachmentProvider] Attachment not found: ${attachmentId}`);
        return null;
      }

      const ext = path.extname(match).toLowerCase();
      const mimeType = EXTENSION_MIME_MAP[ext] || 'application/octet-stream';
      logger.warn(
        `[BasicAttachmentProvider] Serving orphaned file without metadata: ${match} (${mimeType}) — metadata repair needed`
      );

      const filePath = path.join(this.storageDirectory, match);
      const buffer = await fs.readFile(filePath);

      const attachmentMetadata: AttachmentMetadata = {
        id: attachmentId,
        identifier: attachmentId,
        name: match,                // route uses metadata.name for Content-Disposition
        filename: match,
        pageUuid: '',
        encodingFormat: mimeType,   // route uses metadata.encodingFormat for Content-Type
        mimeType,
        contentSize: buffer.length, // route uses metadata.contentSize for Content-Length
        size: buffer.length,
        url: `/attachments/${attachmentId}`,
        uploadedAt: new Date().toISOString(),
        uploadedBy: UNKNOWN_UPLOADER,
        filePath
      };

      return { buffer, metadata: attachmentMetadata };
    } catch (error: unknown) {
      logger.error(`[BasicAttachmentProvider] Error during orphan fallback scan: ${attachmentId}`, error);
      return null;
    }
  }

  // ── Files in a private store (#1400, every store since #1460) ─────────────
  //
  // The store's own index lives beside its `store.json`; the files in its
  // `attachments/` folder, named `{uuid}.ext`. Both go through the location's
  // I/O, so an encrypted store's index and bytes are sealed without this
  // provider deciding it — and an unencrypted store's are written in the clear
  // by the same code, because encryption is the I/O's business and not this
  // file's. Nothing here touches the global metadata map.
  //
  // Encryption is also not what keeps an unencrypted store's files private:
  // its bytes are readable to anything with the disk. Who may reach them is
  // decided by the container rule at the manager door (#1460), exactly as the
  // page door decides a private page.

  private storeIndexFile(location: StoreFileLocation): string {
    return storeFileIndexPath(this.requirePagesDirectory(), location.owner, location.store, this.privateStoreLayout);
  }

  private storeFilePath(location: StoreFileLocation, fileName: string): string {
    return privateStoreFilePath(this.requirePagesDirectory(), location.owner, fileName, location.store, this.privateStoreLayout);
  }

  private requirePagesDirectory(): string {
    if (!this.pagesDirectory) throw new Error('[BasicAttachmentProvider] private stores need the pages directory');
    return this.pagesDirectory;
  }

  private async readStoreIndex(location: StoreFileLocation): Promise<Record<string, StoreFileEntry>> {
    const file = this.storeIndexFile(location);
    if (!await fs.pathExists(file)) return {};
    const parsed = JSON.parse(await location.io.readText(file)) as { version?: number; files?: Record<string, StoreFileEntry> };
    return parsed && typeof parsed.files === 'object' && parsed.files ? parsed.files : {};
  }

  private async writeStoreIndex(location: StoreFileLocation, files: Record<string, StoreFileEntry>): Promise<void> {
    const file = this.storeIndexFile(location);
    await fs.ensureDir(path.dirname(file));
    await location.io.writeText(file, JSON.stringify({ version: 1, files }));
  }

  // #2188: beside the index, through the store's own I/O, so a sealed store's is sealed too.
  private storeRenumberedFile(location: StoreFileLocation): string {
    return path.join(path.dirname(this.storeIndexFile(location)), 'files-renumbered.json');
  }

  /**
   * The ids a takeout import last gave the store's files that could not keep
   * their own (#2188), as takeout id → id here. Kept apart from the index, so
   * it outlives a delete of the file. Ids only.
   */
  async readStoreRenumbered(location: StoreFileLocation): Promise<Map<string, string>> {
    const file = this.storeRenumberedFile(location);
    if (!await fs.pathExists(file)) return new Map();
    const parsed = JSON.parse(await location.io.readText(file)) as { ids?: Record<string, unknown> };
    const ids = parsed && typeof parsed.ids === 'object' && parsed.ids ? parsed.ids : {};
    return new Map(Object.entries(ids).filter((e): e is [string, string] =>
      isRestorableFileId(e[0]) && typeof e[1] === 'string' && isRestorableFileId(e[1])));
  }

  /** Adds `pairs` (takeout id → id here) to {@link readStoreRenumbered}'s; a later pair for an id replaces the earlier. */
  async noteStoreRenumbered(location: StoreFileLocation, pairs: ReadonlyMap<string, string>): Promise<void> {
    if (pairs.size === 0) return;
    const ids = await this.readStoreRenumbered(location);
    for (const [from, to] of pairs) if (isRestorableFileId(from) && isRestorableFileId(to)) ids.set(from, to);
    const file = this.storeRenumberedFile(location);
    await fs.ensureDir(path.dirname(file));
    await location.io.writeText(file, JSON.stringify({ version: 1, ids: Object.fromEntries(ids) }));
  }

  /** The characters of PDF text these records hold (#2771). */
  private heldTextChars(records: Iterable<{ bodyText?: string }>): number {
    let held = 0;
    for (const record of records) held += record.bodyText?.length ?? 0;
    return held;
  }

  /**
   * Whether `adding` more characters of PDF text fit in one container (#2771):
   * the shared pool, or one store, each held to the site's
   * `ngdpbase.import.engine.pdf-text.max-total-chars`. Both are read whole and
   * rewritten on every save, so the figure bounds what each costs. A file that
   * does not fit is kept without text and the reason is logged, by container
   * and never by file name (a vault's names are private).
   */
  private roomForText(held: number, adding: number, where: string): boolean {
    const config = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    const max = pdfTextLimits((key, fallback) => config?.getProperty(key, fallback) ?? fallback)?.maxTotalChars ?? Number.POSITIVE_INFINITY;
    if (held + adding <= max) return true;
    logger.warn(`📄 PDF text not kept, the file is kept without it: the site's total of ${max} characters of PDF text in ${where} would be passed (ngdpbase.import.engine.pdf-text.max-total-chars)`);
    return false;
  }

  async storeFileInStore(
    location: StoreFileLocation,
    bytes: Buffer,
    file: StoreFileInput
  ): Promise<StoreFileEntry> {
    this.validateFile({ originalName: file.originalName, mimeType: file.mimeType, size: bytes.length }, file.keptOriginal?.types);
    const fingerprint = crypto.createHash('sha256').update(bytes).digest('hex');
    const files = await this.readStoreIndex(location);
    const now = new Date().toISOString();

    // Duplicates are found in THIS store only (operator, 2026-09-22) — never
    // the public pool or another store.
    const existing = Object.values(files).find((f) => f.fingerprint === fingerprint);
    if (existing) {
      const mention = !!file.pageName && !existing.mentions.includes(file.pageName);
      // #2061: the same bytes kept as an import's original are served as a download from now on.
      const download = !!file.keptOriginal && existing.download !== true;
      // #2767: bytes held before the text step existed get their text now.
      const text = !!file.textLayer && existing.needsOcr === undefined
        && this.roomForText(this.heldTextChars(Object.values(files)), file.textLayer.text.length, `the store '${location.store}'`);
      if (mention && file.pageName) existing.mentions.push(file.pageName);
      if (download) existing.download = true;
      if (text && file.textLayer) {
        existing.bodyText = file.textLayer.text;
        existing.needsOcr = file.textLayer.needsOcr;
      }
      if (mention || download || text) {
        existing.dateModified = now;
        await this.writeStoreIndex(location, files);
      }
      return existing;
    }

    // #2188: a restored file keeps its id when AttachmentManager found it free; a store never lists one id twice.
    if (file.id !== undefined && (!isRestorableFileId(file.id) || files[file.id])) {
      throw new Error('[BasicAttachmentProvider] that id is not free in this store');
    }
    const id = file.id ?? crypto.randomUUID();
    const fileName = `${id}${safeStoredExtension(file.originalName, file.mimeType)}`;
    const target = this.storeFilePath(location, fileName);
    await fs.ensureDir(path.dirname(target));
    await location.io.writeBytes(target, bytes);

    const entry: StoreFileEntry = {
      id,
      fileName,
      name: file.originalName,
      encodingFormat: file.mimeType,
      contentSize: bytes.length,
      fingerprint,
      description: file.description,
      ...(file.author ? { author: file.author } : {}),
      dateCreated: now,
      dateModified: now,
      mentions: file.pageName ? [file.pageName] : [],
      // #1853: in the store's own index, which is sealed when the store is.
      versions: firstFileVersion(file.author ?? UNKNOWN_UPLOADER, now),
      ...(file.keptOriginal ? { download: true as const } : {}),
      ...(file.textLayer && this.roomForText(this.heldTextChars(Object.values(files)), file.textLayer.text.length, `the store '${location.store}'`)
        ? { bodyText: file.textLayer.text, needsOcr: file.textLayer.needsOcr }
        : {})
    };
    files[id] = entry;
    await this.writeStoreIndex(location, files);
    logger.info(`[BasicAttachmentProvider] Stored a file in ${location.owner}'s store '${location.store}' (${id})`);
    return entry;
  }

  async getFileInStore(location: StoreFileLocation, id: string): Promise<{ entry: StoreFileEntry; bytes: Buffer } | null> {
    const entry = (await this.readStoreIndex(location))[id];
    if (!entry) return null;
    return { entry, bytes: await location.io.readBytes(this.storeFilePath(location, entry.fileName)) };
  }

  /** Everything this store lists, newest first — the store's half of a merged list (#1460). */
  async listFilesInStore(location: StoreFileLocation): Promise<StoreFileEntry[]> {
    return Object.values(await this.readStoreIndex(location))
      .sort((a, b) => new Date(b.dateCreated).getTime() - new Date(a.dateCreated).getTime());
  }

  async filesInStoreForPage(location: StoreFileLocation, pageName: string): Promise<StoreFileEntry[]> {
    return (await this.listFilesInStore(location)).filter((f) => f.mentions.includes(pageName));
  }

  /**
   * Add or remove `pageName` in one store file's mentions (#1460) — the store
   * index's half of save-time mention sync. `false` when this store does not
   * list `id`, so a caller can try the next of its own stores.
   */
  async setFileMentionInStore(
    location: StoreFileLocation,
    id: string,
    pageName: string,
    mentioned: boolean
  ): Promise<boolean> {
    return this.inStoreQueue(location, async () => {
      const files = await this.readStoreIndex(location);
      const entry = files[id];
      if (!entry) return false;
      const has = entry.mentions.includes(pageName);
      if (has === mentioned) return true;
      entry.mentions = mentioned
        ? [...entry.mentions, pageName]
        : entry.mentions.filter((m) => m !== pageName);
      entry.dateModified = new Date().toISOString();
      await this.writeStoreIndex(location, files);
      return true;
    });
  }

  /**
   * A user's description or filename edit of one store file (#3200, of #1853):
   * the change and its version in one write of the store's own index, so the
   * list is sealed when the store is and never reaches the shared index. The
   * stored `fileName` (the uuid on disk) is not touched: a filename edit
   * changes `name` only. Null when this store does not list `id`.
   */
  async updateFileMetadataInStore(
    location: StoreFileLocation,
    id: string,
    updates: { description?: string; name?: string },
    by: string
  ): Promise<StoreFileEntry | null> {
    return this.inStoreQueue(location, async () => {
      const files = await this.readStoreIndex(location);
      const entry = files[id];
      if (!entry) return null;
      const fields = [
        ...(updates.description !== undefined ? ['description'] : []),
        ...(updates.name !== undefined ? ['filename'] : [])
      ];
      if (fields.length === 0) return entry;
      if (updates.description !== undefined) entry.description = updates.description;
      if (updates.name !== undefined) entry.name = updates.name;
      const at = new Date().toISOString();
      entry.versions = appendFileVersion(entry.versions, { at, by, kind: 'metadata', fields });
      entry.dateModified = at;
      await this.writeStoreIndex(location, files);
      logger.info(`[BasicAttachmentProvider] Updated metadata for ${id} in ${location.owner}'s store '${location.store}' (${fields.join(', ')})`);
      return entry;
    });
  }

  /** A store entry as the asset record a caller of the edit door gets back. */
  storeEntryAsAssetRecord(entry: StoreFileEntry, location: StoreFileLocation): AssetRecord {
    return this.schemaToAssetRecord(this.storeEntryToSchema(entry, location));
  }

  /** The last write queued per store index, so a read-change-write of one index never overlaps another (#3200). */
  private readonly storeQueues = new Map<string, Promise<unknown>>();

  /**
   * Run `work` after every earlier write queued for this store's index: two
   * edits, or an edit and a page link, at once each read what the one before
   * wrote. A failure of one does not stop the next.
   */
  private inStoreQueue<T>(location: StoreFileLocation, work: () => Promise<T>): Promise<T> {
    const key = this.storeIndexFile(location);
    const run = (this.storeQueues.get(key) ?? Promise.resolve()).then(work, work);
    const tail = run.catch(() => undefined);
    this.storeQueues.set(key, tail);
    void tail.then(() => { if (this.storeQueues.get(key) === tail) this.storeQueues.delete(key); });
    return run;
  }

  /**
   * Move one record out of the global `attachment-metadata.json` and into its
   * store's own index (#1460), bytes and all.
   *
   * The file KEEPS the name it has: renaming it would break nothing that is
   * written down, but it would rewrite a file for no reason, and a store is
   * meant to be a directory an operator can read. The entry keeps the record's
   * identifier too — that id is the `/attachments/{id}` URL on every page that
   * references the file.
   *
   * Idempotent: a record already gone from the map, or a store that already
   * lists the id, is a no-op that answers `null`. The move itself is skipped
   * when the bytes are already in place.
   *
   * @returns the store entry it wrote, or null when there was nothing to move
   */
  async adoptRecordIntoStore(location: StoreFileLocation, id: string): Promise<StoreFileEntry | null> {
    const record = this.attachmentMetadata.get(id);
    if (!record) return null;

    const files = await this.readStoreIndex(location);
    const fileName = path.basename(record.storageLocation);
    const target = this.storeFilePath(location, fileName);

    if (!files[id]) {
      const source = await this.resolveAttachmentFilePath(record, fileName);
      if (path.resolve(source) !== path.resolve(target)) {
        if (!await fs.pathExists(source)) {
          // #1461: the file is named by id, never by its filename.
          logger.warn(`[BasicAttachmentProvider] Cannot move a private file into ${location.owner}'s store '${location.store}': its bytes are missing (${id})`);
          return null;
        }
        await fs.ensureDir(path.dirname(target));
        if (location.io.sealed) {
          // #1836: the shared pool is plaintext; into a sealed store the bytes
          // go through its I/O, sealed with its DEK — never moved as they are.
          if (await fs.pathExists(target)) {
            throw new Error(`a file is already at its place in ${location.owner}'s store '${location.store}' (${id})`);
          }
          await location.io.writeBytes(target, await fs.readFile(source));
          await fs.remove(source);
        } else {
          await fs.move(source, target, { overwrite: false });
        }
      } else if (location.io.sealed && await fs.pathExists(target)) {
        // Already in place (#1386 put private bytes in the store folder), but
        // not through its I/O: seal them where they are (#1836).
        const bytes = await fs.readFile(target);
        if (!isSealedBytes(bytes)) await location.io.writeBytes(target, bytes);
      }
      files[id] = {
        id,
        fileName,
        name: record.name,
        encodingFormat: record.encodingFormat,
        contentSize: record.contentSize,
        // The bytes are the file's own; hashing them again would be the same
        // answer the id already is, since a shared-pool id IS their SHA-256.
        fingerprint: id,
        description: record.description ?? '',
        ...(record.author?.name ? { author: record.author.name } : {}),
        dateCreated: record.dateCreated,
        dateModified: record.dateModified,
        mentions: (record.mentions ?? []).map((m) => m.name ?? '').filter(Boolean),
        ...(record.versions ? { versions: record.versions } : {})
      };
      await this.writeStoreIndex(location, files);
    }

    this.attachmentMetadata.delete(id);
    await this.saveMetadata();
    return files[id];
  }

  /**
   * The private records still sitting in the shared index (#1460) — what the
   * start-up migration has to move. Identifier, owner and store only: enough
   * to place the file, and nothing of its name leaves this method.
   *
   * Two ways a record says it is private, in order:
   *
   * - `isPrivate`, #1398's flag, written by `storeAttachmentInternal` together
   *   with `creator` and `store`. That is the record deciding from itself.
   * - failing that, a mention naming a private page — `private/{owner}/{store}/{title}`
   *   since #1456. The record is then placed by the page it is attached to,
   *   with `owner: null` so the caller confirms it through PageManager, which
   *   is what actually knows whose store a page is in.
   *
   * A record that is neither is a public attachment and is not listed: the
   * shared pool is exactly what stays behind.
   */
  privateRecordsInSharedIndex(): Array<{ id: string; owner: string | null; store: string | null; pages: string[] }> {
    const out: Array<{ id: string; owner: string | null; store: string | null; pages: string[] }> = [];
    for (const record of this.attachmentMetadata.values()) {
      const pages = (record.mentions ?? []).map((m) => m.name ?? '').filter(Boolean);
      if (record.isPrivate === true) {
        out.push({
          id: record.identifier,
          owner: record.creator ?? null,
          store: record.store ?? null,
          pages
        });
      } else if (pages.some((p) => parsePrivatePageName(p) !== null)) {
        out.push({ id: record.identifier, owner: null, store: null, pages });
      }
    }
    return out;
  }

  async deleteFileInStore(location: StoreFileLocation, id: string): Promise<StoreFileEntry | null> {
    const files = await this.readStoreIndex(location);
    const entry = files[id];
    if (!entry) return null;
    delete files[id];
    await this.writeStoreIndex(location, files);
    await fs.remove(this.storeFilePath(location, entry.fileName));
    logger.info(`[BasicAttachmentProvider] Deleted a file from ${location.owner}'s store '${location.store}' (${id})`);
    return entry;
  }

  // ── A page's files follow the page (#1842) ────────────────────────────────
  //
  // When a page moves into a vault, out of one, or between two, the files it
  // uses go with it. Each copy KEEPS the file's id, because that id is the
  // `/attachments/{id}` URL written in the page. The bytes are read as the
  // source keeps them and written as the destination does, through each side's
  // I/O: sealed going into a sealed vault, opened coming out. Copies only: the
  // caller removes the source once the copy is in place, so a failure leaves a
  // second copy, never none.

  /**
   * Copy a shared-pool file into a store under the same id, mentioned by
   * `pageName` there. The shared record is left as it is. A store that already
   * lists the id just gains the mention.
   *
   * @returns the store entry, or null when the pool has no such file
   */
  async copyRecordIntoStore(location: StoreFileLocation, id: string, pageName: string): Promise<StoreFileEntry | null> {
    const record = this.attachmentMetadata.get(id);
    if (!record) return null;
    const files = await this.readStoreIndex(location);
    if (files[id]) {
      await this.setFileMentionInStore(location, id, pageName, true);
      return files[id];
    }
    const fileName = path.basename(record.storageLocation);
    const source = await this.resolveAttachmentFilePath(record, fileName);
    if (!await fs.pathExists(source)) {
      logger.warn(`[BasicAttachmentProvider] Cannot copy a file into ${location.owner}'s store '${location.store}': its bytes are missing (${id})`);
      return null;
    }
    const bytes = await fs.readFile(source);
    const target = this.storeFilePath(location, fileName);
    await fs.ensureDir(path.dirname(target));
    await location.io.writeBytes(target, bytes);
    const entry: StoreFileEntry = {
      id,
      fileName,
      name: record.name,
      encodingFormat: record.encodingFormat,
      contentSize: bytes.length,
      fingerprint: crypto.createHash('sha256').update(bytes).digest('hex'),
      description: record.description ?? '',
      ...(record.author?.name ? { author: record.author.name } : {}),
      dateCreated: record.dateCreated,
      dateModified: new Date().toISOString(),
      mentions: [pageName],
      ...(record.versions ? { versions: record.versions } : {})
    };
    files[id] = entry;
    await this.writeStoreIndex(location, files);
    return entry;
  }

  /**
   * Copy a store's file into another store under the same id, mentioned by
   * `pageName` there. A destination that already lists the id just gains the
   * mention.
   *
   * @returns the destination's entry, or null when the source does not list it
   */
  async copyStoreFileToStore(from: StoreFileLocation, to: StoreFileLocation, id: string, pageName: string): Promise<StoreFileEntry | null> {
    const source = await this.getFileInStore(from, id);
    if (!source) return null;
    const files = await this.readStoreIndex(to);
    if (files[id]) {
      await this.setFileMentionInStore(to, id, pageName, true);
      return files[id];
    }
    const fileName = path.basename(source.entry.fileName);
    const target = this.storeFilePath(to, fileName);
    await fs.ensureDir(path.dirname(target));
    await to.io.writeBytes(target, source.bytes);
    // #2771: the text goes with the file only where the destination has room for it, as for an upload.
    const { bodyText, needsOcr, ...plain } = source.entry;
    const text = bodyText !== undefined && this.roomForText(this.heldTextChars(Object.values(files)), bodyText.length, `the store '${to.store}'`);
    const entry: StoreFileEntry = { ...plain, ...(text ? { bodyText, needsOcr } : {}), fileName, dateModified: new Date().toISOString(), mentions: [pageName] };
    files[id] = entry;
    await this.writeStoreIndex(to, files);
    return entry;
  }

  /**
   * Copy a store's file into the shared pool under the same id, opened, and
   * mentioned by `pageName` (a public page). A pool that already holds the id
   * just gains the mention.
   *
   * @returns true when the pool holds the file afterwards
   */
  async copyStoreFileToPool(from: StoreFileLocation, id: string, pageName: string): Promise<boolean> {
    const mention: SchemaMention = { '@type': 'Thing', name: pageName, url: `/view/${encodeURIComponent(pageName)}` };
    const existing = this.attachmentMetadata.get(id);
    if (existing) {
      if (!existing.mentions.some((m) => m.name === pageName)) {
        existing.mentions.push(mention);
        await this.saveMetadata();
      }
      return true;
    }
    if (!this.storageDirectory) throw new Error('Storage directory not initialized');
    const source = await this.getFileInStore(from, id);
    if (!source) return false;
    const fileName = path.basename(source.entry.fileName);
    const target = path.join(this.storageDirectory, fileName);
    await fs.ensureDir(this.storageDirectory);
    await fs.writeFile(target, source.bytes);
    const author: SchemaPerson | undefined = source.entry.author ? { '@type': 'Person', name: source.entry.author } : undefined;
    this.attachmentMetadata.set(id, {
      '@context': 'https://schema.org',
      '@type': 'CreativeWork',
      identifier: id,
      name: source.entry.name,
      description: source.entry.description,
      author,
      editor: author,
      dateCreated: source.entry.dateCreated,
      dateModified: new Date().toISOString(),
      encodingFormat: source.entry.encodingFormat,
      contentSize: source.bytes.length,
      url: `/attachments/${id}`,
      storageLocation: target,
      isFamilyFriendly: true,
      mentions: [mention],
      isPrivate: false
    });
    await this.saveMetadata();
    return true;
  }

  /**
   * Take a file out of the shared pool: its record, its bytes and any cached
   * thumbnails of it (#1842) — used when the file has moved into a vault and
   * no public page uses it any more, so no public copy of it is left.
   */
  async removeRecordFromPool(id: string): Promise<boolean> {
    const record = this.attachmentMetadata.get(id);
    if (!record) return false;
    await fs.remove(await this.resolveAttachmentFilePath(record, path.basename(record.storageLocation)));
    if (this.thumbDir && await fs.pathExists(this.thumbDir)) {
      for (const name of await fs.readdir(this.thumbDir)) {
        if (name.startsWith(`${id}-`)) await fs.remove(path.join(this.thumbDir, name));
      }
    }
    this.attachmentMetadata.delete(id);
    await this.saveMetadata();
    return true;
  }

  /**
   * Set a shared-pool record's mentions to exactly `names` (#1842), keeping the
   * mention objects it already has for those names.
   */
  async setPoolMentions(id: string, names: string[]): Promise<boolean> {
    const record = this.attachmentMetadata.get(id);
    if (!record) return false;
    const kept = (record.mentions ?? []).filter((m) => names.includes(m.name ?? ''));
    const added = names
      .filter((n) => !kept.some((m) => m.name === n))
      .map((n): SchemaMention => ({ '@type': 'Thing', name: n, url: `/view/${encodeURIComponent(n)}` }));
    record.mentions = [...kept, ...added];
    record.dateModified = new Date().toISOString();
    await this.saveMetadata();
    return true;
  }

  /**
   * Get attachment metadata only
   * @param attachmentId - Attachment identifier
   * @returns Attachment metadata or null
   */
  getAttachmentMetadata(attachmentId: string): Promise<AttachmentMetadata | null> {
    const schemaMetadata = this.attachmentMetadata.get(attachmentId);
    if (!schemaMetadata) {
      return Promise.resolve(null);
    }

    // Convert to AttachmentMetadata format
    const attachmentMetadata: AttachmentMetadata = {
      id: schemaMetadata.identifier,
      filename: schemaMetadata.name,
      pageUuid: schemaMetadata.mentions[0]?.name || '',
      mimeType: schemaMetadata.encodingFormat,
      size: schemaMetadata.contentSize,
      uploadedAt: schemaMetadata.dateCreated,
      uploadedBy: schemaMetadata.author?.name || UNKNOWN_UPLOADER,
      filePath: schemaMetadata.storageLocation,
      description: schemaMetadata.description,
      dateModified: schemaMetadata.dateModified,
      isPrivate: schemaMetadata.isPrivate,
      creator: schemaMetadata.creator,
      mentions: schemaMetadata.mentions
    };

    return Promise.resolve(attachmentMetadata);
  }

  /**
   * Update attachment metadata
   * @param attachmentId - Attachment identifier
   * @param updates - Metadata updates
   * @returns Success status
   */
  async updateAttachmentMetadata(attachmentId: string, updates: Partial<AttachmentMetadata>): Promise<boolean> {
    const metadata = this.attachmentMetadata.get(attachmentId);
    if (!metadata) {
      logger.warn(`[BasicAttachmentProvider] Cannot update - attachment not found: ${attachmentId}`);
      return false;
    }

    // Update metadata
    if (updates.description !== undefined) {
      metadata.description = updates.description;
    }
    if (updates.filename !== undefined) {
      metadata.name = updates.filename;
    }
    // #1853: a user's edit is a version, recorded in this same step. `mentions`
    // is the system keeping a page's link to the file: never a version.
    const edited = [
      ...(updates.description !== undefined ? ['description'] : []),
      ...(updates.filename !== undefined ? ['filename'] : [])
    ];
    const editorName = (updates.editor as { name?: unknown } | undefined)?.name;
    if (edited.length > 0 && typeof editorName === 'string' && editorName !== '') {
      this.recordMetadataVersion(metadata, editorName, edited);
    }
    // #1842: a page's mention set by attach/detach (save-time sync) is kept.
    // Ignoring it left a renamed or vaulted page's old name on the record
    // forever (detach filters into a new array), so a stale mention kept a
    // vault page's file in the shared pool.
    if (Array.isArray(updates.mentions)) {
      metadata.mentions = (updates.mentions as SchemaMention[])
        .filter((m) => typeof m?.name === 'string' && m.name !== '');
    }
    metadata.dateModified = new Date().toISOString();

    this.attachmentMetadata.set(attachmentId, metadata);
    await this.saveMetadata();

    logger.info(`[BasicAttachmentProvider] Updated metadata for: ${attachmentId}`);
    return true;
  }

  /**
   * Delete an attachment
   * @param attachmentId - Attachment identifier
   * @returns True if deleted, false if not found
   */
  async deleteAttachment(attachmentId: string): Promise<boolean> {
    const metadata = this.attachmentMetadata.get(attachmentId);
    if (!metadata) {
      logger.warn(`[BasicAttachmentProvider] Cannot delete - attachment not found: ${attachmentId}`);
      return false;
    }

    try {
      // Delete file
      await fs.unlink(metadata.storageLocation);

      // Remove metadata
      this.attachmentMetadata.delete(attachmentId);
      await this.saveMetadata();

      logger.info(`[BasicAttachmentProvider] Deleted attachment: ${attachmentId} (${metadata.name})`);
      return true;
    } catch (error: unknown) {
      logger.error(`[BasicAttachmentProvider] Failed to delete attachment: ${attachmentId}`, error);
      return false;
    }
  }

  /**
   * Check if attachment exists
   * @param attachmentId - Attachment identifier
   * @returns True if exists
   */
  attachmentExists(attachmentId: string): Promise<boolean> {
    return Promise.resolve(this.attachmentMetadata.has(attachmentId));
  }

  /**
   * Get all attachments metadata
   * @returns Array of attachment metadata
   */
  getAllAttachments(): Promise<AttachmentMetadata[]> {
    const schemaAttachments = Array.from(this.attachmentMetadata.values())
      .sort((a, b) => new Date(b.dateCreated).getTime() - new Date(a.dateCreated).getTime());

    return Promise.resolve(schemaAttachments.map((schema): AttachmentMetadata => ({
      // Required identifier from schema
      identifier: schema.identifier,
      // Legacy shape kept so existing callers don't break
      id: schema.identifier,
      filename: schema.name,
      name: schema.name,
      // #865: full mentions array passed through — the health report's orphan
      // check reads it; the legacy mapping used to strip it (pageUuid only),
      // which made every record look orphaned to getHealthReport.
      mentions: schema.mentions ?? [],
      // #865: keep the canonical field name alongside the legacy filePath
      // alias — the health report matches disk files against it.
      storageLocation: schema.storageLocation,
      pageUuid: schema.mentions?.[0]?.name || '',
      mimeType: schema.encodingFormat,
      encodingFormat: schema.encodingFormat,
      size: schema.contentSize,
      uploadedAt: schema.dateCreated,
      uploadedBy: schema.author?.name || UNKNOWN_UPLOADER,
      filePath: schema.storageLocation,
      description: schema.description,
      // Slice 5 of #755 (#759) — embedded document metadata fields surfaced
      // for CatalogSource.list() consumers (and any other AttachmentMetadata
      // caller that wants doc-level Title/Author/Keywords).
      ...(schema.documentTitle ? { documentTitle: schema.documentTitle } : {}),
      ...(schema.documentAuthor ? { documentAuthor: schema.documentAuthor } : {}),
      ...(schema.documentSubject ? { documentSubject: schema.documentSubject } : {}),
      ...(schema.documentKeywords ? { documentKeywords: schema.documentKeywords } : {}),
      ...(schema.documentDateCreated ? { documentDateCreated: schema.documentDateCreated } : {}),
      ...(schema.documentDateModified ? { documentDateModified: schema.documentDateModified } : {}),
      ...(schema.inLanguage ? { inLanguage: schema.inLanguage } : {})
    })));
  }

  /**
   * Get attachments used by a specific page
   * @param pageName - Page name/title
   * @returns Array of attachment metadata
   */
  getAttachmentsForPage(pageName: string): Promise<AttachmentMetadata[]> {
    const attachments: SchemaCreativeWork[] = [];
    const allMetadata = Array.from(this.attachmentMetadata.values());
    for (const metadata of allMetadata) {
      if (metadata.mentions && Array.isArray(metadata.mentions)) {
        const hasPage = metadata.mentions.some((mention: SchemaMention) =>
          mention.name === pageName || mention.url?.includes(pageName)
        );
        if (hasPage) {
          attachments.push(metadata);
        }
      }
    }

    const sortedAttachments = attachments.sort(
      (a, b) => new Date(b.dateCreated).getTime() - new Date(a.dateCreated).getTime()
    );

    return Promise.resolve(sortedAttachments.map((schema): AttachmentMetadata => ({
      identifier: schema.identifier,
      id: schema.identifier,
      name: schema.name,
      filename: schema.name,
      pageUuid: pageName,
      encodingFormat: schema.encodingFormat,
      mimeType: schema.encodingFormat,
      contentSize: schema.contentSize,
      size: schema.contentSize,
      url: `/attachments/${schema.identifier}`,
      uploadedAt: schema.dateCreated,
      uploadedBy: schema.author?.name || UNKNOWN_UPLOADER,
      filePath: schema.storageLocation,
      description: schema.description
    })));
  }

  /**
   * Find an attachment by its original filename across all attachments
   * @param filename - Original filename to search for
   * @returns Matching attachment metadata or null
   */
  async getAttachmentByFilename(filename: string): Promise<AttachmentMetadata | null> {
    for (const schema of this.attachmentMetadata.values()) {
      if (schema.name === filename) {
        return {
          identifier: schema.identifier,
          id: schema.identifier,
          name: schema.name,
          filename: schema.name,
          pageUuid: schema.mentions[0]?.name || '',
          encodingFormat: schema.encodingFormat,
          mimeType: schema.encodingFormat,
          contentSize: schema.contentSize,
          size: schema.contentSize,
          url: `/attachments/${schema.identifier}`,
          uploadedAt: schema.dateCreated,
          uploadedBy: schema.author?.name || UNKNOWN_UPLOADER,
          filePath: schema.storageLocation,
          description: schema.description
        };
      }
    }
    return null;
  }

  /**
   * List attachments for a page (AttachmentProvider interface method)
   * @param pageUuid - Page UUID
   * @returns Array of attachment metadata
   */
  async listAttachments(pageUuid: string): Promise<AttachmentMetadata[]> {
    return this.getAttachmentsForPage(pageUuid);
  }

  /**
   * Delete all attachments for a page
   * @param pageUuid - Page UUID
   * @returns Number of attachments deleted
   */
  async deletePageAttachments(pageUuid: string): Promise<number> {
    const attachments = await this.getAttachmentsForPage(pageUuid);
    let deleted = 0;

    for (const attachment of attachments) {
      const success = await this.deleteAttachment(attachment.id);
      if (success) {
        deleted++;
      }
    }

    return deleted;
  }

  /**
   * Refresh attachment list (rescan storage)
   * @returns Promise that resolves when complete
   */
  async refreshAttachmentList(): Promise<void> {
    await this.loadMetadata();
    logger.info('[BasicAttachmentProvider] Refreshed attachment list');
  }

  /**
   * #865 Slice 2: basenames of all stored attachment files on disk (top-level
   * storage dir; excludes .json bookkeeping). Used by the health report to
   * find recordless files and missing-file records.
   */
  async listStorageFiles(): Promise<string[]> {
    if (!this.storageDirectory) return [];
    try {
      const entries = await fs.readdir(this.storageDirectory, { withFileTypes: true });
      return entries
        .filter(e => e.isFile()
          && !e.name.toLowerCase().endsWith('.json')
          // metadata backups (.bak-reconcile / .bak-import-*) are bookkeeping,
          // not attachments — keep them out of the recordless report
          && !e.name.includes('.json.bak'))
        .map(e => e.name);
    } catch (err) {
      logger.warn('[BasicAttachmentProvider] listStorageFiles failed:', err);
      return [];
    }
  }

  /**
   * #865 Slice 3: move an attachment (record + stored file) into the
   * quarantine subdirectory instead of hard-deleting. The record is removed
   * from live metadata and appended to a per-run manifest inside quarantine/
   * so the operation is reversible by hand. Skips (returns false) on any
   * error — never deletes on failure (media-prune #867 precedent).
   */
  async quarantineAttachment(identifier: string, manifestPath: string): Promise<boolean> {
    if (!this.storageDirectory) return false;
    const record = this.attachmentMetadata.get(identifier);
    if (!record) return false;
    try {
      const quarantineDir = path.join(this.storageDirectory, 'quarantine');
      await fs.ensureDir(quarantineDir);
      const loc = record.storageLocation;
      if (typeof loc === 'string' && await fs.pathExists(loc)) {
        await fs.move(loc, path.join(quarantineDir, path.basename(loc)), { overwrite: false });
      }
      // Append record to the run manifest before removing it from live metadata
      let manifest: unknown[] = [];
      if (await fs.pathExists(manifestPath)) {
        manifest = await fs.readJson(manifestPath) as unknown[];
      }
      manifest.push(record);
      await fs.writeJson(manifestPath, manifest, { spaces: 2 });
      this.attachmentMetadata.delete(identifier);
      await this.saveMetadata();
      return true;
    } catch (err) {
      logger.warn(`[BasicAttachmentProvider] quarantineAttachment failed for ${identifier}:`, err);
      return false;
    }
  }

  /**
   * #865 Slice 3: move a recordless disk file into quarantine. Skips on error.
   */
  async quarantineFile(basename: string): Promise<boolean> {
    if (!this.storageDirectory) return false;
    // Defensive: basename only — no path separators, no metadata/backup files
    if (basename.includes('/') || basename.includes('..') || basename.toLowerCase().endsWith('.json') || basename.includes('.json.bak')) {
      return false;
    }
    try {
      const src = path.join(this.storageDirectory, basename);
      if (!(await fs.pathExists(src))) return false;
      const quarantineDir = path.join(this.storageDirectory, 'quarantine');
      await fs.ensureDir(quarantineDir);
      await fs.move(src, path.join(quarantineDir, basename), { overwrite: false });
      return true;
    } catch (err) {
      logger.warn(`[BasicAttachmentProvider] quarantineFile failed for ${basename}:`, err);
      return false;
    }
  }

  /** #865 Slice 3: absolute quarantine directory path (for manifests/report). */
  getQuarantineDir(): string | null {
    return this.storageDirectory ? path.join(this.storageDirectory, 'quarantine') : null;
  }

  /**
   * Get provider information
   * @returns Provider metadata
   */
  getProviderInfo(): ProviderInfo {
    return {
      name: 'BasicAttachmentProvider',
      version: '1.0.0',
      description: 'Filesystem storage with Schema.org metadata',
      features: [
        'content-deduplication',
        'schema-org-metadata',
        'shared-storage',
        'page-mentions-tracking',
        'mime-type-filtering',
        'size-limits'
      ]
    };
  }

  /**
   * Backup provider data
   * @returns Backup data
   */
  backup(): Promise<BackupData> {
    if (!this.metadataFile || !this.storageDirectory) {
      return Promise.reject(new Error('Provider not properly initialized'));
    }

    return Promise.resolve({
      providerName: 'BasicAttachmentProvider',
      timestamp: new Date().toISOString(),
      metadataFile: this.metadataFile,
      storageDirectory: this.storageDirectory,
      attachments: Array.from(this.attachmentMetadata.entries())
    });
  }

  /** Where the attachment files are, for their backup and staged restore (#1876). */
  private filePlaces(): AttachmentFilePlaces {
    if (!this.storageDirectory || !this.metadataFile) throw new Error('Provider not properly initialized');
    return { pool: this.storageDirectory, metadataFile: this.metadataFile, pagesDirectory: this.pagesDirectory, layout: this.privateStoreLayout };
  }

  /** The files themselves, beside the backup document (#1876): the shared pool and every vault's, as stored. */
  async backupFiles(archive: (part: string) => BackupArchiveTarget): Promise<AttachmentFilesBackupOutcome> {
    return backupAttachmentFiles(this.filePlaces(), archive);
  }

  /**
   * Stage the files and the shared metadata from a backup for the next start
   * (#1876). The metadata is the document's; the live files and metadata are
   * not touched.
   */
  async stageFilesRestore(providerBackup: Record<string, unknown>, files: AttachmentFilesBackupData, readArchive: NonNullable<ManagerRestoreOptions['readArchive']>, siteRestore: SiteRestoreStaging): Promise<{ skippedVaults: string[] }> {
    const entries = (providerBackup as Partial<BackupData>)?.attachments;
    if (!Array.isArray(entries)) throw new Error('Invalid backup data for BasicAttachmentProvider: no attachment metadata; nothing was staged');
    const json: MetadataFile = {
      '@context': 'https://schema.org',
      '@type': 'ItemList',
      'name': 'ngdpbase Attachments',
      'description': 'Metadata for all attachments in the wiki',
      'attachments': entries.map(([, metadata]) => metadata)
    };
    return stageAttachmentFiles(this.filePlaces(), readArchive, files, JSON.stringify(json, null, 2), siteRestore);
  }

  takeRestoreAtStart(): StagedRestoreAtStart | null {
    const outcome = this.restoreAtStart;
    this.restoreAtStart = null;
    return outcome;
  }

  /**
   * Restore provider data from backup
   * @param backupData - Backup data
   * @returns Promise that resolves when complete
   */
  async restore(backupData: Record<string, unknown>): Promise<void> {
    if (!backupData || !backupData.attachments) {
      throw new Error('Invalid backup data for BasicAttachmentProvider');
    }

    const typedBackupData = backupData as BackupData;

    logger.info(`[BasicAttachmentProvider] Restoring ${typedBackupData.attachments.length} attachments from backup`);

    // Restore metadata Map
    this.attachmentMetadata.clear();
    for (const [id, metadata] of typedBackupData.attachments) {
      this.attachmentMetadata.set(id, metadata);
    }

    // Save to file
    await this.saveMetadata();

    logger.info('[BasicAttachmentProvider] Restore completed successfully');
  }

  // -------------------------------------------------------------------------
  // AssetProvider interface (Epic #405 Phase 1)
  // -------------------------------------------------------------------------

  readonly id = 'local';
  readonly displayName = 'Local Attachments';
  readonly capabilities: import('../types/Asset.js').ProviderCapability[] = ['upload', 'search', 'stream', 'thumbnail'];

  /**
   * AssetProvider.getThumbnail() — generate (and cache) a JPEG thumbnail for image attachments.
   * Returns null for non-image attachments or when the source file cannot be processed.
   */
  async getThumbnail(id: string, size: string): Promise<Buffer | null> {
    const schema = this.attachmentMetadata.get(id);
    if (!schema || !schema.encodingFormat.startsWith('image/')) return null;
    if (!this.thumbDir) return null;

    const dims = parseSize(size);
    if (!dims) return null;

    const thumbPath = path.join(this.thumbDir, `${id}-${size}.jpg`);

    if (await fs.pathExists(thumbPath)) {
      return fs.readFile(thumbPath);
    }

    try {
      const buffer = await transformImage(schema.storageLocation, {
        width: dims.width,
        height: dims.height,
        fit: 'inside',
        format: 'jpeg',
        quality: 85
      });
      await fs.ensureDir(this.thumbDir);
      await fs.writeFile(thumbPath, buffer);
      return buffer;
    } catch (err) {
      logger.warn(`[BasicAttachmentProvider] Thumbnail generation failed for ${id}: ${String(err)}`);
      return null;
    }
  }

  /**
   * Extract embedded document metadata via ExifTool (Slice 5 of #755 / #759).
   *
   * Handles PDFs and Office Open XML (`.docx`, `.xlsx`, `.pptx`). Returns the
   * subset of fields we map into `SchemaCreativeWork` per the schemas.md
   * `DigitalDocument` per-source mapping. Returns null for non-document MIME
   * types or when extraction fails (treated as non-fatal — uploads always
   * succeed even if metadata extraction trips).
   */
  private async extractDocMetadata(filePath: string, mimeType: string): Promise<{
    title?: string;
    author?: string;
    subject?: string;
    keywords?: string[];
    dateCreated?: string;
    dateModified?: string;
    inLanguage?: string;
  } | null> {
    if (!BasicAttachmentProvider.DOC_METADATA_MIME_TYPES.has(mimeType)) return null;

    try {
      // exiftool-vendored's `Tags` type is strict and doesn't declare PDF/docx
      // fields like ModDate, Language, Subject. Double-cast through `unknown`
      // to a loose bag so we can read them — single-step casts get stripped by
      // `@typescript-eslint/no-unnecessary-type-assertion` on commit.
      const rawTags = await this.exiftool().read(filePath);
      const tags = rawTags as unknown as Record<string, unknown>;

      const title = typeof tags.Title === 'string' && tags.Title ? tags.Title : undefined;
      // Author — try both PDF (Author) and OOXML (Creator).
      const rawAuthor = tags.Author ?? tags.Creator;
      const author: string | undefined = Array.isArray(rawAuthor)
        ? (typeof rawAuthor[0] === 'string' ? rawAuthor[0] : undefined)
        : (typeof rawAuthor === 'string' && rawAuthor ? rawAuthor : undefined);
      const subject = typeof tags.Subject === 'string' && tags.Subject ? tags.Subject : undefined;

      // Keywords: PDF emits a comma- or semicolon-delimited string; docx emits
      // an array. Normalise to deduped string[].
      const rawKeywords = tags.Keywords;
      let keywords: string[] | undefined;
      if (Array.isArray(rawKeywords)) {
        keywords = (rawKeywords as unknown[]).filter((k): k is string => typeof k === 'string' && k.length > 0);
      } else if (typeof rawKeywords === 'string' && rawKeywords) {
        keywords = rawKeywords.split(/[,;]\s*/).map(k => k.trim()).filter(Boolean);
      }
      if (keywords && keywords.length > 0) {
        keywords = [...new Set(keywords)];
      } else {
        keywords = undefined;
      }

      // Dates: exiftool-vendored returns ExifDateTime-shaped objects with .year, .month, etc.
      const dateCreated = this.formatExifDate(tags.CreationDate ?? tags.CreateDate);
      const dateModified = this.formatExifDate(tags.ModifyDate ?? tags.ModDate);

      const inLanguage = typeof tags.Language === 'string' && tags.Language ? tags.Language : undefined;

      // Treat all-undefined as "no useful metadata" — return null so the caller
      // can leave the new fields off the SchemaCreativeWork entirely.
      if (!title && !author && !subject && !keywords && !dateCreated && !dateModified && !inLanguage) {
        return null;
      }

      return { title, author, subject, keywords, dateCreated, dateModified, inLanguage };
    } catch (err) {
      logger.warn(`[BasicAttachmentProvider] extractDocMetadata failed for ${filePath}: ${String(err)}`);
      return null;
    }
  }

  /**
   * Slice 5b of #760 (#763) — walk every stored attachment and re-extract
   * embedded document metadata for the supported doc MIMEs. Backfills the
   * seven Slice-5 fields (documentTitle / documentAuthor / documentSubject /
   * documentKeywords / documentDateCreated / documentDateModified /
   * inLanguage) on pre-v3.27.0 records that never went through the
   * Slice-5 extraction path at upload time.
   *
   * Per-file failures are non-fatal (logged + counted) — mirrors the
   * existing `extractDocMetadata` contract where uploads succeed even when
   * exiftool trips. Non-document MIMEs are skipped without modification.
   * Returns a summary suitable for the background-job report.
   */
  async backfillDocMetadata(
    onProgress?: (processed: number, total: number) => void
  ): Promise<{ scanned: number; updated: number; skipped: number; errors: number }> {
    const summary = { scanned: 0, updated: 0, skipped: 0, errors: 0 };
    const entries = Array.from(this.attachmentMetadata.entries());
    const total = entries.length;
    let dirty = false;

    for (const [id, meta] of entries) {
      summary.scanned++;
      const mime = (meta.encodingFormat ?? '');
      const filePath = (meta.storageLocation ?? '');

      if (!BasicAttachmentProvider.DOC_METADATA_MIME_TYPES.has(mime)) {
        summary.skipped++;
        if (onProgress) onProgress(summary.scanned, total);
        continue;
      }
      if (!filePath) {
        // Metadata record without a storageLocation — can't re-read the file.
        // Count as error so the operator can investigate, but continue.
        logger.warn(`[BasicAttachmentProvider] backfillDocMetadata: attachment ${id} has no storageLocation; cannot re-extract`);
        summary.errors++;
        if (onProgress) onProgress(summary.scanned, total);
        continue;
      }

      try {
        const docMetadata = await this.extractDocMetadata(filePath, mime);
        if (this.applyDocMetadataFields(meta, docMetadata)) {
          summary.updated++;
          dirty = true;
        }
      } catch (err) {
        logger.warn(`[BasicAttachmentProvider] backfillDocMetadata failed for ${id} (${filePath}): ${String(err)}`);
        summary.errors++;
      }
      if (onProgress) onProgress(summary.scanned, total);
    }

    if (dirty) {
      await this.saveMetadata();
    }
    logger.info(
      `[BasicAttachmentProvider] backfillDocMetadata complete — scanned=${summary.scanned} ` +
        `updated=${summary.updated} skipped=${summary.skipped} errors=${summary.errors}`
    );
    return summary;
  }

  /**
   * Apply extracted doc-metadata to a stored record field-by-field. Sets each
   * field when the extracted value exists; clears when extraction returned
   * null/undefined for that field. Per-field mutation so a partial re-extract
   * doesn't drop unrelated existing data. Returns true when the record
   * changed (caller decides whether to persist).
   *
   * Shared by `backfillDocMetadata` (Slice 5b / #763) and
   * `storeAttachmentInternal`'s dedup-by-hash branch (#764). Keeping the
   * two call sites on the same helper ensures their "set vs clear stale"
   * semantics stay in lockstep.
   */
  private applyDocMetadataFields(
    record: SchemaCreativeWork,
    extracted: { title?: string; author?: string; subject?: string; keywords?: string[];
                 dateCreated?: string; dateModified?: string; inLanguage?: string } | null | undefined
  ): boolean {
    const target = record as unknown as Record<string, unknown>;
    const apply = (key: string, value: string | string[] | undefined): boolean => {
      if (value === undefined || (Array.isArray(value) && value.length === 0)) {
        if (target[key] !== undefined) { delete target[key]; return true; }
        return false;
      }
      const before = target[key];
      const changed = Array.isArray(value)
        ? JSON.stringify(before) !== JSON.stringify(value)
        : before !== value;
      if (changed) { target[key] = value; return true; }
      return false;
    };
    let changed = false;
    changed = apply('documentTitle',         extracted?.title)        || changed;
    changed = apply('documentAuthor',        extracted?.author)       || changed;
    changed = apply('documentSubject',       extracted?.subject)      || changed;
    changed = apply('documentKeywords',      extracted?.keywords)     || changed;
    changed = apply('documentDateCreated',   extracted?.dateCreated)  || changed;
    changed = apply('documentDateModified',  extracted?.dateModified) || changed;
    changed = apply('inLanguage',            extracted?.inLanguage)   || changed;
    return changed;
  }

  /**
   * Format an exiftool-vendored date value to ISO-ish "YYYY-MM-DD HH:MM:SS".
   * Accepts the `ExifDateTime` shape (object with year/month/etc.) or a string
   * passthrough. Returns undefined for anything unparseable.
   */
  private formatExifDate(raw: unknown): string | undefined {
    if (raw === null || raw === undefined) return undefined;
    if (typeof raw === 'string' && raw) return raw;
    if (typeof raw === 'object' && raw !== null) {
      const dt = raw as { year?: number; month?: number; day?: number; hour?: number; minute?: number; second?: number };
      if (typeof dt.year === 'number') {
        const pad = (n: number): string => String(n).padStart(2, '0');
        return `${dt.year}-${pad(dt.month ?? 1)}-${pad(dt.day ?? 1)} ${pad(dt.hour ?? 0)}:${pad(dt.minute ?? 0)}:${pad(dt.second ?? 0)}`;
      }
    }
    return undefined;
  }

  /**
   * Convert a SchemaCreativeWork record to a schema.org-shaped CreativeWork
   * (Slice 5 of #755 / #759).
   *
   * For PDF / docx / xlsx / pptx attachments → `DigitalDocument` with embedded
   * doc-metadata fields populated. For everything else → a base CreativeWork
   * (no subtype specialisation) — image/video attachments that need full
   * ImageObject / VideoObject treatment are out-of-scope for this slice
   * (they go through the media path).
   *
   * Public so AttachmentManager (the registered `CatalogSource`) can call it
   * without exposing the internal SchemaCreativeWork shape.
   */
  toCreativeWork(schema: SchemaCreativeWork): CreativeWork {
    const isDoc = BasicAttachmentProvider.DOC_METADATA_MIME_TYPES.has(schema.encodingFormat);

    // Author preference: embedded doc author > uploader. Same for dateCreated.
    // Per schemas.md Decision 10, `author` is the immutable original creator;
    // for documents the embedded Author is the actual original.
    const authorVal: string | undefined = schema.documentAuthor
      ?? (schema.author ? schema.author.name : undefined);
    const dateCreatedVal: string | undefined = schema.documentDateCreated ?? schema.dateCreated;
    const dateModifiedVal: string | undefined = schema.documentDateModified ?? schema.dateModified;

    const baseFields = {
      '@id': `/attachments/${schema.identifier}`,
      identifier: schema.identifier,
      name: schema.documentTitle ?? schema.name,
      ...(schema.documentSubject || schema.description ? { description: schema.documentSubject ?? schema.description } : {}),
      ...(dateCreatedVal ? { dateCreated: dateCreatedVal } : {}),
      ...(dateModifiedVal ? { dateModified: dateModifiedVal } : {}),
      ...(authorVal ? { author: authorVal } : {}),
      ...(schema.documentKeywords && schema.documentKeywords.length > 0 ? { keywords: schema.documentKeywords } : {}),
      url: `/attachments/${schema.identifier}`,
      contentUrl: `/attachments/${schema.identifier}`,
      encodingFormat: schema.encodingFormat
    };

    if (isDoc) {
      const result: DigitalDocument = {
        ...baseFields,
        '@type': 'DigitalDocument',
        ...(schema.inLanguage ? { inLanguage: schema.inLanguage } : {})
      };
      return result;
    }

    // Non-document MIME — emit a base-shape Article-typed CreativeWork stub.
    // This is a deliberate fallback: until image/video attachments are routed
    // through their own subtype mapper (out-of-scope for Slice 5), they ride
    // the document subtype with empty-doc fields. Schemas.md treats this as
    // best-effort; consumers filter by `@type` upstream if they care.
    const result: DigitalDocument = {
      ...baseFields,
      '@type': 'DigitalDocument'
    };
    return result;
  }

  /** Convert a SchemaCreativeWork record to a unified AssetRecord. */
  private schemaToAssetRecord(schema: SchemaCreativeWork): AssetRecord {
    // Populate dimensions from sharp-extracted metadata stored at upload time
    const am = schema.assetMetadata ?? {};
    const w = typeof am['imageWidth'] === 'number' ? (am['imageWidth']) : undefined;
    const h = typeof am['imageHeight'] === 'number' ? (am['imageHeight']) : undefined;
    const dpi = typeof am['dpi'] === 'number' ? (am['dpi']) : undefined;
    const dimensions = w || h ? { width: w, height: h, dpi } : undefined;

    const metadata: AssetMetadata = { ...am };
    // Remove internal storage keys from the exposed metadata bag
    delete metadata['imageWidth'];
    delete metadata['imageHeight'];
    delete metadata['dpi'];

    return {
      id: schema.identifier,
      providerId: this.id,
      filename: schema.name,
      // #999: the human title, kept separate from `filename`. `schema.name` is
      // the stored filename and is referenced by `[{ATTACH src='...'}]` markup,
      // so an edited title must never be written back into it.
      name: schema.documentTitle,
      encodingFormat: schema.encodingFormat,
      contentSize: schema.contentSize,
      url: `/attachments/${schema.identifier}`,
      thumbnailUrl: schema.encodingFormat.startsWith('image/')
        ? `/attachments/thumb/${schema.identifier}?size=150x150`
        : undefined,
      dateCreated: schema.dateCreated,
      dateModified: schema.dateModified,
      author: schema.author?.name,
      ...(schema.editor?.name ? { editor: schema.editor.name } : {}),
      description: schema.description,
      // #999: surfaces both upload-extracted and user-edited keywords.
      keywords: schema.documentKeywords ?? [],
      dimensions,
      ...(schema.needsOcr ? { needsOcr: schema.needsOcr } : {}),
      mentions: (schema.mentions ?? []).map(m => m.name ?? '').filter(Boolean),
      isPrivate: schema.isPrivate,
      metadata,
      insertSnippet: schema.encodingFormat.startsWith('image/')
        ? `[{Image src='${schema.name}'}]`
        : `[{ATTACH src='${schema.name}'}]`
    };
  }

  /**
   * AssetProvider.search() — searches by filename and description.
   *
   * The shared pool only. A private store's files are in no shared index, so
   * they are searched through {@link searchFilesInStore}, by the one caller
   * that has the requester's context to say which stores are theirs (#1460).
   */
  search(query: AssetQuery): Promise<AssetPage> {
    const { pageSize = 48, offset = 0 } = query;

    // Sort by dateCreated desc by default
    const items = this.matchSchemas(Array.from(this.attachmentMetadata.values()), query)
      .sort((a, b) => new Date(b.dateCreated).getTime() - new Date(a.dateCreated).getTime());

    const total = items.length;
    const page = items.slice(offset, offset + pageSize).map(s => this.schemaToAssetRecord(s));
    return Promise.resolve({ results: page, total, hasMore: offset + page.length < total });
  }

  /**
   * One private store's files as search results (#1460) — the store's half of
   * an asset search, matched by the SAME rules the shared pool is, so a
   * private file is findable the way a public one is and no filter exists in
   * two places. Merging, sorting and paging are the caller's: it has the other
   * halves.
   */
  async searchFilesInStore(location: StoreFileLocation, query: AssetQuery): Promise<AssetRecord[]> {
    const schemas = (await this.listFilesInStore(location)).map((e) => this.storeEntryToSchema(e, location));
    return this.matchSchemas(schemas, query).map((s) => this.schemaToAssetRecord(s));
  }

  /**
   * A store file as the CreativeWork shape the rest of this provider speaks
   * (#1460), so one converter, one filter and one record shape serve both
   * halves of a merged list. `storageLocation` is deliberately absent: where a
   * private file sits on disk is not something a search result carries.
   */
  private storeEntryToSchema(entry: StoreFileEntry, location: StoreFileLocation): SchemaCreativeWork {
    return {
      '@context': 'https://schema.org',
      '@type': 'CreativeWork',
      identifier: entry.id,
      name: entry.name,
      description: entry.description,
      ...(entry.author ? { author: { '@type': 'Person' as const, name: entry.author } } : {}),
      dateCreated: entry.dateCreated,
      dateModified: entry.dateModified,
      encodingFormat: entry.encodingFormat,
      contentSize: entry.contentSize,
      url: `/attachments/${entry.id}`,
      storageLocation: '',
      mentions: entry.mentions.map((name) => ({ '@type': 'Thing' as const, name, url: `/view/${encodeURIComponent(name)}` })),
      isPrivate: true,
      creator: location.owner,
      store: location.store,
      ...(entry.needsOcr ? { bodyText: entry.bodyText ?? '', needsOcr: entry.needsOcr } : {})
    };
  }

  /** The free-text and MIME-category rules of an asset search, in one place (#1460). */
  private matchSchemas(source: SchemaCreativeWork[], query: AssetQuery): SchemaCreativeWork[] {
    const { query: q = '', mimeCategory } = query;
    const lower = q.toLowerCase();

    let items = source;

    if (lower) {
      items = items.filter(s => {
        // Filename and description (existing behaviour)
        if (s.name.toLowerCase().includes(lower)) return true;
        if ((s.description ?? '').toLowerCase().includes(lower)) return true;
        // Slice 5 of #755 (#759) — embedded document metadata makes attachments
        // findable beyond filename / uploader description.
        if ((s.documentTitle ?? '').toLowerCase().includes(lower)) return true;
        if ((s.documentAuthor ?? '').toLowerCase().includes(lower)) return true;
        if ((s.documentSubject ?? '').toLowerCase().includes(lower)) return true;
        if (s.documentKeywords?.some(k => k.toLowerCase().includes(lower))) return true;
        // #2767: a PDF's own text, under the same rules as its name.
        if ((s.bodyText ?? '').toLowerCase().includes(lower)) return true;
        return false;
      });
    }

    if (mimeCategory) items = items.filter(s => matchesMimeCategory(s.encodingFormat, mimeCategory));

    return items;
  }

  /**
   * The one recorder of a user's metadata edit (#1853): both edit doors call
   * it, between reading the record and writing it, with no wait in between,
   * so two edits at once number apart and neither loses its entry.
   */
  private recordMetadataVersion(record: SchemaCreativeWork, by: string, fields: string[]): void {
    record.versions = appendFileVersion(record.versions, { at: new Date().toISOString(), by, kind: 'metadata', fields });
  }

  /**
   * A shared-pool file's version list as a reader sees it (#1853): what was
   * recorded, with a version 1 marked `synthesized` in front when none was.
   * Reads only: nothing is written back. Null when the pool has no such file.
   */
  fileVersionsOf(id: string): FileVersionEntry[] | null {
    const record = this.attachmentMetadata.get(id);
    if (!record) return null;
    return fileHistory(record.versions, { by: record.author?.name ?? UNKNOWN_UPLOADER, at: record.dateCreated });
  }

  /**
   * AssetProvider.updateMetadata() — edit an attachment's descriptive metadata (#999).
   *
   * **SIDECAR ONLY. This must never write into the file.**
   *
   * Attachment IDs are CONTENT HASHES — see `calculateHash`, and note the
   * stored filename is `<sha256>.<ext>`. Media items are not content-addressed;
   * attachments are. Writing embedded metadata (EXIF/IPTC/XMP) rewrites the
   * file, so the id and filename stop matching the bytes they name:
   *
   *     id       c3939c4391744bc8006f726c4e8333...
   *     file sha c7ae23c100d515d5...      <- after a single metadata write
   *
   * Nothing errors; dedup and any integrity check simply stop being true. An
   * earlier version of this method did exactly that and was backed out
   * (`ffe16c0d`); the failure was only caught because restoring a test file
   * with `cmp` failed on a byte comparison.
   *
   * Operator decision (2026-07-28): sidecar over re-hash-and-re-key. Re-keying
   * would be more honest — the file and its name would stay in agreement — but
   * the id is the URL, so every existing `[{ATTACH}]` reference on every page
   * would break on an edit. Content addressing is worth more than embedded
   * fidelity here.
   *
   * **The consequence, which is real:** an attachment's ngdpbase metadata and
   * its embedded metadata diverge after an edit, and a download carries the
   * file's original values. Media items do not behave this way. If embedded
   * fidelity matters for a given file, it belongs in the media library, which
   * is not content-addressed and does write through.
   *
   * The tag mapping in `utils/assetMetadataTags` is deliberately NOT used here.
   * It is correct, and it is for providers that write to files.
   *
   * @param id - Attachment identifier (content hash)
   * @param patch - Fields to change; `null` clears, omission leaves alone
   * @returns The refreshed record, or null when the attachment is unknown
   * @throws Error when `dateTimeOriginal` is present but unparseable
   */
  async updateMetadata(id: string, patch: AssetMetadataPatch, by?: string): Promise<AssetRecord | null> {
    const schema = this.attachmentMetadata.get(id);
    if (!schema) {
      logger.warn(`[BasicAttachmentProvider] Cannot update metadata - attachment not found: ${id}`);
      return null;
    }

    // Validate before mutating anything, so a bad date cannot leave a partial edit.
    let normalizedDate: string | undefined;
    if (patch.dateTimeOriginal !== undefined && patch.dateTimeOriginal !== null) {
      const parsedDate = new Date(patch.dateTimeOriginal);
      if (Number.isNaN(parsedDate.getTime())) {
        throw new Error(`Invalid dateTimeOriginal: ${patch.dateTimeOriginal}`);
      }
      normalizedDate = parsedDate.toISOString();
    }

    // `title` goes to documentTitle, NOT to schema.name — `name` is the stored
    // FILENAME here, and it feeds both `insertSnippet` and the `[{ATTACH
    // src='...'}]` markup on every page referencing this attachment. Writing a
    // title into it would silently break those references.
    if (patch.title !== undefined) {
      if (patch.title === null) delete schema.documentTitle;
      else schema.documentTitle = patch.title;
    }
    if (patch.description !== undefined) {
      if (patch.description === null) delete schema.description;
      else schema.description = patch.description;
    }
    if (patch.keywords !== undefined) {
      if (patch.keywords === null) delete schema.documentKeywords;
      else schema.documentKeywords = patch.keywords;
    }
    if (patch.dateTimeOriginal !== undefined) {
      if (patch.dateTimeOriginal === null) delete schema.documentDateCreated;
      else schema.documentDateCreated = normalizedDate;
    }

    // #1853: the user's edit is a version, appended in this same step as the change.
    const changed = Object.keys(patch).filter((k) => (patch as Record<string, unknown>)[k] !== undefined);
    if (by && changed.length > 0) this.recordMetadataVersion(schema, by, changed);

    schema.dateModified = new Date().toISOString();
    this.attachmentMetadata.set(id, schema);
    await this.saveMetadata();

    logger.info(
      `[BasicAttachmentProvider] Updated metadata for ${id} `
      + `(${Object.keys(patch).join(', ')}) — sidecar only, file untouched (#999)`
    );
    return this.schemaToAssetRecord(schema);
  }

  /**
   * AssetProvider.getById() — returns AssetRecord for the given attachment ID.
   */
  getById(id: string): Promise<AssetRecord | null> {
    const schema = this.attachmentMetadata.get(id);
    return Promise.resolve(schema ? this.schemaToAssetRecord(schema) : null);
  }

  /**
   * AssetProvider.store() — routed through the asset-upload door,
   * AttachmentManager.uploadAttachment (#1629), so it gets the same
   * permission check, destination rules and audit record as every upload.
   */
  async store(buffer: Buffer, info: AssetInput, ctx: ActorContext): Promise<AssetRecord> {
    const attachmentManager = this.engine.getManager<AttachmentManager>('AttachmentManager');
    if (!attachmentManager) throw new Error('[BasicAttachmentProvider] AttachmentManager is not available');
    const meta = await attachmentManager.uploadAttachment(
      buffer,
      { originalName: info.originalName, mimeType: info.mimeType, size: info.size },
      ctx,
      { pageName: info.pageName, description: info.description }
    );
    const rawId: unknown = meta.id ?? meta.identifier;
    const id = typeof rawId === 'string' ? rawId : '';
    const schema = id ? this.attachmentMetadata.get(id) : undefined;
    if (!schema) throw new Error(`[BasicAttachmentProvider] Failed to locate stored attachment ${id}`);
    return this.schemaToAssetRecord(schema);
  }

  /**
   * AssetProvider.delete() — delegates to deleteAttachment().
   */
  async delete(id: string): Promise<boolean> {
    return this.deleteAttachment(id);
  }

  /**
   * AssetProvider.stream() — opens a read stream for the attachment file.
   */
  async stream(id: string): Promise<NodeJS.ReadableStream | null> {
    const schema = this.attachmentMetadata.get(id);
    if (!schema) return null;
    const filePath = schema.storageLocation;
    if (!filePath || !(await fs.pathExists(filePath))) return null;
    return fs.createReadStream(filePath);
  }
}

export default BasicAttachmentProvider;

