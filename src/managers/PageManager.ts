import path from 'path';
import { subjectMayDo } from '../utils/subjectMayDo.js';
import { systemContext, systemPrincipalOf } from '../context/bootActions.js';
import { jobContextForOwner } from '../context/JobContext.js';
import type IdentityManager from './IdentityManager.js';
import type RoleManager from './RoleManager.js';
import fse from 'fs-extra';
import matter from 'gray-matter';
import { parsePageFrontmatter, privateAsBoolean } from '../utils/pageFrontmatter.js';
import { checkPageFilesCompliance, isExemptCategory, parseRawFrontmatter, type PageComplianceInput, type PageComplianceResult } from '../utils/pageCompliance.js';
import { addonAudienceSlugs, audiencePrincipals } from '../utils/frontmatterAccess.js';
import { shippedPageState, keptInputs, pageSourceHash, REQUIRED_SOURCE_HASH_KEY, REQUIRED_SOURCE_RELEASE_KEY, releaseText, ADDON_SOURCE_RELEASE_KEY, KEPT_EDITED_KEY, KEPT_SHIPPED_HASH_KEY, KEPT_WORKING_PARTS_KEY } from '../utils/addonPageSync.js';
import { workingParts } from '../utils/pluginCalls.js';
import { SeededShippedPages, type DeclinedShippedPage } from '../utils/seededShippedPages.js';
import { limitsLeftByUpgrade, type AccessLimits } from '../utils/legacyPageAccess.js';
import { adminsAreRoleAdmin, backUpBeforeRewrite, clipText, CouldNotTellError, exactReplacement, failureForLog, readSignInDone, withReplacement, writeSignInDone, type Replacement, type SiteFacts } from '../utils/upgradeLeftovers.js';
import BaseManager, { BackupData, type ManagerBackupOptions, type ManagerRestoreOptions, type ManagerStats, type ManagerStatus } from './BaseManager.js';
import logger from '../utils/logger.js';
import { CORE_PAGE_PROVIDER_KEY } from '../context/corePageProviderKey.js';
import { WikiEngine } from '../types/WikiEngine.js';
import { PageProvider, ReidentifyPageResult, ProviderInfo, RecentChangesOptions, RecentChangeEntry, GetPagesByCreatorOptions, PagesScanOptions, StoreDeletedEntry, StoreRestoreResult } from '../types/Provider.js';
import { WikiPage, PageFrontmatter } from '../types/Page.js';
import type { VersionContent, VersionDiff, VersionHistoryEntry } from '../types/Version.js';
import type BasePageProvider from '../providers/BasePageProvider.js';
import { FileNameTaken, sameFileName } from '../utils/sameFileName.js';
import { fileSearchData, fileSearchKey, fileUuidOfSearchKey, type FileRecordChange, type FileRecordInput, type RecordListEntry } from '../utils/fileRecords.js';
import type PolicyInformationPoint from '../security/PolicyInformationPoint.js';
import type { PermissionSubject } from './UserManager.js';
import type {
  CatalogSource,
  CatalogQuery,
  CatalogPage,
  CreativeWork,
  RebuildOpts,
  SchemaType
} from '../types/Schema.js';
import { pageToArticle } from '../utils/pageToArticle.js';
import { dedupeKeywords } from '../utils/keywordNormalizer.js';
import { computeFormerTitles, buildFormerTitleIndex, AMBIGUOUS } from '../utils/formerTitles.js';
import { buildPageMutationAuditEvent, recordAuditEvent, type PageMutationOp } from '../utils/auditEvents.js';
import { auditOwnerOfPage } from '../utils/auditOwner.js';
import { runFixes, type FixChange, type FixResult, type RunFixesOptions } from '../converters/ncm/fix/index.js';
import { normalizeExistingPageToNcm, type NcmResult } from '../converters/ncm/index.js';
import { JSPWIKI_CONVERTED, jspwikiSourcePending, type PageConvertOptions } from '../converters/ncm/jspwikiSource.js';
import type ConfigurationManager from './ConfigurationManager.js';
import type { FilterValidationError } from '../parsers/filters/FilterChain.js';
import { actorOf, isJobContext, type ActorContext } from '../context/ActorContext.js';
import {
  canonicalPageName,
  formatPrivatePageName,
  isValidStoreId,
  nameForLog,
  parsePrivatePageName,
  privateStoreLayoutFromConfig,
  PRIVATE_PAGE_NAME_PREFIX,
  SHARED_PAGE_NAME_PREFIX,
  SHARED_FOLDER_OWNER,
  isSharedFolderOwner,
  privateUserDir,
  PRIVATE_SLUG_PREFIX
} from '../utils/privateStorePath.js';
import {
  matchStoreSearch,
  storeSearchDocument,
  type StoreSearchDocument,
  type StoreSearchMatch,
  type StoreSearchQuery
} from '../utils/storeSearchIndex.js';
import { rewriteToPrivateLinks } from '../utils/privateLinkRewrite.js';
import { PRIVATE_LINK_MIGRATION, recordStoreMigration, storeMigrationDone } from '../utils/privateStoreMigrations.js';
import { PAGE_DATA_TOPIC } from '../cache/CacheDependencies.js';
import { rewriteLegacyVaultUrls, VAULT_URL_MIGRATION } from '../utils/vaultUrlRewrite.js';
import { forgetUnsealedReadReport, storeFileIO } from '../utils/privateStoreFiles.js';
import { findPlaintextInSealedVaults, findUnsealedVaults, sweepSealLeftovers } from '../utils/privateStoreDoor.js';
import { normaliseTitle, titleBreaksRule, TITLE_RULE_MESSAGE } from '../utils/pageTitleRule.js';
import { buildStoreTakeout, type Takeout } from '../utils/privateStoreExport.js';
import { listStoreIds } from '../utils/privateStoreTakeout.js';
import { mayActInPrivateContainer, mayEnterVaultAtDoor } from '../utils/privateStoreAccess.js';
import { KeyedSerial } from '../utils/keyedSerial.js';
import { IdentityStoreUnavailableError, errorClassOf } from '../utils/identityStoreUnavailable.js';
import { IDENTITY_ID_PREFIX, addonAuthor, isAddonAuthor, sameUsername } from '../utils/username.js';
import { hiddenByFeature } from '../utils/pageFeature.js';
import { ANONYMOUS_SUBJECT } from './UserManager.js';

/**
 * A save refused because the content broke a filter rule (#1037).
 *
 * Carries the structured violations so a route can answer with the same
 * `400 { validationErrors }` shape the editor already understands, rather
 * than degrading to a generic 500.
 */
/**
 * Options for the page write methods (#1037).
 */
export interface PageSaveOptions {
  /**
   * Skip content validation. For content the instance ships ITSELF — addon
   * page seeding, required-pages sync, generated profile pages. Never for
   * anything a user supplied.
   */
  skipValidation?: boolean;
  /** Attributed to the validation log line; purely diagnostic. */
  userName?: string;
  /**
   * Skip the uniqueness check (#510) for a write whose whole purpose is to
   * repair what that check refuses: the admin raw editor (#689) exists to fix
   * duplicate slugs and duplicate uuids, and the gate would block the very
   * edit being attempted. Never for an ordinary save.
   */
  skipConflictCheck?: boolean;
  /**
   * Write the frontmatter EXACTLY as given — no sanitisation (#296), no
   * author/editor stamping (#1354), no provenance (#946), no former titles
   * (#1105), no keyword, status or privacy normalisation (#893, #915, #639).
   *
   * For the admin raw editor (#689) and nothing else: there the textarea IS
   * the page's bytes, and the admin is repairing frontmatter the normal path
   * would rewrite — corrupt YAML, a duplicate slug, a stale uuid. Stamping
   * the admin as `editor` would also be wrong: they are fixing a file, not
   * authoring a revision, and the audit log is where that act is recorded.
   *
   * It also lifts the inline ACL-markup refusal, because a page still
   * carrying legacy `[{ALLOW}]` markup is one of the things the raw editor
   * exists to repair.
   */
  rawFrontmatter?: boolean;
  /**
   * The private name the page is at now, when this save moves it into
   * another of its owner's vaults (#1505). Set by {@link PageManager.movePageToVault};
   * the page, its history and its index entries go with it.
   */
  moveFrom?: string;
  /**
   * Rewrite a title that breaks the title rule (#1455) instead of refusing
   * the page: the forbidden characters become `-`, the page records what its
   * source called it in `alternateName`, and the result says so in
   * `normalisedTitleFrom` for the caller's report.
   *
   * For the NCM funnel — import, MCP, paste, ingest — which converts data
   * somebody else wrote, where refusing would drop a page from a bulk import
   * over one character (operator, 2026-09-23). The editor never passes it: a
   * person typing a title can simply be told.
   */
  normaliseTitle?: boolean;
  /**
   * Keep the page's `lastModified` from the metadata passed in. For a write
   * that changes no content a reader cares about — e.g. stamping a shipped
   * page's source hash (#1408) — so the page does not jump to the top of
   * Recent Changes.
   */
  preserveLastModified?: boolean;
  /**
   * The caller already holds this page's write lock ({@link PageManager.pageWrite}),
   * so the save does not queue for it again. For a start-up rewrite that reads the
   * page, compares it and saves it as one step (#2466); an ordinary save never sets it.
   */
  writeLockHeld?: boolean;
  /**
   * Keep the page's stored `editor` — who is recorded as having written this
   * version — instead of taking it from the acting context (#1354).
   *
   * For the one-time private-link migration (#1457), and said to be that:
   * rewriting `[Title]` to `[store/Title]` changes the syntax of a link, not
   * what anybody wrote, so the last person to edit the page is still the last
   * person to edit it. Stamping the system principal (at boot) or the owner
   * (at unlock) over their name would be a claim about authorship that the
   * migration has no business making. The act itself is in the audit trail,
   * as `link-rewrite`, where it belongs.
   *
   * NOT `rawFrontmatter` (#689): that is the admin raw editor's, it lifts
   * every rule in `normalizeSaveMetadata` rather than this one, and its own
   * doc says so.
   */
  preserveEditor?: boolean;
  /**
   * The user a NEW page is made for, by a system job (#1815): they become its
   * author and editor, where a create otherwise takes both from the acting
   * context. For the pages the system makes on a user's behalf — the profile
   * page at sign-up, the new profile page of a rename — so the job's
   * `page-create`, granted in policy, decides the write, and the page is
   * still the user's (author-lock leaves it to them). Refused from any context
   * but the system principal's job, and refused for a page that already
   * exists (`PageWriteRefusedError`, `page-create`): the job never edits
   * that page instead.
   */
  createdFor?: string;
  /**
   * The author of a page an add-on pushes (#2255): `addon:<slug>`. A new copy
   * is authored by the add-on, and a copy seeded before #2255, authored by
   * the system principal, is re-stamped with it. Taken only from the system
   * principal's job and only in the `addon:<slug>` form; ignored otherwise.
   * Any other author is kept, as on every edit.
   */
  shippedAuthor?: string;
  /**
   * The save seeds a shipped page: a new copy keeps the `formerTitles` the page
   * ships with, so an old link still finds it on a new site. Taken only from
   * the system principal's job; ignored otherwise, so no other new page can
   * claim a former title.
   */
  shippedSeed?: boolean;
  /**
   * Request-level detail the manager cannot see, for the audit record (#1121).
   *
   * The event is emitted by the manager either way — a caller that omits this
   * still gets audited, which is the whole point of auditing at the door. This
   * only ENRICHES the record with what lives on the HTTP request (the client
   * IP) or with a semantic the manager cannot infer (a link-rewrite looks
   * exactly like an ordinary edit from inside PageManager).
   */
  audit?: {
    /**
     * Override the derived op. Only `link-rewrite` needs this: create, edit
     * and rename are all derivable here from the existing page and the
     * incoming title, so a caller that passes nothing still gets them right.
     */
    op?: PageMutationOp;
    /** Client IP, when the write arrived over HTTP. */
    ipAddress?: string;
    /** The rename that caused a `link-rewrite`. Ignored for other ops. */
    rewriteOf?: { from: string; to: string } | null;
    /**
     * An import's file name, when the user gave the page another title
     * (#2130): recorded on a `create` beside the title. Ignored for a private
     * page, whose record names it by its vault name only.
     */
    importedFrom?: string;
    /** A page copied in (#2822): its slug, author and editor, recorded on the `create`. */
    copied?: { slug: string; author?: string | null; editor?: string | null };
    /**
     * Suppress the event. For writes that are a side effect of an already
     * audited operation, where a second record would describe the same act
     * twice.
     */
    skip?: boolean;
  };
}

/** What {@link PageManager.savePage} wrote. */
export interface PageSaveResult {
  /** The body as saved — always the caller's text: a save never rewrites it (#1332). */
  content: string;
  /** Where the page landed (#1462): its title, or its private path (#1456). */
  name: string;
  uuid: string;
  /** The name it had before this save; null for a new page. */
  previousName: string | null;
  /** Pages that linked to the old name, read before a rename took it out of the link graph (#1094). */
  previousReferrers: string[];
  /**
   * What the source called this page, when `normaliseTitle` rewrote a title
   * that broke the rule (#1455). Null when nothing was rewritten. A funnel
   * names it in its report — a page whose title changed under the reader's
   * feet is a fact they are owed.
   */
  normalisedTitleFrom: string | null;
}

/**
 * Why a deciding page read handed back nothing (#1622).
 *
 * - `not-found` — no such page for this caller (a sealed page this session
 *   cannot unlock reads the same way).
 * - `no-metadata` — the page exists but its metadata cannot be read, so
 *   nothing can be decided about it: damage, refused (#1431 step 7d).
 * - `denied` — the caller may not read it.
 *
 * A caller that answers a person who may not see the page should answer all
 * three alike, so a refusal does not tell them the page exists.
 */
/**
 * A site-chrome slot: a page that frames every page (#952, #950, #1622).
 * `configKey` names the page; `legacy` is the deprecated slug-convention
 * chain tried when the key is empty; `defaultPage` is used when the key is
 * unset; `quiet` slots are optional, so a missing page is not reported.
 */
export type ChromeSlot = 'left-menu' | 'footer' | 'page-tabs';
const CHROME_SLOTS: Record<ChromeSlot, { configKey: string; legacy: string[]; label: string; defaultPage?: string; quiet?: boolean }> = {
  'left-menu': { configKey: 'ngdpbase.chrome.left-menu-page', legacy: ['left-menu-content', 'LeftMenu'], label: 'LeftMenu' },
  footer: { configKey: 'ngdpbase.chrome.footer-page', legacy: ['footer-content', 'Footer'], label: 'Footer' },
  'page-tabs': { configKey: 'ngdpbase.tab.pagetabs.template', legacy: [], label: 'PageTabs', defaultPage: 'Template:PageTabs', quiet: true }
};

export type PageReadRefusal = 'not-found' | 'no-metadata' | 'denied';

/**
 * The answer of a deciding page read (#1622): the value, with the name and
 * metadata the `page-read` decision was made on, or why there is none.
 */
export type PageRead<T> =
  | { ok: true; name: string; metadata: PageFrontmatter; value: T }
  | { ok: false; refusal: PageReadRefusal };

/** The version reads a provider may offer — an optional capability, feature-detected. */
type VersionReads = Pick<BasePageProvider, 'getVersionHistory' | 'getPageVersion' | 'compareVersions'>;

/**
 * Page metadata in the shape the page decision expects (#1060).
 *
 * Keyword fields become arrays because JSPWiki imports may store them as
 * space-separated scalars (`user-keywords: foo bar baz`); a share's keyword
 * cover asks `includes` of them, which on a string is a substring match.
 * A copy — the provider's cached metadata is not changed.
 */
function metadataForDecision(metadata: PageFrontmatter): PageFrontmatter {
  const userKeywords = metadata['user-keywords'] as unknown;
  const systemKeywords = metadata['system-keywords'] as unknown;
  return {
    ...metadata,
    'user-keywords': Array.isArray(userKeywords)
      ? userKeywords as string[]
      : typeof userKeywords === 'string' ? userKeywords.split(/[\s,]+/).filter(Boolean) : [],
    'system-keywords': Array.isArray(systemKeywords)
      ? systemKeywords as string[]
      : (typeof systemKeywords === 'string' && systemKeywords) ? [systemKeywords] : []
  };
}

/** {@link PageManager.convertPageToNcm}: the NCM result plus the fix steps that changed the body. */
export interface PageConvertResult extends NcmResult {
  fixes: FixChange[];
  /** The JSPWiki source steps ran (#3167). */
  jspwiki?: boolean;
}

/**
 * A write refused because the page's `audience` leaves the writer out (#1964).
 * Someone outside a page's audience may neither read nor edit it; an
 * administrator (`admin-system`) is the exception. Routes answer it with 403.
 */
export class PageAudienceRefusedError extends Error {
  readonly pageName: string;

  constructor(pageName: string) {
    super(`'${pageName}' is limited to its audience, and you are not in it`);
    this.name = 'PageAudienceRefusedError';
    this.pageName = pageName;
  }
}

/** The permission a page write is decided on (#1815). */
export type PageWriteAction = 'page-create' | 'page-edit' | 'page-delete' | 'page-rename';

/**
 * A write refused by the write door (#1815): the context may not create,
 * edit or delete this page, decided by policy, the page's own rules and the
 * vault container rule. Nothing was written. Routes answer it with 403. The
 * message names no page, so a private title never reaches a log (#2178).
 */
export class PageWriteRefusedError extends Error {
  readonly pageName: string;
  readonly action: PageWriteAction;

  constructor(pageName: string, action: PageWriteAction) {
    const verb = action.slice('page-'.length);
    super(`You may not ${verb} this page`);
    this.name = 'PageWriteRefusedError';
    this.pageName = pageName;
    this.action = action;
  }
}

/**
 * A page copy refused, with nothing written (#2822): `invalid` when the file
 * lacks the title, uuid or slug a copy keeps, `exists` when a page here has
 * the same uuid, slug or title, `missing-users` when an author or editor it
 * names has no account here (listed in `missingUsers`; never mapped).
 */
const COPY_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class PageCopyRefusedError extends Error {
  readonly reason: 'invalid' | 'exists' | 'missing-users';
  readonly missingUsers: string[];

  constructor(reason: 'invalid' | 'exists' | 'missing-users', message: string, missingUsers: string[] = []) {
    super(message);
    this.name = 'PageCopyRefusedError';
    this.reason = reason;
    this.missingUsers = missingUsers;
  }
}

/**
 * A page rule's refusal, written for the person (#2494): the shared category
 * given outside a shared folder, a write into a shared folder they may not file
 * into, a name the title rule refuses. A route may show its message as written;
 * every other failure of a save is the server's and is not shown.
 */
export class PageRuleRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PageRuleRefusedError';
  }
}

export class PageContentValidationError extends Error {
  readonly validationErrors: FilterValidationError[];

  constructor(pageName: string, validationErrors: FilterValidationError[]) {
    super(`Content validation failed for "${pageName}": ${validationErrors.map(e => e.message).join('; ')}`);
    this.name = 'PageContentValidationError';
    this.validationErrors = validationErrors;
  }
}
import type CatalogManager from './CatalogManager.js';
import type ValidationManager from './ValidationManager.js';
import { categoryStored } from './ValidationManager.js';
import type NotificationManager from './NotificationManager.js';
import type RenderingManager from './RenderingManager.js';
import type SearchManager from './SearchManager.js';
import type AttachmentManager from './AttachmentManager.js';
import type FootnoteManager from './FootnoteManager.js';
import type CommentManager from './CommentManager.js';
import type AssetManager from './AssetManager.js';
import type CacheManager from './CacheManager.js';
import type ShareManager from './ShareManager.js';
import type PolicyDecisionPoint from '../security/PolicyDecisionPoint.js';
import { AUDIT_EVENT } from '../utils/auditEventNames.js';
import { isVaultPageUuid } from '../utils/pageNotes.js';
import { isSafePathSegment } from '../utils/privateStorePath.js';
import { pageUrl, type PageAction } from '../utils/pageUrl.js';
import { PageTitleConflictError } from '../utils/pageTitleConflict.js';
import { readVaultSealState, type VaultSealState } from '../utils/privateStoreMeta.js';
import { permitsInVault, type VaultDecider } from '../utils/privateStoreAccess.js';
import { permitsInSharedFolder, SHARED_FOLDER_FILE } from '../utils/sharedFolderAccess.js';
import { unlockedStoreIdsFor } from '../utils/privateStoreUnlock.js';

/** One vault page with data outside its vault (#1842), as the repair actions offer it. */
export interface VaultRepairItem {
  owner: string;
  vault: string;
  /** The page's uuid; null for the pages of this vault that shared-pool records name. */
  page: string | null;
  /** Shared-pool files it uses. */
  files: number;
  /** Footnotes in the public folder. */
  footnotes: boolean;
  /** Comments in the public folder. */
  comments: boolean;
  /** Whether the asking context may repair it here. */
  may: boolean;
  /** Why not, in plain words. */
  refusal?: string;
  /**
   * The vault page(s) as their reader sees them — title, link and the outside
   * files by name — only when asked for (`listVaultRepairs(ctx, { details })`)
   * and only those `ctx` may read; absent otherwise. Shown, never logged or
   * recorded.
   */
  pages?: VaultRepairPage[];
}

/** One vault page of a repair item, for the reader of that page only (#1842). */
export interface VaultRepairPage {
  title: string;
  /** The page's view URL. */
  href: string;
  /** Its shared-pool files, by name, with the URL that serves each today. */
  files: Array<{ name: string; href: string }>;
}

/** What one repair moved (#1842). */
export interface VaultRepairCounts {
  /** Shared-pool files moved in, no public copy left. */
  filesMoved: number;
  /** Shared-pool files copied in, the public copy left for the other pages that use it. */
  filesCopied: number;
  footnotes: number;
  /** Comment files. */
  comments: number;
}

export type VaultRepairRefusal = 'not-found' | 'vault-not-open' | 'denied' | 'locked' | 'owner-only';

export type VaultRepairResult =
  | ({ ok: true; as: 'owner' | 'admin' } & VaultRepairCounts)
  | { ok: false; refusal: VaultRepairRefusal; message: string };

/** Pages named in the needs-attention list of leftover `access:` limits before the rest are only counted (#2269). */
const LEGACY_ACCESS_LIST_MAX = 50;

/** #1333: a save that takes this long (ms) logs one line saying where the time went. */
const SLOW_SAVE_MS = 1000;
/** How many pages `filterPagesFor` reads metadata for at once. */
const FILTER_PAGES_BATCH = 50;

/**
 * A page as the upgrade clean-up's log lines name it: by uuid when it is
 * private, with no owner and no store, which are a person's own (#2509).
 */
function upgradeNameForLog(title: string, metadata: { private?: unknown; uuid?: unknown } | null | undefined): string {
  return vaultOwnerOf(title) !== null ? nameForLog('', { private: true, uuid: metadata?.uuid }) : nameForLog(title, metadata);
}

/** The owner of a page in a person's vault, `vaults/{owner}/{store}/{title}`; null for any other page (#2509). */
function vaultOwnerOf(title: string): string | null {
  const named = parsePrivatePageName(title);
  return named && !isSharedFolderOwner(named.owner) ? named.owner : null;
}

/** True for a page in a shared folder, `shared/{folder}/{title}`: nobody's vault, and its `access:` was never read (#2269). */
function inSharedFolder(title: string): boolean {
  const named = parsePrivatePageName(title);
  return named !== null && isSharedFolderOwner(named.owner);
}

/** The site's record of one-time migrations over its public pages (#1506), in the instance data folder. */
const SITE_MIGRATIONS_FILE = 'site-migrations.json';
/** The move of existing captures into the capture vault (#1505), recorded per vault it moved them out of. */
/** The refusal when someone without `admin-system` names a system-category (#1503, operator 2026-10-29). */
export const SYSTEM_CATEGORY_ADMIN_ONLY = "Only administrators can set a page's system category";

/** The system-category of a page in a shared folder (#2255): given when it is created there, by nothing else. */
export const SHARED_CATEGORY = 'shared';
export const SHARED_CATEGORY_REFUSAL = 'A page is in the shared system category only when it is created in a shared folder';

/** What a write may give a page as its system-category ({@link PageManager.systemCategoryForWrite}). */
export type SystemCategoryForWrite =
  | { ok: true; category: string | undefined; admin: boolean }
  | { ok: false; reason: string };

export const CAPTURE_VAULT_MIGRATION = 'capture-vault';
/** The move of private pages from the default vault into their system-category's own vault (#1507). */
export const CATEGORY_VAULT_MIGRATION = 'category-vaults';
/** Private slugs from `private--…` to `vaults--…` (#1507). */
export const VAULT_SLUG_MIGRATION = 'vault-slugs';
/** Page authorship stored as identity @ids (#2097): every page and its history visited once; recorded per site and per vault. */
export const AUTHORSHIP_ID_MIGRATION = 'authorship-identity-ids';

type PrivateStorePageRefs = Array<{ owner: string; store: string; title: string; uuid: string }>;

/** What a page provider offers the authorship conversion (#2097); FileSystemProvider and VersioningFileProvider. */
interface AuthorshipProvider {
  listAuthorshipRefs?(): Array<{ uuid: string; author?: string; editor?: string }>;
  convertPageReferences?(
    ctx: ActorContext,
    identifier: string,
    convert: (stored: string) => Promise<string>,
    convertPrincipal?: (entry: string) => Promise<string>
  ): Promise<{ file: 'changed' | 'unchanged' | 'refused' | 'missing'; versions?: number; category?: string; addon?: string }>;
  finishAuthorshipConversion?(convert: (stored: string) => Promise<string>, opts?: { full?: boolean }): Promise<{ changed: number; skipped: number; errors: string[] }>;
  convertStoreDeletedReferences?(ctx: ActorContext, owner: string, convert: (stored: string) => Promise<string>): Promise<{ changed: number; skipped: number; errors: string[] }>;
  listPrivateStorePages?(ctx: ActorContext, owner?: string): Promise<PrivateStorePageRefs>;
}

/** What one authorship conversion pass did (#2097), counts only. */
export interface AuthorshipConversion {
  /** `done`, or `postponed` when the identity store could not answer. */
  status: 'done' | 'postponed';
  /** Every page visited (`full`), or only those whose index entry still names a username. */
  full: boolean;
  pagesVisited: number;
  pagesChanged: number;
  /** Pages whose frontmatter could not be rewritten line by line, left as they are. */
  pagesRefused: number;
  versionsChanged: number;
  tombstonesChanged: number;
  converted: number;
  orphans: number;
  /** Orphans on shipped (documentation, system) and add-on pages: their author is upstream's, not a site user; not needing attention. */
  shippedOrphans: number;
  noUser: number;
  /** Pages and tombstones skipped for their own reason (a file that cannot be read or written, a full disk, a vault that cannot be opened). */
  pagesSkipped: number;
  /** The error class of each skip (`EACCES`, `ENOSPC`, ...), never a message, name or path. */
  skipErrors: string[];
  ms: number;
}

/** Building an empty {@link AuthorshipConversion}. */
const AuthorshipConversionResult = {
  empty(full: boolean): AuthorshipConversion {
    return {
      status: 'done', full, pagesVisited: 0, pagesChanged: 0, pagesRefused: 0, versionsChanged: 0, tombstonesChanged: 0,
      converted: 0, orphans: 0, shippedOrphans: 0, noUser: 0, pagesSkipped: 0, skipErrors: [], ms: 0
    };
  }
};

/** The site's migrations record (#1506): finished migrations, and work a finished one still owes (#2097). */
interface SiteMigrationsRecord {
  migrations?: Record<string, string>;
  pending?: Record<string, string>;
}

/** Principal names that are roles without a role record (#2097): never a user entry of an access list. */
const PSEUDO_ROLES = ['all', 'authenticated', 'anonymous', 'asserted'] as const;

/** A run changed pages and the search index has not been rebuilt since (#2097). */
const AUTHORSHIP_SEARCH_PENDING = 'authorship-search-rebuild';

/**
 * Minimal WikiContext interface for type safety
 * TODO: Convert WikiContext.js to TypeScript and import proper type
 */
interface WikiContext {
  pageName: string;
  content: string;
  userContext?: {
    username?: string;
  };
}

/**
 * Provider constructor type for dynamic loading
 */
interface ProviderConstructor {
  new (engine: WikiEngine): PageProvider;
}

/**
 * A folder of pages ngdpbase ships, for `PageManager.seedShippedPages` (#1405).
 */
export interface ShippedPageSource {
  /** Key in the site's seeded-pages record: `required-pages`, or `addon:<name>` */
  id: string;
  /** For log lines */
  label: string;
  /** Folder of `.md` source pages */
  dir: string;
  /** Frontmatter key for the stamped body hash (`required-source-hash`, `addon-source-hash`) */
  stampKey: string;
  /** Frontmatter key for the release label (`required-source-release`, `addon-source-release`) (#2389) */
  releaseKey?: string;
  /** The release this source ships: the ngdpbase version, or the add-on's. Absent when unknown, and then no label is written */
  release?: string;
  /** Reason to never seed a page, or undefined to seed it */
  exclude?: (data: Record<string, unknown>) => string | undefined;
  /** Metadata the source adds to every page it writes (e.g. `addon`, a default category) */
  extraMetadata?: (data: Record<string, unknown>) => Record<string, unknown>;
  /**
   * The author of the pages it writes, for an add-on's (#2255): `addon:<slug>`
   * (`SavePageOptions.shippedAuthor`). Absent, they are the system principal's.
   */
  author?: string;
  /**
   * Called by the boot seed for a source page this site already holds, with the
   * live page and the parsed source — the addon seed's metadata tidy-ups and
   * opt-in reseed (#971, #1003, #920). Not called for removed or trashed pages.
   */
  onPresent?: (live: WikiPage, source: { data: Record<string, unknown>; content: string }, ctx: ActorContext) => Promise<void>;
}

/** Why a shipped page was not seeded. */
export type ShippedPageFailureCode =
  | 'missing-or-invalid-uuid'
  | 'missing-title'
  | 'missing-slug'
  | 'duplicate-uuid'
  | 'save-failed';

/** What `seedShippedPages` did with each source page. */
export interface ShippedPageSeedReport {
  /** Titles saved as new pages */
  seeded: string[];
  /** Source pages already live */
  present: number;
  /** Titles seeded here before (or trashed) and no longer live — left removed */
  removed: string[];
  /** Pages the source excludes */
  excluded: Array<{ file: string; title: string; reason: string }>;
  /** Pages that could not be seeded, with why */
  failed: Array<{ file: string; title: string; reason: string; code: ShippedPageFailureCode }>;
  /** True when this run started the site's record for the source */
  recordStarted: boolean;
  /** Titles of live pages that had no stamp and matched the source, now stamped (#1408) */
  stamped: string[];
  /** Titles of live pages with no stamp whose body differs from the source — left unstamped (#1408) */
  unstamped: string[];
  /** Titles this site declined from the source — never seeded, never reported as a failure (#1412) */
  declined: string[];
}

/** What `syncShippedPages` did with each requested uuid. */
export interface ShippedPageSyncReport {
  /** Uuids saved from the source */
  synced: string[];
  /** Uuids left alone because the live page was edited on this site */
  protected: string[];
  /** Uuids the source does not ship */
  missing: string[];
  /** Uuids that could not be saved, with why */
  failed: Array<{ uuid: string; reason: string }>;
}

/**
 * PageManager - Manages wiki page operations through a pluggable provider system
 *
 * Follows JSPWiki's provider pattern where the actual storage implementation
 * is abstracted behind a provider interface. This allows for different storage
 * backends (filesystem, database, cloud, etc.) to be swapped via configuration.
 *
 * The PageManager acts as a thin coordinator that:
 * - Loads the configured provider (via "ngdpbase.page.provider")
 * - Proxies all page operations to the provider
 * - Maintains the public API for backward compatibility
 *
 * @class PageManager
 * @extends BaseManager
 *
 * @property {PageProvider|null} #provider - The active page storage provider (an ES private field, #3126)
 * @property {string} providerClass - The class name of the loaded provider
 *
 * @see {@link BaseManager} for base functionality
 * @see {@link FileSystemProvider} for default provider implementation
 *
 * @example
 * const pageManager = engine.getManager('PageManager');
 * const page = await pageManager.getPage('Main');
 * console.log(page.content);
 */
class PageManager extends BaseManager implements CatalogSource {
  /** CatalogSource identifier (Slice 4 of #755 / #772). */
  readonly sourceId = 'pages';

  /**
   * Subtypes this source produces. Pages always map to Article (Decision 1).
   * Very-sparse pre-#754 pages still produce Article — `dateCreated` is the
   * only Article-distinctive field and it's now mandatory after the
   * #754 backfill (v3.33.0).
   */
  readonly types: readonly SchemaType[] = ['Article'];

  /** One write at a time per page, by uuid (#2097), when the provider keeps no such lock itself. */
  private readonly pageWrites = new KeyedSerial();

  /**
   * Run `task` as the only write on page `key` (#2097): saves, deletes, the
   * authorship conversion, and the provider's own restores and purges. The
   * lock is the provider's (`withPageWrite`), so its trash work takes the same
   * one; a provider without it gets this manager's.
   */
  private pageWrite<T>(key: string, task: () => Promise<T>): Promise<T> {
    const provider = this.#provider as { withPageWrite?: <R>(key: string, task: () => Promise<R>) => Promise<R> } | null;
    return typeof provider?.withPageWrite === 'function' ? provider.withPageWrite(key, task) : this.pageWrites.run(key, task);
  }

  /**
   * On-disk schema version for the page-frontmatter shape (Decision 6).
   * Bump when the persisted Article-relevant fields on a page change. v1 is
   * the post-#754 (v3.33.0) shape, which adds the required `created`
   * timestamp to every page.
   */
  static readonly CURRENT_SCHEMA_VERSION = 1;
  readonly currentSchemaVersion = PageManager.CURRENT_SCHEMA_VERSION;

  /**
   * The page provider, an ES private field (#3126). Its `savePage` and `deletePage`
   * skip the page write door, and an add-on holds this same manager through
   * `engine.getManager`. TypeScript's `private` is gone after compile, so
   * `(pm as any).provider` read it; `#` is enforced by the runtime, which has no
   * property of that name to read, however the name is spelled. Core gets it only
   * through {@link getCurrentPageProvider}; a test sets it with
   * {@link __setProviderForTest}.
   */
  #provider: PageProvider | null = null;

  /**
   * True once `initialize()` starts (#3196, #3206). From then on `__setProviderForTest` refuses, whatever
   * `NODE_ENV` says: in-process code can set that variable itself, so the check alone is not a boundary.
   */
  #providerSealed = false;

  /**
   * Lowercased former title → current title, or AMBIGUOUS (#1105).
   *
   * Null until first use. Built lazily rather than at boot: it is only ever
   * consulted on the 404 path, so an instance that never serves a stale URL
   * never pays for it. Invalidated on any save that changes `formerTitles`.
   */
  private formerTitleIndex: Map<string, string | typeof AMBIGUOUS> | null = null;
  private providerClass?: string;

  /** The system-categories each shipped source ships, read once ({@link shippedSystemCategories}, #1503). */
  private shippedCategoriesRead = new Map<string, Promise<Set<string>>>();

  /**
   * Creates a new PageManager instance
   *
   * @constructor
   * @param {WikiEngine} engine - The wiki engine instance
   */
  constructor(engine: WikiEngine) {
    super(engine);
  }

  /**
   * Initialize the PageManager by loading and initializing the configured provider
   *
   * Reads the page provider configuration and dynamically loads the provider class.
   * The provider name is normalized from lowercase (config) to PascalCase (class name).
   *
   * @async
   * @param {Object} [config={}] - Configuration object (unused, reads from ConfigurationManager)
   * @returns {Promise<void>}
   * @throws {Error} If ConfigurationManager is not available or provider fails to load
   *
   * @example
   * await pageManager.initialize();
   * // Loads FileSystemProvider by default
   */
  async initialize(config: Record<string, unknown> = {}): Promise<void> {
    // #3196, #3206: close the test seam before the first await, so nothing in this process can swap the provider
    // during start-up or after a start that failed.
    this.#providerSealed = true;
    await super.initialize(config);

    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    if (!configManager) {
      throw new Error('PageManager requires ConfigurationManager');
    }

    // Check if page storage is enabled (ALL LOWERCASE)
    const pageEnabled = configManager.getProperty('ngdpbase.page.enabled', true) as boolean;
    if (!pageEnabled) {
      logger.info('📄 PageManager: Page storage disabled by configuration');
      return;
    }

    // Load provider with fallback (ALL LOWERCASE)
    const defaultProvider = configManager.getProperty('ngdpbase.page.provider.default', 'filesystemprovider') as string;
    const providerName = configManager.getProperty('ngdpbase.page.provider', defaultProvider) as string;

    // Normalize provider name to PascalCase for class loading
    this.providerClass = this.normalizeProviderName(providerName);

    logger.info(`📄 Loading page provider: ${providerName} (${this.providerClass})`);

    // Load and initialize provider
    try {
      const mod = await import(/* @vite-ignore */ `../providers/${this.providerClass}.js`) as { default: ProviderConstructor };
      const ProviderClass = mod.default;

      this.#provider = new ProviderClass(this.engine);
      if (this.#provider) {
        await this.#provider.initialize();
      }

      const info = this.getProviderInfo();
      logger.info(`📄 PageManager initialized with ${info.name} v${info.version}`);
      if (info.features && info.features.length > 0) {
        logger.info(`📄 Provider features: ${info.features.join(', ')}`);
      }

    } catch (error) {
      logger.error(`📄 Failed to initialize page provider: ${this.providerClass}`, error);
      throw error;
    }

    // #3100: a seal that stopped part-way (a crash between its two renames) leaves a `.sealing-*` or `.pre-seal-*` folder beside the
    // vault. Put the original back or remove the stale copy before anything reads or reports on the vaults. Never throws.
    // #1859: an operator command runs beside the live site, which owns these two start-up jobs.
    if (config.operator !== true) {
      await this.sweepSealLeftoversAtStart(configManager);
      await this.reportUnsealedVaults(configManager);
    }

    // Slice 4 of #755 (#772) — register as a CatalogSource so CatalogManager
    // can fan out cross-source queries. Mirrors MediaManager (Slice 3 / #758)
    // and AttachmentManager (Slice 5 / #759). CatalogManager is initialised
    // before PageManager in WikiEngine bootstrap.
    const catalog = this.engine.getManager<CatalogManager>('CatalogManager');
    if (catalog) {
      catalog.registerSource(this);
    } else {
      logger.warn('📄 CatalogManager not available at initialize — skipping CatalogSource registration');
    }
  }

  /** Start-up sweep of the folders an interrupted in-place seal left (#3100); see `sweepSealLeftovers`. */
  private async sweepSealLeftoversAtStart(configManager: ConfigurationManager): Promise<void> {
    try {
      const pagesDirectory = configManager.getResolvedDataPath?.('ngdpbase.page.provider.filesystem.storagedir', './data/pages');
      if (!pagesDirectory) return;
      const layout = privateStoreLayoutFromConfig((key, fallback) => configManager.getProperty(key, fallback));
      const { removed, restored } = await sweepSealLeftovers(pagesDirectory, layout);
      if (removed.length > 0 || restored.length > 0) {
        logger.warn(`📄 An encryption that stopped part-way was cleaned up: ${restored.length} folder(s) put back as they were, ${removed.length} leftover folder(s) removed (#3100)`);
      }
    } catch (error) {
      logger.error('📄 Could not clean up after an interrupted encryption', error);
    }
  }

  /**
   * Startup check (#1834): every vault of a sealed kind whose files are in the
   * clear — written before its door was opened, or under a `store.json` that
   * is not sealed. Such a vault is closed (its store I/O refuses it); this
   * makes it visible: an error in the log, the degraded-subsystem banner and a
   * system notification, each naming owner and vault. Nothing is moved, sealed
   * or deleted here. #3089: the owner seals such a vault in place from its
   * door (`/stores/<id>`), and `afterVaultSealed` runs this check again.
   */
  private async reportUnsealedVaults(configManager: ConfigurationManager): Promise<void> {
    try {
      // What this check reported last, so a re-run after a seal clears it (#3089).
      const previous = this.unsealedVaultsReason;
      this.unsealedVaultsReason = null;
      const pagesDirectory = configManager.getResolvedDataPath?.('ngdpbase.page.provider.filesystem.storagedir', './data/pages');
      if (!pagesDirectory) return;
      const layout = privateStoreLayoutFromConfig((key, fallback) => configManager.getProperty(key, fallback));
      const found = await findUnsealedVaults(pagesDirectory, layout);
      // #1836: and sealed vaults holding files in the clear — history or
      // attachments moved in, or a backup restored, without the store I/O.
      const mixed = await findPlaintextInSealedVaults(pagesDirectory, layout);
      if (found.length === 0 && mixed.length === 0) {
        if (previous) this.markReadyIfDegradedBy(previous);
        return;
      }
      const reasons: string[] = [];
      // #3566: what the administrators read says what to do and links to the page that does it; the issue numbers stay in the log line.
      const said: string[] = [];
      if (found.length > 0) {
        const detail = found
          .map((v) => `${v.owner}/${v.vault} (${v.state === 'unopened' ? 'files but no store.json' : 'store.json not sealed'})`)
          .join(', ');
        reasons.push(`${found.length} vault(s) of an encrypted system-category hold files that are not encrypted, so they stay closed: ${detail}. Their files were left as they are; the owner encrypts it from /stores/<vault>, with the Encrypt button beside it on My private pages (#1834, #3089)`);
        const sayDetail = found
          .map((v) => `${v.owner}/${v.vault} (${v.state === 'unopened' ? 'files, but the vault is not set up' : 'the vault is marked as not encrypted'})`)
          .join(', ');
        said.push(`${found.length} vault(s) of an encrypted system-category hold files that are not encrypted, so they stay closed: ${sayDetail}. Their files were left as they are. Each owner encrypts their vault from My private pages, or from its page under /stores. Every vault is listed at /admin/stores`);
      }
      if (mixed.length > 0) {
        const detail = mixed
          .map((v) => `${v.owner}/${v.vault} (${v.files} file(s) in ${v.areas.join(', ')})`)
          .join(', ');
        reasons.push(`${mixed.length} encrypted vault(s) hold files that are not encrypted: ${detail}. They were left as they are; an administrator decides what to do with them (#1836)`);
        said.push(`${mixed.length} encrypted vault(s) hold files that are not encrypted: ${detail}. They were left as they are, and the vault still works. An administrator moves or removes those files on the server. Every vault is listed at /admin/stores`);
      }
      const reason = reasons.join('. ');
      logger.error(`📄 ${reason}`);
      // #2354: the dashboard says it in plain words; the owners and files are in the log line above.
      const plain = found.length > 0
        ? `${found.length === 1 ? 'A private vault is' : `${found.length} private vaults are`} marked as encrypted but ${found.length === 1 ? 'holds' : 'hold'} files that are not, so ${found.length === 1 ? 'it stays' : 'they stay'} closed. Each owner can encrypt their vault from My private pages, with the Encrypt button beside it.`
        : `${mixed.length === 1 ? 'An encrypted private vault holds' : `${mixed.length} encrypted private vaults hold`} files that are not encrypted. They were left as they are, and the vault still works. Move or remove those files on the server, outside this page. The notice sent to administrators names the vault and the files.`;
      // Closed vaults are down; open ones holding plaintext work and need an admin (#1946).
      // #3089: the vault list on the admin page says whose vault each one is.
      const opts = found.length > 0 ? { fixUrl: '/admin/stores', fixLabel: 'See every vault' } : {};
      this.unsealedVaultsReason = plain;
      if (found.length > 0 ? this.markDegraded(plain, undefined, opts) : this.markNeedsAttention(plain)) {
        try {
          await this.engine.getManager<NotificationManager>('NotificationManager')?.notifyAdmins({
            level: 'error', title: 'Encrypted vaults hold unencrypted files', message: `${said.join('. ')}.`
          });
        } catch (err) {
          logger.warn('📄 Could not post the unsealed-vault notification:', err);
        }
      }
    } catch (err) {
      logger.error('📄 The unsealed-vault check could not run (#1834):', err);
    }
  }

  /** The dashboard reason `reportUnsealedVaults` set last, or null (#3089). */
  private unsealedVaultsReason: string | null = null;

  /**
   * After an owner sealed a vault in place from its door (#3089): drop what
   * was cached from its files in the clear, rebuild its search index through
   * the sealed store I/O, and run the start-up check again, so the banner
   * clears once no vault is left in the clear. Best-effort: the vault is
   * already sealed on disk, and a failure here is logged, never thrown.
   *
   * @param ctx - The owner's session, which now holds the vault's DEK
   * @param owner - Whose vault
   * @param store - Which vault
   */
  async afterVaultSealed(ctx: ActorContext, owner: string, store: string): Promise<void> {
    forgetUnsealedReadReport(owner, store);
    try {
      const pages = (await this.#provider?.readablePrivateStores?.(owner, ctx))?.get(store) ?? [];
      for (const ref of pages) this.invalidatePageCache(formatPrivatePageName(owner, store, ref.title));
      const documents = await this.rebuildStoreSearchIndex(ctx, owner, store);
      logger.info(`📄 Vault ${owner}/${store} was encrypted in place; its search index holds ${documents} page(s) (#3089)`);
    } catch (err) {
      logger.warn(`📄 Vault ${owner}/${store} was encrypted, but its caches could not be refreshed: ${err instanceof Error ? err.message : String(err)}`);
    }
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    if (configManager) await this.reportUnsealedVaults(configManager);
  }

  // ===========================================================================
  // CatalogSource interface (Slice 4 of #755 / #772)
  // ===========================================================================

  /**
   * Convert a single page (frontmatter + name) to its schema.org `Article`
   * record. Public so view-page / API consumers can build the same shape
   * without rerouting through `CatalogManager`.
   *
   * The render mapper for the `<script type="application/ld+json">` block on
   * `view.ejs` is a separate utility (`src/utils/buildPageJsonLd.ts`) — it
   * adds `@context` and a couple of JSON-LD-render conventions on top of this
   * internal record. Per `docs/schemas.md` Decision 11.
   */
  toCreativeWork(
    pageName: string,
    metadata: PageFrontmatter | null | undefined,
    options?: { baseUrl?: string; autoTaggedKeywords?: string[] }
  ): CreativeWork {
    return pageToArticle(pageName, metadata, options);
  }

  /**
   * CatalogSource.get — fetch a single page by UUID and return its `Article`.
   *
   * Returns null for unknown UUIDs. ACL filtering is **not** applied here —
   * callers needing the full WikiContext path should go through `getPage()`.
   * (Same convention as `MediaManager.get` / `AttachmentManager.get`.)
   */
  async get(identifier: string): Promise<CreativeWork | null> {
    if (!this.#provider) return null;
    // A catalog read has no caller behind it: public pages only, never a sealed one.
    const page = await this.#provider.getPageByUUID(identifier, ANONYMOUS_SUBJECT);
    if (!page) return null;
    return pageToArticle(page.title, page.metadata);
  }

  /**
   * CatalogSource.list — paginated list of CreativeWorks across all pages.
   *
   * Initial implementation: pulls `getAllPageInfo()`, applies text / keyword
   * / type / dateRange filters in-process, returns up to `query.limit`
   * items. Cursor pagination is not implemented yet — the existing
   * search-provider path (Lunr / ES) is the production query surface;
   * this method exists so cross-source CatalogManager fan-out works.
   */
  async list(query: CatalogQuery): Promise<CatalogPage> {
    if (!this.#provider) return { items: [], total: 0 };

    // Type filter: PageManager only produces Article. If the caller asked
    // for a non-Article type, short-circuit.
    if (query.types && query.types.length > 0 && !query.types.includes('Article')) {
      return { items: [], total: 0 };
    }

    const allInfo = await this.#provider.getAllPageInfo();

    // Convert to Articles upfront so filters can match against the
    // schema-shaped fields (keywords, dateCreated, etc.).
    let articles = allInfo.map(info => pageToArticle(info.title, info.metadata));

    if (query.text) {
      const lower = query.text.toLowerCase();
      articles = articles.filter(a =>
        a.name.toLowerCase().includes(lower) ||
        (a.description ?? '').toLowerCase().includes(lower) ||
        (a.keywords ?? []).some(k => k.toLowerCase().includes(lower))
      );
    }

    if (query.keywords && query.keywords.length > 0) {
      const wanted = new Set(query.keywords);
      articles = articles.filter(a => (a.keywords ?? []).some(k => wanted.has(k)));
    }

    if (query.dateRange) {
      const { from, to } = query.dateRange;
      articles = articles.filter(a => {
        const dc = a.dateCreated;
        if (!dc) return false;
        if (from && dc < from) return false;
        if (to && dc > to) return false;
        return true;
      });
    }

    const total = articles.length;
    const limit = typeof query.limit === 'number' && query.limit > 0 ? query.limit : articles.length;
    const items: CreativeWork[] = articles.slice(0, limit);
    return { items, total };
  }

  /**
   * CatalogSource.rebuild — re-scan storage and rebuild the page-index. Wraps
   * `provider.refreshPageList()`. The `force` option is accepted for
   * `RebuildOpts` compatibility but doesn't change behavior — the underlying
   * provider always does a full rescan.
   */
  async rebuild(_opts?: RebuildOpts): Promise<void> {
    if (!this.#provider) return;
    await this.#provider.refreshPageList();
  }

  /**
   * Seed the pages a source ships into this site (#1405, epic #1404).
   *
   * The one place shipped pages are seeded. For each source page, in order:
   *
   * - no valid uuid, no title or no slug: skipped and reported
   * - a uuid already used by another file of the same source: skipped and reported
   * - excluded by the source (e.g. github-only categories): skipped
   * - **in this site's seeded record**: never seeded again. If it is no longer
   *   live it was removed here, and it stays removed.
   * - live already: added to the record
   * - in the trash: added to the record and skipped (#1403)
   * - otherwise: saved through `savePage` with the source's stamp, indexed for
   *   search, and added to the record
   *
   * A save the ValidationManager refuses (a title or slug held by another uuid)
   * is reported, not retried; Required Pages Sync shows it as a UUID mismatch.
   *
   * A source this site has no record for yet starts it from the uuids that are
   * live or in the trash, so an established site does not treat its shipped
   * pages as new.
   *
   * @param source - Where the pages come from and how they are stamped
   * @param ctx - Who seeds; a boot job's system context
   * @returns What happened to each source page
   */
  async seedShippedPages(source: ShippedPageSource, ctx: ActorContext): Promise<ShippedPageSeedReport> {
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    const report: ShippedPageSeedReport = { seeded: [], present: 0, removed: [], excluded: [], failed: [], recordStarted: false, stamped: [], unstamped: [], declined: [] };
    if (!(await fse.pathExists(source.dir))) return report;

    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    if (!configManager) {
      throw new Error('PageManager: ConfigurationManager not available');
    }
    const record = await SeededShippedPages.load(configManager.getInstanceDataFolder());
    report.recordStarted = !record.hasSource(source.id);
    record.startSource(source.id);

    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const seen = new Map<string, string>();
    const files = (await fse.readdir(source.dir)).filter((f: string) => f.endsWith('.md')).sort();

    for (const file of files) {
      try {
        const raw = await fse.readFile(path.join(source.dir, file), 'utf8');
        const parsed = parsePageFrontmatter(raw);
        const uuid = typeof parsed.data.uuid === 'string' ? parsed.data.uuid.trim() : '';
        const title = typeof parsed.data.title === 'string' ? parsed.data.title.trim() : '';
        const slug = typeof parsed.data.slug === 'string' ? parsed.data.slug.trim() : '';

        if (!uuidPattern.test(uuid)) {
          report.failed.push({ file, title: title || file, reason: 'missing or invalid uuid in frontmatter', code: 'missing-or-invalid-uuid' });
          continue;
        }
        if (!title) {
          report.failed.push({ file, title: file, reason: 'missing title in frontmatter', code: 'missing-title' });
          continue;
        }
        if (!slug) {
          report.failed.push({ file, title, reason: 'missing slug in frontmatter', code: 'missing-slug' });
          continue;
        }
        const duplicateOf = seen.get(uuid.toLowerCase());
        if (duplicateOf) {
          report.failed.push({
            file,
            title,
            reason: `uuid ${uuid} is already used by ${duplicateOf}. Two source pages cannot share a uuid: one of them would never appear`,
            code: 'duplicate-uuid'
          });
          continue;
        }
        seen.set(uuid.toLowerCase(), file);

        const exclusion = source.exclude?.(parsed.data);
        if (exclusion) {
          report.excluded.push({ file, title, reason: exclusion });
          continue;
        }

        let livePage = await this.storeCopyByUUID(uuid, source, ctx);
        if (livePage) {
          record.add(source.id, uuid);
          report.present++;
          if (await this.backfillShippedPageStamp(source, livePage, parsed, ctx, report)) {
            livePage = await this.storeCopyByUUID(uuid, source, ctx) ?? livePage;
          }
          await source.onPresent?.(livePage, parsed, ctx);
          continue;
        }
        if (record.has(source.id, uuid)) {
          report.removed.push(title);
          continue;
        }
        // #1412: this site was told not to take this page from this source. It
        // is not missing and not a failure; an admin can undo it in Required
        // Pages Sync.
        if (record.isDeclined(source.id, uuid)) {
          report.declined.push(title);
          continue;
        }
        if (this.#provider.isPageDeleted?.(uuid)) {
          record.add(source.id, uuid);
          report.removed.push(title);
          continue;
        }
        try {
          await this.saveShippedPage(source, uuid, parsed, title, title, ctx);
        } catch (err) {
          report.failed.push({ file, title, reason: err instanceof Error ? err.message : String(err), code: 'save-failed' });
          continue;
        }
        record.add(source.id, uuid);
        report.seeded.push(title);
      } catch (err) {
        report.failed.push({ file, title: file, reason: err instanceof Error ? err.message : String(err), code: 'save-failed' });
      }
    }

    await record.save();
    return report;
  }

  /**
   * Save the source's copy of the given uuids as this site's pages (#1406) —
   * the explicit sync behind Admin → Required Pages Sync.
   *
   * Unlike the boot seed this overwrites a live page, and it ignores the
   * seeded-pages record: an admin's Sync is how a page removed on the site is
   * brought back. Without `force`, a live page edited on this site (the
   * `user-modified` flag, or a body that no longer matches its stamp) is left
   * alone and reported as protected.
   *
   * A live page under another title is saved under that title, with the
   * source title in the metadata — a rename, not a second page (#1376).
   *
   * @param source - Where the pages come from and how they are stamped
   * @param uuids - Pages to sync
   * @param options - `force` overwrites pages edited on this site
   * @param ctx - Who asked
   * @returns What happened to each uuid
   */
  async syncShippedPages(
    source: ShippedPageSource,
    uuids: string[],
    options: { force?: boolean },
    ctx: ActorContext
  ): Promise<ShippedPageSyncReport> {
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    const report: ShippedPageSyncReport = { synced: [], protected: [], missing: [], failed: [] };
    if (uuids.length === 0) return report;

    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    if (!configManager) {
      throw new Error('PageManager: ConfigurationManager not available');
    }

    // uuid → source page, by frontmatter uuid (first file wins, as in the seed)
    const sourcePages = new Map<string, { data: Record<string, unknown>; content: string }>();
    if (await fse.pathExists(source.dir)) {
      for (const file of (await fse.readdir(source.dir)).filter((f: string) => f.endsWith('.md')).sort()) {
        const parsed = parsePageFrontmatter(await fse.readFile(path.join(source.dir, file), 'utf8'));
        const uuid = typeof parsed.data.uuid === 'string' ? parsed.data.uuid.trim().toLowerCase() : '';
        if (uuid && !sourcePages.has(uuid)) sourcePages.set(uuid, parsed);
      }
    }

    const record = await SeededShippedPages.load(configManager.getInstanceDataFolder());
    for (const uuid of uuids) {
      const parsed = sourcePages.get(uuid.toLowerCase());
      const title = typeof parsed?.data.title === 'string' ? parsed.data.title.trim() : '';
      if (!parsed) {
        report.missing.push(uuid);
        continue;
      }
      if (!title) {
        report.failed.push({ uuid, reason: 'source page has no title' });
        continue;
      }
      try {
        // A page in the trash comes back from the trash, keeping its history,
        // before the source is saved over it — never a second live copy beside
        // its own trash entry (#1406, #1403).
        if (!(await this.storeCopyByUUID(uuid, source, ctx)) && this.#provider.isPageDeleted?.(uuid)) {
          const restored = await this.#provider.restoreDeletedPage?.(uuid);
          if (!restored?.ok) {
            const why = restored ? `${restored.reason}${restored.detail ? ` (${restored.detail})` : ''}` : 'not supported by this provider';
            report.failed.push({ uuid, reason: `in the trash and could not be restored: ${why}` });
            continue;
          }
        }
        const live = await this.storeCopyByUUID(uuid, source, ctx);
        if (live && !options.force) {
          const liveMeta = (live.metadata ?? {}) as Record<string, unknown>;
          const stamp = liveMeta[source.stampKey];
          // #2389: the one state function the screen reads. Only Update ready
          // (and Same as shipped, which has nothing to change) goes on; a page
          // edited here, kept for this site, or with no stamp, is protected.
          const { state } = shippedPageState({
            shippedBody: parsed.content,
            liveBody: live.content ?? '',
            stamp: typeof stamp === 'string' ? stamp : undefined,
            userModified: liveMeta['user-modified'] === true,
            ...keptInputs(liveMeta, parsed)
          });
          // A kept page whose text matches what shipped has nothing to replace, and
          // rebuilding it from the shipped copy would drop the kept mark (R2).
          const keptMark = liveMeta[KEPT_EDITED_KEY] === true;
          if ((state !== 'update-ready' && state !== 'same-as-shipped') || (state === 'same-as-shipped' && keptMark)) {
            report.protected.push(uuid);
            continue;
          }
        }
        const liveTitle = typeof live?.metadata?.title === 'string' ? live.metadata.title : '';
        await this.saveShippedPage(source, uuid, parsed, title, liveTitle || title, ctx);
        // #1412: asking for the page plainly overrides an earlier "not here".
        record.allow(source.id, uuid);
        record.add(source.id, uuid);
        report.synced.push(uuid);
      } catch (err) {
        report.failed.push({ uuid, reason: err instanceof Error ? err.message : String(err) });
      }
    }
    await record.save();
    return report;
  }

  /**
   * Keep, or stop keeping, this site's edited copy of a shipped page (#2389
   * slice 2, R2). A kept page is left alone by Sync All and is flagged for
   * review only when the shipped page's plugin calls or behaviour settings
   * change.
   *
   * Keeping writes `kept-edited`, `kept-shipped-hash` (the shipped text the
   * admin saw) and `kept-working-parts` (its plugin calls and behaviour
   * settings), and nothing else: the body, the stamp and `user-modified` stay,
   * and the write is metadata-only so it makes no new version and leaves
   * Recent Changes quiet. Keeping an already-kept page rewrites the baseline
   * from the shipped page as it is now, which clears "needs your review".
   *
   * @param source - Where the shipped page comes from
   * @param uuid - The shipped page's uuid
   * @param keep - True to keep, false to remove the mark
   * @param ctx - Who decided
   * @returns `{ok:true, kept}`, or why nothing was written
   */
  async keepShippedPage(
    source: ShippedPageSource,
    uuid: string,
    keep: boolean,
    ctx: ActorContext
  ): Promise<{ ok: true; kept: boolean } | { ok: false; reason: 'not-shipped' | 'not-on-site' }> {
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    const shipped = await this.readShippedPage(source, uuid);
    if (!shipped) return { ok: false, reason: 'not-shipped' };
    const live = await this.storeCopyByUUID(uuid, source, ctx);
    if (!live) return { ok: false, reason: 'not-on-site' };

    const title = typeof live.metadata?.title === 'string' && live.metadata.title ? live.metadata.title : String(shipped.data.title);
    // The write is addressed by title, so check that the title still names this
    // page, read again just before the write, and let the conflict check run.
    const named = await this.getPage(title, ctx);
    const namedUuid = typeof named?.metadata?.uuid === 'string' ? named.metadata.uuid.trim().toLowerCase() : '';
    if (!named || namedUuid !== uuid.trim().toLowerCase()) return { ok: false, reason: 'not-on-site' };
    // Start from the page as just re-read and change only the three kept keys, so
    // nothing another admin changed a moment ago is written back.
    const toWrite = { ...(named.metadata as Record<string, unknown>) };
    if (keep) {
      toWrite[KEPT_EDITED_KEY] = true;
      toWrite[KEPT_SHIPPED_HASH_KEY] = pageSourceHash(shipped.content);
      toWrite[KEPT_WORKING_PARTS_KEY] = workingParts(shipped.content, shipped.data);
    } else {
      delete toWrite[KEPT_EDITED_KEY];
      delete toWrite[KEPT_SHIPPED_HASH_KEY];
      delete toWrite[KEPT_WORKING_PARTS_KEY];
    }
    await this.savePage(title, named.content ?? '', toWrite, ctx, {
      rawFrontmatter: true,
      preserveLastModified: true,
      audit: { op: 'edit' }
    });
    logger.info(`[PageManager] ${source.id} page ${uuid} ${keep ? 'kept' : 'no longer kept'} by ${actorOf(ctx).user}`);
    return { ok: true, kept: keep };
  }

  /** One shipped page by uuid (first file wins, as in the seed), or null. */
  private async readShippedPage(source: ShippedPageSource, uuid: string): Promise<{ data: Record<string, unknown>; content: string } | null> {
    if (!(await fse.pathExists(source.dir))) return null;
    const want = uuid.toLowerCase();
    for (const file of (await fse.readdir(source.dir)).filter((f: string) => f.endsWith('.md')).sort()) {
      const parsed = parsePageFrontmatter(await fse.readFile(path.join(source.dir, file), 'utf8'));
      if (typeof parsed.data.uuid === 'string' && parsed.data.uuid.trim().toLowerCase() === want) return parsed;
    }
    return null;
  }

  /**
   * Record that this site will not take a shipped page from a source (#1412).
   *
   * For a page whose title or slug belongs to a page the site would rather
   * keep: the seeder skips it from then on, so the conflict stops being
   * reported at every start-up. Nothing is written to any page, and the entry
   * is per source — an addon shipping the same uuid is still offered.
   *
   * @param sourceId - `required-pages`, or `addon:<name>`
   * @param uuid - The shipped page's uuid
   * @param reason - The conflict that prompted it
   * @param ctx - Who decided
   * @returns True when it was not already declined
   */
  async declineShippedPage(sourceId: string, uuid: string, reason: string, ctx: ActorContext): Promise<boolean> {
    const record = await this.loadSeededRecord();
    const declined = record.decline(sourceId, uuid, {
      at: new Date().toISOString(),
      by: actorOf(ctx).user,
      reason
    });
    if (declined) {
      await record.save();
      logger.info(`[PageManager] ${sourceId} page ${uuid} declined by ${actorOf(ctx).user}: ${reason}`);
    }
    return declined;
  }

  /**
   * Undo a decline (#1412), so the page is offered again at the next start-up
   * or Sync.
   *
   * @param sourceId - `required-pages`, or `addon:<name>`
   * @param uuid - The shipped page's uuid
   * @param ctx - Who decided
   * @returns True when there was a decline to undo
   */
  async allowShippedPage(sourceId: string, uuid: string, ctx: ActorContext): Promise<boolean> {
    const record = await this.loadSeededRecord();
    const allowed = record.allow(sourceId, uuid);
    if (allowed) {
      await record.save();
      logger.info(`[PageManager] ${sourceId} page ${uuid} is no longer declined (by ${actorOf(ctx).user})`);
    }
    return allowed;
  }

  /**
   * Every shipped page this site has declined, as source id → uuid → entry
   * (#1412). Read by Required Pages Sync to list them.
   */
  async declinedShippedPages(): Promise<Record<string, Record<string, DeclinedShippedPage>>> {
    return (await this.loadSeededRecord()).allDeclined();
  }

  /** The site's seeded-pages record. */
  private async loadSeededRecord(): Promise<SeededShippedPages> {
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    if (!configManager) {
      throw new Error('PageManager: ConfigurationManager not available');
    }
    return SeededShippedPages.load(configManager.getInstanceDataFolder());
  }

  /**
   * The source for the required pages this release ships (#1405, #1406).
   * Pages in a system-category with no `storageLocation` (never stored on the
   * site, #1503) are excluded.
   */
  requiredPagesSource(): ShippedPageSource {
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    if (!configManager) {
      throw new Error('PageManager: ConfigurationManager not available');
    }
    const requiredDirRaw = configManager.getProperty(
      'ngdpbase.page.provider.filesystem.requiredpagesdir',
      './required-pages'
    ) as string;
    const dir = path.isAbsolute(requiredDirRaw) ? requiredDirRaw : path.join(process.cwd(), requiredDirRaw);
    const systemCategories = configManager.getProperty('ngdpbase.system-category', {}) as
      Record<string, { storageLocation?: unknown }>;
    const neverStored = new Set(
      Object.entries(systemCategories)
        .filter(([, cfg]) => categoryStored(cfg) === 'none')
        .map(([key]) => key)
    );
    return {
      id: 'required-pages',
      label: 'required-pages',
      dir,
      stampKey: REQUIRED_SOURCE_HASH_KEY,
      releaseKey: REQUIRED_SOURCE_RELEASE_KEY,
      release: releaseText(configManager.getProperty('ngdpbase.version', '')),
      exclude: (data) => {
        const category = data['system-category'];
        return typeof category === 'string' && neverStored.has(category)
          ? `system-category '${category}' is never stored on the site`
          : undefined;
      }
    };
  }

  /**
   * The system-categories that ship pages (#1503), lower-cased: the
   * `system-category:` values in the frontmatter of required-pages/ (read
   * once) and of each enabled add-on's pages (read once per add-on; a page
   * without one is `addon`, as the seed stamps it). No setting names them
   * (operator, 2026-09-28). A file the seed would exclude is left out.
   *
   * Only for category questions (moving a page into one, the #1377 check):
   * whether a page is shipped is {@link isShippedPageCopy}, per page.
   */
  async shippedSystemCategories(): Promise<Set<string>> {
    const found = new Set(await this.categoriesShippedBy('required-pages', () => this.requiredPagesSource()));
    const addons = this.engine.getManager<{ getEnabledAddonPagesDirectories?(): Array<{ name: string; pagesDir: string }> }>('AddonsManager');
    for (const { name, pagesDir } of addons?.getEnabledAddonPagesDirectories?.() ?? []) {
      for (const category of await this.categoriesShippedBy(`addon:${name}:${pagesDir}`, () => this.addonPagesSource(name, pagesDir))) found.add(category);
    }
    return found;
  }

  /** One shipped source's system-categories, read once; a failed read is not kept, so the next call reads again. */
  private categoriesShippedBy(key: string, source: () => ShippedPageSource): Promise<Set<string>> {
    let read = this.shippedCategoriesRead.get(key);
    if (!read) {
      read = this.readShippedSystemCategories(source).then((found) => {
        if (!found) this.shippedCategoriesRead.delete(key);
        return found ?? new Set<string>();
      });
      this.shippedCategoriesRead.set(key, read);
    }
    return read;
  }

  private async readShippedSystemCategories(sourceOf: () => ShippedPageSource): Promise<Set<string> | null> {
    const found = new Set<string>();
    try {
      const source = sourceOf();
      if (!(await fse.pathExists(source.dir))) return found;
      for (const file of (await fse.readdir(source.dir)).filter((f: string) => f.endsWith('.md'))) {
        const { data } = parsePageFrontmatter(await fse.readFile(path.join(source.dir, file), 'utf8'));
        if (source.exclude?.(data)) continue;
        const category = source.extraMetadata?.(data)['system-category'] ?? data['system-category'];
        if (typeof category === 'string' && category.trim()) found.add(category.trim().toLowerCase());
      }
    } catch (err) {
      logger.warn('[PageManager] Could not read the system-categories a shipped source ships:', err);
      return null;
    }
    return found;
  }

  /**
   * Which system-category a write by `ctx` gives a page (#1503, operator
   * 2026-10-29): only a holder of `page-categorize` (#2255; shipped to admin)
   * sets or changes one. `shared` is set by nobody: a page created in a shared
   * folder gets it at the write door (`savePage`), and a request naming it for
   * any other page is refused, `page-categorize` or not. Anyone else's new page takes `fallback` (else the default
   * system-category) and an existing page keeps its own (`current`); a request
   * naming any other is refused, never rewritten. An administrator's request
   * comes back as given (`undefined` when it names none), for the caller's own
   * validation. Every write path that takes a system-category from a request
   * asks here: create, save, ingest, takeout import.
   *
   * @param ctx - Who is writing
   * @param requested - The system-category the request names, if any
   * @param current - The page's system-category now; absent for a new page
   * @param fallback - A new page's system-category when not the default (a vault's own)
   */
  async systemCategoryForWrite(ctx: ActorContext, requested: unknown, current?: string | null, fallback?: string): Promise<SystemCategoryForWrite> {
    if (!ctx) throw new Error('PageManager.systemCategoryForWrite requires an ActorContext');
    const asked = typeof requested === 'string' && requested.trim() ? requested.trim() : undefined;
    if (asked?.toLowerCase() === SHARED_CATEGORY && String(current ?? fallback ?? '').toLowerCase() !== SHARED_CATEGORY) {
      return { ok: false, reason: SHARED_CATEGORY_REFUSAL };
    }
    const pdp = this.engine.getManager<PolicyDecisionPoint>('PolicyDecisionPoint');
    if (pdp && await pdp.permits(ctx, 'page-categorize')) return { ok: true, category: asked, admin: true };
    const fixed = (typeof current === 'string' && current.trim())
      || fallback
      || this.engine.getManager<ValidationManager>('ValidationManager')?.getDefaultSystemCategory?.()
      || 'general';
    if (asked === undefined || asked.toLowerCase() === fixed.toLowerCase()) return { ok: true, category: fixed, admin: false };
    return { ok: false, reason: SYSTEM_CATEGORY_ADMIN_ONLY };
  }

  /**
   * Whether a page on the site is a shipped page (#1503): a copy of a shipped
   * original, its uuid in the site's seeded-pages record, from required-pages/
   * or an add-on's pages alike (operator, 2026-10-29). Decided per page, so a
   * page someone creates on the site in a shipped system-category is not
   * taken for a shipped one. Shipped pages are admin-only and never private.
   */
  async isShippedPageCopy(uuid: string): Promise<boolean> {
    return Boolean(uuid) && (await this.loadSeededRecord()).hasUuid(uuid);
  }

  /**
   * The source for the pages an addon ships (#1406). Pages it writes carry
   * `addon`, the add-on as author (`addon:<slug>`, #2255) and, when the source
   * names none, the `addon` category (#931).
   *
   * @param addonName - The addon's name
   * @param pagesDir - The addon's `pages/` folder
   */
  addonPagesSource(addonName: string, pagesDir: string): ShippedPageSource {
    return {
      id: `addon:${addonName}`,
      label: `${addonName}/pages`,
      dir: pagesDir,
      stampKey: 'addon-source-hash',
      releaseKey: ADDON_SOURCE_RELEASE_KEY,
      release: releaseText(this.engine.getManager<{ getAddonVersion?(slug: string): string | undefined }>('AddonsManager')?.getAddonVersion?.(addonName)),
      extraMetadata: (data) => ({
        addon: addonName,
        'system-category': data['system-category'] ?? 'addon'
      }),
      author: addonAuthor(addonName)
    };
  }

  /**
   * Stamp a live shipped page that has no stamp, when its body matches the
   * source (#1408). Its hash then equals the source's, so the stamp records
   * exactly what the site holds; without one, a later source change cannot be
   * told from a local edit. A page whose body differs cannot be proven
   * unedited and is left unstamped, reported for an admin.
   *
   * A metadata-only save: no version is written for the unchanged body
   * (#1407), and `lastModified` is kept so Recent Changes stays quiet.
   *
   * @returns True when the page was written (stamped or labelled), so its copy should be read again
   */
  private async backfillShippedPageStamp(
    source: ShippedPageSource,
    live: WikiPage,
    parsed: { data: Record<string, unknown>; content: string },
    ctx: ActorContext,
    report: ShippedPageSeedReport
  ): Promise<boolean> {
    const meta = (live.metadata ?? {}) as Record<string, unknown>;
    const stamp = meta[source.stampKey];
    const title = typeof meta.title === 'string' && meta.title ? meta.title : String(parsed.data.title);
    const sourceHash = pageSourceHash(parsed.content);
    const matches = pageSourceHash(live.content ?? '') === sourceHash;
    const label = source.releaseKey && source.release ? { [source.releaseKey]: source.release } : {};
    const stamped = typeof stamp === 'string' && stamp.length > 0;

    if (stamped) {
      // #2389 slice 3: a stamped page whose text is the shipped text gets the
      // release label, or the current one when it holds an older label. A page
      // that is behind gets none: the screen says "an earlier release".
      if (!matches || !source.releaseKey || !source.release || meta[source.releaseKey] === source.release) return false;
      try {
        await this.savePage(title, live.content ?? '', { ...meta, ...label }, ctx, { skipValidation: true, preserveLastModified: true, preserveEditor: true });
        // The caller reads the page again, so a step that follows sees the label
        return true;
      } catch (err) {
        logger.warn(`[PageManager] Could not label '${title}' from ${source.label}:`, err);
        return false;
      }
    }
    if (!matches) {
      report.unstamped.push(title);
      return false;
    }
    try {
      await this.savePage(
        title,
        live.content ?? '',
        { ...meta, [source.stampKey]: sourceHash, ...label },
        ctx,
        { skipValidation: true, preserveLastModified: true }
      );
      report.stamped.push(title);
      return true;
    } catch (err) {
      logger.warn(`[PageManager] Could not stamp '${title}' from ${source.label}:`, err);
      return false;
    }
  }

  /**
   * This site's own copy of a shipped page, or null. A page served from the
   * source folder is the source, not the site's page.
   */
  private async storeCopyByUUID(uuid: string, source: ShippedPageSource, ctx: ActorContext): Promise<WikiPage | null> {
    if (!this.#provider) return null;
    const page = await this.#provider.getPageByUUID(uuid, ctx);
    const filePath = (page as { filePath?: string } | null)?.filePath;
    if (page && filePath && path.resolve(filePath).startsWith(path.resolve(source.dir) + path.sep)) return null;
    return page;
  }

  /**
   * Write one shipped page through `savePage`, stamped, as the system
   * principal, then index it for search. Throws when the save is refused.
   */
  private async saveShippedPage(
    source: ShippedPageSource,
    uuid: string,
    parsed: { data: Record<string, unknown>; content: string },
    title: string,
    saveAs: string,
    ctx: ActorContext,
    keep?: Record<string, unknown>
  ): Promise<void> {
    const metadata: Record<string, unknown> = {
      ...parsed.data,
      ...source.extraMetadata?.(parsed.data),
      ...keep,
      uuid,
      title,
      [source.stampKey]: pageSourceHash(parsed.content),
      ...(source.releaseKey && source.release ? { [source.releaseKey]: source.release } : {}),
      editor: systemPrincipalOf(this.engine)
    };
    delete metadata['user-modified'];

    // #1462: the save indexes the page, as every save does.
    await this.savePage(saveAs, parsed.content, metadata, ctx, { skipValidation: true, shippedSeed: true, ...(source.author ? { shippedAuthor: source.author } : {}) });
  }

  /**
   * Seed the required pages this release ships (#1405). Runs at the end of
   * engine start-up, once ValidationManager and SearchManager exist, so a
   * seeded page gets the conflict check and search indexing a save gets.
   *
   * A required page is seeded once per site: pages new in a release appear at
   * restart, and a page removed on the site stays removed (#954). Pages in a
   * category whose source is `repo` are never seeded.
   *
   * Best-effort: a failure is logged and never blocks start-up.
   */
  async seedRequiredPages(): Promise<void> {
    const ctx = systemContext(this.engine, 'required-pages seed at boot — add shipped pages this site has never had');
    try {
      if (!this.#provider) return;
      const report = await this.seedShippedPages(this.requiredPagesSource(), ctx);

      logger.info(
        `[PageManager] Required pages: ${report.seeded.length} seeded, ${report.present} present, ` +
        `${report.removed.length} removed on this site, ${report.declined.length} declined, ` +
        `${report.excluded.length} github-only, ${report.failed.length} not seeded`
      );
      if (report.stamped.length > 0) {
        logger.info(`[PageManager] Stamped ${report.stamped.length} required page(s) whose text matches the source (#1408)`);
      }
      if (report.unstamped.length > 0) {
        logger.info(
          `[PageManager] ${report.unstamped.length} required page(s) have no stamp and differ from the source, so they cannot be ` +
          `proven unedited; review them in Admin → Required Pages Sync: ${report.unstamped.join(', ')}`
        );
      }
      if (report.seeded.length > 0) {
        logger.info(`[PageManager] Seeded required pages: ${report.seeded.join(', ')}`);
        if (report.recordStarted) {
          logger.info(
            '[PageManager] This site had no seeded-pages record yet; it was started from the live and trashed ' +
            'required pages. Pages above were missing: new in this release, or removed before the record existed.'
          );
        }
      }
      // #1412: a page whose title or slug is held by another page is a status an
      // admin settles in Required Pages Sync (decline it, or reconcile the
      // identities), not a boot failure worth a notification at every start-up.
      // An authoring error in the shipped page still warns and notifies.
      const conflicts = report.failed.filter((f) => f.code === 'save-failed');
      const authoringErrors = report.failed.filter((f) => f.code !== 'save-failed');
      if (conflicts.length > 0) {
        const lines = conflicts.map((f) => `${f.title} (${f.file}): ${f.reason}`);
        logger.info(`[PageManager] Shipped pages could not be seeded: ${lines.join('; ')}`);
      }
      if (authoringErrors.length > 0) {
        const lines = authoringErrors.map((f) => `${f.title} (${f.file}): ${f.reason}`);
        logger.warn(`[PageManager] Required pages not seeded: ${lines.join('; ')}`);
        const notificationManager = this.engine.getManager<NotificationManager>('NotificationManager');
        await notificationManager?.notifyAdmins({
          level: 'warning',
          title: 'Required pages not seeded',
          message:
            `${authoringErrors.length} required page${authoringErrors.length === 1 ? '' : 's'} could not be added: ` +
            `${authoringErrors.map((f) => f.title).join(', ')}. See Admin → Required Pages Sync.`
        }).catch(() => { /* non-fatal */ });
      }
    } catch (err) {
      logger.error('[PageManager] Failed to seed required pages:', err);
    }
  }

  /**
   * Get provider information
   * @private
   */
  private getProviderInfo(): ProviderInfo {
    if (!this.#provider) {
      throw new Error('Provider not initialized');
    }
    if (this.#provider.getProviderInfo) {
      return this.#provider.getProviderInfo();
    }
    return {
      name: 'UnknownProvider',
      version: '1.0.0'
    };
  }

  /**
   * Normalize provider name from configuration (lowercase) to class name (PascalCase)
   * @param {string} providerName - Provider name from configuration (e.g., 'filesystemprovider')
   * @returns {string} Normalized class name (e.g., 'FileSystemProvider')
   * @private
   */
  private normalizeProviderName(providerName: string): string {
    if (!providerName) {
      throw new Error('Provider name cannot be empty');
    }

    const lower = providerName.toLowerCase();

    // Handle special cases for known provider names
    const knownProviders: Record<string, string> = {
      filesystemprovider: 'FileSystemProvider',
      versioningfileprovider: 'VersioningFileProvider',
      databaseprovider: 'DatabaseProvider',
      databasepageprovider: 'DatabasePageProvider',
      s3provider: 'S3Provider',
      s3pageprovider: 'S3PageProvider',
      cloudstorageprovider: 'CloudStorageProvider'
    };

    if (knownProviders[lower]) {
      return knownProviders[lower];
    }

    // Fallback: Split on common separators and capitalize each word
    const words = lower.split(/[-_]/);
    const pascalCase = words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join('');

    return pascalCase;
  }

  /**
   * Get the current page provider instance, for core only (#2739)
   *
   * The provider writes and deletes pages without the page write door, and an
   * add-on holds this same manager through `engine.getManager`. So it is
   * handed out only for `CORE_PAGE_PROVIDER_KEY`, which `host` does not carry;
   * any other caller gets `null`.
   *
   * @param key - `CORE_PAGE_PROVIDER_KEY`, compared by identity
   * @returns {PageProvider} The active provider instance, or null without the key
   *
   * @example
   * const provider = pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY);
   * const info = provider.getProviderInfo();
   * console.log('Using:', info.name);
   */
  getCurrentPageProvider(key?: unknown): PageProvider | null {
    if (key !== CORE_PAGE_PROVIDER_KEY) {
      logger.warn('[PageManager] getCurrentPageProvider refused: caller has no core key (#2739)');
      return null;
    }
    return this.#provider;
  }

  /**
   * Hand a test's provider to a real PageManager (#3126). The field is private, so
   * a test cannot assign it; this is the one seam. It throws outside
   * `NODE_ENV=test`, so production code cannot swap a provider through it. It also throws once
   * `initialize()` started (#3196, #3206), because code in the same process can set `NODE_ENV`
   * itself; a test swaps the provider before `initialize()`, or never calls it.
   *
   * @param provider - The provider the test wants this manager to use
   */
  __setProviderForTest(provider: PageProvider | null): void {
    if (process.env.NODE_ENV !== 'test') {
      throw new Error('PageManager.__setProviderForTest: allowed only in tests (NODE_ENV=test)');
    }
    if (this.#providerSealed) {
      throw new Error('PageManager.__setProviderForTest: the provider is sealed after initialize(); swap it before initialize() or build the manager without it');
    }
    this.#provider = provider;
  }

  // ── Files as records on the page path (#3273, #3274) ───────────────────────
  //
  // A file record is walked as a page is (#3274): `canUserAccessPage`, the same
  // tiers, asked `asset-read`, `asset-edit` and `asset-delete` where a page is
  // asked `page-*` (a markdown record is a page and is asked `page-*`). One
  // door per read, so a route or FileManager call can never reach bytes the
  // walk refused. The caller's own vault is the only place a record can be
  // read from a vault: anyone else's, and a shared folder, are not stored
  // (`FileSystemProvider.fileRecordTarget`), so they answer as an absent file.

  /**
   * Store a file as a record plus bytes, and put it in search as a page is (#3275): a public
   * file in the shared index as `files/{uuid}`, a vault's in its store's own index. Throws unless
   * `ngdpbase.files.storage` is `records`. Who may save one is not decided here yet.
   */
  async saveFileRecord(input: FileRecordInput, ctx: ActorContext): Promise<{ uuid: string; name: string }> {
    if (!this.#provider?.saveFileRecord) throw new Error('The page provider cannot store file records');
    const saved = await this.#provider.saveFileRecord(input, ctx);
    const stored = await this.#provider.getFileRecordMetadata?.(saved.uuid, ctx, input.place).catch(() => null);
    const data = fileSearchData(stored ?? { ...input.metadata, title: input.name, uuid: saved.uuid, encodingFormat: input.encodingFormat });
    const place = input.place;
    await this.reconcileSharedIndexes({
      ctx,
      name: place ? formatPrivatePageName(place.owner, place.store, input.name) : fileSearchKey(saved.uuid),
      uuid: saved.uuid,
      previousName: null,
      content: data.content,
      metadata: data.metadata,
      file: true
    });
    return saved;
  }

  /**
   * A record's front matter and where it is. With a `place`, only the caller's own vault is
   * looked in, and another person's answers absent without a read. Without one: the public
   * space, or, when `search` is set, the caller's own vaults too (a rename or edit by id).
   */
  private async locateFileRecord(
    uuid: string,
    ctx: ActorContext,
    place: FileRecordInput['place'],
    search: boolean
  ): Promise<{ metadata: Record<string, unknown>; place?: FileRecordInput['place'] } | null> {
    if (!ctx) throw new Error('PageManager: a file record read requires an ActorContext');
    const provider = this.#provider;
    if (!provider?.getFileRecordMetadata) return null;
    if (place && place.owner !== ctx.username) return null;
    if (!place && search && provider.findFileRecord) return provider.findFileRecord(uuid, ctx);
    const metadata = await provider.getFileRecordMetadata(uuid, ctx, place);
    return metadata ? { metadata, place } : null;
  }

  /**
   * The page walk for one record: `canUserAccessPage` (or the quiet affordance when `record` is
   * false). A `.file` record is walked as a file whatever type it claims (#3274 review): a record
   * stored as `text/markdown` would otherwise be asked `page-edit`. No PolicyInformationPoint, or a
   * record with no title, is a refusal.
   */
  private async decideFileRecord(
    metadata: Record<string, unknown>,
    place: FileRecordInput['place'],
    verb: 'view' | 'edit' | 'delete',
    ctx: ActorContext,
    record: boolean,
    kind: RecordListEntry['kind'] = 'file'
  ): Promise<boolean> {
    const title = typeof metadata.title === 'string' ? metadata.title : '';
    if (!title) return false;
    const pip = this.engine.getManager<PolicyInformationPoint>('PolicyInformationPoint');
    if (!pip) {
      logger.warn('[PageManager] file record decision: PolicyInformationPoint unavailable, refusing');
      return false;
    }
    const name = place ? formatPrivatePageName(place.owner, place.store, title) : title;
    const decided = metadataForDecision(metadata as unknown as PageFrontmatter);
    const subject = ctx as unknown as Parameters<PolicyInformationPoint['canUserAccessPage']>[0];
    return record
      ? pip.canUserAccessPage(subject, name, verb, decided, kind)
      : pip.pageAffordanceFor(subject, name, verb, decided, kind);
  }

  /**
   * May `ctx` read, edit or delete the file record `uuid`? The one walk the page door runs,
   * for the rename and edit check and the buttons. In `place`, or, with none, the public space
   * and then the caller's own vaults. An absent record, a locked vault and a record whose
   * front matter cannot be read answer false. `record` false asks as an affordance: no audit record.
   */
  async mayActOnFileRecord(
    uuid: string,
    verb: 'view' | 'edit' | 'delete',
    ctx: ActorContext,
    place?: FileRecordInput['place'],
    record = true
  ): Promise<boolean> {
    try {
      const found = await this.locateFileRecord(uuid, ctx, place, !place);
      return found ? await this.decideFileRecord(found.metadata, found.place, verb, ctx, record) : false;
    } catch (err) {
      logger.debug('[PageManager] file record decision refused: the record could not be read', { error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }

  /**
   * May `ctx` edit or delete a legacy attachment, which has no category and no record (#3317)? It is walked as a
   * file of `category` (the default one), by the same page walk a record gets, so an editor holds the delete a
   * general page gives it and no more. The file's owner is not asked here: the uploader's right is the door's.
   * `record` false asks as an affordance: no audit record.
   */
  async mayActOnLegacyFile(name: string, category: string, verb: 'edit' | 'delete', ctx: ActorContext, record = false): Promise<boolean> {
    try {
      return await this.decideFileRecord({ title: name, 'system-category': category }, undefined, verb, ctx, record);
    } catch (err) {
      logger.debug('[PageManager] legacy file decision refused', { error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }

  /** One change to a file record at a time per place (#3276): a promise chain, in this process (the site is single-instance), so two changes never read the same history and two renames never pass the name check on the same free name. */
  readonly #fileRecordChanges = new Map<string, Promise<unknown>>();

  /**
   * A file record's front matter and where it is, when the walk lets `ctx` view it (#3276); null when it is
   * absent, refused or in a vault that cannot be read, which no caller can tell apart. With no `place`, the
   * public space and then the caller's own vaults are looked in.
   */
  async readFileRecordFor(uuid: string, ctx: ActorContext, place?: FileRecordInput['place']): Promise<{ metadata: Record<string, unknown>; place?: FileRecordInput['place'] } | null> {
    try {
      const found = await this.locateFileRecord(uuid, ctx, place, !place);
      return found && await this.decideFileRecord(found.metadata, found.place, 'view', ctx, true) ? found : null;
    } catch (err) {
      logger.debug('[PageManager] file record read refused: the record could not be read', { error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }

  /**
   * Change a file record in place (#3276): a new name, new bytes, or both, under the same uuid, with one history
   * entry and no copy of what it replaces. The walk decides first, asked `asset-edit`: a record that is absent,
   * refused or in a vault that is locked is one error, so the answer says nothing about which. Search is kept in
   * step as a save keeps it, a vault file's old name leaving its store's index.
   *
   * @throws Error 'Permission denied: …' when the caller may not change the record, or it is not there
   * @throws FileNameTaken when `change.name` is held by another file of the place, in any letter case
   */
  async updateFileRecord(
    uuid: string,
    change: FileRecordChange,
    ctx: ActorContext,
    place?: FileRecordInput['place']
  ): Promise<{ place?: FileRecordInput['place']; before: Record<string, unknown>; after: Record<string, unknown> }> {
    const provider = this.#provider;
    if (!provider?.updateFileRecord) throw new Error('The page provider cannot change file records');
    return this.serializeFileRecordChange(uuid, ctx, place, async () => {
      let found: Awaited<ReturnType<PageManager['locateFileRecord']>> = null;
      try {
        found = await this.locateFileRecord(uuid, ctx, place, !place);
      } catch (err) {
        logger.debug('[PageManager] file record change refused: the record could not be read', { error: err instanceof Error ? err.message : String(err) });
      }
      if (!found || !(await this.decideFileRecord(found.metadata, found.place, 'edit', ctx, true))) {
        throw new Error('Permission denied: you may not change this file, or it does not exist');
      }
      if (change.name !== undefined && (await this.heldFileRecords(ctx, found.place)).some(f => f.uuid !== uuid && sameFileName(f.name, change.name as string))) {
        throw new FileNameTaken('Another file in this place already has that name');
      }
      const changed = await provider.updateFileRecord?.(uuid, change, ctx, found.place);
      if (!changed) throw new Error('Permission denied: you may not change this file, or it does not exist');
      const data = fileSearchData(changed.after);
      const at = found.place;
      const nameOf = (m: Record<string, unknown>): string => typeof m.title === 'string' ? m.title : '';
      await this.reconcileSharedIndexes({
        ctx,
        name: at ? formatPrivatePageName(at.owner, at.store, nameOf(changed.after)) : fileSearchKey(uuid),
        uuid,
        previousName: at && nameOf(changed.before) !== nameOf(changed.after) ? formatPrivatePageName(at.owner, at.store, nameOf(changed.before)) : null,
        content: data.content,
        metadata: data.metadata,
        file: true
      });
      return { place: at, before: changed.before, after: changed.after };
    });
  }

  /**
   * Run `work` after every earlier change to the same place has finished (#3276). The place is the
   * record's own: a call that is not told one finds it first, so a vault file changed with no place and
   * the same vault changed with its place wait on the one chain, never the public one.
   */
  private async serializeFileRecordChange<T>(uuid: string, ctx: ActorContext, place: FileRecordInput['place'], work: () => Promise<T>): Promise<T> {
    let at = place;
    if (!place) {
      try {
        at = (await this.locateFileRecord(uuid, ctx, undefined, true))?.place;
      } catch (err) {
        logger.debug('[PageManager] file record change: the record could not be located to order it', { error: err instanceof Error ? err.message : String(err) });
      }
    }
    const chain = at ? `${at.owner}/${at.store}` : 'public';
    const previous = this.#fileRecordChanges.get(chain) ?? Promise.resolve();
    const run = previous.then(work);
    const tail = run.catch(() => undefined);
    this.#fileRecordChanges.set(chain, tail);
    void tail.then(() => { if (this.#fileRecordChanges.get(chain) === tail) this.#fileRecordChanges.delete(chain); });
    return run;
  }

  /**
   * Delete a file record and its bytes (#3276), as `deletePage` deletes a page. A record that is not there, or
   * is in a vault that cannot be read, answers false, as a page that is not there does. One the walk refuses,
   * asked `asset-delete`, throws. `beforeDelete` runs after the walk allowed it and before anything is
   * removed, so a delete that cannot be recorded is not done: if it throws, nothing is removed. The record
   * is removed outright; a file has no trash. Its search document goes too (#3307); a failed index step is logged and does not fail the delete.
   *
   * @throws Error 'Permission denied: …' when the walk refuses the delete
   */
  async deleteFileRecord(
    uuid: string,
    ctx: ActorContext,
    options: { place?: FileRecordInput['place']; beforeDelete?: (found: { metadata: Record<string, unknown>; place?: FileRecordInput['place'] }) => Promise<void> } = {}
  ): Promise<boolean> {
    const provider = this.#provider;
    if (!provider?.deleteFileRecord) throw new Error('The page provider cannot delete file records');
    if (!ctx) throw new Error('PageManager.deleteFileRecord requires an ActorContext');
    return this.serializeFileRecordChange(uuid, ctx, options.place, async () => {
      let found: Awaited<ReturnType<PageManager['locateFileRecord']>> = null;
      try {
        found = await this.locateFileRecord(uuid, ctx, options.place, !options.place);
      } catch (err) {
        logger.debug('[PageManager] file record delete: the record could not be read, answered as absent', { error: err instanceof Error ? err.message : String(err) });
      }
      if (!found) return false;
      if (!(await this.decideFileRecord(found.metadata, found.place, 'delete', ctx, true))) {
        throw new Error('Permission denied: you may not delete this file');
      }
      await options.beforeDelete?.(found);
      const removed = (await provider.deleteFileRecord?.(uuid, ctx, found.place)) ?? false;
      if (removed) {
        const title = typeof found.metadata.title === 'string' ? found.metadata.title : '';
        await this.reconcileSharedIndexes({
          ctx,
          name: null,
          uuid,
          previousName: found.place ? formatPrivatePageName(found.place.owner, found.place.store, title) : fileSearchKey(uuid),
          file: true
        });
      }
      return removed;
    });
  }

  /** `ngdpbase.files.storage` is `records`. Asked on every call, so the switch is reversible; while it is `legacy` no record is looked for. */
  filesAreRecords(): boolean {
    return this.engine.getManager<ConfigurationManager>('ConfigurationManager')?.getProperty('ngdpbase.files.storage', 'legacy') === 'records';
  }

  /**
   * Whether the caller's places hold a record with this id, whoever may act on it. For a caller that must tell a
   * record's id from a legacy file's, and tells the person nothing. Always false, with no read, while
   * `ngdpbase.files.storage` is `legacy` (#3276): a legacy id is never a record's, and the caller asks this before every
   * edit and delete button.
   */
  async hasFileRecord(uuid: string, ctx: ActorContext): Promise<boolean> {
    if (!this.filesAreRecords()) return false;
    try {
      return (await this.locateFileRecord(uuid, ctx, undefined, true)) !== null;
    } catch {
      return false;
    }
  }

  /**
   * A file's front matter and bytes, or null when the place has no such record or the caller may not read it. The
   * record's front matter is read once, by the read that located it, and the bytes only after the walk allowed the caller (#3276).
   */
  async getFileRecord(uuid: string, ctx: ActorContext, place?: FileRecordInput['place']): Promise<{ metadata: Record<string, unknown>; bytes: Buffer } | null> {
    const provider = this.#provider;
    if (!provider?.getFileRecord) return null;
    const found = await this.locateFileRecord(uuid, ctx, place, false);
    if (!found || !(await this.decideFileRecord(found.metadata, place, 'view', ctx, true))) return null;
    if (!provider.getFileRecordBytes) return provider.getFileRecord(uuid, ctx, place);
    const bytes = await provider.getFileRecordBytes(uuid, ctx, place);
    return bytes ? { metadata: found.metadata, bytes } : null;
  }

  /**
   * The files a place already holds, with no read decision: their id, name and SHA-256, so a put can tell a taken name
   * from a free one (#3276). Names no one to anyone: a caller uses it to refuse, as the old pool's `heldFilesIn` does.
   * A locked vault throws, and nothing is stored.
   */
  async heldFileRecords(ctx: ActorContext, place?: FileRecordInput['place']): Promise<Array<{ uuid: string; name: string; sha256: string; legacyId?: string }>> {
    if (!ctx) throw new Error('PageManager: a file record listing requires an ActorContext');
    if (place && place.owner !== ctx.username) return [];
    return ((await this.#provider?.getAllRecords?.(ctx, place)) ?? [])
      .filter(entry => entry.kind === 'file')
      .map(entry => ({
        uuid: entry.uuid,
        name: entry.title,
        sha256: typeof entry.metadata?.sha256 === 'string' ? entry.metadata.sha256 : '',
        ...(typeof entry.metadata?.legacyId === 'string' ? { legacyId: entry.metadata.legacyId } : {})
      }));
  }

  /**
   * Whether a record's bytes are there, read with no decision (#1859): the operator's copy asks it to tell a finished
   * copy from a record whose `.bin` is gone. Operator command only; it returns no byte.
   *
   * @throws Error when `ctx` is not the operator command's
   */
  async fileRecordHasBytes(uuid: string, ctx: ActorContext, place?: FileRecordInput['place']): Promise<boolean> {
    if (!isJobContext(ctx) || ctx.origin !== 'operator') throw new Error('PageManager.fileRecordHasBytes is for the operator command only (npm run files:migration:copy)');
    return (await this.#provider?.getFileRecordBytes?.(uuid, ctx, place)) != null;
  }

  /**
   * Set `legacyId` on a held record, and write its bytes again when given (#1859), as the operator's copy does for a
   * record it finds already holding the same name and bytes, or one whose bytes are gone. No permission walk: the
   * operator command has no policy point, and it changes only what it is told. One history entry names the field.
   * Operator command only.
   *
   * @throws Error when `ctx` is not the operator command's, or the record is not there
   */
  async recordLegacyCopy(
    uuid: string,
    change: { legacyId: string; legacySha256: string; bytes?: Buffer; by: string },
    ctx: ActorContext,
    place?: FileRecordInput['place']
  ): Promise<void> {
    if (!isJobContext(ctx) || ctx.origin !== 'operator') throw new Error('PageManager.recordLegacyCopy is for the operator command only (npm run files:migration:copy)');
    const changed = await this.#provider?.updateFileRecord?.(uuid, {
      ...(change.bytes ? { bytes: change.bytes } : {}),
      metadata: { legacyId: change.legacyId, legacySha256: change.legacySha256 },
      history: { by: change.by, kind: 'replace', fields: ['legacyId'] }
    }, ctx, place);
    if (!changed) throw new Error('The record to mark as copied is not there. Run the copy again.');
  }

  /** Every page and file in a place the caller may read, or only the `kind` asked for; `getAllPages` and the other page lists stay pages only. */
  async getAllRecords(ctx: ActorContext, place?: FileRecordInput['place'], kind?: RecordListEntry['kind']): Promise<RecordListEntry[]> {
    if (!ctx) throw new Error('PageManager: a file record listing requires an ActorContext');
    if (place && place.owner !== ctx.username) return [];
    const all = ((await this.#provider?.getAllRecords?.(ctx, place)) ?? []).filter(entry => !kind || entry.kind === kind);
    const readable: RecordListEntry[] = [];
    for (const entry of all) {
      if (!entry.metadata) logger.debug('[PageManager] getAllRecords: an entry with no metadata is left out', { uuid: entry.uuid, kind: entry.kind });
      else if (await this.decideFileRecord({ title: entry.title, ...entry.metadata, encodingFormat: entry.encodingFormat }, place, 'view', ctx, false, entry.kind)) {
        readable.push(entry);
      }
    }
    return readable;
  }

  getPageUUID(identifier: string, ctx: ActorContext): string | null {
    return this.#provider?.getPageUUID?.(identifier, ctx) ?? null;
  }

  /**
   * Evict a page's cached content, and bump the page-data version so every
   * cached render re-renders (#1751).
   */
  invalidatePageCache(identifier: string): string | null {
    const resolvedTitle = this.#provider?.invalidatePageCache?.(identifier) ?? null;
    // #1751: a page written outside savePage still re-renders every page that read it.
    this.engine.getManager<{ bump(topic: string): Promise<string> }>('CacheManager')?.bump(PAGE_DATA_TOPIC).catch(() => {});
    return resolvedTitle;
  }

  // ============================================================================
  // Proxy Methods - All page operations are delegated to the provider
  // ============================================================================

  /**
   * Get complete page with content and metadata
   *
   * Retrieves a page by UUID, title, or slug. Returns the full page object
   * including content, metadata, and file path information.
   *
   * @async
   * @param {string} identifier - Page UUID, title, or slug
   * @returns {Promise<WikiPage|null>} Page object or null if not found
   *
   * @example
   * const page = await pageManager.getPage('Main');
   * console.log(page.title, page.metadata.author);
   */
  async getPage(identifier: string, ctx: ActorContext): Promise<WikiPage | null> {
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    return this.#provider.getPage(identifier, ctx);
  }

  /**
   * The page in a site-chrome slot — the left menu, the footer, the page-tabs
   * template — read the same way for every caller (#952, #950, #1622).
   *
   * Resolution order (#952):
   *   1. The configured page, when the slot's key is set. Authoritative: if
   *      that page is missing, the legacy chain is NOT tried, because silently
   *      substituting a page the operator did not choose is the problem the
   *      setting exists to remove.
   *   2. Otherwise the legacy slug chain (`left-menu-content` before
   *      `LeftMenu`), logged at info when a page shadows the core one.
   *
   * Chrome is read as the anonymous reader, for every viewer: it frames every
   * page for everyone, and gating a fragment only ever removed navigation
   * site-wide without protecting the pages it links to (#950). A restriction
   * set on a chrome page is therefore reported, not enforced. This is not a
   * person's page view, so it does not pass the page-read door; it is the one
   * place chrome is read, which is what the door rule needs (#1622).
   *
   * @param slot - Which chrome page
   * @returns The page, or null when none resolves
   */
  async readChromePage(slot: ChromeSlot): Promise<WikiPage | null> {
    const spec = CHROME_SLOTS[slot];
    const config = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    const raw: unknown = config?.getProperty(spec.configKey, spec.defaultPage ?? '');
    const configured = typeof raw === 'string' ? raw.trim() : '';

    let page: WikiPage | null = null;
    if (configured) {
      page = await this.getPage(configured, ANONYMOUS_SUBJECT);
      if (!page && !spec.quiet) {
        // ERROR, not warn: the operator's own setting names a page that does
        // not exist, and the slot is empty on every page of the site.
        logger.error(
          `[${spec.label}] ${spec.configKey} is set to '${configured}' but no such page exists — ` +
          `${spec.label} will be empty on every page. Fix the setting or create the page.`
        );
      }
    } else {
      for (const slug of spec.legacy) {
        page = await this.getPage(slug, ANONYMOUS_SUBJECT);
        if (!page) continue;
        if (slug !== spec.legacy[spec.legacy.length - 1]) {
          logger.info(
            `[${spec.label}] Using '${slug}' via the legacy slug convention, shadowing ` +
            `'${spec.legacy[spec.legacy.length - 1]}'. Set ${spec.configKey} to make this explicit (#952).`
          );
        }
        break;
      }
      if (!page && !spec.quiet) {
        // Warn, not error: on a fresh instance the page is simply not made yet.
        logger.warn(
          `[${spec.label}] No ${spec.label} page found (tried ${spec.legacy.map(x => `'${x}'`).join(', ')}) — ` +
          `${spec.label} will be empty. Create one, or set ${spec.configKey}.`
        );
      }
    }
    if (page) this.warnOnChromeRestriction(spec.label, page.metadata);
    return page;
  }

  /**
   * Warn when a chrome page carries access control that is no longer honoured (#950).
   *
   * `LeftMenu` and `Footer` used to run the full ACL evaluator, and a denial
   * replaced the fragment with an empty string — so an affected user lost the
   * sidebar or footer on EVERY page of the site, with nothing logged above
   * `info` and nothing pointing at permissions as the cause.
   *
   * That gating is removed. A fragment is never a destination: denying it
   * protected nothing, because the pages it links to still enforce their own
   * ACLs, and a link the user cannot follow returns a comprehensible 403.
   *
   * The failure mode of removing it is the mirror image — frontmatter that
   * silently stops working — so a restriction on a chrome page is reported
   * rather than dropped in silence. `private: true` is called out by name
   * because it is a hard constraint everywhere else in the evaluator, and an
   * operator who set it has the strongest expectation of enforcement.
   *
   * @param label - Chrome slot being rendered
   * @param metadata - The chrome page's frontmatter, if a page was resolved
   */
  private warnOnChromeRestriction(
    label: string,
    metadata: unknown
  ): void {
    const meta = metadata as {
      audience?: unknown; private?: unknown;
    } | null | undefined;
    if (!meta) return;

    // Only what the removed gate ever honoured and the evaluator still reads
    // counts (#1275): `audience` and `private`. A page's `access` field is not
    // read at all (#2255), so it is not reported here either.
    const restrictions: string[] = [];
    if (Array.isArray(meta.audience) && meta.audience.length > 0) restrictions.push('audience');
    if (meta.private === true) restrictions.push('private:true');
    if (restrictions.length === 0) return;

    logger.warn(
      `[TEMPLATE] ${label} declares ${restrictions.join(', ')}, which is NOT enforced — site ` +
      'chrome renders for everyone (#950). A fragment is not a destination, so gating it only ' +
      'removed navigation site-wide without protecting the pages it links to; those still ' +
      'enforce their own ACLs. Move the restriction to the linked pages, or keep sensitive ' +
      `content out of ${label}.`
    );
  }

  /**
   * Get only page content (without metadata)
   *
   * More efficient than getPage() when only content is needed.
   *
   * @async
   * @param {string} identifier - Page UUID, title, or slug
   * @returns {Promise<string>} Markdown content
   *
   * @example
   * const content = await pageManager.getPageContent('Main');
   * console.log(content);
   */
  async getPageContent(identifier: string, ctx: ActorContext): Promise<string> {
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    return this.#provider.getPageContent(identifier, ctx);
  }

  /**
   * Get only page metadata (without content)
   *
   * More efficient than getPage() when only metadata is needed.
   *
   * @async
   * @param {string} identifier - Page UUID, title, or slug
   * @returns {Promise<PageFrontmatter|null>} Metadata object or null if not found
   *
   * @example
   * const meta = await pageManager.getPageMetadata('Main');
   * console.log('Author:', meta.author);
   */
  /**
   * Resolve a former page title to the page that holds it now, or null (#1105).
   *
   * **Callers must have already failed live resolution.** This is a fallback, not
   * a lookup: answering for a title that still exists would let a stale name
   * shadow a real page. `viewPage` calls it only on the not-found path.
   *
   * Returns null on ambiguity rather than guessing. A confidently wrong redirect
   * to a page that merely once shared a name is worse than the 404 it replaces —
   * a 404 is visibly broken, and the wrong page is not.
   *
   * @param formerTitle - The title that failed to resolve
   * @returns The current title of the page that was renamed from it, or null
   */
  async resolveFormerTitle(formerTitle: string): Promise<string | null> {
    const key = (formerTitle ?? '').trim().toLowerCase();
    if (!key || !this.#provider) return null;

    if (!this.formerTitleIndex) {
      this.formerTitleIndex = await this.buildFormerTitleIndexFromPages();
    }

    const hit = this.formerTitleIndex.get(key);
    if (hit === undefined || hit === AMBIGUOUS) return null;
    return hit;
  }

  /**
   * Walk the page set and derive the former-title index.
   *
   * Metadata comes from the provider's already-loaded cache, so this is memory
   * work rather than I/O. A page whose metadata cannot be read is skipped — a
   * single unreadable page must not deny resolution for every other.
   *
   * @private
   */
  private async buildFormerTitleIndexFromPages(sharedOnly = false): Promise<Map<string, string | typeof AMBIGUOUS>> {
    const sources: Array<{ title: string; formerTitles?: unknown }> = [];
    try {
      const titles = await this.getAllPages();
      for (const title of titles) {
        try {
          const metadata = await this.#provider?.getPageMetadata(title, ANONYMOUS_SUBJECT);
          // `sharedOnly`: a page a signed-out reader may not see, or a private
          // page, still counts as a live title but offers no former title.
          const offersFormerTitles = !sharedOnly || this.isSharedIndexable(title);
          sources.push({
            title: (metadata?.title) ?? title,
            formerTitles: offersFormerTitles
              ? (metadata as Record<string, unknown> | null | undefined)?.formerTitles
              : undefined
          });
        } catch {
          sources.push({ title });
        }
      }
    } catch (err) {
      logger.warn('[PageManager] Could not build former-title index:', err);
      return new Map();
    }
    const index = buildFormerTitleIndex(sources);
    if (!sharedOnly) {
      logger.info(`[PageManager] Former-title index built: ${index.size} entries from ${sources.length} pages`);
    }
    return index;
  }

  /**
   * The former titles a link may still be written with, lower case (#2520).
   *
   * The link renderers draw `[Old Title]` as an existing page when it is in
   * this list, so it does not show as a red "Create page" link. They send the
   * reader to /view/Old%20Title, and the view route (which applies the normal
   * read check) carries on to the renamed page.
   *
   * Left out, so a link never resolves to something the reader cannot see or
   * to the wrong page: a title a live page holds (the live page wins), a title
   * two pages both claim, and any former title of a private page or of a page
   * a signed-out reader may not see. The renderers' page lists are shared by
   * every reader, so these follow the same rule as `isSharedIndexable`.
   *
   * Built from the page set each time it is asked, which is when the page
   * lists are refreshed, so a page that has become restricted drops out.
   */
  async getFormerTitleLinkNames(): Promise<string[]> {
    if (!this.#provider) return [];
    const index = await this.buildFormerTitleIndexFromPages(true);
    return [...index].filter(([, current]) => current !== AMBIGUOUS).map(([former]) => former);
  }

  async getPageMetadata(identifier: string, ctx: ActorContext): Promise<PageFrontmatter | null> {
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    return this.#provider.getPageMetadata(identifier, ctx);
  }

  // ============================================================================
  // The page-read door (#1622)
  //
  // `getPage`, `getPageContent` and the provider's version reads find a page
  // for the context they are given and decide nothing. The reads below are
  // the door a person's read goes through: each decides `page-read` before a
  // byte of content is read, and a caller that may not read the page gets a
  // refusal, never the page. Routes ask these and do not decide
  // (`npm run lint:page-door`). Internal readers move here in slice 2.
  // ============================================================================

  /**
   * May `ctx` read this page, and which page is it? The one `page-read`
   * decision (#1622), made for every deciding read below.
   *
   * The identifier — uuid, slug, title or vault name — is resolved once, and
   * the decision is made on the page it resolved to, by its canonical name.
   * `key` is how the reads then reach that same page: a vault page by its
   * vault name, any other by its uuid, so a read cannot land on a different
   * page than the one decided about.
   *
   * The page decision itself is the PIP's (`canUserAccessPage`, `view`):
   * delegation ceilings, private, audience, policy. Without a PIP nothing is
   * readable — never the page by accident.
   */
  private async decideRead(
    identifier: string,
    ctx: ActorContext,
    record = true
  ): Promise<{ ok: true; name: string; key: string; metadata: PageFrontmatter } | { ok: false; refusal: PageReadRefusal }> {
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    if (!ctx) {
      throw new Error('PageManager: a page read requires an ActorContext');
    }
    const found = await this.#provider.getPageMetadata(identifier, ctx);
    if (!found) {
      return { ok: false, refusal: this.#provider.pageExists(identifier, ctx) ? 'no-metadata' : 'not-found' };
    }
    const metadata = metadataForDecision(found);
    // #1677: a page whose feature is off is not there — the ordinary not-found,
    // not a refusal that tells the reader it exists.
    if (hiddenByFeature(metadata, this.engine.getManager<ConfigurationManager>('ConfigurationManager'))) {
      return { ok: false, refusal: 'not-found' };
    }
    const name = canonicalPageName(identifier, metadata);
    const pip = this.engine.getManager<PolicyInformationPoint>('PolicyInformationPoint');
    if (!pip) {
      logger.warn('[PageManager] page read: PolicyInformationPoint unavailable — refusing');
      return { ok: false, refusal: 'denied' };
    }
    // The PIP's subject type has an index signature a PermissionSubject lacks;
    // the context is passed as it came, not rebuilt.
    const subject = ctx as unknown as Parameters<PolicyInformationPoint['canUserAccessPage']>[0];
    // #1668: the door records its refusal; the affordance (`mayShowPage`) asks
    // the same evaluator and records nothing.
    const allowed = record
      ? await pip.canUserAccessPage(subject, name, 'view', metadata)
      : await pip.pageAffordanceFor(subject, name, 'view', metadata);
    if (!allowed) {
      return { ok: false, refusal: 'denied' };
    }
    const key = parsePrivatePageName(identifier) ? identifier : (metadata.uuid ?? identifier);
    return { ok: true, name, key, metadata };
  }

  /** The provider's version reads, or a throw when it keeps no history. */
  private versionReads(): VersionReads {
    // An optional capability the PageProvider interface does not declare.
    const provider = this.#provider as unknown as Partial<VersionReads> | null;
    if (!provider?.getVersionHistory || !provider.getPageVersion || !provider.compareVersions) {
      throw new Error('PageManager: this page provider keeps no version history');
    }
    return provider as VersionReads;
  }

  /**
   * Would `ctx` be allowed to read this page — asked only to decide whether to
   * SHOW something (`<wiki:If exists:Page>`), never before reading it (#1668).
   * The same `page-read` decision as {@link readPage}, so the two agree; it
   * reads no content and writes no audit record. A page `ctx` may not read
   * answers false, as one that does not exist does.
   *
   * @param identifier - Page UUID, title, slug or vault name
   * @param ctx - Whose question this is (#1179) — never defaulted
   */
  async mayShowPage(identifier: string, ctx: ActorContext): Promise<boolean> {
    return (await this.decideRead(identifier, ctx, false)).ok;
  }

  /**
   * Read a page — content and metadata — as `ctx`, if `ctx` may read it (#1622).
   *
   * @param identifier - Page UUID, title, slug or vault name
   * @param ctx - Whose read this is (#1179) — never defaulted
   * @returns The page, with the name and metadata the decision was made on,
   *   or why there is none
   */
  async readPage(identifier: string, ctx: ActorContext): Promise<PageRead<WikiPage>> {
    const decided = await this.decideRead(identifier, ctx);
    if (!decided.ok) return decided;
    const page = await this.#provider?.getPage(decided.key, ctx);
    if (!page) return { ok: false, refusal: 'not-found' };
    return { ok: true, name: decided.name, metadata: decided.metadata, value: page };
  }

  /**
   * A page's version history, newest first, if `ctx` may read the page (#1622).
   *
   * @throws When the provider keeps no history, or the history cannot be read
   */
  async readVersionHistory(identifier: string, ctx: ActorContext, limit?: number): Promise<PageRead<VersionHistoryEntry[]>> {
    const decided = await this.decideRead(identifier, ctx);
    if (!decided.ok) return decided;
    const value = await this.versionReads().getVersionHistory(decided.key, ctx, limit);
    return { ok: true, name: decided.name, metadata: decided.metadata, value };
  }

  /**
   * One past version of a page, if `ctx` may read the page (#1622).
   *
   * @throws When the provider keeps no history, or the version does not exist
   */
  async readVersion(identifier: string, version: number, ctx: ActorContext): Promise<PageRead<VersionContent>> {
    const decided = await this.decideRead(identifier, ctx);
    if (!decided.ok) return decided;
    const value = await this.versionReads().getPageVersion(decided.key, version, ctx);
    return { ok: true, name: decided.name, metadata: decided.metadata, value };
  }

  /**
   * The difference between two versions of a page, if `ctx` may read the page (#1622).
   *
   * @throws When the provider keeps no history, or either version does not exist
   */
  async readVersionDiff(identifier: string, fromVersion: number, toVersion: number, ctx: ActorContext): Promise<PageRead<VersionDiff>> {
    const decided = await this.decideRead(identifier, ctx);
    if (!decided.ok) return decided;
    const value = await this.versionReads().compareVersions(decided.key, fromVersion, toVersion, ctx);
    return { ok: true, name: decided.name, metadata: decided.metadata, value };
  }

  /**
   * Read the literal raw file content for a page — frontmatter YAML + body
   * markdown together, exactly as it appears on disk. Backs the admin
   * "Edit raw" UI (#689); intended for recovery of pages whose frontmatter
   * the normal getPage() path sanitises or normalises away. Returns null
   * when the page is unknown or the provider doesn't support raw reads.
   */
  async getRawPageContent(identifier: string, ctx: ActorContext): Promise<{ filePath: string; content: string } | null> {
    // `getRawFile` is an optional capability declared on the PageProvider
    // interface — feature-detect, never assume.
    const provider = this.#provider;
    if (!provider?.getRawFile) return null;
    // #1964: the raw file is the page's text — someone outside its audience
    // may not read it here either. A page whose frontmatter cannot be read
    // states no audience, and repairing it is what this editor is for.
    const metadata = await provider.getPageMetadata(identifier, ctx).catch(() => null);
    await this.assertAudienceAdmits(identifier, metadata, ctx);
    return provider.getRawFile(identifier);
  }

  /**
   * The write door's audience check (#1964, operator 2026-10-23): someone a
   * page's `audience` leaves out may neither read nor edit it, by any route —
   * the editor, the raw editor, the API, a rename, a delete. The rule is the
   * PIP's (`audienceAdmits`, the same one Tier 1 applies), asked with the
   * caller's context; an administrator (`admin-system`) is admitted. A page
   * that states no audience is not checked here — the routes ask the full
   * page decision before they call the door.
   *
   * Not on a page in a vault or a shared folder (#3141): its container
   * decides who may be there, and the audience grants and refuses nothing,
   * exactly as on the read path.
   *
   * @throws PageAudienceRefusedError when the audience leaves `ctx` out
   */
  private async assertAudienceAdmits(pageName: string, metadata: PageFrontmatter | null | undefined, ctx: ActorContext): Promise<void> {
    if (!audiencePrincipals(metadata)) return;
    // #3141: a page in a vault (or a shared folder) is governed by its
    // container, not by frontmatter audience — the read path skips Tier 1
    // there (walkPageTiers, docs/private-stores.md). Enforcing it here
    // locked a vault owner out of saving their own page once its audience
    // left them out. Who may write is still decided by the container rule
    // and the write decision that follow.
    if (parsePrivatePageName(pageName)) return;
    const pip = this.engine.getManager<PolicyInformationPoint>('PolicyInformationPoint');
    if (pip && await pip.audienceAdmits(ctx, metadata)) return;
    logger.warn(`[PageManager] write to ${nameForLog(pageName, metadata)} refused: ${actorOf(ctx).user} is outside its audience (#1964)`);
    throw new PageAudienceRefusedError(pageName);
  }

  /**
   * The write door's shared-folder check (#2125): a folder's page is added,
   * changed, moved or deleted only by a context the PDP permits
   * `shared-folder-file` on its folder, whatever route it came by (the
   * editor, the raw editor, the API, a restore). Reading a folder
   * (`shared-folder-read`, which every admin holds on every folder) opens
   * its key, so the store would take the write: this is what refuses it.
   * A name that is not a folder page is not checked here.
   *
   * @throws when `ctx` may not file into the page's folder
   */
  private async assertMayFileInSharedFolder(pageName: string | undefined, ctx: ActorContext): Promise<void> {
    const name = pageName ? parsePrivatePageName(pageName) : null;
    if (!name || !isSharedFolderOwner(name.owner)) return;
    if (await permitsInSharedFolder(this.engine.getManager<VaultDecider>('PolicyDecisionPoint'), ctx, SHARED_FOLDER_FILE, name.store)) return;
    logger.warn(`[PageManager] write in shared folder '${name.store}' refused: ${actorOf(ctx).user} may not add, edit or delete there (#2125)`);
    throw new PageRuleRefusedError(`You may not add, edit or delete pages in shared folder '${name.store}'`);
  }

  /**
   * May `ctx` edit or delete this existing page (#1815)? The page decision
   * every route asks (`canUserAccessPage`), with the page's metadata, so the
   * delegation ceilings, the vault container rule, author-lock, the page's own
   * rules and policy all count, in that one evaluator. `record` false asks it
   * as an affordance, which records nothing (#1668). Without a PIP nothing is
   * writable.
   */
  private async mayChangeExisting(
    ctx: ActorContext,
    identifier: string,
    metadata: PageFrontmatter | null | undefined,
    verb: 'edit' | 'delete' | 'rename',
    record = true
  ): Promise<boolean> {
    const pip = this.engine.getManager<PolicyInformationPoint>('PolicyInformationPoint');
    if (!pip || !metadata) return false;
    // #2259: a context an add-on's host minted changes only a page that add-on authors.
    if (isJobContext(ctx) && ctx.addon !== undefined && metadata.author !== addonAuthor(ctx.addon)) return false;
    const decided = metadataForDecision(metadata);
    const name = canonicalPageName(identifier, decided);
    // The PIP's subject type has an index signature a PermissionSubject lacks;
    // the context is passed as it came, not rebuilt (as in decideRead).
    const subject = ctx as unknown as Parameters<PolicyInformationPoint['canUserAccessPage']>[0];
    return record
      ? pip.canUserAccessPage(subject, name, verb, decided)
      : pip.pageAffordanceFor(subject, name, verb, decided);
  }

  /**
   * May `ctx` create a page at `destination` (#1815)? In a vault, the
   * container rule and then `page-create` with the vault (`permitsInVault`;
   * a shared folder by its own permission). A public page, `page-create`
   * asked of the PDP about the page (#2255: the PDP reads its attributes from
   * the PIP). The same rule as `hasPermissionOn`.
   *
   * @returns `permit`, and the `policyIds` of the `page-create` decision when
   *   one was made (#2272); a vault page is decided by the container rule and
   *   `permitsInVault`, which name none.
   */
  private async decideCreateAt(ctx: ActorContext, destination: string): Promise<{ permit: boolean; policyIds: string[]; conditionNotMet?: string[] }> {
    const pdp = this.engine.getManager<VaultDecider>('PolicyDecisionPoint');
    if (!pdp) return { permit: false, policyIds: [] };
    // #2259: a context an add-on's host minted creates no page; core seeds an add-on's pages.
    if (isJobContext(ctx) && ctx.addon !== undefined) return { permit: false, policyIds: [] };
    const vault = parsePrivatePageName(destination);
    if (vault) return { permit: await permitsInVault(pdp, ctx, 'page-create', { owner: vault.owner, vault: vault.store, resource: destination }), policyIds: [] };
    // #2255: the PDP reads what it needs about the page from the PIP; a page
    // not made yet has no attributes, and `page-create` is granted on `page: *`.
    const { permit, policyIds, conditionNotMet } = await pdp.decide(ctx, { action: 'page-create', resource: { type: 'page', id: destination }, attributes: {} });
    return { permit, policyIds: policyIds ?? [], conditionNotMet };
  }

  /**
   * Where a save puts the page (#1815, decision 7): the private name the
   * provider will store it under, or its public title. Read from the page's
   * own `private` / `store` frontmatter, the rule the provider's placement
   * follows: a private name stays private unless the save says
   * `private: false`; a public title goes into a vault when it says
   * `private: true`, the owner's and the store it names, else the vault the
   * page is in now, else the default vault.
   *
   * @param owner - The username whose vault a public title would go into: the
   *   page's author (for a new page, whoever it is made by or for)
   */
  private writeDestination(
    pageName: string,
    metadata: Partial<PageFrontmatter>,
    current: string | null,
    owner: string | null
  ): string {
    const md = metadata as Record<string, unknown>;
    const named = parsePrivatePageName(pageName);
    const isPrivate = md.private === true || (named !== null && md.private !== false);
    const title = (typeof md.title === 'string' && md.title) || named?.title || pageName;
    if (!isPrivate) return title;
    if (named) return formatPrivatePageName(named.owner, named.store, title);
    const into = owner ?? '';
    const now = current ? parsePrivatePageName(current) : null;
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    const store = (typeof md.store === 'string' && md.store)
      || (now && now.owner === into ? now.store : null)
      || privateStoreLayoutFromConfig((key, fallback) => configManager?.getProperty(key, fallback) ?? fallback).defaultStoreId;
    return formatPrivatePageName(into, store, title);
  }

  /** The container a page name is in: its vault, or the public space. */
  private static containerOf(name: string): string {
    const named = parsePrivatePageName(name);
    return named ? `${named.owner}/${named.store}` : '';
  }

  /**
   * The write door's decision for a save (#1815, operator 2026-11-04). An
   * existing page is edited only by a context the page decision lets edit it
   * ({@link mayChangeExisting}); a page arriving in a container it is not in
   * now — a new page, or a move into or out of a vault — is also created
   * there ({@link decideCreateAt}). Whatever route the write came by: the route's
   * own check is an early refusal, this is the one that counts.
   *
   * @throws PageWriteRefusedError when either is refused; nothing is written
   */
  private async assertMaySave(
    ctx: ActorContext,
    existing: { name: string; metadata: PageFrontmatter | undefined } | null,
    destination: string,
    metadata: Partial<PageFrontmatter>
  ): Promise<void> {
    if (existing && !(await this.mayChangeExisting(ctx, existing.name, existing.metadata, 'edit'))) {
      logger.warn(`[PageManager] edit of ${nameForLog(existing.name, existing.metadata)} refused: ${actorOf(ctx).user} may not edit it (#1815)`);
      throw new PageWriteRefusedError(existing.name, 'page-edit');
    }
    // #2255 (decision 6): a save that changes the title is a rename too, and
    // asks page-rename on the page, whichever route it came by.
    const before = typeof existing?.metadata?.title === 'string' ? existing.metadata.title : null;
    const after = typeof (metadata as Record<string, unknown>).title === 'string' ? (metadata as Record<string, unknown>).title as string : null;
    if (existing && before !== null && after !== null && before !== after
      && !(await this.mayChangeExisting(ctx, existing.name, existing.metadata, 'rename'))) {
      logger.warn(`[PageManager] rename of ${nameForLog(existing.name, existing.metadata)} refused: ${actorOf(ctx).user} may not rename it (#2255)`);
      throw new PageWriteRefusedError(existing.name, 'page-rename');
    }
    const moving = existing !== null && PageManager.containerOf(existing.name) !== PageManager.containerOf(destination);
    const createDecision = (!existing || moving) ? await this.decideCreateAt(ctx, destination) : null;
    if (createDecision && !createDecision.permit) {
      logger.warn(`[PageManager] create of ${nameForLog(destination, metadata)} refused: ${actorOf(ctx).user} may not create it there (#1815)`);
      await this.recordCreateRefusal(ctx, destination, moving ? 'may not move it into this container' : 'may not create it there', createDecision.policyIds, createDecision.conditionNotMet);
      throw new PageWriteRefusedError(destination, 'page-create');
    }
  }

  /**
   * Record a refused `page-create` as `authorization-deny` (#1815, security
   * review L1). The edit and delete refusals are recorded by the page
   * decision (`canUserAccessPage`); a create is decided by the PDP, which
   * records nothing, so the door records it here: core records every refusal.
   * Standard tier, `continue` on failure: the refusal stands either way.
   *
   * @param policyIds - The policies of the `page-create` decision that refused
   *   (#2272). Only a refusal that decision made passes any; one no policy
   *   decided (`createdFor` misuse) leaves the field off the record.
   * @param conditionNotMet - Allows of that decision that matched but whose condition was not met (#2288).
   */
  private async recordCreateRefusal(ctx: ActorContext, pageName: string, reason: string, policyIds: string[] = [], conditionNotMet: string[] = []): Promise<void> {
    const who = actorOf(ctx);
    // #1825: a refused create in someone's vault is about that person: their access view lists it.
    const pageOwner = await auditOwnerOfPage(this.engine, pageName);
    await recordAuditEvent(
      this.engine.getManager('AuditManager'),
      {
        eventType: AUDIT_EVENT.AUTHORIZATION_DENY,
        ...who,
        action: 'page-create',
        resource: pageName,
        resourceType: 'page',
        result: 'deny',
        reason,
        severity: 'medium',
        metadata: { ...who.metadata, ...pageOwner, ...(policyIds.length > 0 ? { policyIds } : {}), ...(conditionNotMet.length > 0 ? { conditionNotMet } : {}) }
      },
      (err) => logger.warn(`[PageManager] audit of a refused create failed: ${err instanceof Error ? err.message : String(err)}`)
    );
  }

  /** `shippedAuthor` when the system principal's job gives it in the `addon:<slug>` form (#2255); otherwise nothing. */
  private shippedAuthorFor(ctx: ActorContext, shippedAuthor: string | undefined): string | undefined {
    if (shippedAuthor === undefined) return undefined;
    if (isAddonAuthor(shippedAuthor) && this.isSystemJob(ctx)) return shippedAuthor;
    logger.warn(`[PageManager] shippedAuthor '${shippedAuthor}' ignored: only the system principal's job gives an add-on page its author (#2255)`);
    return undefined;
  }

  /** Is `ctx` a job of the system principal (#631) — the only context that may make a page for someone else (#1815)? */
  private isSystemJob(ctx: ActorContext): boolean {
    const pip = this.engine.getManager<PolicyInformationPoint>('PolicyInformationPoint');
    // #2259: a context an add-on's host minted is the principal for lookups, never the system job.
    return isJobContext(ctx) && ctx.addon === undefined && !ctx.viaToken && !ctx.viaShare && !ctx.viaProxy && pip?.isSystemPrincipal(ctx.username) === true;
  }

  /**
   * The username a page's stored author names (#2097), or null. With
   * `strict`, a lookup the identity store could not answer throws instead of
   * giving null, so a caller can tell "not anyone's" from "could not look" (#2466).
   */
  private async authorUsername(author: unknown, strict = false): Promise<string | null> {
    if (typeof author !== 'string' || !author) return null;
    const identities = this.engine.getManager<IdentityManager>('IdentityManager');
    if (typeof identities?.usernameOf !== 'function') return author;
    return identities.usernameOf(systemContext(this.engine, 'the vault a page made private goes to: its author username (#1815, #2097)'), author, { strict });
  }

  /**
   * Would `ctx` be allowed to edit this page — asked only to decide what to
   * offer or report, never before writing it (#1815). The same decision as
   * the write door, as an affordance: it records nothing (#1668). Saving still
   * asks the door.
   *
   * @param identifier - Page UUID, title, slug or vault name
   * @param ctx - Whose question this is — never defaulted
   */
  async mayEditPage(identifier: string, ctx: ActorContext): Promise<boolean> {
    if (!this.#provider || !ctx) return false;
    const metadata = await this.#provider.getPageMetadata(identifier, ctx).catch(() => null);
    return this.mayChangeExisting(ctx, identifier, metadata, 'edit', false);
  }

  /**
   * Admin-override save (#689): the admin "Edit raw" textarea, split into
   * frontmatter and body and written through the door (#1462).
   *
   * It goes through `savePage` like every other write — so it versions, keeps
   * the shared indexes in step and is audited — with the three opt-outs that
   * make raw editing what it is, stated at this one call site:
   *
   *   rawFrontmatter    the file's bytes are the point: no sanitisation, no
   *                     stamping. The admin is repairing a file, not authoring
   *                     a revision, so they do NOT become its `editor`.
   *   skipConflictCheck a duplicate slug or uuid is what it was opened to fix.
   *   skipValidation    so is content a filter rule refuses.
   *
   * The audit op is pinned to `edit`: the raw editor writes an existing file
   * in place, and the identifier in its URL may be a uuid, so a difference
   * between it and the frontmatter title is not a rename. The route adds its
   * own `page.raw-edit` record, which carries what this one cannot — the
   * admin override, the file path and the byte count.
   *
   * Throws if the textarea content isn't parseable YAML.
   */
  async saveRawPageWithAdminOverride(
    pageName: string,
    rawFileContent: string,
    ctx: ActorContext
  ): Promise<PageSaveResult> {
    const parsed = parsePageFrontmatter(rawFileContent);
    return this.savePage(pageName, parsed.content, parsed.data, ctx, {
      rawFrontmatter: true,
      skipConflictCheck: true,
      skipValidation: true,
      audit: { op: 'edit' }
    });
  }

  /**
   * Copy a page in from another instance, keeping its identity (#2822): the
   * file's `uuid` and `slug` are written as given, so both instances know
   * the page is the same one. It goes through `savePage` like every write, so
   * it versions, indexes and audits (`page.create`, `importedFrom: page-copy`);
   * the raw-frontmatter opt-out keeps the file's author, editor and dates.
   *
   * Refused before anything is written (see {@link PageCopyRefusedError}) when
   * the file has no title, uuid or slug, when a page here already has any of
   * the three, or when its `author` or `editor` `urn:uuid:` has no account
   * here. Such a user is never mapped to another; every missing one is listed.
   * A `uuid` that is not a plain uuid (it names the file, so `./x` or `../x`
   * would reach another file), a `slug` with `/`, `\` or `..`, a private file
   * (the provider would rewrite its slug and author) and an `author` or
   * `editor` that is not a `urn:uuid:` are refused as `invalid`.
   */
  async copyPage(rawFileContent: string, ctx: ActorContext): Promise<PageSaveResult> {
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    const parsed = parsePageFrontmatter(rawFileContent);
    const md = parsed.data;
    const [title, uuid, slug] = ['title', 'uuid', 'slug'].map((k) => (typeof md[k] === 'string' ? (md[k]).trim() : ''));
    if (!title || !uuid || !slug) {
      throw new PageCopyRefusedError('invalid', 'A copied page needs a title, a uuid and a slug in its front matter');
    }
    if (!COPY_UUID_PATTERN.test(uuid)) {
      throw new PageCopyRefusedError('invalid', 'The uuid in the front matter is not a uuid');
    }
    if (/[/\\]|\.\./.test(slug)) {
      throw new PageCopyRefusedError('invalid', 'The slug in the front matter may not contain "/", "\\" or ".."');
    }
    if (md.private === true || md.private === 'true') {
      throw new PageCopyRefusedError('invalid', 'A private page cannot be copied in: it would be given another slug and author here');
    }
    const notUrn = [md.author, md.editor].filter((ref) => ref !== undefined && ref !== null && !(typeof ref === 'string' && ref.startsWith('urn:uuid:')));
    if (notUrn.length > 0) {
      throw new PageCopyRefusedError('invalid', `The author and editor must be urn:uuid: values; not accepted: ${notUrn.map(String).join(', ')}`);
    }
    for (const id of [uuid, slug, title]) {
      if (await this.#provider.getPage(id, ctx)) {
        throw new PageCopyRefusedError('exists', 'A page with the same title, uuid or slug is already here');
      }
    }
    const identities = this.engine.getManager<IdentityManager>('IdentityManager');
    const lookup = systemContext(this.engine, 'check that the users a copied page names exist here (#2822)');
    const missingUsers: string[] = [];
    for (const ref of new Set([md.author, md.editor])) {
      if (typeof ref === 'string' && ref.startsWith('urn:uuid:') && !(await identities?.usernameOf(lookup, ref, { strict: true }))) {
        missingUsers.push(ref);
      }
    }
    if (missingUsers.length > 0) {
      logger.warn(`[PageManager] copy of ${nameForLog(title, { uuid })} refused: ${missingUsers.length} author/editor user(s) missing here (#2822)`);
      throw new PageCopyRefusedError('missing-users', 'The page names users that do not exist here', missingUsers);
    }
    const saved = await this.savePage(title, parsed.content, parsed.data, ctx, {
      rawFrontmatter: true,
      audit: {
        op: 'create',
        importedFrom: 'page-copy',
        copied: { slug, author: typeof md.author === 'string' ? md.author : null, editor: typeof md.editor === 'string' ? md.editor : null }
      }
    });
    logger.info(`[PageManager] copied ${nameForLog(title, { uuid })} in for ${actorOf(ctx).user} (#2822)`);
    return saved;
  }

  /**
   * Refuse a save whose content breaks a filter rule (#1037).
   *
   * Lives here, not in the route handlers, because that is where it kept
   * getting forgotten: `/save/:page` had the check, `POST /create` — the
   * "Create New Page" item in the header — did not, and neither did
   * `/api/page/ingest`. Every write path reaches PageManager, so putting the
   * gate here means a new caller inherits it instead of having to remember.
   *
   * `skipValidation` is for TRUSTED content the instance ships itself —
   * addon page seeding, required-pages sync, generated profile pages. Those
   * run at startup, and a rule aimed at user input must never be able to stop
   * the instance booting. It is an explicit opt-out precisely so that reading
   * a call site tells you which kind of content it writes.
   *
   * A failure inside ValidationManager is NOT a failure to save: it already
   * degrades to "no errors" internally, and this method must not turn an
   * infrastructure problem into a refused edit.
   *
   * @throws PageContentValidationError when a filter reports severity 'error'
   */
  private async assertContentPasses(
    pageName: string,
    metadata: Partial<PageFrontmatter>,
    content: string | undefined,
    ctx: ActorContext,
    options: PageSaveOptions
  ): Promise<void> {
    if (options.skipValidation || !content) return;

    const validationManager = this.engine.getManager<ValidationManager & {
      collectContentErrors?: (
        c: string,
        ctx: Record<string, unknown>
      ) => Promise<FilterValidationError[]>;
        }>('ValidationManager');
    if (!validationManager?.collectContentErrors) return;

    let errors: FilterValidationError[];
    try {
      errors = await validationManager.collectContentErrors(content, {
        pageName,
        userName: options.userName
      });
    } catch (err) {
      // Infrastructure fault, not a content fault. Refusing the edit would be
      // worse than the rule going unenforced for this one save — and the
      // author has no way to act on it either way.
      logger.warn(
        `⚠️  Content validation errored for ${nameForLog(pageName, metadata)}; saving unvalidated: ` +
        (err instanceof Error ? err.message : String(err))
      );
      return;
    }

    if (errors.length === 0) return;

    // Name the rules and the author. A count alone cannot distinguish
    // `no-raw-br` — routine, and expected on ~205 existing pages — from
    // `html-policy`, which may be someone trying to inject a script. The noisy
    // rule will vastly outnumber the interesting one, so the interesting one
    // has to be greppable.
    const rules = [...new Set(errors.map((e) => e.rule))].join(', ');
    const who = options.userName ?? 'unknown';
    logger.info(
      `🛑 save of ${nameForLog(pageName, metadata)} blocked for ${who}: ${errors.length} error(s) — ${rules}`
    );

    // Security rules also go to the audit trail. `no-raw-br` is a markup
    // convention and does not belong there; a script tag does. Without this a
    // genuine injection attempt produced one info line and nothing durable —
    // the least visible thing the app does, despite being the reason the gate
    // exists (#1037).
    const securityRules = errors.filter((e) => e.rule !== 'no-raw-br');
    if (securityRules.length > 0) {
      try {
        const auditManager = this.engine.getManager<{
          logSecurityEvent?: (
            ctx: Record<string, unknown>,
            eventType: string,
            severity: 'low' | 'medium' | 'high' | 'critical',
            description: string
          ) => Promise<string>;
            }>('AuditManager');
        await auditManager?.logSecurityEvent?.(
          // #1762 slice 4: the save's context names the row — both people under a proxy grant.
          { subject: ctx },
          'content_blocked_on_save',
          'high',
          `Refused save of "${pageName}": ${securityRules.map((e) => `${e.rule} (line ${e.line ?? '?'})`).join(', ')}`
        );
      } catch (err) {
        // Never let an audit failure block, or turn into, a save failure.
        logger.warn(
          '⚠️  Could not audit a blocked save: ' +
          (err instanceof Error ? err.message : String(err))
        );
      }
    }

    throw new PageContentValidationError(pageName, errors);
  }

  /**
   * What a page stores for the user `name` (#2097): `IdentityManager.storedReferenceOf`.
   */
  private async referenceTo(name: string): Promise<string> {
    const identities = this.engine.getManager<IdentityManager>('IdentityManager');
    if (typeof identities?.storedReferenceOf !== 'function') return name;
    return identities.storedReferenceOf(systemContext(this.engine, 'store a page author or editor as identity @id (#2097)'), name);
  }

  /** The `audience` of a save, user entries as {@link referenceTo} stores them (#2097). */
  private async convertAccessListsForSave(metadata: Partial<PageFrontmatter>): Promise<void> {
    const md = metadata as Record<string, unknown>;
    if (!Array.isArray(md.audience) || md.audience.length === 0) return;
    const convertEntry = await this.accessListConverter((name) => this.referenceTo(name));
    md.audience = await Promise.all((md.audience as unknown[]).map((entry): unknown => (typeof entry === 'string' ? convertEntry(entry) : entry)));
  }

  /**
   * The frontmatter a save writes, from the frontmatter it was given (#1462).
   *
   * Everything a write must not be able to forget about metadata, in one
   * place: author preservation and the editor of record (#1354), agent
   * provenance (#946), former titles (#1105), the privacy and vocabulary
   * rules (#639, #893, #915) and sanitisation (#296).
   *
   * Only the admin raw editor skips it (`rawFrontmatter`, #689): there the
   * file's bytes are the point, and every rule here would rewrite them.
   *
   * @param pageName - The page being written: its title, or a private path
   * @param metadata - The frontmatter as the caller gave it
   * @param existingPage - The page as stored, or null when this save creates it
   * @param actingUser - Who is writing this revision, from the context (#1164)
   * @param viaToken - The agent token this write came through (#946), if any
   * @param keepEditor - Leave the stored `editor` alone (`preserveEditor`, #1457)
   * @param shippedAuthor - An add-on page's author (`shippedAuthor`, #2255), already checked
   * @returns The frontmatter to hand the provider
   */
  private async normalizeSaveMetadata(
    pageName: string,
    metadata: Partial<PageFrontmatter>,
    existingPage: WikiPage | null,
    actingUser: string,
    viaToken: { name: string } | undefined,
    keepEditor = false,
    shippedAuthor?: string,
    shippedSeed = false
  ): Promise<Partial<PageFrontmatter>> {
    // author — immutable original creator, set on ALL pages, never changes.
    // Used for both attribution display and private-page ACL ownership (see PolicyInformationPoint).
    // Preserve from the existing page — must never be overwritten on edit.
    // For documentation/system category pages, default to 'system' if no user is present.
    const originalAuthor = existingPage?.metadata?.author;

    const incomingCategory = ((metadata as Record<string, unknown>)['system-category'] as string | undefined)
      || ((existingPage?.metadata as Record<string, unknown> | undefined)?.['system-category'] as string | undefined)
      || '';
    const isSystemCategory = ['documentation', 'system'].includes(incomingCategory.toLowerCase());
    const defaultAuthor = isSystemCategory ? 'system' : 'anonymous';

    // #946: agent provenance. Two axes — creation and latest revision.
    //
    //   created-via-token  set on create only, NEVER changes. A durable fact
    //                      about the page's origin: an agent made it.
    //   via-token          reflects the LATEST write, and is CLEARED when a
    //                      human writes. Without clearing, a page a person has
    //                      since taken over would read as permanently
    //                      agent-written.
    //
    // Both are server-owned: any value supplied by the caller is discarded,
    // never merged. A provenance marker a user can forge or strip is not a
    // provenance marker. (Same rule as `addon` — see docs/planning/addons.md.)
    const existingCreatedVia = (existingPage?.metadata as Record<string, unknown> | undefined)?.['created-via-token'];

    // #1354: the author is the page's creator. An edit keeps it, and never
    // fills it in — the person editing a page that has no author did not create
    // it. Only a new page takes its author from the save.
    // #2255: an add-on's page is the add-on's. Its new copy takes the add-on
    // as author, and a copy the system principal authored before is re-stamped.
    const restamp = shippedAuthor !== undefined && typeof originalAuthor === 'string'
      && sameUsername(originalAuthor, systemPrincipalOf(this.engine));
    const rawMetadata: Partial<PageFrontmatter> = {
      ...metadata,
      author: existingPage
        ? (restamp ? shippedAuthor : originalAuthor)
        : (shippedAuthor || actingUser || metadata.author || defaultAuthor)
    };
    if (!rawMetadata.author) delete rawMetadata.author;

    // #1354: `editor` is who made THIS version — the provider records it in the
    // version history and the page shows it as the last editor. It comes from
    // the save's context. Callers carry the page's stored frontmatter forward
    // (the save route's #803 step), and a stored `editor: system` from one
    // migration was stamped on every later human edit. A caller's own value is
    // used only when the context has no user (a system job).
    //
    // #1457: `preserveEditor` keeps the stored one. A link migration rewrites
    // syntax, not a revision anybody wrote, so whoever ran it is not the
    // page's editor; the act is recorded as `link-rewrite` in the audit trail.
    // A page that never had an editor keeps none (#1507): falling back to the
    // acting context stamped `editor: system` on every page a boot migration
    // touched.
    const storedEditor = (existingPage?.metadata as Record<string, unknown> | undefined)?.editor;
    if (keepEditor) {
      const kept = typeof storedEditor === 'string' && storedEditor ? storedEditor : metadata.editor;
      if (kept) rawMetadata.editor = kept;
      else delete rawMetadata.editor;
    } else {
      rawMetadata.editor = actingUser || metadata.editor || rawMetadata.author;
    }

    // #2097: the author and the editor are stored as the user's identity @id
    // (operator, 2026-10-26). A username with no account, a principal
    // (`system`, `anonymous`), an @id or an orphan is stored as it is; the
    // start-up conversion orphans an unknown name.
    if (rawMetadata.author) rawMetadata.author = await this.referenceTo(rawMetadata.author);
    if (rawMetadata.editor) rawMetadata.editor = await this.referenceTo(rawMetadata.editor);
    // The user entries of `audience` are stored the same way: an audience
    // that names a user names their @id, so a later account with the same
    // username is never let in (#2097).
    await this.convertAccessListsForSave(rawMetadata);
    privateAsBoolean(rawMetadata as Record<string, unknown>);

    // Strip caller-supplied provenance before stamping our own.
    delete (rawMetadata as Record<string, unknown>)['via-token'];
    delete (rawMetadata as Record<string, unknown>)['created-via-token'];

    if (typeof existingCreatedVia === 'string' && existingCreatedVia) {
      // Immutable — carry the original creation stamp forward untouched.
      (rawMetadata as Record<string, unknown>)['created-via-token'] = existingCreatedVia;
    } else if (!existingPage && viaToken) {
      (rawMetadata as Record<string, unknown>)['created-via-token'] = viaToken.name;
    }

    if (viaToken) {
      (rawMetadata as Record<string, unknown>)['via-token'] = viaToken.name;
    }
    // else: left absent — a human wrote this revision, so any prior stamp is
    // deliberately not carried forward.

    // #1105: record the outgoing title so the page stays reachable by its old
    // name. Both rename paths — the editor form and POST /api/page/:id/rename —
    // pass the OLD name as `pageName` with the new one in
    // metadata.title, so detecting it here covers both without either knowing.
    //
    // Frontmatter is the store on purpose: the page is its own durable record,
    // so this survives restart, backup/restore and a full index rebuild. Nothing
    // seeds the field, so the #803 carry-forward preserves it on ordinary saves
    // (#1106 closed the class of bug that would otherwise have eaten it).
    const previousTitle = (existingPage?.metadata as Record<string, unknown> | undefined)?.title as string | undefined
      ?? existingPage?.title;
    // A shipped page's first save on a new site keeps the formerTitles it ships
    // with (a new page has none stored). Any other new page cannot claim one.
    const heldFormerTitles = existingPage
      ? (existingPage.metadata as Record<string, unknown> | undefined)?.formerTitles
      : (shippedSeed ? (metadata as Record<string, unknown>).formerTitles : undefined);
    const formerTitles = computeFormerTitles(
      heldFormerTitles,
      previousTitle,
      // #1456: a private page's name is its path; its title is the last part.
      (rawMetadata.title) ?? parsePrivatePageName(pageName)?.title ?? pageName
    );
    if (formerTitles) {
      (rawMetadata as Record<string, unknown>).formerTitles = formerTitles;
      // The index is derived state; keep it in step rather than rebuilding.
      this.formerTitleIndex = null;
    } else {
      delete (rawMetadata as Record<string, unknown>).formerTitles;
    }

    // A page whose system-category has no vault (no storageLocation.privatestore)
    // cannot be marked private (#1503). A system-category the site does not
    // know is left to the provider, as before.
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    const pageSystemCategory = ((rawMetadata as Record<string, unknown>)['system-category'] as string | undefined)
      || ((existingPage?.metadata as Record<string, unknown> | undefined)?.['system-category'] as string | undefined)
      || '';
    const storedAs = pageSystemCategory
      ? this.engine.getManager<ValidationManager>('ValidationManager')?.getCategoryStored(pageSystemCategory)
      : null;
    // A shipped page (required-pages/ or an add-on's, decided per page) is
    // never private either. The record is read only when private is asked for.
    const uuidOf = (v: unknown): string => (typeof v === 'string' ? v : '');
    const shippedUuid = uuidOf((existingPage?.metadata as Record<string, unknown> | undefined)?.uuid) || uuidOf((rawMetadata as Record<string, unknown>).uuid);
    const cannotBePrivate = storedAs === 'none' || storedAs === 'public' ||
      ((rawMetadata as Record<string, unknown>).private === true && await this.isShippedPageCopy(shippedUuid).catch(() => false));

    // #639 Slice E: top-level `private: true` is the canonical privacy signal.
    // The Slice B back-compat path that scanned user-keywords for 'private' (or
    // for any keyword whose vocabulary entry had storageLocation: 'private')
    // was dropped after data migration completed (Slices A–D, v3.7.0). Defensive
    // strip of any stray 'private' from user-keywords is preserved — cheap
    // insurance against external authoring tools that might still emit it.
    const userKeywords = (rawMetadata['user-keywords'] || []);
    const wantsPrivate = !cannotBePrivate && (rawMetadata as Record<string, unknown>).private === true;
    const keywordsHadPrivate = userKeywords.includes('private');
    let normalizedKeywords = userKeywords.filter(kw => kw !== 'private');

    // #893 (Slice 1 of #869): vocabulary-bucket normalization on every save.
    // - Lifecycle terms leave BOTH keyword arrays and become the single-valued
    //   `status:` field. An explicit status in the incoming metadata wins;
    //   otherwise the highest state found wins (catalog `order` ascending).
    // - 'capture' is machine provenance: it moves from user-keywords into
    //   system-keywords (the automation bucket).
    // Status catalog is config-driven (`ngdpbase.status`); the trio below is
    // only the fallback when config is unavailable.
    const statusCatalog = (configManager
      ? configManager.getProperty('ngdpbase.status', null)
      : null) as Record<string, { label?: string; order?: number; enabled?: boolean }> | null;
    const _statusEntries = statusCatalog && typeof statusCatalog === 'object'
      ? Object.entries(statusCatalog as Record<string, { label?: string; order?: number; default?: boolean; enabled?: boolean }>)
        .filter(([, cfg]) => cfg.enabled !== false)
        .sort(([, a], [, b]) => (a.order ?? 0) - (b.order ?? 0))
      : [];
    const LIFECYCLE_ORDER = _statusEntries.length > 0
      ? _statusEntries.map(([key, cfg]) => (cfg.label ?? key).toLowerCase())
      : ['draft', 'review', 'published'];
    const _defaultStatusEntry = _statusEntries.find(([, cfg]) => cfg.default === true);
    const DEFAULT_STATUS = _defaultStatusEntry
      ? (_defaultStatusEntry[1].label ?? _defaultStatusEntry[0]).toLowerCase()
      : LIFECYCLE_ORDER[LIFECYCLE_ORDER.length - 1];
    const rawSystemKeywords = ((rawMetadata as Record<string, unknown>)['system-keywords'] as string[] | undefined) || [];
    const foundLifecycle = [...normalizedKeywords, ...rawSystemKeywords]
      .map(kw => String(kw).toLowerCase())
      .filter(kw => LIFECYCLE_ORDER.includes(kw));
    const explicitStatus = (rawMetadata as Record<string, unknown>).status;
    const derivedStatus = typeof explicitStatus === 'string' && explicitStatus !== ''
      ? explicitStatus
      : foundLifecycle.length > 0
        ? foundLifecycle.sort((a, b) => LIFECYCLE_ORDER.indexOf(b) - LIFECYCLE_ORDER.indexOf(a))[0]
        : undefined;
    // The catalog default maps to ABSENCE — never write it to frontmatter
    // (explicit caller-provided status is kept as-is only when non-default).
    const migratedStatus = derivedStatus?.toLowerCase() === DEFAULT_STATUS ? undefined : derivedStatus;
    const keywordsHadLifecycle = normalizedKeywords.some(kw => LIFECYCLE_ORDER.includes(String(kw).toLowerCase()));
    const keywordsHadCapture = normalizedKeywords.some(kw => String(kw).toLowerCase() === 'capture');
    const systemHadLifecycle = rawSystemKeywords.some(kw => LIFECYCLE_ORDER.includes(String(kw).toLowerCase()));
    normalizedKeywords = normalizedKeywords.filter(kw => {
      const lower = String(kw).toLowerCase();
      return !LIFECYCLE_ORDER.includes(lower) && lower !== 'capture';
    });
    const normalizedSystemKeywords = rawSystemKeywords.filter(kw => !LIFECYCLE_ORDER.includes(String(kw).toLowerCase()));
    if (keywordsHadCapture && !normalizedSystemKeywords.some(kw => String(kw).toLowerCase() === 'capture')) {
      normalizedSystemKeywords.push('capture');
    }

    // #915 (dedup enforcement, #869): collapse case/space/accent variants of a
    // user-keyword to one entry, snapping to the registry's canonical title when
    // catalogued. Runs on every save so `Dining` and `dining` can never coexist
    // on a page, and pages converge on the catalog's display form over time.
    // #1467: the map is CatalogManager's, which owns the vocabulary. A copy
    // used to live here behind a cast that claimed `getProviderTerms` returns
    // an array; it returns `{ displayName, terms } | null`, so every save threw
    // into a swallowed catch and no keyword was ever snapped.
    const keywordsBeforeDedup = normalizedKeywords;
    const catalogManager = this.engine.getManager<CatalogManager>('CatalogManager');
    const canonicalByValue =
      (await catalogManager?.getCanonicalKeywordMap()) ?? new Map<string, string>();
    normalizedKeywords = dedupeKeywords(normalizedKeywords, canonicalByValue);
    const keywordsDeduped =
      normalizedKeywords.length !== keywordsBeforeDedup.length ||
      normalizedKeywords.some((k, i) => k !== keywordsBeforeDedup[i]);

    const vocabChanged = keywordsHadLifecycle || keywordsHadCapture || systemHadLifecycle;

    // Strip the existing top-level `private` so the spread below can't carry a
    // stale value when wantsPrivate is false (e.g. unsetting on a required page).
    // Also strip any legacy `system-location` — #802 Slice 4 retired the field;
    // providers now route off `metadata.private` directly. Defensive in case a
    // caller passes the legacy field in.
    const rawMetadataCopy = { ...rawMetadata } as Record<string, unknown>;
    delete rawMetadataCopy.private;
    delete rawMetadataCopy['system-location'];
    // #893: status is re-added below from migratedStatus only — deleting here
    // keeps an explicit caller-provided default (e.g. status: published) from
    // slipping through the spread; the default state is represented by absence.
    delete rawMetadataCopy.status;

    const metadataWithLocation: Partial<PageFrontmatter> & Record<string, unknown> = {
      ...rawMetadataCopy,
      // Only override the keyword arrays if normalization actually changed them —
      // otherwise leave the fields exactly as the caller provided (including absent).
      ...(keywordsHadPrivate || keywordsHadLifecycle || keywordsHadCapture || keywordsDeduped ? { 'user-keywords': normalizedKeywords } : {}),
      ...(vocabChanged && (systemHadLifecycle || keywordsHadCapture) ? { 'system-keywords': normalizedSystemKeywords } : {}),
      ...(migratedStatus !== undefined ? { status: migratedStatus } : {}),
      // #1456: an unticked Private box on a private page is a move out of its
      // store, so the provider must see the explicit false.
      ...(wantsPrivate ? { private: true } : rawMetadata.private === false ? { private: false } : {})
    };

    // Sanitize all string fields — trims Unicode whitespace and decodes percent-encoded
    // characters (e.g. %09 → tab) before they reach the provider (#296)
    const validationManager = this.engine.getManager<ValidationManager>('ValidationManager');
    const enrichedMetadata = validationManager
      ? validationManager.sanitizeMetadata(metadataWithLocation) as Partial<PageFrontmatter>
      : metadataWithLocation;
    return enrichedMetadata;
  }

  /**
   * Save a page — the one door every write goes through (#1462 slice 2).
   *
   * Creates a page or updates one, and owns everything a write must not be
   * able to forget: content validation (#1037), the ACL-markup refusal,
   * author preservation and the editor of record (#1354), agent provenance
   * (#946), former titles (#1105), the privacy and vocabulary rules (#639,
   * #893, #915), metadata sanitisation (#296), the uniqueness check (#510),
   * the shared indexes (#1462) and the audit event (#1121).
   *
   * `ctx` is mandatory and positional: the save acts as the caller's subject
   * (#1179), a private-store write reaches that session's keys through it
   * (#1382), and the audit record names it. The write is decided here, for
   * that context, before anything is written (#1815): `page-edit` on the page
   * as it is, `page-create` where it is going when that is somewhere new. A caller forwards the context it
   * was given — a request's subject, or the job's for boot and scheduled
   * work — and never invents one.
   *
   * @param pageName - The page to write: its title, or a private path (#1456)
   * @param content - The body, written exactly as given — a save never rewrites it (#1332)
   * @param metadata - Frontmatter; server-owned fields in it are discarded, not merged
   * @param ctx - Who is acting (#1179)
   * @param options - Validation and conflict-check opt-outs, `rawFrontmatter` (#689),
   *   `preserveLastModified`, `preserveEditor` (#1457), audit enrichment
   * @returns Where the page landed, and what it was called before
   * @throws PageWriteRefusedError when `ctx` may not make this write
   *
   * @example
   * await pageManager.savePage('New Page', '# Hello World', { 'user-keywords': ['tutorial'] }, req.userContext);
   */
  async savePage(
    pageName: string,
    content: string,
    metadata: Partial<PageFrontmatter> = {},
    ctx: ActorContext,
    options: PageSaveOptions = {}
  ): Promise<PageSaveResult> {
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    if (!ctx) {
      throw new Error('PageManager.savePage requires an ActorContext');
    }

    // The save acts as the caller's subject (#1179); a store write reaches
    // this session's keys through it (#1382), and the provider, the conflict
    // check and the index work are all handed the very context given here.
    //
    // Who is writing this revision, read from the context and never guessed
    // (#1164). A job context answers with its principal, so a context-free
    // system write is still named rather than falling back to a literal.
    const actingUser = actorOf(ctx).user;

    // #1333: where a save's time goes. Each phase is closed once, in order, by `lap`.
    const saveStart = performance.now();
    const phases: Array<[string, number]> = [];
    let lapStart = saveStart;
    const lap = (phase: string): void => {
      const now = performance.now();
      phases.push([phase, now - lapStart]);
      lapStart = now;
    };

    await this.assertContentPasses(pageName, metadata, content, ctx, {
      userName: actingUser,
      ...options
    });

    // Reject deprecated inline ACL markup — authors must use the audience front matter field instead.
    // `rawFrontmatter` lifts it: repairing a page that still carries the legacy
    // markup is exactly what the admin raw editor is for (#689).
    if (!options.rawFrontmatter && content && /\[\{\s*(ALLOW|DENY)\b[^}]*\}\]/i.test(content)) {
      throw new Error(
        'Inline [{ALLOW}] / [{DENY}] markup is no longer supported. ' +
        'Use the Audience field in the page editor to control access.'
      );
    }

    // #1455: the title rule, once, for every writer — the editor, the funnel,
    // an addon, a script. A private page's name is a path (#1456), so the rule
    // reads the title out of it rather than judging the whole name.
    const privatePath = parsePrivatePageName(pageName);
    // A name under the private prefix that does not read as
    // `private/{owner}/{store}/{title}` says nothing we can act on — its title
    // would have to contain a `/`, which no title may. Refused rather than
    // read as a public title, which would write it to the public space.
    if (!privatePath && (pageName.startsWith(PRIVATE_PAGE_NAME_PREFIX) || pageName.startsWith(SHARED_PAGE_NAME_PREFIX))) {
      throw new PageRuleRefusedError(`'${pageName}' is not a private page name: ${TITLE_RULE_MESSAGE}`);
    }
    const givenTitle = (metadata.title) ?? privatePath?.title ?? pageName;
    let normalisedTitleFrom: string | null = null;
    if (givenTitle && titleBreaksRule(givenTitle)) {
      const normalised = options.normaliseTitle ? normaliseTitle(givenTitle) : '';
      if (!normalised) throw new PageRuleRefusedError(TITLE_RULE_MESSAGE);
      normalisedTitleFrom = givenTitle;
      metadata = {
        ...metadata,
        title: normalised,
        // schema.org's alias property: what the source called this page.
        ...((metadata as Record<string, unknown>).alternateName ? {} : { alternateName: givenTitle })
      };
      // The name follows the title, unless the caller addressed the page some
      // other way (a uuid or a slug), which stays the way in.
      if (privatePath) {
        pageName = formatPrivatePageName(privatePath.owner, privatePath.store, normalised);
      } else if (pageName === givenTitle) {
        pageName = normalised;
      }
      // #2178: a private page's titles, before and after, stay out of the log.
      const asRead = privateAsBoolean({ ...metadata });
      const logged = privatePath || asRead.private === true ? nameForLog(pageName, asRead) : `'${givenTitle}' → '${normalised}'`;
      logger.info(`[PageManager] Title normalised for ${logged} (#1455)`);
    }

    // #2125: only a filer of a shared folder writes in it, from or to.
    await this.assertMayFileInSharedFolder(pageName, ctx);
    await this.assertMayFileInSharedFolder(options.moveFrom, ctx);

    // #1505: a page moving vault is found where it is now, not where it is going.
    const existingPage = options.moveFrom
      ? await this.#provider.getPage(options.moveFrom, ctx)
      : pageName ? await this.#provider.getPage(pageName, ctx) : null;
    if (options.moveFrom && !existingPage) {
      throw new Error('PageManager.savePage: the page to move was not found');
    }
    // #1964: an edit, rename or move of a page whose audience leaves the
    // writer out is refused here, whatever route it came by.
    if (existingPage) {
      await this.assertAudienceAdmits(options.moveFrom ?? pageName, existingPage.metadata, ctx);
    }

    // #1815: a page made by the system for a user is theirs. Only the system
    // principal's job may say so, and only of a page that is not there yet:
    // a page that exists is refused here, under the write lock, whatever the
    // caller's own existence check answered (security review M2) — never
    // edited by the system job instead.
    const createdFor = options.createdFor || null;
    if (createdFor && (!this.isSystemJob(ctx) || existingPage)) {
      const why = existingPage ? 'createdFor names a page that already exists' : 'createdFor is for a system job only';
      logger.warn(`[PageManager] create of ${nameForLog(pageName, existingPage?.metadata ?? metadata)} for ${createdFor} refused: ${why} (#1815)`);
      await this.recordCreateRefusal(ctx, pageName, why);
      throw new PageWriteRefusedError(pageName, 'page-create');
    }
    const creator = createdFor ?? actingUser;

    // #946: the agent this write came through, if any — stamped on the page by
    // the normalisation below and named in the audit record at the end.
    const viaToken = (ctx as { viaToken?: { name: string } }).viaToken;

    // #689: the raw editor's textarea IS the file — its frontmatter is written
    // exactly as typed, with none of the stamping or normalisation below.
    const enrichedMetadata = options.rawFrontmatter
      ? metadata
      : await this.normalizeSaveMetadata(pageName, metadata, existingPage, creator, viaToken, options.preserveEditor, this.shippedAuthorFor(ctx, options.shippedAuthor), options.shippedSeed === true && this.isSystemJob(ctx));

    // #2255: a page created in a shared folder is `shared`, and nothing else
    // gives a page that category: it is where the page is, not a choice.
    const savedCategory = (enrichedMetadata as Record<string, unknown>)['system-category'];
    const named = parsePrivatePageName(pageName);
    if (!existingPage && named && isSharedFolderOwner(named.owner)) {
      (enrichedMetadata as Record<string, unknown>)['system-category'] = SHARED_CATEGORY;
    } else if (typeof savedCategory === 'string' && savedCategory.toLowerCase() === SHARED_CATEGORY
      && String(existingPage?.metadata?.['system-category'] ?? '').toLowerCase() !== SHARED_CATEGORY) {
      logger.warn(`[PageManager] save of ${nameForLog(pageName, enrichedMetadata)} refused: only a page created in a shared folder is '${SHARED_CATEGORY}' (#2255)`);
      throw new PageRuleRefusedError(SHARED_CATEGORY_REFUSAL);
    }

    // #1815: the write door. Decided on the page as it is now and on where
    // this save puts it — read from the metadata the provider will place it
    // by (decision 7) — before anything is written.
    const currentName = existingPage ? options.moveFrom ?? pageName : null;
    // Whose vault a public title goes into: its author's. Looked up only when it does.
    // A raw save is placed by the author as typed, which the provider reads (#2258), so that is the vault checked.
    const intoVault = !parsePrivatePageName(pageName) && (enrichedMetadata as Record<string, unknown>).private === true;
    const owner = !intoVault ? null
      : options.rawFrontmatter ? await this.authorUsername(enrichedMetadata.author)
        : existingPage ? await this.authorUsername(existingPage.metadata?.author) : creator;
    await this.assertMaySave(
      ctx,
      existingPage && currentName ? { name: currentName, metadata: existingPage.metadata } : null,
      this.writeDestination(pageName, enrichedMetadata, currentName, owner),
      enrichedMetadata
    );

    // Enforce uniqueness before delegating to provider — PageManager is the single
    // authority on uuid/title/slug uniqueness across the system (#510 architecture).
    // `skipConflictCheck` is the raw editor's repair path (#689): the duplicate
    // is what it was opened to fix.
    lap('checks');
    const validationManager = this.engine.getManager<ValidationManager>('ValidationManager');
    if (validationManager && !options.skipConflictCheck) {
      const uuid = (enrichedMetadata as Record<string, unknown>).uuid as string | undefined ?? '';
      const slug = (enrichedMetadata as Record<string, unknown>).slug as string | undefined ?? '';
      const conflict = await validationManager.checkConflicts(uuid, pageName, slug, ctx);
      if (conflict.hasConflict) {
        // #2371: a clash names the other page, never its id (the message keeps it for the log).
        // The slug is checked before the title (#2376), so a title clash usually arrives as a slug
        // clash: the same title always gives the same slug. Titles that differ only share a slug.
        const slugClash = conflict.conflictType === 'uuid-mismatch';
        if ((slugClash || conflict.conflictType === 'title-duplicate') && conflict.conflictingUuid) {
          const holder = await this.getPageByUUID(conflict.conflictingUuid, ctx).catch(() => null);
          // The title typed is the metadata's; the name the save was addressed by only when there is none.
          const typed = typeof enrichedMetadata.title === 'string' && enrichedMetadata.title.trim() ? enrichedMetadata.title : pageName;
          const holderTitle = typeof holder?.metadata?.title === 'string' ? holder.metadata.title : typed;
          const tooClose = slugClash && holderTitle.trim().toLowerCase() !== typed.trim().toLowerCase();
          throw new PageTitleConflictError(holderTitle, conflict.conflictingUuid, typed, tooClose);
        }
        throw new Error(conflict.message ?? `Page conflict: ${conflict.conflictType}`);
      }
      lap('conflict');
    }

    // `preserveLastModified` reaches the provider: a metadata-only write, such
    // as stamping a shipped page's source hash (#1408), must not push the page
    // to the top of Recent Changes.
    const providerOptions = {
      ...(options.preserveLastModified ? { preserveLastModified: true } : {}),
      ...(options.moveFrom ? { moveFrom: options.moveFrom } : {})
    };
    // #2097: one write at a time per page, so the start-up authorship
    // conversion (which runs while the site serves) never writes over a save.
    const provider = this.#provider;
    const writeKey = existingPage?.uuid ?? ((enrichedMetadata as Record<string, unknown>).uuid as string | undefined) ?? pageName;
    const writeProvider = (): Promise<{ name: string; uuid: string }> => (Object.keys(providerOptions).length > 0
      ? provider.savePage(pageName, content, enrichedMetadata, ctx, providerOptions)
      : provider.savePage(pageName, content, enrichedMetadata, ctx));
    // The write phase includes any wait for the page's write lock (#2097).
    lapStart = performance.now();
    const saved = await (options.writeLockHeld ? writeProvider() : this.pageWrite(writeKey, writeProvider));
    lap('write');

    // #1462: the shared indexes follow the save here, and nowhere else.
    const previousName = existingPage ? this.nameOf(options.moveFrom ?? pageName, existingPage) : null;
    const indexSteps: Array<[string, number]> = [];
    const previousReferrers = await this.reconcileSharedIndexes({
      ctx,
      name: saved.name,
      uuid: saved.uuid,
      previousName,
      content,
      metadata: enrichedMetadata,
      onStep: (what, ms) => indexSteps.push([`index:${what}`, ms])
    });
    lap('indexes');

    // #1121 gap C: audit at the DOOR, not at the caller.
    //
    // This used to be emitted by WikiRoutes, and the result is the reason the
    // gap was worth closing: of the eight route paths that save a page, four
    // simply forgot — createPageFromTemplate, appendAttachDirective,
    // captureSubmit and ingestPageMarkdown all wrote pages that appeared in no
    // audit log at all. ingestPageMarkdown is the MCP write path, so an agent
    // could create pages and leave no trace, which is precisely the
    // attribution the audit trail exists to provide.
    //
    // Emitted from here, a caller cannot forget. The op is derived from state
    // the manager already had to compute anyway (existingPage for the author
    // carry-forward, the title change for #1105 formerTitles), so the routes
    // are not trusted to classify their own writes either.
    if (!options.audit?.skip) {
      // #1456: a private page's name is its path — compare titles, and name a
      // renamed private page by its new path, never its bare title (#1461).
      const privateName = parsePrivatePageName(pageName);
      const currentTitle = privateName?.title ?? pageName;
      const finalTitle = (enrichedMetadata as Record<string, unknown>).title as string | undefined || currentTitle;
      const renamedTo = privateName ? formatPrivatePageName(privateName.owner, privateName.store, finalTitle) : finalTitle;
      // #1505: a move to another vault changes the page's name, its path, so it is a rename.
      const derivedOp: PageMutationOp = !existingPage
        ? 'create'
        : options.moveFrom || finalTitle !== currentTitle ? 'rename' : 'edit';
      const op = options.audit?.op ?? derivedOp;
      // #1825: the row is about the vault's owner whoever acted, so their access view lists it.
      // A rename names the page where it landed, as the row does.
      const auditedName = op === 'rename' ? renamedTo : (parsePrivatePageName(saved.name) ? saved.name : pageName);
      const pageOwner = await auditOwnerOfPage(this.engine, auditedName);

      void recordAuditEvent(
        this.engine.getManager('AuditManager'),
        buildPageMutationAuditEvent({
          op,
          username: actingUser,
          ipAddress: options.audit?.ipAddress,
          // #1520: a private page is named by its vault name, which the audit
          // redacts; a bare title it was saved under would go in as it is.
          pageName: auditedName,
          uuid: (enrichedMetadata as Record<string, unknown>).uuid as string | undefined,
          ...pageOwner,
          fromPageName: op === 'rename' ? options.moveFrom ?? pageName : null,
          rewriteOf: options.audit?.rewriteOf ?? null,
          importedFrom: op === 'create' && !parsePrivatePageName(saved.name) ? options.audit?.importedFrom ?? null : null,
          copied: op === 'create' && !parsePrivatePageName(saved.name) ? options.audit?.copied ?? null : null,
          viaToken: viaToken,
          // #1762: forwarded like the token — the row names the proxy as `actor`.
          viaProxy: ctx.viaProxy
        }),
        // #2178: named where it landed, so a private page by its owner and store.
        (err) => logger.warn(`Audit log failed for page.${op} of ${nameForLog(saved.name, { ...enrichedMetadata, uuid: saved.uuid })}:`, err)
      );
    }

    // #1964: an audience naming an add-on that can match nobody. Only once
    // add-ons have loaded — before that every slug is unknown, and the startup
    // report covers the pages written while they load.
    if (this.engine.getManager<{ isInitialized?(): boolean }>('AddonsManager')?.isInitialized?.()) {
      this.warnUnmatchableAddonAudience(saved.name, { ...enrichedMetadata, uuid: saved.uuid });
    }

    // #2269: keep the needs-attention list of leftover `access:` limits current.
    if (this.legacyAccessPages.has(saved.uuid || saved.name) || (enrichedMetadata as { access?: unknown }).access !== undefined) {
      try {
        await this.noteLegacyAccess(saved.name, saved.uuid, enrichedMetadata);
      } catch (err) {
        logger.warn('📄 Could not check the saved page for an access limit that no longer applies (#2269):', err);
      }
    }

    lap('after');
    this.reportSaveTiming(nameForLog(saved.name, { ...enrichedMetadata, uuid: saved.uuid }), performance.now() - saveStart, phases, indexSteps);

    return { content, name: saved.name, uuid: saved.uuid, previousName, previousReferrers, normalisedTitleFrom };
  }

  /** Slow-save threshold in ms (#1333); an instance field so a test can lower it. */
  private slowSaveMs = SLOW_SAVE_MS;

  /**
   * #1333: say where a save's time went. Every phase and index step goes to
   * the metrics histogram; a save over `slowSaveMs` also logs one line, so the
   * answer exists with telemetry off. `label` is already safe to log (a private
   * page goes by its uuid, #2178). Reporting never fails a save that has been written.
   */
  private reportSaveTiming(
    label: string,
    totalMs: number,
    phases: Array<[string, number]>,
    indexSteps: Array<[string, number]>
  ): void {
    try {
      const metrics = this.engine.getManager<{ recordPageSavePhase?: (phase: string, ms: number) => void }>('MetricsManager');
      for (const [phase, ms] of [...phases, ...indexSteps]) metrics?.recordPageSavePhase?.(phase, ms);
      if (totalMs < this.slowSaveMs) return;
      const fmt = ([phase, ms]: [string, number]): string => `${phase}=${Math.round(ms)}ms`;
      const steps = indexSteps.filter(([, ms]) => ms >= 1).map(fmt).join(' ');
      logger.warn(
        `[PageManager] slow save of ${label}: total=${Math.round(totalMs)}ms ${phases.map(fmt).join(' ')}` +
        (steps ? ` (${steps})` : '') + ' (#1333)'
      );
    } catch (err) {
      logger.debug(`[PageManager] could not report save timing: ${String(err)}`);
    }
  }

  /**
   * Put an old version's body back, as a new version (#1462 slice 3).
   *
   * A restore is a save: it writes the page. It used to call the provider's
   * own `restoreVersion`, which saved underneath the door — no content
   * validation, no uniqueness check, no audit record and no shared-index
   * work, so a restored page kept the RESTORED body on disk while search, the
   * link graph and the rendered cache still described the one it replaced.
   * Here the version is read and the body goes back through `savePage`.
   *
   * Nothing is destroyed: the newer versions stay in the history, and the
   * restore is simply the newest one.
   *
   * @param identifier - Page UUID, title or slug
   * @param version - The version whose body to restore
   * @param ctx - Who is acting (#1179); the restore is attributed to them
   * @returns Where the page landed, and the version number this created
   * @throws When the page, the version or the provider's history is missing
   */
  async restoreVersion(
    identifier: string,
    version: number,
    ctx: ActorContext
  ): Promise<PageSaveResult & { version: number | null }> {
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    if (!ctx) {
      throw new Error('PageManager.restoreVersion requires an ActorContext');
    }
    // Version history is an optional provider capability — feature-detect it,
    // as `getRawPageContent` does, never assume.
    const provider = this.#provider as PageProvider & {
      getPageVersion?(identifier: string, version: number, ctx: ActorContext): Promise<{ content: string }>;
      getVersionHistory?(identifier: string, ctx: ActorContext, limit?: number): Promise<Array<{ version: number }>>;
    };
    if (!provider.getPageVersion) {
      throw new Error('PageManager: this page provider keeps no version history');
    }

    const past = await provider.getPageVersion(identifier, version, ctx);
    const current = await provider.getPage(identifier, ctx);
    if (!current) {
      throw new Error(`Page not found: ${identifier}`);
    }
    const pageName = current.title || identifier;

    // The same metadata the provider-level restore wrote: the page's uuid, the
    // restorer as editor (#1179), and the version note the history shows.
    const saved = await this.savePage(pageName, past.content, {
      uuid: current.uuid,
      editor: actorOf(ctx).user,
      comment: `Restored from v${version}`,
      changeType: 'restored'
    }, ctx);

    // The version this restore created, for the caller to report.
    let newVersion: number | null = null;
    try {
      const history = await provider.getVersionHistory?.(current.uuid || identifier, ctx, 1);
      newVersion = history?.[0]?.version ?? null;
    } catch (err) {
      logger.warn(`[PageManager] Restored ${nameForLog(saved.name, { ...current.metadata, uuid: current.uuid })} but could not read its new version number: ${String(err)}`);
    }

    logger.info(
      `[PageManager] Restored page ${nameForLog(saved.name, { ...current.metadata, uuid: current.uuid })} to v${version} as v${newVersion ?? '?'} by ${actorOf(ctx).user}`
    );
    return { ...saved, version: newVersion };
  }

  /**
   * Bring a page back from the trash (#947), and back into the shared
   * indexes (#1462 slice 3).
   *
   * The provider moves the file and its history back; a restore is then a
   * save-shaped change — the page is there again, under its restored title —
   * so the link graph, search, mentions, assets and the rendered cache are
   * brought in step here, where every other write has them done. The route
   * used to do a partial job of this itself (search and the link graph only).
   *
   * @param uuid - The trashed page's UUID
   * @param ctx - Who is acting (#1179); the restored page is read as them
   * @returns The provider's result, unchanged — `ok`, or why not
   */
  async restoreDeletedPage(
    uuid: string,
    ctx: ActorContext
  ): Promise<{ ok: true; title: string } | { ok: false; reason: string; detail?: string }> {
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    if (!ctx) {
      throw new Error('PageManager.restoreDeletedPage requires an ActorContext');
    }
    if (!this.#provider.restoreDeletedPage) {
      throw new Error('PageManager: this page provider has no trash');
    }

    // #1815 (security review L5): a page back from the trash is a page
    // created again where it was, so the write door decides `page-create`
    // there first, whoever called. A provider that cannot say where restores nothing.
    const trashed = this.#provider.deletedPageForRestore ? await this.#provider.deletedPageForRestore(uuid) : undefined;
    if (trashed === undefined) {
      throw new Error('PageManager: this page provider cannot say where a trashed page goes back, so it is not restored');
    }
    const restoreDecision = trashed ? await this.decideCreateAt(ctx, trashed.name) : null;
    if (trashed && restoreDecision && !restoreDecision.permit) {
      logger.warn(`[PageManager] restore of ${nameForLog(trashed.name, { ...trashed.metadata, uuid })} refused: ${actorOf(ctx).user} may not create it there (#1815)`);
      await this.recordCreateRefusal(ctx, trashed.name, 'may not restore it there', restoreDecision.policyIds, restoreDecision.conditionNotMet);
      throw new PageWriteRefusedError(trashed.name, 'page-create');
    }

    const result = await this.#provider.restoreDeletedPage(uuid);
    if (!result.ok) return result;

    const restored = await this.#provider.getPage(result.title, ctx).catch(() => null);
    await this.reconcileSharedIndexes({
      ctx,
      name: result.title,
      uuid,
      // It is back where it was, under the name it had: nothing to take out.
      previousName: null,
      content: restored?.content,
      metadata: restored?.metadata
    });
    return result;
  }

  // ── The owner's private trash (#1459) ─────────────────────────────────────
  //
  // A private page is deleted, restored and purged in its own store, and
  // these are the doors onto that: the route asks PageManager, never the
  // provider, so a restore also puts the page back into the store's search
  // index the way every other page write keeps its indexes in step (#1462).
  //
  // The container rule is the page gate's: `mayActInPrivateContainer`. No role
  // reaches in — an admin looking at their own trash sees their own items and
  // nobody else's, and `/admin/deleted-pages` never sees any of this, because
  // a private tombstone is in its store and not in the global index at all.

  /**
   * The requester's own deleted private pages, newest first (#1459).
   *
   * Only their own container, and only the stores this context can open: a
   * sealed store that is still locked contributes nothing.
   *
   * @param ctx - Who is asking (#1179) — never rebuilt, never defaulted
   */
  /**
   * A takeout of one of the requester's OWN private stores (#1387).
   *
   * The door is here rather than in a route because a route should not be
   * working out where a store lives on disk. What comes back is decrypted and
   * in memory, ready to be packed and streamed; nothing is written anywhere.
   *
   * Only the requester's own store: `mayActInPrivateContainer` decides, as
   * everywhere else, on ownership or delegation and never on a role. A store
   * that is encrypted and locked in this session THROWS rather than returning
   * an empty takeout — an archive that downloads cleanly and cannot be read is
   * the worst outcome available, since it is discovered long afterwards.
   */
  async buildOwnStoreTakeout(
    ctx: ActorContext,
    options: { store: string; pagesOnly?: boolean }
  ): Promise<Takeout> {
    if (!ctx) throw new Error('PageManager.buildOwnStoreTakeout requires an ActorContext');
    const owner = ctx.username;
    if (!owner) throw new Error('PageManager.buildOwnStoreTakeout requires a named requester');
    if (!mayActInPrivateContainer(ctx, owner)) {
      throw new Error('PageManager.buildOwnStoreTakeout: not the owner of that store');
    }

    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    const pagesDirectory = configManager?.getResolvedDataPath?.(
      'ngdpbase.page.provider.filesystem.storagedir',
      './data/pages'
    );
    if (!configManager || !pagesDirectory) {
      throw new Error('PageManager.buildOwnStoreTakeout: no pages directory');
    }
    const layout = privateStoreLayoutFromConfig((key, fallback) => configManager.getProperty(key, fallback));

    return buildStoreTakeout(ctx, {
      pagesDirectory,
      owner,
      store: options.store,
      pagesOnly: options.pagesOnly === true,
      layout
    });
  }

  /**
   * The current pages of one vault, as `ctx` may enter it (#1388): its owner,
   * or a share link the owner issued that names this vault. Anyone else gets
   * an empty list, the same as a vault with nothing in it. Whether each page
   * may then be read is still the page door's answer.
   *
   * A shared folder (`SHARED_FOLDER_OWNER`, #2125): whoever the PDP permits
   * `shared-folder-read` on it.
   */
  async listVaultPages(
    ctx: ActorContext,
    owner: string,
    vault: string
  ): Promise<Array<{ name: string; title: string; uuid: string }>> {
    if (!ctx) throw new Error('PageManager.listVaultPages requires an ActorContext');
    if (!this.#provider?.listPrivateStorePages || !isValidStoreId(vault)) return [];
    if (isSharedFolderOwner(owner)) {
      if (!(await permitsInSharedFolder(this.engine.getManager<VaultDecider>('PolicyDecisionPoint'), ctx, 'page-read', vault))) return [];
    } else if (!mayActInPrivateContainer(ctx, owner, { vault })) return [];
    return (await this.#provider.listPrivateStorePages(ctx, owner))
      .filter((p) => p.store === vault)
      .map((p) => ({ name: formatPrivatePageName(owner, vault, p.title), title: p.title, uuid: p.uuid }));
  }

  /**
   * Every public page stamped with one system-category (#2299), by the name
   * `mayShowPage` takes. Vault pages are not listed: they are their owners', not
   * an administrator's to be told about. Says nothing about who may see a page;
   * the caller asks `mayShowPage` as the reader.
   *
   * @param category - The category's key or label, any case
   */
  async listCategoryPages(category: string): Promise<string[]> {
    if (!this.#provider) return [];
    const wanted = category.toLowerCase();
    return (await this.#provider.getAllPageInfo())
      .filter((info) => String(info.metadata?.['system-category'] ?? '').toLowerCase() === wanted)
      .map((info) => info.title);
  }

  /** The store ids the requester has of their own (#1387). */
  async listOwnStoreIds(ctx: ActorContext): Promise<string[]> {
    if (!ctx) throw new Error('PageManager.listOwnStoreIds requires an ActorContext');
    const owner = ctx.username;
    if (!owner || !mayActInPrivateContainer(ctx, owner)) return [];

    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    const pagesDirectory = configManager?.getResolvedDataPath?.(
      'ngdpbase.page.provider.filesystem.storagedir',
      './data/pages'
    );
    if (!configManager || !pagesDirectory) return [];
    const layout = privateStoreLayoutFromConfig((key, fallback) => configManager.getProperty(key, fallback));

    return listStoreIds(pagesDirectory, owner, layout);
  }

  /**
   * The requester's own vaults, each with its pages and whether it is
   * encrypted (#2245), for `/my/vaults`.
   *
   * `state` is the vault's {@link VaultSealState} (#1834): `sealed` is
   * encrypted, `plain` is not, and `unopened` or `mismatch` is a vault whose
   * kind says it must be encrypted while its copy is not. `readable` is false
   * for a vault this context cannot open, such as a sealed vault still
   * locked: its pages are then unknown, not none.
   */
  async listOwnVaults(ctx: ActorContext): Promise<Array<{
    id: string;
    state: VaultSealState;
    readable: boolean;
    pages: Array<{ name: string; title: string; uuid: string }>;
  }>> {
    if (!ctx) throw new Error('PageManager.listOwnVaults requires an ActorContext');
    const owner = ctx.username;
    if (!owner) return [];
    const ids = await this.listOwnStoreIds(ctx);
    if (ids.length === 0) return [];
    const readable = this.#provider?.readablePrivateStores
      ? await this.#provider.readablePrivateStores(owner, ctx)
      : new Map<string, Array<{ title: string; uuid: string }>>();
    const { pagesDirectory, layout } = this.vaultPaths();
    return Promise.all([...ids].sort().map(async (id) => {
      // The same rule as repairAuthority: a vault whose state cannot be read is
      // never shown as encrypted or as plain.
      const state = (await readVaultSealState(pagesDirectory, owner, id, layout).catch(() => null))?.state ?? 'mismatch';
      const pages = readable.get(id);
      return {
        id,
        state,
        readable: pages !== undefined,
        pages: (pages ?? [])
          .map((p) => ({ name: formatPrivatePageName(owner, id, p.title), title: p.title, uuid: p.uuid }))
          .sort((a, b) => a.title.localeCompare(b.title))
      };
    }));
  }

  async listOwnDeletedPrivatePages(ctx: ActorContext): Promise<StoreDeletedEntry[]> {
    if (!ctx) throw new Error('PageManager.listOwnDeletedPrivatePages requires an ActorContext');
    const owner = ctx.username;
    if (!owner || !this.#provider?.listStoreDeletedPages) return [];
    if (!mayActInPrivateContainer(ctx, owner)) return [];
    return this.#provider.listStoreDeletedPages(ctx, owner);
  }

  /**
   * Bring one of the requester's private pages back from its store's trash
   * (#1459).
   *
   * The provider moves the file back and restores the store's page-index
   * entry; the store's search index is rebuilt for that page here, through the
   * same reconciliation every save and restore runs, so no index is left
   * behind. The page's version history never moved, so it is simply there again.
   *
   * @param ctx - Who is restoring (#1179)
   * @param store - Which of the requester's stores
   * @param uuid - The trashed page's uuid
   */
  async restoreOwnPrivatePage(ctx: ActorContext, store: string, uuid: string): Promise<StoreRestoreResult> {
    if (!ctx) throw new Error('PageManager.restoreOwnPrivatePage requires an ActorContext');
    const owner = ctx.username;
    if (!owner || !this.#provider?.restoreStorePage) return { ok: false, reason: 'not-found' };
    if (!mayActInPrivateContainer(ctx, owner) || !isValidStoreId(store)) return { ok: false, reason: 'not-found' };

    const result = await this.#provider.restoreStorePage(ctx, owner, store, uuid);
    if (!result.ok) return result;

    const restored = await this.#provider.getPage(result.name, ctx).catch(() => null);
    await this.reconcileSharedIndexes({
      ctx,
      name: result.name,
      uuid,
      // It is back where it was, under the name it had: nothing to take out.
      previousName: null,
      content: restored?.content,
      metadata: restored?.metadata
    });
    return result;
  }

  /**
   * Destroy one of the requester's trashed private pages for good (#1459):
   * the file, its version history in the store, and the tombstone.
   *
   * @param ctx - Who is purging (#1179)
   * @param store - Which of the requester's stores
   * @param uuid - The trashed page's uuid
   */
  async purgeOwnPrivatePage(ctx: ActorContext, store: string, uuid: string): Promise<boolean> {
    if (!ctx) throw new Error('PageManager.purgeOwnPrivatePage requires an ActorContext');
    const owner = ctx.username;
    if (!owner || !this.#provider?.purgeStorePage) return false;
    if (!mayActInPrivateContainer(ctx, owner) || !isValidStoreId(store)) return false;
    return this.#provider.purgeStorePage(ctx, owner, store, uuid);
  }

  /**
   * Expire the requester's own private tombstones past the retention window
   * (#1459), in their session.
   *
   * THE SPLIT, stated where it happens: the boot and hourly retention passes
   * run under a job context, which holds no store key, so they reach the
   * unencrypted stores only. A SEALED store can be opened by nobody but its
   * owner, so its trash is expired here, right after an unlock — the same
   * division as #1457's link migration and #1458's search-index build, and for
   * the same reason.
   *
   * Best-effort: a failure is logged and never blocks the unlock.
   *
   * @param ctx - The owner's context, holding the unlocked store keys
   */
  async purgeExpiredOwnPrivateTrash(ctx: ActorContext): Promise<number> {
    if (!ctx) throw new Error('PageManager.purgeExpiredOwnPrivateTrash requires an ActorContext');
    const owner = ctx.username;
    if (!owner || !this.#provider?.purgeExpiredStoreTrash) return 0;
    if (!mayActInPrivateContainer(ctx, owner)) return 0;
    try {
      const purged = await this.#provider.purgeExpiredStoreTrash(ctx, owner);
      // #1461: the pages are counted, never named.
      if (purged.length > 0) {
        logger.info(`[PageManager] Expired ${purged.length} private tombstone(s) of ${owner} at unlock (#1459)`);
      }
      return purged.length;
    } catch (err) {
      logger.warn(`[PageManager] Private trash retention did not run for ${owner}: ${err instanceof Error ? err.message : String(err)}`);
      return 0;
    }
  }

  /**
   * Convert a stored page (frontmatter + body) to NCM, with every fix step
   * (#1332) — the one implementation behind Convert to NCM, agent ingest and
   * the MCP create/update tools.
   *
   * The fix steps run on the body first, then `normalizeExistingPageToNcm`
   * (links, table up-convert, `ncmVersion`), so NCM's determinism stays owned
   * in one place. Each step that changed something is also reported as a
   * `converter-note` warning, so the existing preview and notification
   * surfaces show it without knowing about steps.
   *
   * Pure: nothing is saved.
   *
   * @param raw - Full page text, YAML frontmatter and body
   * @returns The NCM result and the fix steps that changed the body
   */
  convertPageToNcm(raw: string, options: PageConvertOptions = {}): PageConvertResult {
    const parsed = parsePageFrontmatter(raw);
    // #3167: only a declared JSPWiki source runs the source steps. Code first,
    // as the import does, so a # or ~ inside {{{ }}} stays as written.
    const jspwiki = options.format !== undefined
      ? options.format === 'jspwiki'
      : Boolean(options.useStoredSource && jspwikiSourcePending(parsed.data));
    let fixed: FixResult;
    if (jspwiki) {
      const code = this.normalizePageContent(parsed.content, { steps: ['jspwiki-code-markers'] });
      const rest = this.normalizePageContent(code.content, { source: 'jspwiki' });
      fixed = { content: rest.content, changes: [...code.changes, ...rest.changes] };
    } else {
      fixed = this.normalizePageContent(parsed.content);
    }
    const data = jspwiki ? { ...parsed.data, [JSPWIKI_CONVERTED]: true } : parsed.data;
    const source = fixed.changes.length || jspwiki ? matter.stringify(fixed.content, data) : raw;
    const ncm = normalizeExistingPageToNcm(source);
    return {
      ...ncm,
      warnings: [
        ...fixed.changes.map((c) => ({ kind: 'converter-note' as const, detail: `${c.summary} (${c.step})` })),
        ...ncm.warnings
      ],
      fixes: fixed.changes,
      ...(jspwiki ? { jspwiki: true } : {})
    };
  }

  /**
   * Report-only page-file compliance check for App Health (#1494).
   *
   * Admin-only (`admin-system`). Scans configured pages and required-pages
   * directories plus only the caller's own private pages, reusing the shared
   * compliance rules from `src/utils/pageCompliance.ts` and the same NCM fix
   * dry-run as `normalizePageContent`. Never writes anything.
   *
   * @param ctx - Requester context; non-admins receive `null`
   * @returns Non-compliant page entries visible to this admin, or `null` if not permitted
   */
  async checkPageCompliance(ctx: ActorContext): Promise<PageComplianceResult[] | null> {
    if (!(await subjectMayDo(this.engine, ctx, 'admin-system'))) {
      return null;
    }

    const callerUsername = actorOf(ctx).user;
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    const pagesDir = configManager?.getResolvedDataPath?.(
      'ngdpbase.page.provider.filesystem.storagedir',
      './data/pages'
    ) ?? path.resolve(process.cwd(), './data/pages');
    const reqCfgRaw = configManager?.getProperty?.(
      'ngdpbase.page.provider.filesystem.requiredpagesdir',
      './required-pages'
    );
    const reqCfg = typeof reqCfgRaw === 'string' && reqCfgRaw.trim().length > 0 ? reqCfgRaw : './required-pages';
    const requiredPagesDir = path.isAbsolute(reqCfg)
      ? reqCfg
      : path.resolve(process.cwd(), reqCfg);

    const inputs: PageComplianceInput[] = [];
    const seenPublicFiles = new Set<string>();
    const seenPrivateUuids = new Set<string>();

    const scanDir = async (dirPath: string, directory: string, skipSeen: boolean): Promise<void> => {
      if (!(await fse.pathExists(dirPath))) return;
      const entries = await fse.readdir(dirPath);
      for (const file of entries) {
        if (!file.endsWith('.md')) continue;
        if (skipSeen && seenPublicFiles.has(file)) continue;
        const filePath = path.join(dirPath, file);
        const stat = await fse.stat(filePath).catch(() => null);
        if (!stat?.isFile()) continue;
        const rawContent = await fse.readFile(filePath, 'utf8');
        const parsed = parseRawFrontmatter(rawContent);
        const data = parsed.ok ? parsed.data : {};
        const isPriv = data.private === true || (typeof data.private === 'string' && data.private.trim().toLowerCase() === 'true');
        const owner = typeof data.author === 'string' ? data.author : undefined;
        // Private pages are listed only to their owner (#1494).
        if (isPriv) {
          if (!callerUsername || !owner || !sameUsername(owner, callerUsername)) continue;
          if (typeof data.uuid === 'string') seenPrivateUuids.add(data.uuid.toLowerCase());
        } else if (!skipSeen) {
          seenPublicFiles.add(file);
        }
        inputs.push({
          fileName: file,
          rawContent,
          directory: isPriv ? 'private' : directory,
          relativePath: `${directory}/${file}`,
          isPrivate: isPriv,
          owner
        });
      }
    };

    await scanDir(pagesDir, 'pages', false);
    if (path.resolve(requiredPagesDir) !== path.resolve(pagesDir)) {
      await scanDir(requiredPagesDir, 'required-pages', true);
    }

    // Include caller's own private/vault pages when the provider is initialized.
    if (callerUsername && this.#provider) {
      const infos = await this.#provider.getAllPageInfo().catch(() => []);
      for (const info of infos) {
        const meta = info.metadata;
        const isPriv = meta?.private === true;
        const owner = typeof meta?.author === 'string' ? meta.author : undefined;
        if (!isPriv || !owner || !sameUsername(owner, callerUsername)) continue;
        const uuid = typeof info.uuid === 'string' ? info.uuid : (typeof meta?.uuid === 'string' ? meta.uuid : undefined);
        if (uuid && seenPrivateUuids.has(uuid.toLowerCase())) continue;
        const read = await this.readPage(info.title, ctx).catch(() => null);
        if (!read || !read.ok) continue;
        const fileName = uuid ? `${uuid}.md` : `${info.title}.md`;
        const rawContent = matter.stringify(read.value.content, read.value.metadata ?? {});
        inputs.push({
          fileName,
          rawContent,
          directory: 'private',
          relativePath: `private/${callerUsername}/${fileName}`,
          isPrivate: true,
          owner: callerUsername
        });
      }
    }

    const results = checkPageFilesCompliance(inputs, {
      checkNcm: (raw) => {
        const parsed = parsePageFrontmatter(raw);
        const fixed = this.normalizePageContent(parsed.content);
        return { changed: fixed.changes.length > 0, fixes: fixed.changes };
      }
    });

    // App Health hides shipped system and documentation pages; the check itself still covers them (#3558).
    const exemptPaths = new Set(
      inputs
        .filter((input) => {
          const parsed = parseRawFrontmatter(input.rawContent);
          return parsed.ok && isExemptCategory(parsed.data);
        })
        .map((input) => input.relativePath ?? input.fileName)
    );

    return results
      .filter((r) => !r.compliant && !exemptPaths.has(r.relativePath))
      .sort((a, b) => a.pageName.localeCompare(b.pageName));
  }

  /**
   * The NCM door's second half (#1486): the conversion steps that write.
   *
   * `convertPageToNcm` is pure — fix steps, links, tables, `ncmVersion` — so a
   * caller can validate and check for a stale version before anything is
   * written. This runs after those checks, and is the one place the funnel's
   * side effects happen:
   *
   * - remote images become attachments of the page (AttachmentManager), when
   *   `localizeImages` is set — interactive Convert to NCM only, today; the
   *   agent and import paths leave remote images as links;
   * - `[^id]: text` definitions move to the page's footnote list
   *   (FootnoteManager), when the page has a uuid and footnotes are enabled.
   *
   * Import, ingest, MCP and Convert to NCM all come through here, so they
   * cannot drift apart again. With `dryRun` nothing is stored: the preview
   * shows what apply will do.
   *
   * @param content - The converted page text (with or without frontmatter)
   * @param target - The page it belongs to: its name, and its uuid when known
   * @param ctx - Who is acting; attachments and footnotes are theirs
   * @param options - `dryRun`, `localizeImages`
   * @returns The text to save, and a warning per thing done or refused
   */
  async completeNcmConversion(
    content: string,
    target: { pageName: string; uuid?: string },
    ctx: ActorContext,
    options: { dryRun?: boolean; localizeImages?: boolean; filePlace?: import('../types/File.js').FilePlace } = {}
  ): Promise<{ content: string; warnings: string[] }> {
    const dryRun = options.dryRun === true;
    const warnings: string[] = [];
    let text = content;

    if (options.localizeImages) {
      const attachments = this.engine.getManager<AttachmentManager>('AttachmentManager');
      if (attachments) {
        const img = options.filePlace !== undefined
          ? await attachments.localizeRemoteImages(text, target.pageName, ctx, dryRun, options.filePlace)
          : await attachments.localizeRemoteImages(text, target.pageName, ctx, dryRun);
        text = img.content;
        warnings.push(...img.warnings);
      }
    }

    const footnotes = this.engine.getManager<FootnoteManager>('FootnoteManager');
    if (target.uuid && footnotes?.isEnabled?.()) {
      const fn = await footnotes.transferFromContent({ name: target.pageName, uuid: target.uuid }, text, ctx, dryRun);
      text = fn.content;
      warnings.push(...fn.warnings);
    }

    return { content: text, warnings };
  }

  /**
   * Run the Markdown fix steps over a page body (#1332).
   *
   * The one entry point for rewriting page text, so Convert to NCM, ingest,
   * import and migrations cannot disagree about what a page should become.
   * Every step runs, in registry order; `steps` picks steps by id instead.
   * An ordinary save never calls this.
   *
   * Pure: nothing is saved. The result lists what each step changed, so the
   * caller can report it.
   *
   * @param content - Page body, without frontmatter
   * @param options - `steps` by id; default every step
   * @returns The fixed body and the changes, empty when nothing changed
   *
   * @example
   * const { content, changes } = pageManager.normalizePageContent(body);
   */
  normalizePageContent(content: string, options: RunFixesOptions = {}): FixResult {
    return runFixes(content, options);
  }

  /**
   * Re-identify a page (#1464): give the page stored under `fromUuid` the uuid
   * `toUuid`, keeping its title, slug, content and version history.
   *
   * The door for the required-pages sync's "adopt UUID" step, which used to
   * write, move and remove page files itself. The uuid is taken as given
   * rather than derived, which `savePage` cannot do. The provider re-identifies
   * the page file and its history and re-points the page index; the door then
   * brings the shared indexes into step and records who adopted it.
   *
   * The batch tail of the sync (refresh, cache eviction, search rebuild) stays
   * with the caller, as before.
   *
   * @param fromUuid - The uuid the page has now (a live page, or a stale required-pages copy)
   * @param toUuid - The uuid it adopts
   * @param ctx - Who is acting
   * @returns `adopted`, `missing` (no file under `fromUuid`), or `refused` (a page file already exists at `toUuid`, or the provider cannot re-identify)
   */
  async adoptUuid(
    fromUuid: string,
    toUuid: string,
    ctx: ActorContext
  ): Promise<{ status: 'adopted' | 'missing' | 'refused'; reason?: string }> {
    const provider = this.#provider;
    if (!provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    if (!ctx) {
      throw new Error('PageManager.adoptUuid requires an ActorContext');
    }
    if (typeof provider.reidentifyPage !== 'function') {
      return { status: 'refused', reason: 'this page provider cannot re-identify a page' };
    }
    const reidentify = provider.reidentifyPage.bind(provider);
    const keys = [...new Set([fromUuid, toUuid])].sort();
    const locked = (i: number): Promise<ReidentifyPageResult> =>
      i === keys.length ? reidentify(fromUuid, toUuid) : this.pageWrite(keys[i], () => locked(i + 1));
    const result = await locked(0);
    if (result.status !== 'adopted') {
      return { status: result.status, reason: result.reason };
    }

    // The provider's own list still names the old file until it is rebuilt.
    await provider.refreshPageList();

    const title = result.title ?? null;
    if (title) {
      await this.reconcileSharedIndexes({
        ctx,
        name: title,
        uuid: toUuid,
        previousName: result.fromLivePage ? title : null,
        content: result.content ?? '',
        metadata: { ...(result.metadata ?? {}), uuid: toUuid }
      });
    }
    this.invalidatePageCache(fromUuid);
    this.invalidatePageCache(toUuid);

    const who = actorOf(ctx);
    try {
      const event = buildPageMutationAuditEvent({
        op: 'edit',
        pageName: title ?? toUuid,
        uuid: toUuid,
        username: who.user,
        ipAddress: undefined,
        viaToken: ctx.viaToken ?? null,
        viaProxy: ctx.viaProxy
      });
      await recordAuditEvent(this.engine.getManager('AuditManager'), {
        ...event,
        metadata: {
          ...(event.metadata ?? {}),
          ...who.metadata,
          adoptedFrom: fromUuid,
          adoptedTo: toUuid
        }
      });
    } catch (err) {
      // The page is already re-identified; a missing record is reported, not undone.
      logger.warn('[PageManager] adopted ' + fromUuid + ' as ' + toUuid + ' but could not write the audit record:', err);
    }
    logger.info('[PageManager] Adopted page ' + fromUuid + ' as ' + toUuid + ' by ' + who.user);
    return { status: 'adopted' };
  }

  /**
   * Delete a page — the one door every delete goes through (#1462 slice 3).
   *
   * There were two: this one and `deletePageWithContext`, which took a whole
   * WikiContext to read two fields off it and, when the context carried no
   * user, deleted as the anonymous subject — a caller that HAD a subject could
   * lose it on the way in. The context is mandatory and positional here, as it
   * is for a save.
   *
   * The delete is soft (#947): the page goes to the trash with its history,
   * and the context names who put it there. Afterwards the page is taken out
   * of every shared index, here and nowhere else (#1462).
   *
   * The write door decides `page-delete` on the page first (#1815), and the
   * delete is recorded as `page-delete` before it happens.
   *
   * @param identifier - Page UUID, title, or slug
   * @param ctx - Who is acting (#1179)
   * @param options - `audit.skip` when the caller already recorded this
   *   delete; `audit.ipAddress`, the request's address, for the record
   * @returns True if deleted, false if not found
   * @throws PageWriteRefusedError when `ctx` may not delete the page
   *
   * @example
   * const deleted = await pageManager.deletePage('Old Page', req.userContext);
   */
  async deletePage(
    identifier: string,
    ctx: ActorContext,
    options: { audit?: { skip?: boolean; ipAddress?: string } } = {}
  ): Promise<boolean> {
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    if (!ctx) {
      throw new Error('PageManager.deletePage requires an ActorContext');
    }
    // #2125: only a filer of a shared folder deletes in it.
    await this.assertMayFileInSharedFolder(identifier, ctx);

    const before = await this.#provider.getPage(identifier, ctx).catch(() => null);
    // #2178: named once found, so a private page by its uuid.
    logger.info(`[PageManager] Deleting page: ${nameForLog(identifier, before ? { ...before.metadata, uuid: before.uuid } : null)} by user: ${actorOf(ctx).user}`);
    // #1815: a page that cannot be read here cannot be decided about, so it
    // is not deleted — the answer for a page that is not there.
    if (!before) return false;
    // #1964: nobody outside a page's audience deletes it.
    await this.assertAudienceAdmits(identifier, before.metadata, ctx);
    // #1815: the write door decides `page-delete` on the page itself.
    if (!(await this.mayChangeExisting(ctx, identifier, before.metadata, 'delete'))) {
      logger.warn(`[PageManager] delete of ${nameForLog(identifier, { ...before.metadata, uuid: before.uuid })} refused: ${actorOf(ctx).user} may not delete it (#1815)`);
      throw new PageWriteRefusedError(identifier, 'page-delete');
    }
    const previousName = this.nameOf(identifier, before);
    // #1815: recorded at the door, so a delete no route recorded (an add-on's,
    // a job's) is not missing. `page-delete` is on-failure refuse: written
    // before the delete, and a record that cannot be written refuses it. A
    // caller that already recorded this delete says so (`audit.skip`).
    if (!options.audit?.skip) {
      const who = actorOf(ctx);
      // #1825: a vault page's delete is about its owner, whoever deleted it.
      const pageOwner = await auditOwnerOfPage(this.engine, previousName);
      await recordAuditEvent(this.engine.getManager('AuditManager'), {
        eventType: AUDIT_EVENT.PAGE_DELETE,
        ...who,
        ...(options.audit?.ipAddress ? { ipAddress: options.audit.ipAddress } : {}),
        action: 'page-delete',
        result: 'success',
        severity: ctx.viaToken ? 'high' : 'medium',
        resource: before.uuid,
        resourceType: 'page',
        metadata: {
          ...who.metadata,
          pageName: previousName,
          uuid: before.uuid ?? null,
          ...pageOwner,
          outcome: 'attempted',
          viaTokenId: ctx.viaToken?.id ?? null,
          viaTokenName: ctx.viaToken?.name ?? null
        }
      });
    }
    // #2097: one write at a time per page, with the authorship conversion.
    const provider = this.#provider;
    const deleted = await this.pageWrite(before.uuid ?? identifier, () => provider.deletePage(identifier, ctx));
    if (deleted) {
      await this.reconcileSharedIndexes({
        ctx,
        name: null,
        uuid: before.uuid,
        previousName
      });
      // #2269: a deleted page is no longer on the list of leftover `access:` limits.
      this.legacyAccessPages.delete(before.uuid || previousName);
    }
    return deleted;
  }

  /**
   * Delete the pages a test made (#2008): every shared page carrying the
   * `test-artifact` system keyword (#1355), and never a page without it.
   * `only` narrows the set further — a deleted test account's profile is
   * `{ author, systemCategory: 'user-profile' }`.
   *
   * Each page is recorded as `page-delete` before it is deleted (on-failure
   * refuse: a page whose record cannot be written is not deleted), then goes
   * through {@link deletePage}, so the delete is soft and the shared indexes
   * follow. One page's failure never stops the rest; it is reported.
   *
   * The caller decides who may ask: the sweep route asks `admin-system`, and
   * an account delete has already been decided as `user-delete` and sends a
   * system job (#1815). Each delete is still decided by `deletePage`. Private
   * vault pages are not in the shared index, so they are not reached here.
   *
   * @param ctx - Who is acting; named in every record
   * @param only - Narrow to one author and/or system-category
   */
  async deleteTestArtifacts(
    ctx: ActorContext,
    only: { author?: string; systemCategory?: string } = {}
  ): Promise<{ deleted: Array<{ title: string; uuid: string }>; failed: Array<{ title: string; uuid: string; error: string }> }> {
    if (!ctx) {
      throw new Error('PageManager.deleteTestArtifacts requires an ActorContext');
    }
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    // #2097: the author may be stored as the user's identity @id or, not yet converted, the username.
    const authorReferences = only.author !== undefined ? await this.referencesOf(only.author) : null;
    const candidates = (await this.#provider.getAllPageInfo()).filter((info) => {
      const md = (info.metadata ?? {}) as Record<string, unknown>;
      const keywords = Array.isArray(md['system-keywords']) ? md['system-keywords'] as unknown[] : [];
      if (!keywords.some((k) => String(k).trim().toLowerCase() === 'test-artifact')) return false;
      if (authorReferences && !(typeof md.author === 'string' && authorReferences.includes(md.author))) return false;
      if (only.systemCategory !== undefined && md['system-category'] !== only.systemCategory) return false;
      return true;
    });

    return this.deleteRecorded(ctx, candidates, 'test-artifact');
  }

  /**
   * Delete a person's own profile page when they delete their own account
   * (#2007): the pages whose author is `username` and whose system category is
   * `user-profile`, test-artifact or not, and nothing else they wrote. Not the
   * #2008 door, which reaches only pages stamped `test-artifact`.
   *
   * The caller has already decided the account delete (`UserManager.deleteOwnAccount`)
   * and sends a system job, as #1815 sets for the write door. Each page is
   * recorded as `page-delete` first and goes through {@link deletePage}, so the
   * delete is soft. Call it while the Person record still exists: the author is
   * stored as the identity @id (#2097) and `referencesOf` needs the record to name it.
   */
  async deleteUserProfilePages(
    ctx: ActorContext,
    username: string
  ): Promise<{ deleted: Array<{ title: string; uuid: string }>; failed: Array<{ title: string; uuid: string; error: string }> }> {
    if (!ctx) {
      throw new Error('PageManager.deleteUserProfilePages requires an ActorContext');
    }
    if (typeof username !== 'string' || username.trim() === '') {
      throw new Error('PageManager.deleteUserProfilePages needs the username of the account whose profile page goes; none was given, so nothing was deleted');
    }
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    const authorReferences = await this.referencesOf(username);
    const candidates = (await this.#provider.getAllPageInfo()).filter((info) => {
      const md = (info.metadata ?? {}) as Record<string, unknown>;
      return md['system-category'] === 'user-profile' && typeof md.author === 'string' && authorReferences.includes(md.author);
    });
    return this.deleteRecorded(ctx, candidates, 'account-deleted');
  }

  /**
   * Remove the vaults of a person who deleted their own account (#3140, slice 4
   * of #2007): the whole `{privateroot}/{user}` directory, which holds their
   * stores, pages, history, files, comments and wrapped keys. Only that one
   * person's directory is reached; shared folders are another owner's. Call it
   * with a system job, never the person's own context. A failure is counted and
   * logged, never thrown.
   */
  async removeUserVaults(ctx: ActorContext, username: string): Promise<{ vaults: number; failed: number }> {
    if (!ctx) {
      throw new Error('PageManager.removeUserVaults requires an ActorContext');
    }
    if (typeof username !== 'string' || username.trim() === '' || isSharedFolderOwner(username)) {
      throw new Error('PageManager.removeUserVaults needs the username of the account whose vaults go; none was given, so nothing was removed');
    }
    const { pagesDirectory, layout } = this.vaultPaths();
    const userDir = privateUserDir(pagesDirectory, username, layout);
    const stores = await listStoreIds(pagesDirectory, username, layout);
    try {
      await fse.remove(userDir);
    } catch (err) {
      logger.error(`[PageManager] The vaults of ${username} were not removed (${stores.length} vault(s)): ${errorClassOf(err)} (#3140)`);
      return { vaults: 0, failed: Math.max(1, stores.length) };
    }
    logger.info(`[PageManager] Removed ${stores.length} vault(s) of ${username}, who deleted their own account (#3140)`);
    return { vaults: stores.length, failed: 0 };
  }

  /**
   * Record `page-delete` for each page, then delete it through {@link deletePage}.
   * One page's failure never stops the rest; it is reported. `reason` is
   * written into each record.
   */
  private async deleteRecorded(
    ctx: ActorContext,
    candidates: Array<{ title: string; uuid: string; metadata?: unknown }>,
    reason: 'test-artifact' | 'account-deleted'
  ): Promise<{ deleted: Array<{ title: string; uuid: string }>; failed: Array<{ title: string; uuid: string; error: string }> }> {
    const deleted: Array<{ title: string; uuid: string }> = [];
    const failed: Array<{ title: string; uuid: string; error: string }> = [];
    const who = actorOf(ctx);
    for (const info of candidates) {
      try {
        // #2041: the page's owner is named by identity @id; a name with no account as written.
        // #2097: the page's author may already be that @id; ownerUser is the username it names.
        const author = (info.metadata as { author?: string } | undefined)?.author ?? null;
        const identities = this.engine.getManager<IdentityManager>('IdentityManager');
        const lookup = systemContext(this.engine, 'record a page delete: the author identity @id and username (#2041, #2097)');
        const owner = author
          ? (author.startsWith(IDENTITY_ID_PREFIX) ? author : (await identities?.identityIdOf(lookup, author)) ?? author)
          : null;
        const ownerUser = author ? (identities ? await identities.usernameOf(lookup, author) : author) : null;
        await recordAuditEvent(this.engine.getManager('AuditManager'), {
          eventType: AUDIT_EVENT.PAGE_DELETE,
          ...who,
          action: 'page-delete',
          result: 'success',
          severity: 'medium',
          resource: info.uuid,
          resourceType: 'page',
          metadata: {
            ...who.metadata,
            pageName: info.title,
            uuid: info.uuid,
            owner,
            ...(ownerUser ? { ownerUser } : {}),
            outcome: 'attempted',
            reason
          }
        });
        if (await this.deletePage(info.title, ctx, { audit: { skip: true } })) {
          deleted.push({ title: info.title, uuid: info.uuid });
        } else {
          failed.push({ title: info.title, uuid: info.uuid, error: 'not deleted' });
        }
      } catch (err) {
        failed.push({ title: info.title, uuid: info.uuid, error: err instanceof Error ? err.message : String(err) });
      }
    }
    logger.info(`[PageManager] Deleted ${deleted.length} page(s) (${reason}) by ${who.user}${failed.length ? `; ${failed.length} failed` : ''} (#2008, #2007)`);
    return { deleted, failed };
  }

  /**
   * The name a page was reached by, as the shared indexes key it: a private
   * page's path (#1456), else its title — the caller may have used a uuid or
   * slug.
   */
  private nameOf(identifier: string, page: { title?: string }): string {
    return parsePrivatePageName(identifier) ? identifier : (page.title ?? identifier);
  }

  /**
   * The shared indexes after a page changed (#1462) — the one place they are
   * kept in step: the link graph, search, attachment mentions, page assets,
   * and the rendered-page cache of the page and of the pages linking to it.
   * A private page (#1456) is in none of them; a page that left the public
   * space, or was deleted or renamed, is taken out under its old name.
   *
   * A failure here is logged, not thrown: the page is already saved, and the
   * indexes are rebuilt by the reindex job. It is never silent.
   *
   * @returns the pages that linked to the old name, read before it left the
   *   link graph — what a rename rewrites (#1094)
   */
  private async reconcileSharedIndexes(change: {
    ctx: ActorContext;
    /** The page's name after the change; null when it was deleted. */
    name: string | null;
    uuid?: string;
    /** Its name before the change, when it existed. */
    previousName: string | null;
    content?: string;
    metadata?: Record<string, unknown>;
    /** Called with each step's name and how long it took in ms, failed or not (#1333). */
    onStep?: (what: string, ms: number) => void;
    /** A file record (#3275): `name` is its `files/{uuid}` key or its vault name, and only search is kept in step. */
    file?: boolean;
  }): Promise<string[]> {
    const rendering = this.engine.getManager<RenderingManager>('RenderingManager');
    const search = this.engine.getManager<SearchManager>('SearchManager');
    const attachments = this.engine.getManager<AttachmentManager>('AttachmentManager');
    const assets = this.engine.getManager<AssetManager>('AssetManager');
    const cache = this.engine.getManager<CacheManager>('CacheManager');
    const { name, previousName } = change;
    const isPublic = (n: string | null): n is string => n !== null && parsePrivatePageName(n) === null;
    const step = async (what: string, run: () => unknown): Promise<boolean> => {
      const began = performance.now();
      try {
        await run();
        return true;
      } catch (err) {
        logger.error(`[PageManager] Shared index step '${what}' failed after a page change: ${String(err)}`);
        return false;
      } finally {
        change.onStep?.(what, performance.now() - began);
      }
    };

    // #1458: a private page is in no shared index, and its own store's search
    // index is kept in step here — the one place a page write reconciles its
    // indexes, so a new save path cannot forget one and not the other.
    const storeIndexed = await step('store search', () => this.reconcileStoreSearch(change));

    // #3275: a file is in search and in no page index: no link graph, mentions,
    // assets or page render depends on it.
    if (change.file) {
      const shared = isPublic(name) ? name : null;
      // #3307: a deleted public file leaves the shared index under its old key.
      if (name === null && previousName !== null) {
        const index = isPublic(previousName) ? 'shared' : 'store';
        const removed = isPublic(previousName)
          ? Boolean(search) && await step('search remove', () => search?.removePageFromIndex(previousName))
          : storeIndexed;
        if (removed) logger.info('[PageManager] File record removed from the index', { uuid: change.uuid, index });
        else logger.warn('[PageManager] File record not removed from the index', { uuid: change.uuid, index });
        return [];
      }
      const index = shared === null ? 'store' : 'shared';
      const indexed = shared === null
        ? storeIndexed
        : Boolean(search) && await step('search', () => search?.updatePageInIndex(shared, { name: shared, content: change.content ?? '', metadata: change.metadata ?? {}, kind: 'file' }));
      if (indexed) logger.info('[PageManager] File record indexed', { uuid: change.uuid, index });
      else logger.warn('[PageManager] File record not indexed', { uuid: change.uuid, index });
      return [];
    }

    // #1388: a link to an encrypted vault holds a locked copy of each page it
    // covers, prepared while the vault is open. This save is such a moment.
    if (parsePrivatePageName(name ?? '') || parsePrivatePageName(previousName ?? '')) {
      await step('vault links', () => this.engine.getManager<ShareManager>('ShareManager')
        ?.refreshLockboxesForPage(change.ctx, { name, uuid: change.uuid, previousName }));
    }

    // #1839: a page's footnotes and comments go where it goes — into a vault,
    // out of one, between two — through both sides' store I/O, as its history
    // did. A rename in place moves nothing.
    if (name && previousName && name !== previousName && change.uuid) {
      const uuid = change.uuid;
      await step('footnotes move', () => this.engine.getManager<FootnoteManager>('FootnoteManager')
        ?.movePageFootnotes(uuid, previousName, name, change.ctx));
      await step('comments move', () => this.engine.getManager<CommentManager>('CommentManager')
        ?.movePageComments(uuid, previousName, name, change.ctx));
    }
    // #2454: the footnote reverse index follows a page that was created, restored, deleted or renamed;
    // a plain save changes no footnote file, so it needs no step.
    if (change.uuid && (name === null || previousName === null || name !== previousName)) {
      const uuid = change.uuid;
      await step('footnote index', () => this.engine.getManager<FootnoteManager>('FootnoteManager')
        ?.pageChanged({ uuid, name, previousName }));
    }
    // #1842: and so do the files it uses — before the mention sync below, so a
    // page made public finds its files in the shared pool.
    if (name && previousName && name !== previousName && change.content !== undefined) {
      const content = change.content;
      await step('attachments move', () => attachments?.movePageAttachments(previousName, name, content, change.ctx));
    }

    const referrers = new Set<string>();
    const previousReferrers = isPublic(previousName) ? (rendering?.getReferringPages(previousName) ?? []) : [];
    previousReferrers.forEach((r) => referrers.add(r));

    // Out under the old name: deleted, renamed, or moved into a store.
    if (isPublic(previousName) && previousName !== name) {
      await step('link graph remove', () => rendering?.removePageFromLinkGraph(previousName));
      await step('search remove', () => search?.removePageFromIndex(previousName));
    }

    // In under the new name — a public page only.
    if (isPublic(name) && change.content !== undefined) {
      const content = change.content;
      if (previousName !== name) await step('link graph add', () => rendering?.addPageToCache(name));
      await step('link graph', () => rendering?.updatePageInLinkGraph(name, content));
      await step('search', () => search?.updatePageInIndex(name, { name, content, metadata: change.metadata ?? {} }));
      await step('mentions', () => attachments?.syncPageMentions(name, content, change.ctx));
      await step('assets', () => assets?.syncPageAssets(name, content));
      (rendering?.getReferringPages(name) ?? []).forEach((r) => referrers.add(r));
    }

    // #1751: every cached render depends on page data (its own text, the pages
    // it links, lists or includes, their audiences), so one bump re-renders them.
    await step('page cache version', () => cache?.bump(PAGE_DATA_TOPIC));
    return previousReferrers;
  }

  // ── A private store's own saved search index (#1458) ──────────────────────
  //
  // A private page is in no shared index (#1456), so without this its owner
  // could not search their own pages at all. Each store keeps a saved search
  // index in its own folder, sealed when the store is (operator, 2026-09-22).
  // The door updates it after every private save and delete, the owner's
  // search reads it, and a store that has none gets one built from its pages.
  //
  // Everything below takes the caller's context and passes it to the provider,
  // which owns the store's bytes (Manager-SOT): a sealed store is reached only
  // through the key that context holds, and a locked one yields nothing.

  /** A private page's store's search index, after the page changed (#1458). */
  private async reconcileStoreSearch(change: {
    ctx: ActorContext;
    name: string | null;
    uuid?: string;
    previousName: string | null;
    content?: string;
    metadata?: Record<string, unknown>;
    /** True when the change is a file record's (#3308). */
    file?: boolean;
  }): Promise<void> {
    const provider = this.#provider;
    if (!provider) return;
    const was = parsePrivatePageName(change.previousName);
    const now = parsePrivatePageName(change.name);

    // Out of the store it was in: deleted, renamed, or moved to the public
    // space. A rename within one store replaces the document below, keyed by
    // uuid, so only a real move needs taking out.
    const movedStore = was && (!now || was.owner !== now.owner || was.store !== now.store);
    if (movedStore && change.uuid && provider.removeStoreSearchDocument) {
      await provider.removeStoreSearchDocument(change.ctx, was.owner, was.store, change.uuid);
    }

    if (!now || change.content === undefined || !provider.updateStoreSearchDocument) return;
    const metadata = change.metadata ?? {};
    const uuid = change.uuid ?? (typeof metadata.uuid === 'string' ? metadata.uuid : '');
    if (!uuid) return;
    await provider.updateStoreSearchDocument(change.ctx, now.owner, now.store, storeSearchDocument({
      uuid,
      title: typeof metadata.title === 'string' && metadata.title ? metadata.title : now.title,
      content: change.content,
      metadata,
      // #3308: the marker is the indexer's, from the file-save path alone; a page's front matter cannot set it.
      ...(change.file ? { kind: 'file' as const } : {})
    }));
  }

  /**
   * The requester's own private pages that match, from their stores' own
   * search indexes (#1458).
   *
   * Only the requester's own container is read: `mayActInPrivateContainer` is
   * the same rule the page gate applies, so no role reaches in and an admin
   * searching finds nothing of anyone else's. A store whose key this context
   * does not hold contributes nothing — a locked store simply yields no
   * matches, never a plaintext read.
   *
   * Each match carries the page's private NAME (`private/{owner}/{store}/{title}`),
   * so `pageUrl` builds a link that works.
   *
   * @param ctx - Who is searching (#1179) — never rebuilt, never defaulted
   * @param ask - The query, as {@link matchStoreSearch} reads it
   */
  async searchOwnPrivatePages(
    ctx: ActorContext,
    ask: StoreSearchQuery = {}
  ): Promise<Array<StoreSearchMatch & { name: string; owner: string; store: string }>> {
    if (!ctx) throw new Error('PageManager.searchOwnPrivatePages requires an ActorContext');
    const owner = ctx.username;
    const provider = this.#provider;
    if (!owner || !provider?.readStoreSearchDocuments || !provider.readablePrivateStores) return [];
    // A search is a read of the searcher's OWN container and nobody else's.
    if (!mayActInPrivateContainer(ctx, owner)) return [];

    return this.searchStoreIndexes(ctx, owner, [...(await provider.readablePrivateStores(owner, ctx)).keys()], ask);
  }

  /**
   * The pages of shared folders that match (#2125), from each folder's own
   * sealed search index, as a private store's are found. Only the folders
   * `ctx` may read: each is asked `shared-folder-read` here, whatever the
   * caller passed, and a folder it may not read gives nothing, not even a
   * count (decision 7). Folder pages are in no site-wide index.
   *
   * @param ctx - Who is searching (#1179)
   * @param folders - The folders to search, by name (SharedFolderManager's list)
   * @param ask - The query, as {@link matchStoreSearch} reads it
   */
  async searchSharedFolderPages(
    ctx: ActorContext,
    folders: readonly string[],
    ask: StoreSearchQuery = {}
  ): Promise<Array<StoreSearchMatch & { name: string; owner: string; store: string }>> {
    if (!ctx) throw new Error('PageManager.searchSharedFolderPages requires an ActorContext');
    const pdp = this.engine.getManager<VaultDecider>('PolicyDecisionPoint');
    const readable: string[] = [];
    for (const folder of folders) {
      if (await permitsInSharedFolder(pdp, ctx, 'page-read', folder)) readable.push(folder);
    }
    return this.searchStoreIndexes(ctx, SHARED_FOLDER_OWNER, readable, ask);
  }

  /** Matches from `owner`'s `stores`' own search indexes, read through `ctx`; a store that will not read gives none. */
  private async searchStoreIndexes(
    ctx: ActorContext,
    owner: string,
    stores: readonly string[],
    ask: StoreSearchQuery
  ): Promise<Array<StoreSearchMatch & { name: string; owner: string; store: string }>> {
    const provider = this.#provider;
    if (!provider?.readStoreSearchDocuments) return [];
    const out: Array<StoreSearchMatch & { name: string; owner: string; store: string }> = [];
    for (const store of stores) {
      try {
        const documents = await provider.readStoreSearchDocuments(ctx, owner, store);
        for (const match of matchStoreSearch(documents, ask)) {
          out.push({
            ...match,
            name: formatPrivatePageName(owner, store, match.document.title),
            owner,
            store
          });
        }
      } catch (err) {
        // A locked store, or an index that will not read: no matches from it.
        // #1461: the store is named, its pages are not.
        logger.debug(`[PageManager] No search index read for a store of ${owner}: ${String(err)}`);
      }
    }
    return out.sort((a, b) => b.score - a.score);
  }

  /**
   * Build a store's search index from its pages, replacing whatever is there.
   *
   * The repair for a lost or stale index, and what a store with none gets at
   * its first boot or unlock. The pages are read through this door with `ctx`,
   * so a sealed store is read with the owner's key and nothing reads a store
   * file from outside the provider.
   *
   * @param ctx - Whose reading and writing this is (#1179)
   * @param owner - Whose store
   * @param store - Which store
   * @returns How many documents the index now holds
   */
  async rebuildStoreSearchIndex(ctx: ActorContext, owner: string, store: string): Promise<number> {
    if (!ctx) throw new Error('PageManager.rebuildStoreSearchIndex requires an ActorContext');
    const provider = this.#provider;
    if (!provider?.writeStoreSearchDocuments || !provider.readablePrivateStores) return 0;
    const pages = (await provider.readablePrivateStores(owner, ctx)).get(store);
    // Absent means "cannot say" (#1457), not "empty": nothing is written for a
    // store this context cannot open.
    if (!pages) return 0;

    const documents: Record<string, StoreSearchDocument> = {};
    for (const ref of pages) {
      const pageName = formatPrivatePageName(owner, store, ref.title);
      const page = await this.getPage(pageName, ctx);
      if (!page) continue;
      documents[ref.uuid] = storeSearchDocument({
        uuid: ref.uuid,
        title: ref.title,
        content: page.content ?? '',
        metadata: page.metadata ?? {}
      });
    }
    // #3308: a vault's file records are in the store's index too, marked as files. The system
    // principal at boot holds no vault records and gets none here; its owner's unlock does.
    try {
      for (const entry of await this.getAllRecords(ctx, { owner, store }, 'file')) {
        if (!entry.metadata) continue;
        documents[entry.uuid] = this.storeFileDocument(entry.uuid, entry.metadata);
      }
    } catch (err) {
      logger.debug(`[PageManager] File records of a private store of ${owner} are not in its rebuilt search index: ${err instanceof Error ? err.message : String(err)}`);
    }
    await provider.writeStoreSearchDocuments(ctx, owner, store, documents);
    return Object.keys(documents).length;
  }

  /** A file record's document in its vault's search index, marked as a file (#3308). */
  private storeFileDocument(uuid: string, record: Record<string, unknown>): StoreSearchDocument {
    const data = fileSearchData({ ...record, uuid });
    const title = typeof data.metadata.title === 'string' && data.metadata.title ? data.metadata.title : uuid;
    return storeSearchDocument({ uuid, title, content: data.content, metadata: data.metadata, kind: 'file' });
  }

  /**
   * Mark the file documents of a store whose search index already exists (#3308), and remove one whose record is gone (#3307).
   *
   * An index saved before the marker existed holds a file's document with none, and a store
   * can hold a record with no document. The record ids come from the folder listing alone; a
   * record is read only when it has no document. Written once, and only when something
   * changed, so a second run writes nothing.
   *
   * @returns How many documents were marked, added or removed
   */
  private async reconcileStoreFileDocuments(ctx: ActorContext, owner: string, store: string): Promise<number> {
    const provider = this.#provider;
    if (!provider?.listFileRecordIds || !provider.readStoreSearchDocuments || !provider.writeStoreSearchDocuments) return 0;
    const ids = await provider.listFileRecordIds(owner, store);
    const documents = await provider.readStoreSearchDocuments(ctx, owner, store);
    let changed = 0;
    // #3307: a file document whose record is gone (a delete that failed to reach the index) is removed; listing only.
    const held = new Set(ids);
    for (const [id, document] of Object.entries(documents)) {
      if (document.kind === 'file' && !held.has(id)) {
        delete documents[id];
        changed++;
      }
    }
    for (const id of ids) {
      const document = documents[id];
      if (document) {
        if (document.kind !== 'file') { document.kind = 'file'; changed++; }
        continue;
      }
      const record = await provider.getFileRecordMetadata?.(id, ctx, { owner, store }).catch(() => null);
      if (!record) {
        logger.debug(`[PageManager] A file record of a private store of ${owner} has no search document and this context cannot read it`);
        continue;
      }
      documents[id] = this.storeFileDocument(id, record);
      changed++;
    }
    if (changed > 0) await provider.writeStoreSearchDocuments(ctx, owner, store, documents);
    return changed;
  }

  /**
   * Give every readable store that has no search index one, built from its
   * pages (#1458).
   *
   * A store with an index is left alone, so this is cheap at every boot and
   * every unlock; a store whose index was lost gets it back. That the file is
   * missing IS the marker — unlike the link migration (#1457), which had to
   * record that it ran because its result is indistinguishable from never
   * having run, an absent index says plainly that one is needed.
   *
   * Only the stores `ctx` can open are visited: the system principal reaches
   * the unencrypted ones at boot, the owner's own session reaches their sealed
   * ones at unlock. One store's failure never stops the others.
   *
   * @param ctx - Whose reading and writing this is (#1179)
   * @param owner - One user's stores, or every readable store when omitted
   * @returns How many stores were given an index
   */
  async buildMissingStoreSearchIndexes(ctx: ActorContext, owner?: string): Promise<number> {
    if (!ctx) throw new Error('PageManager.buildMissingStoreSearchIndexes requires an ActorContext');
    const provider = this.#provider;
    if (!provider?.hasStoreSearchIndex || !provider.listPrivateStorePages) return 0;

    // The stores this context can open, by owner — an empty store counts, so
    // the walk is over the stores, not over the pages in them.
    const stores = new Map<string, { owner: string; store: string }>();
    for (const page of await provider.listPrivateStorePages(ctx, owner)) {
      stores.set(`${page.owner}/${page.store}`, { owner: page.owner, store: page.store });
    }

    let built = 0;
    for (const { owner: storeOwner, store } of stores.values()) {
      try {
        if (await provider.hasStoreSearchIndex(storeOwner, store)) {
          const marked = await this.reconcileStoreFileDocuments(ctx, storeOwner, store);
          if (marked > 0) logger.info(`[PageManager] Reconciled ${marked} file document(s) in the search index of a private store of ${storeOwner} (#3308, #3307)`);
          continue;
        }
        const documents = await this.rebuildStoreSearchIndex(ctx, storeOwner, store);
        built++;
        // #1461: the store is named, the pages in it are only counted.
        logger.info(`[PageManager] Built a search index of ${documents} page(s) for a private store of ${storeOwner} (#1458)`);
      } catch (err) {
        logger.warn(`[PageManager] Could not build a search index for a private store of ${storeOwner}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return built;
  }

  /**
   * Build the missing search indexes of the unencrypted stores, at boot.
   *
   * Best-effort: a failure is logged and never blocks start-up. An encrypted
   * store is not readable here — it gets its index at its owner's unlock, the
   * same split the link migration uses (#1457).
   */
  async buildStoreSearchIndexesAtBoot(): Promise<void> {
    const ctx = systemContext(
      this.engine,
      'per-store search index at boot (#1458) — build the missing search index of each unencrypted private store'
    );
    try {
      await this.buildMissingStoreSearchIndexes(ctx);
    } catch (err) {
      logger.warn(`[PageManager] Private-store search indexes were not built at boot: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Whether a page may go into an index that every reader of this process or
   * its disk shares — the search index, the page-assets index, the link graph
   * and the known-page-name list (#1419).
   *
   * Such an index is built as the anonymous subject (docs/planning/
   * private-stores.md, Context): the question is asked with that subject
   * stated, not with a default. A private page never qualifies (#1456): it
   * is listed only in its own store's indexes, encrypted or not.
   */
  isSharedIndexable(identifier: string): boolean {
    // #3275: a public file's `files/{uuid}` key; a page holding that name never takes its place.
    // #3307: and it needs a record behind it, so a document whose record is gone is not indexable.
    const fileUuid = fileUuidOfSearchKey(identifier);
    if (fileUuid) return this.publicFileRecordExists(fileUuid) && !this.pageExists(identifier, ANONYMOUS_SUBJECT);
    // #1456: a private page is in no shared index, whether or not its store is sealed.
    return parsePrivatePageName(identifier) === null && this.pageExists(identifier, ANONYMOUS_SUBJECT);
  }

  /** Whether a public file record with this id exists (#3307). Synchronous and in memory, and asked of no reader: who may open it is the page walk's. */
  publicFileRecordExists(uuid: string): boolean {
    return this.#provider?.hasPublicFileRecord?.(uuid) ?? false;
  }

  /**
   * Every public file record as the shared search index holds it (#3275): its `files/{uuid}` key
   * and its page data. Like `getAllPages`, for building the index, with no reader: a search hit
   * is cut by `filterPagesFor`. A vault's files are in its own store's index, never here.
   */
  async listSharedFileSearchData(): Promise<Array<{ name: string; content: string; metadata: Record<string, unknown> }>> {
    const all = (await this.#provider?.getAllRecords?.(ANONYMOUS_SUBJECT)) ?? [];
    return all
      .filter((entry) => entry.kind === 'file' && entry.metadata)
      .map((entry) => ({ name: fileSearchKey(entry.uuid), ...fileSearchData({ ...entry.metadata, uuid: entry.uuid }) }));
  }

  /**
   * Check if page exists
   *
   * Fast existence check without loading page content.
   *
   * @param {string} identifier - Page UUID, title, or slug
   * @returns {boolean} True if page exists
   *
   * @example
   * if (pageManager.pageExists('Main')) {
   *   console.log('Main page exists');
   * }
   */
  pageExists(identifier: string, ctx: ActorContext): boolean {
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    return this.#provider.pageExists(identifier, ctx);
  }

  /**
   * The uuid of the page that holds `name` as its title, or as its slug (#2140).
   *
   * Whether a name is taken — the uniqueness question a save and the shipped
   * pages screen ask. An exact match, ignoring case, by the store's own rule
   * (the provider's `uuidHoldingName`); never the plural or fuzzy matching
   * `getPage` does for links, so "Reviews" is not held by "review".
   *
   * @param field - Which name: 'title' or 'slug'
   * @param name - The title or slug
   * @param ctx - Who is asking
   * @returns The holder's uuid, or null when no page holds it
   */
  uuidHoldingName(field: 'title' | 'slug', name: string, ctx: ActorContext): string | null {
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    return this.#provider.uuidHoldingName(field, name, ctx);
  }

  /**
   * The private titles `ctx` can see in `owner`'s stores, by store id (#1457).
   *
   * For the one question a `[store/Title]` link asks while a PRIVATE page is
   * rendered: is that page there? A private page's HTML is never cached for
   * sharing (`isSharedIndexable` is false for every private name), so its
   * links may be answered for the reader in front of them.
   *
   * A store `ctx` cannot open is absent from the map, not empty: the caller
   * must render "cannot say" as it renders for everyone, never as a missing
   * page. Titles are folded to lower case, which is how a store index matches
   * them, so a caller compares folded.
   *
   * @param owner - Whose stores
   * @param ctx - Whose reading this is (#1179) — never rebuilt, never defaulted
   */
  async readablePrivateTitles(owner: string, ctx: ActorContext): Promise<Map<string, Set<string>>> {
    if (!ctx) throw new Error('PageManager.readablePrivateTitles requires an ActorContext');
    const titles = new Map<string, Set<string>>();
    if (!owner || !this.#provider?.readablePrivateStores) return titles;
    for (const [store, pages] of await this.#provider.readablePrivateStores(owner, ctx)) {
      titles.set(store, new Set(pages.map((page) => page.title.toLowerCase())));
    }
    return titles;
  }

  /**
   * Whether a page uuid is in the trash (#1403).
   *
   * A seed of shipped pages must treat a trashed uuid as deliberately removed,
   * not missing. `pageExists` sees live pages only. A provider without soft
   * delete has no trash, so this is false there.
   *
   * @param uuid - Page UUID
   * @param _ctx - Who is asking
   * @returns True if the uuid has a trash entry
   */
  isPageDeleted(uuid: string, _ctx: ActorContext): boolean {
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    return this.#provider.isPageDeleted?.(uuid) ?? false;
  }

  /**
   * Get all page titles
   *
   * Returns a sorted list of all page titles in the wiki.
   *
   * @async
   * @returns {Promise<string[]>} Sorted array of page titles
   *
   * @example
   * const pages = await pageManager.getAllPages();
   * console.log('Total pages:', pages.length);
   */
  async getAllPages(): Promise<string[]> {
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    return this.#provider.getAllPages();
  }

  /**
   * Every public page with its uuid, by name: for the footnote reverse index
   * (#2454, R6), which opens each page's footnote file by `{ name, uuid }`.
   * No content, no metadata, and no vault page (a vault page's name is never
   * listed). Says nothing about who may see a page: the caller asks
   * `filterPagesFor` as the reader.
   */
  async listPageRefs(): Promise<Array<{ name: string; uuid: string }>> {
    if (!this.#provider) return [];
    return (await this.#provider.getAllPageInfo())
      .filter((info) => info.uuid && !parsePrivatePageName(info.title))
      .map((info) => ({ name: info.title, uuid: info.uuid }));
  }

  /**
   * The pages `subject` may perform `action` on — the door for anything that
   * lists pages to a reader (#1219, guiding-framework rule 10).
   *
   * A title is content: a private page named for what it holds discloses by
   * appearing in a list. `getAllPages()` above is the unfiltered index and
   * stays for callers with no reader — indexing, link graphs, jobs, and admin
   * surfaces already gated by `admin-system`. Anything rendered to a request
   * goes through here, so the listing and `canAccess` are the same evaluator
   * (`PolicyInformationPoint.filterAccessiblePages`). Without an PolicyInformationPoint nothing is
   * listed — never the unfiltered index by accident.
   *
   * @param subject - The reader's own context, forwarded (viaToken / viaShare ride on it)
   * @param action  - Legacy verb (`view`, `edit`) or policy action; default `view`
   */
  async listPagesFor(subject: PermissionSubject | null | undefined, action: string = 'view'): Promise<string[]> {
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    const acl = this.engine.getManager<{
      filterAccessiblePages(subject: PermissionSubject | null | undefined, action: string, candidates: Array<{ title: string; metadata: PageFrontmatter | null }>): Promise<string[]>;
        }>('PolicyInformationPoint');
    if (!acl) {
      logger.warn('[PageManager] listPagesFor: PolicyInformationPoint unavailable — listing nothing');
      return [];
    }
    const infos = await this.#provider.getAllPageInfo();
    const titles = await acl.filterAccessiblePages(subject, action, infos.map((i) => ({ title: i.title, metadata: i.metadata ?? null })));
    return titles.sort((a, b) => a.localeCompare(b));
  }

  /**
   * Which of these named pages may `subject` perform `action` on — the
   * {@link listPagesFor} door for a list someone else found: search hits
   * (#1962), whatever index they came from.
   *
   * Each name is resolved as `/view/<name>` resolves it, and the batch is
   * decided by `PolicyInformationPoint.filterAccessiblePages`, so a hit is
   * kept exactly when its reader may open the page. A name that resolves to
   * no page (a ghost in the index) is dropped. Order is preserved; no log line
   * or audit record per page. Without a PolicyInformationPoint nothing is kept.
   *
   * @param subject - The reader's own context, forwarded
   * @param names   - Page names, as the index holds them
   * @param action  - Legacy verb (`view`, `edit`) or policy action; default `view`
   */
  async filterPagesFor(subject: ActorContext | PermissionSubject | null | undefined, names: readonly string[], action: string = 'view'): Promise<string[]> {
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    if (names.length === 0) return [];
    const acl = this.engine.getManager<{
      filterAccessiblePages(subject: PermissionSubject | null | undefined, action: string, candidates: Array<{ title: string; metadata: PageFrontmatter | null }>): Promise<string[]>;
        }>('PolicyInformationPoint');
    if (!acl) {
      logger.warn('[PageManager] filterPagesFor: PolicyInformationPoint unavailable — keeping nothing');
      return [];
    }
    const provider = this.#provider;
    const asReader = subject ?? ANONYMOUS_SUBJECT;
    // #3275: a `files/{uuid}` name is a public file record, walked as one (#3274), never as a page.
    const fileNames = names.filter((name) => fileUuidOfSearchKey(name) !== null);
    const pageNames = fileNames.length === 0 ? names : names.filter((name) => fileUuidOfSearchKey(name) === null);
    // A few reads at a time: a long list of names must not open every page at once.
    const candidates: Array<{ title: string; metadata: PageFrontmatter | null }> = [];
    for (let i = 0; i < pageNames.length; i += FILTER_PAGES_BATCH) {
      candidates.push(...await Promise.all(pageNames.slice(i, i + FILTER_PAGES_BATCH).map(async (title) => ({
        title,
        metadata: await provider.getPageMetadata(title, asReader).catch(() => null)
      }))));
    }
    const pages = candidates.length === 0 ? [] : await acl.filterAccessiblePages(subject as PermissionSubject | null | undefined, action, candidates);
    if (fileNames.length === 0) return pages;
    const verb = action === 'view' || action === 'edit' || action === 'delete' ? action : null;
    const files = new Set<string>();
    for (let i = 0; i < fileNames.length; i += FILTER_PAGES_BATCH) {
      const batch = fileNames.slice(i, i + FILTER_PAGES_BATCH);
      const allowed = await Promise.all(batch.map(async (name) => {
        if (verb === null) return false;
        try {
          const found = await this.locateFileRecord(fileUuidOfSearchKey(name) as string, asReader, undefined, false);
          return found !== null && await this.decideFileRecord(found.metadata, undefined, verb, asReader, false);
        } catch {
          return false;
        }
      }));
      batch.forEach((name, j) => { if (allowed[j]) files.add(name); });
    }
    const kept = new Set(pages);
    return names.filter((name) => kept.has(name) || files.has(name));
  }

  /**
   * The `addon:<slug>` entries on a page that can match nobody (#1964): the
   * slugs it names in `audience` or `access` that are not a loaded per-person
   * add-on. Such an entry still decides — it refuses everyone it would have
   * let in — so the author is told.
   *
   * @param metadata - The page's frontmatter
   * @returns The slugs, in the order the page names them
   */
  unmatchableAddonAudience(metadata: Partial<PageFrontmatter> | null | undefined): string[] {
    const named = addonAudienceSlugs(metadata);
    if (named.length === 0) return [];
    const perPerson = new Set(this.engine.getManager<{ perPersonAddons?(): string[] }>('AddonsManager')?.perPersonAddons?.() ?? []);
    return named.filter((slug) => !perPerson.has(slug));
  }

  /** Warn, naming the page and each slug, about {@link unmatchableAddonAudience}. */
  private warnUnmatchableAddonAudience(pageName: string, metadata: Partial<PageFrontmatter> | null | undefined): string[] {
    const slugs = this.unmatchableAddonAudience(metadata);
    for (const slug of slugs) {
      logger.warn(`[PageManager] Page ${nameForLog(pageName, metadata)} names 'addon:${slug}' in its audience, which matches nobody: ` +
        `no per-person add-on '${slug}' is loaded on this site (#1964)`);
    }
    return slugs;
  }

  /** Pages whose `access:` limit no longer applies (#2269), by uuid (name when it has none). */
  private readonly legacyAccessPages = new Map<string, { title: string; limits: AccessLimits; hidden: boolean }>();

  /**
   * Note, or forget, one page's leftover `access:` limit (#2269).
   *
   * A page in a shared folder is skipped: its container decided who is there
   * and `access:` was never read on it. A private page, one in a person's
   * vault included (#2509), is counted but its title is not shown, as it is
   * kept out of the log.
   */
  private async noteLegacyAccess(title: string, uuid: string | undefined, metadata: Partial<PageFrontmatter> | null | undefined, shipped?: boolean): Promise<void> {
    const key = uuid || title;
    const defaultCategory = this.engine.getManager<{ getDefaultSystemCategory?: () => string }>('ValidationManager')?.getDefaultSystemCategory?.();
    const limits = inSharedFolder(title) || metadata?.access === undefined ? null
      : limitsLeftByUpgrade(metadata, shipped ?? (uuid ? await this.isShippedPageCopy(uuid) : false), defaultCategory);
    // The same test the sitemap uses: a flag written as the string 'true' is private too; a page in a person's vault is always private (#2509).
    const priv = (metadata as { private?: unknown } | null | undefined)?.private;
    if (limits) this.legacyAccessPages.set(key, { title, limits, hidden: priv === true || priv === 'true' || vaultOwnerOf(title) !== null });
    else this.legacyAccessPages.delete(key);
  }

  /**
   * The leftover-limit notice for Admin → needs attention (#2269), read live
   * each time the dashboard draws, so it has no status slot to share: a vault
   * outage, an authorship report or a save cannot replace it, and it cannot
   * replace them. Empty when no page is listed. `Engine.getDegradedManagers`
   * reads every manager's list.
   */
  getAttentionItems(): ManagerStatus[] {
    return [...this.convertedAccessItems(), ...this.leftoverAccessItems()];
  }

  /** The leftover limits start-up could not convert (#2269). */
  private leftoverAccessItems(): ManagerStatus[] {
    const total = this.legacyAccessPages.size;
    if (total === 0) return [];
    const one = total === 1;
    const named = [...this.legacyAccessPages.values()].filter((p) => !p.hidden).sort((a, b) => a.title.localeCompare(b.title));
    const open = named.length > 0
      ? `Open ${named.length === 1 ? 'the page' : 'each page'} named below and set its Audience or Author Lock to limit it again, or ask whoever runs the server to add an access rule.`
      : 'Ask whoever runs the server to add an access rule.';
    const reason = `${total} ${one ? 'page has' : 'pages have'} a limit on who can use ${one ? 'it' : 'them'} that the site no longer applies, so ${one ? 'it follows' : 'they follow'} the site's access rules instead. ${open}`;
    const words = (limits: AccessLimits): string => (limits.length > 1 ? `${limits.slice(0, -1).join(', ')} and ${limits[limits.length - 1]}` : limits[0]);
    const listed = named.slice(0, LEGACY_ACCESS_LIST_MAX);
    const details = listed.map(({ title, limits }) => `${clipText(title)}: limited who could ${words(limits)} it`);
    const detailLinks: Array<string | undefined> = listed.map(({ title }) => `/view/${encodeURIComponent(title)}`);
    const more = named.length - details.length;
    if (more > 0) details.push(`and ${more} more ${more === 1 ? 'page' : 'pages'}`);
    const hidden = total - named.length;
    if (hidden > 0) details.push(`${hidden} private ${hidden === 1 ? 'page' : 'pages'} (not named here), each limited who could use ${hidden === 1 ? 'it' : 'them'}. When its owner signs in, the update moves the limit to an Author Lock where that limits the same people; for any other, ask the page's owner to open it and set its Audience or Author Lock to limit it again.`);
    return [{ state: 'degraded', kind: 'attention', reason, details, detailLinks }];
  }

  /** Pages whose `access:` the start-up conversion replaced (#2466), for the needs-attention entry. */
  private readonly legacyAccessConverted: Array<{ title: string; replacement: Replacement }> = [];

  /** The conversion's notice (#2466): what it changed, in plain words, with a count and the page names. */
  private convertedAccessItems(): ManagerStatus[] {
    return [...this.convertedPublicItems(), ...this.convertedPrivateItems()];
  }

  /** The private pages whose limit was moved when their owners signed in (#2466): counted, never named. */
  private convertedPrivateItems(): ManagerStatus[] {
    const count = this.legacyAccessPrivateConverted;
    if (count === 0) return [];
    const one = count === 1;
    return [{
      state: 'degraded',
      kind: 'attention',
      reason: `When their owners signed in, the update moved the old access limit on ${count} private ${one ? 'page to its' : 'pages to their'} Author Lock. The old ${one ? 'limit' : 'limits'} had stopped applying, so this is a change: only ${one ? 'its author' : 'their authors'} and administrators can change ${one ? 'it' : 'them'} now. Nothing else on ${one ? 'it' : 'them'} changed.`,
      details: []
    }];
  }

  /** The pages the start-up conversion changed (#2466). */
  private convertedPublicItems(): ManagerStatus[] {
    const all = this.legacyAccessConverted;
    if (all.length === 0) return [];
    const one = all.length === 1;
    const named = [...all].sort((a, b) => a.title.localeCompare(b.title));
    const listed = named.slice(0, LEGACY_ACCESS_LIST_MAX);
    const details = listed.map(({ title }) => `${clipText(title)}: now has an Author Lock, so only its author and administrators can change it`);
    const detailLinks: Array<string | undefined> = listed.map(({ title }) => `/view/${encodeURIComponent(title)}`);
    const more = named.length - details.length;
    if (more > 0) details.push(`and ${more} more ${more === 1 ? 'page' : 'pages'}`);
    return [{
      state: 'degraded',
      kind: 'attention',
      reason: `The update moved the old access limit on ${all.length} ${one ? 'page to its' : 'pages to their'} Author Lock. The old ${one ? 'limit' : 'limits'} had stopped applying, so this is a change: only ${one ? 'its author' : 'their authors'} and administrators can change ${one ? 'it' : 'them'} now. Nothing else on ${one ? 'it' : 'them'} changed.`,
      details,
      detailLinks
    }];
  }

  /**
   * Whether the account a page's `author` names holds `admin-system`, asked of
   * the policies. False only when the answer is no (the author is not a known
   * account, or does not hold it); throws {@link CouldNotTellError} when a
   * lookup failed, so the page is tried again rather than left as final.
   */
  private async authorHoldsAdmin(author: string): Promise<boolean> {
    const identities = this.engine.getManager<IdentityManager>('IdentityManager');
    const pdp = this.engine.getManager<{ permits?: unknown }>('PolicyDecisionPoint');
    if (!identities || typeof pdp?.permits !== 'function') throw new CouldNotTellError('whether a page author is an administrator: the account and access managers are not ready');
    try {
      const ctx = systemContext(this.engine, 'tell whether a page author is an administrator (#2466)');
      const username = await identities.usernameOf(ctx, author, { strict: true });
      if (!username) return false;
      // The system's own account is not a page author who holds a permission.
      if (this.engine.getManager<PolicyInformationPoint>('PolicyInformationPoint')?.isSystemPrincipal(username) === true) return false;
      // The role store answering "none" is a "no"; the role store failing is not (#2509). The
      // permission check below swallows a failed role lookup as no roles, so the lookup is made
      // strictly here first. A failure in the instant between the two still reads as no, which
      // never adds a lock.
      await this.engine.getManager<RoleManager>('RoleManager')?.resolveUserRoles(ctx, username, { strict: true });
      // Asked of the policies as a request by that account would be, with its roles
      // resolved now from the role store: a user record carries no `roles` field (#2509).
      // An unknown or inactive account resolves to a visitor, who does not hold it.
      return await subjectMayDo(this.engine, jobContextForOwner(username, 'tell whether a page author is an administrator (#2509)'), 'admin-system');
    } catch (err) {
      throw new CouldNotTellError(`whether a page author is an administrator (${failureForLog(err)})`);
    }
  }

  /**
   * Whether the account a page's `author` refers to is `username` (#2509). False
   * when the author is anyone else or nobody known; throws {@link CouldNotTellError}
   * when the identity store could not answer, so the page is tried again.
   */
  private async authorIs(author: string, username: string): Promise<boolean> {
    try {
      return (await this.authorUsername(author, true)) === username;
    } catch (err) {
      throw new CouldNotTellError(`whose a vault page is (${failureForLog(err)})`);
    }
  }

  /**
   * Move one page's old `access:` to its Author Lock, as `ctx` (#2466): the
   * system's at start-up, or the signed-in owner's ({@link convertLegacyAccessOnSignIn}).
   * The page is read, judged, copied to `backups` and saved while holding its
   * write lock, so a save made meanwhile is never written over; the save goes
   * through the door, so `ctx`'s own permissions decide it. Throws when the
   * copy or the save fails, with no copy left while the file is as it was.
   *
   * @param info - The page as listed; it must carry a uuid, which the lock is keyed on
   * @returns The replacement made, `'no-match'` when none is exact (final), or
   *   `'changed'` when the page is not what was listed any more, or a lookup
   *   needed to judge it failed (try again later)
   */
  private async rewriteLegacyAccess(
    info: { title: string; uuid?: string; filePath: string; metadata?: Partial<PageFrontmatter> | null },
    site: SiteFacts,
    ctx: ActorContext,
    backups: string
  ): Promise<Replacement | 'no-match' | 'changed'> {
    try {
      return await this.rewriteLegacyAccessJudged(info, site, ctx, backups);
    } catch (err) {
      if (!(err instanceof CouldNotTellError)) throw err;
      // Not a "no": the page is tried again later. The page is not named, it may be private.
      logger.warn(`[PageManager] An old access limit could not be judged now, so its page is left as it is and tried again later: ${err.message}`);
      return 'changed';
    }
  }

  private async rewriteLegacyAccessJudged(
    info: { title: string; uuid?: string; filePath: string; metadata?: Partial<PageFrontmatter> | null },
    site: SiteFacts,
    ctx: ActorContext,
    backups: string
  ): Promise<Replacement | 'no-match' | 'changed'> {
    const uuid = info.uuid;
    if (!uuid) return 'no-match';
    // A page in a vault is the vault owner's by its path: the owner must be its author (#2509).
    const vaultOwner = vaultOwnerOf(info.title);
    if (!await exactReplacement(info.metadata, site, vaultOwner)) return 'no-match';
    // Read, compared, copied and saved as one step, so a save made meanwhile is never written over.
    const fresh = await this.pageWrite(uuid, async () => {
      // The file's bytes, not its text: a page in an encrypted vault is stored sealed, and its copy is those sealed bytes, which the vault's key opens again. Nothing of the page is written in the clear outside its vault (#2514).
      const text = await fse.readFile(info.filePath);
      const page = await this.getPage(info.title, ctx);
      // The page is read again so the replacement is judged on what is stored now, and it must be the page whose file is copied.
      const now = page ? await exactReplacement(page.metadata, site, vaultOwner) : null;
      if (!page || !now || page.uuid !== uuid) return null;
      // The file is unchanged since it was copied, so the copy is what the save overwrites.
      if (!(await fse.readFile(info.filePath)).equals(text)) return null;
      const copy = backUpBeforeRewrite(backups, `${uuid}.md`, text);
      try {
        await this.savePage(info.title, page.content ?? '', withReplacement({ ...page.metadata }, now), ctx, {
          preserveLastModified: true,
          preserveEditor: true,
          writeLockHeld: true
        });
      } catch (err) {
        // The copy is dropped only while the file is still as it was: a page that fails every start would add one each time, but once the file was rewritten the copy is the only original.
        const unchanged = await fse.readFile(info.filePath).then((now) => now.equals(text), () => false);
        if (unchanged) {
          fse.removeSync(copy);
          throw err;
        }
        // The file now holds the Author Lock, so the page is converted; the copy is kept, and the error is logged.
        logger.warn(`[PageManager] A page (${upgradeNameForLog(info.title, { ...page.metadata, uuid })}) was rewritten, but its save then reported an error (${failureForLog(err)}); the file as it was is kept at ${clipText(copy)}`);
      }
      return now;
    });
    return fresh ?? 'changed';
  }

  /**
   * The pages in people's vaults, listed with what the upgrade clean-up of old
   * `access:` limits reads (#2514). The provider's page list leaves the vaults
   * folder out, so a pass that lists with it alone never meets a vault page.
   * Each is named by its path, as the passes expect, and listed only as `ctx`
   * may read it: one owner's vaults when `owner` is given, so the owner's own
   * and no one else's. A vault `ctx` cannot open (a closed encrypted vault, a
   * damaged index) or a page that cannot be read is left out and counted in
   * `unreadable`: a count only, never a page's name or path.
   */
  private async vaultPageInfos(ctx: ActorContext, owner?: string): Promise<{ pages: Array<{ title: string; uuid: string; filePath: string; metadata: Partial<PageFrontmatter> }>; unreadable: number }> {
    return await this.#provider?.listPrivateStorePageInfo?.(ctx, owner) ?? { pages: [], unreadable: 0 };
  }

  /** The site's facts the conversion judges a page by: who the administrators are, and whether a page's author is one. */
  private legacyAccessSite(): SiteFacts {
    const policies = this.engine.getManager<{ policies?(): unknown }>('PolicyDecisionPoint')?.policies?.();
    // No rules at all means they are not loaded yet, which is not the same as rules that do not make administrators the `admin` role.
    const loaded = Array.isArray(policies) && policies.length > 0;
    return { adminsAreRoleAdmin: loaded ? adminsAreRoleAdmin(policies) : null, authorHoldsAdmin: (author: string) => this.authorHoldsAdmin(author), authorIs: (author: string, username: string) => this.authorIs(author, username) };
  }

  /** The people the sign-in clean-up has finished with (#2466), read from the data folder on first use. */
  private signInDone: Set<string> | null = null;
  /** The people whose clean-up is running now, so two sign-ins at once do not both run it. */
  private readonly signInRunning = new Set<string>();
  /** True when the record of who is done could not be read: it is then never written over. */
  private signInRecordKept = false;
  /** Private pages the sign-in clean-up converted since start, counted and never named. */
  private legacyAccessPrivateConverted = 0;

  /**
   * After a person signs in (#2466): move the old `access:` limit on their own
   * private pages to an Author Lock, by the same exact-match rules as
   * start-up ({@link exactReplacement}), with a copy first. Start-up never
   * touches a private page, because the system may not write one; this runs
   * as `subject`, the person who signed in, so each read and save is decided
   * by their own permissions, and it looks only at private pages whose author
   * they are. A page their permissions refuse, or that fails, is left as it is.
   *
   * Once per person: when every page was dealt with (converted, or no exact
   * match, which is final) the person is recorded as done in the data folder
   * and never scanned again; a page that failed or changed meanwhile leaves
   * them to be tried at the next sign-in. Never throws. The caller starts it
   * after the sign-in is complete and does not wait for it.
   *
   * @param subject - The person who signed in, as their own permissions see them
   * @returns How many private pages were converted, and how many are left with a limit
   */
  async convertLegacyAccessOnSignIn(subject: ActorContext): Promise<{ converted: number; left: number }> {
    let converted = 0;
    let left = 0;
    const username = subject.username;
    const pip = this.engine.getManager<PolicyInformationPoint>('PolicyInformationPoint');
    // Only a signed-in person, as themselves: never a job, a token, a share or the system principal.
    if (!username || isJobContext(subject) || subject.isAuthenticated !== true || pip?.isSystemPrincipal(username) !== false) return { converted, left };
    if (subject.viaToken || subject.viaShare || subject.viaProxy) return { converted, left };
    if (this.signInRunning.has(username)) return { converted, left };
    this.signInRunning.add(username);
    try {
      const provider = this.#provider;
      const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
      if (!provider || !configManager) return { converted, left };
      const dataFolder = configManager.getInstanceDataFolder();
      if (!this.signInDone) {
        const read = readSignInDone(dataFolder);
        // A record that is there but cannot be read is kept as it is: writing it would drop the other people's entries.
        this.signInRecordKept = read === null;
        if (read === null) logger.warn('[PageManager] The record of whose private pages were checked at sign-in (upgrade-signin-done.json) cannot be read, so it is left as it is and not updated; each person is checked again at their next start. Fix or remove the file to stop that.');
        this.signInDone = read ?? new Set();
      }
      if (this.signInDone.has(username)) return { converted, left };
      // An identity store that cannot answer cannot say whose pages are whose: try again at the next sign-in.
      const identities = this.engine.getManager<IdentityManager>('IdentityManager');
      if (typeof identities?.canAnswer === 'function' && !identities.canAnswer()) return { converted, left };
      const site = this.legacyAccessSite();
      const record = await this.loadSeededRecord();
      const defaultCategory = this.engine.getManager<{ getDefaultSystemCategory?: () => string }>('ValidationManager')?.getDefaultSystemCategory?.();
      const backups = path.join(dataFolder, 'upgrade-backups');
      let finished = true;
      // The page list leaves the vaults out (#2514): the person's own vaults are listed beside it.
      const vaults = await this.vaultPageInfos(subject, username);
      // A vault that is closed to them now (their key is not held at this sign-in, as after a passkey or single sign-on), or damaged, was not looked at: they are not done, and the next sign-in or unlock tries again.
      if (vaults.unreadable > 0) finished = false;
      for (const info of [...await provider.getAllPageInfo(), ...vaults.pages]) {
        if (info.metadata?.access === undefined || inSharedFolder(info.title)) continue;
        const vaultOwner = vaultOwnerOf(info.title);
        const priv = (info.metadata as { private?: unknown }).private;
        // A page in a vault is private by where it is (#2509); any other is private by its flag.
        if (vaultOwner === null && priv !== true && priv !== 'true') continue;
        if (!limitsLeftByUpgrade(info.metadata, Boolean(info.uuid) && record.hasUuid(info.uuid), defaultCategory)) continue;
        if (vaultOwner !== null) {
          // Their own: the vault is theirs.
          if (vaultOwner !== username) continue;
        } else {
          // Their own: the page's author is the person who signed in.
          let authorName: string | null;
          try {
            authorName = await this.authorUsername(info.metadata.author, true);
          } catch (err) {
            // Could not look: not "someone else's page". Tried again at their next sign-in; the next page is still looked at.
            finished = false;
            logger.warn(`[PageManager] Could not tell whose a private page is at sign-in, so it is tried again at the next sign-in: ${failureForLog(err)}`);
            continue;
          }
          if (authorName !== username) continue;
        }
        if (!info.uuid) { left++; continue; }
        try {
          const fresh = await this.rewriteLegacyAccess(info, site, subject, backups);
          if (fresh === 'changed') { left++; finished = false; continue; }
          if (fresh === 'no-match') { left++; continue; }
          this.legacyAccessPrivateConverted++;
          this.legacyAccessPages.delete(info.uuid);
          converted++;
          logger.info(`[PageManager] Moved the old access limit on ${upgradeNameForLog(info.title, info.metadata)} to its Author Lock when its owner signed in; the file as it was is saved in the upgrade backups`);
        } catch (err) {
          left++;
          finished = false;
          // A private page is never named, and the error's message can carry its title: only its class is logged.
          logger.warn(`[PageManager] The old access limit on ${upgradeNameForLog(info.title, info.metadata)} could not be moved, so it is left as it is and tried at the owner's next sign-in: ${failureForLog(err)}`);
        }
      }
      if (finished) {
        this.signInDone.add(username);
        try {
          if (!this.signInRecordKept) writeSignInDone(dataFolder, this.signInDone);
        } catch (err) {
          logger.warn(`[PageManager] Could not record that a person's private pages were checked, so they are checked again at the next start: ${failureForLog(err)}`);
        }
      }
    } catch (err) {
      logger.warn(`[PageManager] Old access limits on private pages were not converted at sign-in: ${failureForLog(err)}`);
    } finally {
      this.signInRunning.delete(username);
    }
    if (converted > 0 || left > 0) logger.info(`[PageManager] Old access limits on a person's private pages at sign-in: ${converted} moved to an Author Lock, ${left} left as they are`);
    return { converted, left };
  }

  /**
   * At start-up, once required pages are seeded (#2466): move a page's old
   * `access:` limit to its Author Lock, but only where that limits
   * exactly the people the old limit did ({@link exactReplacement}). Any other
   * page is left as it is and stays in the needs-attention list. Each page is
   * saved through the door with its last-modified and editor kept, after a copy
   * of its file as it was goes into `upgrade-backups`; with no copy the page
   * is left alone. A converted page has no `access:`, so a second start finds
   * nothing to do. Never throws. A private page is left for its owner's sign-in ({@link convertLegacyAccessOnSignIn}).
   *
   * @returns How many pages were converted, and how many are left with a limit
   */
  async convertLegacyAccessAtBoot(): Promise<{ converted: number; left: number }> {
    this.legacyAccessConverted.length = 0;
    this.legacyAccessPrivateConverted = 0;
    let converted = 0;
    let left = 0;
    try {
      const provider = this.#provider;
      const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
      if (!provider || !configManager) return { converted, left };
      const site = this.legacyAccessSite();
      const record = await this.loadSeededRecord();
      const defaultCategory = this.engine.getManager<{ getDefaultSystemCategory?: () => string }>('ValidationManager')?.getDefaultSystemCategory?.();
      const ctx = systemContext(this.engine, 'move old access limits to an Author Lock (#2466)');
      const backups = path.join(configManager.getInstanceDataFolder(), 'upgrade-backups');
      for (const info of await provider.getAllPageInfo()) {
        if (info.metadata?.access === undefined || inSharedFolder(info.title)) continue;
        if (!limitsLeftByUpgrade(info.metadata, Boolean(info.uuid) && record.hasUuid(info.uuid), defaultCategory)) continue;
        // A private page, in a vault or flagged, is its owner's: the write door does not let start-up change it, so it stays listed for its owner.
        const priv = (info.metadata as { private?: unknown }).private;
        if (priv === true || priv === 'true' || vaultOwnerOf(info.title) !== null) { left++; continue; }
        // The page write lock is keyed on the uuid, as a save of the page keys it; with none, the lock would not exclude a save.
        if (!info.uuid) { left++; continue; }
        try {
          const fresh = await this.rewriteLegacyAccess(info, site, ctx, backups);
          if (typeof fresh === 'string') { left++; continue; }
          this.legacyAccessConverted.push({ title: info.title, replacement: fresh });
          converted++;
          logger.info(`[PageManager] Moved the old access limit on '${clipText(info.title)}' to its Author Lock; the file as it was is saved in the upgrade backups`);
        } catch (err) {
          left++;
          // One page must not stop the rest; it stays listed and is tried again at the next start. A page with an error is not named: it may be private.
          logger.warn(`[PageManager] The old access limit on a page could not be moved, so it is left as it is: ${failureForLog(err)}`);
        }
      }
    } catch (err) {
      logger.warn(`[PageManager] Old access limits were not converted: ${failureForLog(err)}`);
    }
    if (converted > 0 || left > 0) logger.info(`[PageManager] Old access limits at start: ${converted} moved to an Author Lock, ${left} left as they are`);
    return { converted, left };
  }

  /**
   * Once required pages and add-on pages are seeded (#2269): list in Admin →
   * needs attention every page whose stored `access:` limited who could read
   * or change it before #2255 stopped reading it, so the administrator can
   * move each limit to the page's Audience or Author Lock. The stamp install
   * wrote on shipped pages outside `general` is not a limit and is left out;
   * it is judged against the seeded-pages record, which seeding fills, so this
   * runs after it (`WikiEngine.initializeAddons`). Save and delete keep the
   * list current. The list is read through {@link getAttentionItems}.
   *
   * @returns How many pages are listed
   */
  async reportLegacyAccessLimits(): Promise<number> {
    if (!this.#provider) return 0;
    const record = await this.loadSeededRecord();
    this.legacyAccessPages.clear();
    for (const info of await this.#provider.getAllPageInfo()) {
      await this.noteLegacyAccess(info.title, info.uuid, info.metadata, Boolean(info.uuid) && record.hasUuid(info.uuid));
    }
    // The page list leaves the vaults out (#2514): vault pages with an old limit are counted too, never named.
    try {
      const vaults = await this.vaultPageInfos(systemContext(this.engine, 'count old access limits on pages in vaults (#2514)'));
      for (const info of vaults.pages) {
        await this.noteLegacyAccess(info.title, info.uuid, info.metadata, record.hasUuid(info.uuid));
      }
      // Counts only: a closed vault is expected here, as the system holds no keys.
      if (vaults.unreadable > 0) logger.info(`[PageManager] ${vaults.unreadable} vault(s) or page(s) in vaults could not be read at start-up, so they were not checked for old access limits (an encrypted vault is read when its owner signs in)`);
    } catch (err) {
      logger.warn(`[PageManager] Pages in vaults were not checked for old access limits: ${failureForLog(err)}`);
    }
    if (this.legacyAccessPages.size > 0) {
      logger.warn(`[PageManager] ${this.legacyAccessPages.size} page(s) still carry an 'access' limit that is no longer read; they are listed in Admin → needs attention (#2269)`);
    }
    return this.legacyAccessPages.size;
  }

  /**
   * At startup, once add-ons have loaded (#1964): warn about every page whose
   * `audience` names an add-on that can match nobody — unknown,
   * not per-person, or not loaded.
   *
   * @returns Each page and slug warned about
   */
  async reportUnmatchableAddonAudiences(): Promise<Array<{ page: string; slug: string }>> {
    if (!this.#provider) return [];
    const found: Array<{ page: string; slug: string }> = [];
    for (const info of await this.#provider.getAllPageInfo()) {
      for (const slug of this.warnUnmatchableAddonAudience(info.title, info.metadata)) found.push({ page: info.title, slug });
    }
    return found;
  }

  /**
   * Get all page titles (explicit alias for getAllPages)
   * Prefer this for new code that only needs page names.
   * Use getAllPageInfo() when you need uuid/slug/author etc.
   */
  /**
   * #1006: how many pages this instance holds.
   *
   * Names, not pages: `getAllPageNames()` reads the index, where
   * `getAllPages()` would load every page's content to count them.
   */
  async getManagerStats(): Promise<ManagerStats> {
    const n = (await this.getAllPageNames()).length;
    return { ...(await super.getManagerStats()), count: n, summary: `${n} page(s)` };
  }

  async getAllPageNames(): Promise<string[]> {
    return this.getAllPages();
  }

  /**
   * Get a page by its UUID
   * @param {string} uuid - Page UUID
   * @returns {Promise<WikiPage | null>} Page or null if not found
   */
  async getPageByUUID(uuid: string, ctx: ActorContext): Promise<WikiPage | null> {
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    return this.#provider.getPageByUUID(uuid, ctx);
  }

  /**
   * Get a page by its slug
   * @param {string} slug - URL-friendly slug
   * @returns {Promise<WikiPage | null>} Page or null if not found
   */
  async getPageBySlug(slug: string, ctx: ActorContext): Promise<WikiPage | null> {
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    return this.#provider.getPageBySlug(slug, ctx);
  }

  /**
   * Refresh internal cache/index
   *
   * Forces the provider to rebuild its internal caches and indices.
   * Useful after external file system changes.
   *
   * @async
   * @returns {Promise<void>}
   *
   * @example
   * await pageManager.refreshPageList();
   * console.log('Page list refreshed');
   */
  /**
   * Return pages most recently modified, sorted descending by lastModified (#635).
   *
   * Delegates to the provider's in-memory state (pageIndex / pageCache) — no
   * direct disk I/O. Honors private-page visibility based on `options.principals`;
   * the provider derives the admin bypass from an `admin` principal (#1116).
   *
   * Used by RecentChangesPlugin and any other consumer that needs a "recent edits"
   * feed. New code should prefer this over enumerating getAllPages().
   */
  async getRecentChanges(ctx: ActorContext, options: RecentChangesOptions = {}): Promise<RecentChangeEntry[]> {
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    // #2097: an access list names a user by @id; the requester's principals carry theirs.
    const principals = options.principals ? await this.principalsWithIdentityId(options.principals, ctx.username) : undefined;
    return this.#provider.getRecentChanges(ctx, principals ? { ...options, principals } : options);
  }

  /**
   * A principal list (roles and the username) with the user's identity @id
   * added (#2097), so a listing matches an access-list entry stored as the
   * @id as the page view does (`PolicyInformationPoint` principals).
   */
  private async principalsWithIdentityId(principals: string[], username: string | null | undefined): Promise<string[]> {
    if (!username || !principals.includes(username)) return principals;
    const refs = await this.referencesOf(username);
    return [...principals, ...refs.filter((r) => !principals.includes(r))];
  }

  /**
   * Every indexed page carrying an `addon` provenance stamp.
   * Used by addon orphan detection; reads the in-memory index, no disk I/O.
   * Returns [] on providers that do not maintain a page index.
   */
  getAddonSeededIndexEntries(): Array<{ uuid: string; addon: string; slug?: string; title: string }> {
    const p = this.#provider as unknown as {
      getAddonSeededIndexEntries?: () => Array<{ uuid: string; addon: string; slug?: string; title: string }>;
    } | null;
    return p?.getAddonSeededIndexEntries?.() ?? [];
  }

  /**
   * Set the `addon` stamp on an existing index entry without rewriting the page.
   * Used by the boot-time back-fill. Returns false when unsupported or unchanged.
   */
  async setIndexAddon(uuid: string, addonName: string): Promise<boolean> {
    const p = this.#provider as unknown as {
      setIndexAddon?: (uuid: string, addonName: string) => Promise<boolean>;
    } | null;
    return (await p?.setIndexAddon?.(uuid, addonName)) ?? false;
  }

  /**
   * Pages owned by a given user (#640).
   *
   * Authorization: callers MUST verify the requesting user is allowed to ask
   * about `username` (typically only their own username, or admin asking about
   * another). The provider does not enforce this — it filters by `author` /
   * `creator` only.
   */
  async getPagesByCreator(username: string, ctx: ActorContext, options: GetPagesByCreatorOptions = {}): Promise<RecentChangeEntry[]> {
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    return this.#provider.getPagesByCreator(username, ctx, { ...options, references: await this.referencesOf(username) });
  }

  /**
   * The stored values that name `username` (#2097): their identity @id and, for
   * pages not yet converted, the username (`IdentityManager.referencesOf`), so
   * "my pages" lists converted and unconverted pages alike and an orphan never.
   */
  private async referencesOf(username: string | null | undefined): Promise<string[]> {
    if (!username) return [];
    const identities = this.engine.getManager<IdentityManager>('IdentityManager');
    if (!identities) return [username];
    return identities.referencesOf(systemContext(this.engine, 'list a user own pages: the values that name them (#2097)'), username);
  }

  /**
   * Pages most recently edited by a user (#640 Phase 2).
   */
  async getPagesByEditor(username: string, ctx: ActorContext, options: PagesScanOptions = {}): Promise<RecentChangeEntry[]> {
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    return this.#provider.getPagesByEditor(username, ctx, { ...options, references: await this.referencesOf(username) });
  }

  /**
   * Pages whose frontmatter audience matches any of the caller's principals,
   * excluding pages the caller already owns (#640 Phase 2). `options.username`
   * names the caller, so a page whose author is their identity @id counts as
   * theirs (#2097).
   */
  async getPagesSharedWith(principals: string[], options: PagesScanOptions & { username?: string } = {}): Promise<RecentChangeEntry[]> {
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    const { username, ...scan } = options;
    if (!username) return this.#provider.getPagesSharedWith(principals, scan);
    return this.#provider.getPagesSharedWith(await this.principalsWithIdentityId(principals, username), { ...scan, references: await this.referencesOf(username) });
  }

  /**
   * The private-container decision for a page (docs/private-stores.md,
   * Access). PolicyInformationPoint's Tier 0 asks this, so every `canAccess` on a page —
   * view, edit, lists, the attachment door — reaches the same rule.
   *
   * `pages/vaults/{user}/` and every store below it is owned by that user.
   * Nobody else acts in it unless the owner delegated (a share the owner
   * issued, once the store's Share switch exists — #1388). No role reaches in
   * (security-posture P2: no `hasRole` as an allow); at a door, a holder of
   * `admin-system` may enter an unencrypted vault when
   * `ngdpbase.vaults.admin-access` is on (#2255), recorded each time.
   *
   * The owner is the one in the page's name (#1456), not frontmatter
   * `author`, so reassigning `author` cannot move ownership (#711).
   *
   * Returns:
   *   - `null`  — a public name; the caller falls through to its next tier
   *   - `true`  — a private name, and the caller is the owner or the owner's delegate
   *   - `false` — a private name, and the caller is neither — whether or not
   *               the page exists
   */
  async checkPrivatePageAccess(wikiContext: WikiContext, pageNameOrUuid: string, adminEntry: 'record' | 'quiet' | 'none' = 'none'): Promise<boolean | null> {
    // #1456: a private page is named by its path, and the path names its
    // owner — decided from the name alone, so a refusal never depends on
    // whether the page exists. A plain name is a public page.
    const name = parsePrivatePageName(pageNameOrUuid);
    if (!name) return null;
    const subject = wikiContext.userContext as ActorContext | undefined;
    if (!subject) return false;
    // #2125: a shared folder is read by permission, `shared-folder-read` on the folder.
    if (isSharedFolderOwner(name.owner)) {
      return permitsInSharedFolder(this.engine.getManager<VaultDecider>('PolicyDecisionPoint'), subject, 'page-read', name.store);
    }
    // #2255: at a door (`adminEntry`), an administrator may enter a vault
    // that is not encrypted when ngdpbase.vaults.admin-access is on; a list
    // passes 'none' and keeps the owner's rule alone.
    if (adminEntry === 'none') return mayActInPrivateContainer(subject, name.owner, { vault: name.store });
    return mayEnterVaultAtDoor(this.engine.getManager<VaultDecider>('PolicyDecisionPoint'), subject,
      { owner: name.owner, vault: name.store, resource: pageNameOrUuid }, adminEntry === 'record');
  }

  /**
   * Owner and store of a private page, or `null` when the page is not private
   * or does not exist (#1398). The owner owns the page and every attachment
   * uploaded onto it, so AttachmentManager uses this to route a new upload into
   * that owner's store.
   *
   * #1456: both come from the page's name, `private/{owner}/{store}/{title}`;
   * the page is looked up in that store through `ctx` only to confirm it exists.
   */
  async getPrivatePageOwner(
    pageNameOrUuid: string,
    ctx: ActorContext
  ): Promise<{ creator: string; store: string } | null> {
    if (!this.#provider) return null;
    const name = parsePrivatePageName(pageNameOrUuid);
    if (!name) return null;
    const pageMetadata = await this.#provider.getPageMetadata(pageNameOrUuid, ctx);
    if (!pageMetadata?.uuid) return null;
    return { creator: name.owner, store: name.store };
  }

  /**
   * The URL for `action` on the page named `pageName` (#1813): `/view/Main`,
   * or for a vault page `/vaults/{owner}/{vault}/{title}` and its actions below
   * it (#1456). The door an add-on asks; core's routes and views share the
   * same `utils/pageUrl`. Reads no data and no config.
   */
  pageUrl(pageName: string, action: PageAction = 'view'): string {
    return pageUrl(pageName, action);
  }

  /**
   * The page name of `title` in `owner`'s vault `vault`, or in their default
   * vault when no vault is given (#1813): `vaults/{owner}/{vault}/{title}`.
   * The default vault is the system-category entry marked default, read live
   * through ConfigurationManager (#1504). It names a page; it does not say the
   * page exists or that anyone may open it.
   */
  privatePageName(owner: string, title: string, vault?: string): string {
    if (vault) return formatPrivatePageName(owner, vault, title);
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    if (!configManager) throw new Error('PageManager.privatePageName: ConfigurationManager not available');
    const defaultVault = privateStoreLayoutFromConfig((key, fallback) => configManager.getProperty(key, fallback)).defaultStoreId;
    return formatPrivatePageName(owner, defaultVault, title);
  }

  async refreshPageList(): Promise<void> {
    if (!this.#provider) {
      throw new Error('PageManager: Provider not initialized');
    }
    return this.#provider.refreshPageList();
  }

  /**
   * #1374: rewrite the provider's persistent page index from its last disk scan
   * (run {@link refreshPageList} first). Null when the provider keeps no such
   * index.
   */
  async rebuildPageIndex(): Promise<{ pages: number; changed: number; removed: string[]; keptUnscanned: number; historyInRequiredPages: number } | null> {
    const provider = this.#provider as unknown as {
      rebuildPageIndexFromDisk?: () => Promise<{ pages: number; changed: number; removed: string[]; keptUnscanned: number; historyInRequiredPages: number }>;
    } | null;
    if (!provider || typeof provider.rebuildPageIndexFromDisk !== 'function') return null;
    return provider.rebuildPageIndexFromDisk();
  }

  /**
   * At unlock (#1456): the owner's sealed pages move from their user-level
   * catalog into each encrypted store's own page index. Idempotent.
   *
   * @param ctx - The owner's context, holding the unlocked store keys
   */
  async adoptUserPageCatalog(ctx: ActorContext): Promise<number> {
    if (!this.#provider?.adoptUserPageCatalog) return 0;
    return this.#provider.adoptUserPageCatalog(ctx);
  }

  // ── The private-link migration (#1457) ────────────────────────────────────
  //
  // A private page's links were written before `[store/Title]` existed, so a
  // link to a sibling page reads as a public title, renders red and points at
  // /edit. This rewrites them, once per store.
  //
  // Where it runs from is dictated by the keys: an unencrypted store can be
  // read at boot, an encrypted one only when its owner unlocks it. Both come
  // here with the context that may read the store — the system principal for
  // the first, the owner themselves for the second — and each store records
  // that it is done, so no later boot reads its pages again.

  /**
   * Run the link migrations at boot: over the unencrypted stores (#1457,
   * #1506), then, once per site, `private/…` → `vaults/…` in the public pages
   * (#1506).
   *
   * Best-effort: a failure is logged and never blocks start-up. An encrypted
   * store is not readable here and is not touched — it migrates at its
   * owner's unlock, through {@link migratePrivateLinks}.
   *
   * #1815 (operator, 2026-11-04, decision 2): the public pages are the system
   * principal's work; each user's vaults are a job on behalf of that user
   * ({@link jobContextForOwner}), through the write door like any write. The
   * vault container rule admits a job carrying its owner, and the owner's
   * rights in their own vaults come from policy, resolved when each write is
   * decided. The system principal is let into no vault. A shared folder is
   * not a user's and opens to no boot job (its key never reaches one), so it
   * is not visited.
   */
  async migratePrivateLinksAtBoot(): Promise<void> {
    const ctx = systemContext(
      this.engine,
      'link migrations at boot (#1506) — private/… to vaults/… in the public pages'
    );
    try {
      await this.migrateVaultUrlsInPublicPages(ctx);
    } catch (err) {
      logger.warn(`[PageManager] Vault-URL migration of public pages did not complete: ${err instanceof Error ? err.message : String(err)}`);
    }

    const owners = [...new Set([...await this.listVaults()].map((vault) => vault.slice(0, vault.indexOf('/'))))]
      .filter((owner) => owner && !isSharedFolderOwner(owner))
      .sort();
    for (const owner of owners) {
      const own = jobContextForOwner(
        owner,
        'vault upgrades at boot (#1457, #1505, #1506, #1507) — links, captures, category vaults and slugs, in this user\'s unencrypted vaults, on their behalf (#1815)'
      );
      const steps: Array<[string, () => Promise<number>]> = [
        ['Private-link migration at boot', () => this.migratePrivateLinks(own, owner)],
        ['Capture move', () => this.moveCapturesToCaptureVault(own, owner)],
        ['Category vault move', () => this.movePagesToCategoryVaults(own, owner)],
        ['Private slug migration', () => this.migratePrivateSlugs(own, owner)]
      ];
      for (const [what, step] of steps) {
        try {
          await step();
        } catch (err) {
          logger.warn(`[PageManager] ${what} did not complete for a user's vaults: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  /**
   * `private/…` → `vaults/…` in every public page, once per site (#1506). The
   * site records it in `site-migrations.json` in the instance data folder,
   * beside `seeded-shipped-pages.json`; a second run would write nothing
   * anyway ({@link rewriteLegacyVaultUrls}).
   *
   * @returns How many pages were rewritten
   */
  async migrateVaultUrlsInPublicPages(ctx: ActorContext): Promise<number> {
    if (!ctx) throw new Error('PageManager.migrateVaultUrlsInPublicPages requires an ActorContext');
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    if (!configManager || !this.#provider) return 0;
    const recordFile = path.join(configManager.getInstanceDataFolder(), SITE_MIGRATIONS_FILE);
    const record = (await fse.pathExists(recordFile) ? await fse.readJson(recordFile) : {}) as { migrations?: Record<string, string> };
    if (record.migrations?.[VAULT_URL_MIGRATION]) return 0;

    const vaults = await this.listVaults();
    let rewritten = 0;
    let refused = false;
    for (const pageName of await this.getAllPages()) {
      try {
        rewritten += await this.rewritePage(ctx, pageName, (content) => rewriteLegacyVaultUrls(content, vaults));
      } catch (err) {
        // #1815: refused by the write door — the site stays unmarked, and the next start tries again.
        if (!(err instanceof PageWriteRefusedError)) throw err;
        refused = true;
      }
    }
    if (refused) return rewritten;
    record.migrations = { ...record.migrations, [VAULT_URL_MIGRATION]: new Date().toISOString() };
    await fse.writeJson(recordFile, record, { spaces: 2 });
    logger.info(`[PageManager] Vault URLs: rewrote private/… to vaults/… in ${rewritten} public page(s) (#1506)`);
    return rewritten;
  }

  /** Every vault on disk, as `owner/store` — encrypted ones included, since only their folder names are read. */
  private async listVaults(): Promise<Set<string>> {
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    const pagesDirectory = configManager?.getResolvedDataPath?.('ngdpbase.page.provider.filesystem.storagedir', './data/pages');
    const vaults = new Set<string>();
    if (!configManager || !pagesDirectory) return vaults;
    const layout = privateStoreLayoutFromConfig((key, fallback) => configManager.getProperty(key, fallback));
    const root = path.join(pagesDirectory, layout.privateRoot);
    if (!await fse.pathExists(root)) return vaults;
    for (const owner of await fse.readdir(root, { withFileTypes: true })) {
      if (!owner.isDirectory()) continue;
      for (const store of await fse.readdir(path.join(root, owner.name), { withFileTypes: true })) {
        // #3089: a seal in progress leaves `{vault}.sealing-…` / `.pre-seal-…` beside it; never a vault.
        if (store.isDirectory() && isValidStoreId(store.name)) vaults.add(`${owner.name}/${store.name}`);
      }
    }
    return vaults;
  }

  /**
   * The page-authorship conversion at start-up (#2097), on the public pages:
   * best-effort, never throws, and runs while the site serves (WikiEngine does
   * not wait for it). See {@link convertAuthorship}.
   */
  async convertAuthorshipAtBoot(): Promise<AuthorshipConversion | null> {
    try {
      return await this.convertAuthorship(systemContext(this.engine, 'convert page authors, editors and history from username to identity @id (#2097)'));
    } catch (err) {
      logger.warn(`[PageManager] Page authorship was not converted: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /**
   * Convert the public pages' authorship to identity @ids (#2097, operator
   * 2026-10-26), through this door's own write path, one page at a time
   * with the saves ({@link pageWrite}):
   *
   * - each page's frontmatter `author` and `editor`, written without
   *   touching its body, its other fields or its `lastModified`, and without
   *   a new version; its page index entry follows;
   * - its version history's editors (`manifest.json`), in place;
   * - the tombstones' `author`, `editor` and `deletedBy`;
   * - then the search index, rebuilt from the pages once if anything changed.
   *
   * Each value gets `IdentityManager.convertRecordedUser`'s answer: a
   * username with an account becomes its @id; one with none `orphan:<name>`
   * (counted, and on the dashboard: only an administrator acts on those
   * pages); `migrated`, `unknown` and `import` `orphan:<value>` without a
   * lookup (counted apart, not needing attention); @ids, orphans and
   * principals are kept, so a second run writes nothing.
   *
   * The first complete pass visits every page and its history, and is then
   * recorded in the site's migrations record; later passes visit only pages
   * whose index entry still holds a value to convert. Pages are taken in
   * batches of `ngdpbase.page.authorship-conversion.batch-size`, yielding
   * between batches. When the identity store cannot answer (`canAnswer()`
   * false, or a lookup fails mid-pass) the pass stops, says so on the
   * dashboard, and the next start tries again. Logs counts only. Vault pages
   * convert when their vault is opened ({@link convertVaultAuthorship}).
   */
  async convertAuthorship(ctx: ActorContext): Promise<AuthorshipConversion | null> {
    if (!ctx) throw new Error('PageManager.convertAuthorship requires an ActorContext');
    const identities = this.engine.getManager<IdentityManager>('IdentityManager');
    const provider: AuthorshipProvider | null = this.#provider;
    if (!identities || !provider?.convertPageReferences || !provider.listAuthorshipRefs) return null;
    const started = Date.now();
    const result = AuthorshipConversionResult.empty(false);
    if (!identities.canAnswer()) {
      this.postponeAuthorshipConversion('the identity store is unavailable');
      return { ...result, status: 'postponed', ms: Date.now() - started };
    }

    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    const recordFile = configManager ? path.join(configManager.getInstanceDataFolder(), SITE_MIGRATIONS_FILE) : null;
    const record = (recordFile && await fse.pathExists(recordFile) ? await fse.readJson(recordFile) : {}) as SiteMigrationsRecord;
    result.full = !record.migrations?.[AUTHORSHIP_ID_MIGRATION];
    // An earlier run converted pages and stopped before the search index was
    // rebuilt (it crashed, or the identity store stopped answering): rebuild now.
    const searchStale = Boolean(record.pending?.[AUTHORSHIP_SEARCH_PENDING]);
    const batchSize = this.authorshipBatchSize();
    const { convert, counts } = identities.conversionPass(ctx);
    const convertPrincipal = await this.accessListConverter(convert);
    // #1503: a shipped copy is decided per page, by the seeded-pages record.
    const seeded = configManager ? await SeededShippedPages.load(configManager.getInstanceDataFolder()) : null;
    const markSearchStale = async (): Promise<void> => {
      if (!recordFile || record.pending?.[AUTHORSHIP_SEARCH_PENDING]) return;
      record.pending = { ...record.pending, [AUTHORSHIP_SEARCH_PENDING]: new Date().toISOString() };
      await fse.writeJson(recordFile, record, { spaces: 2 });
    };

    try {
      // After the first complete pass, only pages whose index entry still
      // names something to convert are opened; asking costs no file read.
      const refs = provider.listAuthorshipRefs();
      const candidates: string[] = [];
      for (const ref of refs) {
        if (result.full || await this.authorshipNeedsConversion(identities, ctx, ref)) candidates.push(ref.uuid);
      }
      for (let i = 0; i < candidates.length; i += batchSize) {
        for (const uuid of candidates.slice(i, i + batchSize)) {
          const orphansBefore = counts.orphans;
          result.pagesVisited++;
          let outcome: Awaited<ReturnType<NonNullable<AuthorshipProvider['convertPageReferences']>>>;
          try {
            outcome = await this.pageWrite(uuid, async () => {
              await markSearchStale();
              return provider.convertPageReferences!(ctx, uuid, convert, convertPrincipal);
            });
          } catch (err) {
            // The identity store stopped answering: the whole pass waits. Any
            // other failure is this page's own: skipped, counted by its class.
            if (err instanceof IdentityStoreUnavailableError) throw err;
            result.pagesSkipped++;
            result.skipErrors.push(errorClassOf(err));
            continue;
          }
          // A shipped or add-on page names upstream's author (often no account
          // here): orphaned like any other, but counted apart, not needing attention.
          if (outcome.addon || seeded?.hasUuid(uuid)) {
            result.shippedOrphans += counts.orphans - orphansBefore;
            counts.orphans = orphansBefore;
          }
          if (outcome.file === 'changed') result.pagesChanged++;
          if (outcome.file === 'refused') result.pagesRefused++;
          result.versionsChanged += outcome.versions ?? 0;
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
      const tombstones = await provider.finishAuthorshipConversion?.(convert, { full: result.full });
      result.tombstonesChanged = tombstones?.changed ?? 0;
      result.pagesSkipped += tombstones?.skipped ?? 0;
      result.skipErrors.push(...(tombstones?.errors ?? []));
    } catch (err) {
      this.postponeAuthorshipConversion(err instanceof IdentityStoreUnavailableError ? err.message : errorClassOf(err));
      return { ...result, ...counts, status: 'postponed', ms: Date.now() - started };
    }

    Object.assign(result, counts, { ms: Date.now() - started });
    this.reportAuthorshipConversion(result, 'public page');

    // The shared search index holds the pages' authors and editors: rebuilt
    // from the pages when this run changed one, when the first complete pass
    // is recorded, and when an earlier run changed pages and never got here.
    const finishing = result.full && result.pagesSkipped === 0;
    if (result.pagesChanged > 0 || finishing || searchStale) {
      const search = this.engine.getManager<SearchManager>('SearchManager');
      try {
        await search?.rebuildFromDisk();
      } catch (err) {
        logger.warn(`[PageManager] The search index was not rebuilt after the authorship conversion: ${errorClassOf(err)} (#2097)`);
        return result; // the stale mark stays, and the next start rebuilds it
      }
      if (record.pending?.[AUTHORSHIP_SEARCH_PENDING]) {
        const { [AUTHORSHIP_SEARCH_PENDING]: _done, ...rest } = record.pending;
        record.pending = rest;
      }
    }
    // A page skipped for its own reason keeps the pass from being recorded
    // complete, so the next start visits every page again.
    if (finishing) record.migrations = { ...record.migrations, [AUTHORSHIP_ID_MIGRATION]: new Date().toISOString() };
    if (recordFile && (finishing || searchStale || result.pagesChanged > 0)) await fse.writeJson(recordFile, record, { spaces: 2 });
    return result;
  }

  /**
   * The authorship conversion for the vaults of `owner` this context can open
   * (#2097), when they are opened: at sign-in and unlock, where the owner's
   * keys are live. Each vault's pages (frontmatter, its own page index entry,
   * history, access lists) and the owner's vault trash; each vault is
   * recorded as done in its own migrations record and skipped from then on.
   * Postponed, and tried at the next opening, when the identity store cannot
   * answer; a page or tombstone that fails for its own reason is skipped and
   * counted, and keeps its vault from being recorded as done.
   */
  async convertVaultAuthorship(ctx: ActorContext, owner: string): Promise<AuthorshipConversion | null> {
    if (!ctx) throw new Error('PageManager.convertVaultAuthorship requires an ActorContext');
    const identities = this.engine.getManager<IdentityManager>('IdentityManager');
    const provider: AuthorshipProvider | null = this.#provider;
    if (!identities || !provider?.convertPageReferences || !provider.listPrivateStorePages) return null;
    const started = Date.now();
    const result = AuthorshipConversionResult.empty(true);
    if (!identities.canAnswer()) return { ...result, status: 'postponed', ms: Date.now() - started };
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    const pagesDirectory = configManager?.getResolvedDataPath?.('ngdpbase.page.provider.filesystem.storagedir', './data/pages');
    if (!configManager || !pagesDirectory) return null;
    const layout = privateStoreLayoutFromConfig((key, fallback) => configManager.getProperty(key, fallback));
    const { convert, counts } = identities.conversionPass(ctx);
    const convertPrincipal = await this.accessListConverter(convert);

    const byVault = new Map<string, PrivateStorePageRefs>();
    for (const page of await provider.listPrivateStorePages(ctx, owner)) {
      byVault.set(page.store, [...(byVault.get(page.store) ?? []), page]);
    }
    try {
      for (const [store, pages] of byVault) {
        const where = { pagesDirectory, owner, store, layout };
        if (await storeMigrationDone(ctx, where, AUTHORSHIP_ID_MIGRATION)) continue;
        const skippedBefore = result.pagesSkipped;
        for (const page of pages) {
          result.pagesVisited++;
          try {
            const outcome = await this.pageWrite(page.uuid, () =>
              provider.convertPageReferences!(ctx, formatPrivatePageName(page.owner, page.store, page.title), convert, convertPrincipal));
            if (outcome.file === 'changed') result.pagesChanged++;
            if (outcome.file === 'refused') result.pagesRefused++;
            result.versionsChanged += outcome.versions ?? 0;
          } catch (err) {
            if (err instanceof IdentityStoreUnavailableError) throw err;
            result.pagesSkipped++;
            result.skipErrors.push(errorClassOf(err));
          }
        }
        if (result.pagesSkipped === skippedBefore) await recordStoreMigration(ctx, where, AUTHORSHIP_ID_MIGRATION);
      }
      const tombstones = await provider.convertStoreDeletedReferences?.(ctx, owner, convert);
      result.tombstonesChanged = tombstones?.changed ?? 0;
      result.pagesSkipped += tombstones?.skipped ?? 0;
      result.skipErrors.push(...(tombstones?.errors ?? []));
    } catch (err) {
      // #1461: no store or page is named; the next opening tries again.
      logger.warn(`[PageManager] Vault page authorship conversion postponed: ${err instanceof IdentityStoreUnavailableError ? 'identity store unavailable' : errorClassOf(err)} (#2097)`);
      return { ...result, ...counts, status: 'postponed', ms: Date.now() - started };
    }
    Object.assign(result, counts, { ms: Date.now() - started });
    this.reportAuthorshipConversion(result, 'vault page');
    return result;
  }

  /**
   * How a frontmatter `audience` or `access[action]` entry converts (#2097):
   * an entry naming a user becomes their identity @id with the pass's own rule
   * (`orphan:<name>` for a name with no account, counted); every other kind is
   * kept as written: a role (declared in `ngdpbase.roles.definitions` or held
   * as a role record), the pseudo-roles `All`, `Authenticated`, `Anonymous`
   * and `Asserted`, an `addon:`/`job:` or any other `kind:` entry, an @id or
   * an orphan. A name that is both a role and a username stays the role.
   */
  private async accessListConverter(convert: (stored: string) => Promise<string>): Promise<(entry: string) => Promise<string>> {
    const roles = await this.roleNames();
    // Without the role catalogue a role could not be told from a user, and a
    // role entry would be orphaned: then no entry is converted at all.
    if (roles.size <= PSEUDO_ROLES.length) return async (entry: string) => entry;
    return async (entry: string) => {
      if (typeof entry !== 'string' || !entry || entry.includes(':') || roles.has(entry.trim().toLowerCase())) return entry;
      return convert(entry);
    };
  }

  /** Every role name a principal list may hold, lower-cased (#2097): declared roles, role records, and the pseudo-roles. */
  private async roleNames(): Promise<Set<string>> {
    const names = new Set<string>(PSEUDO_ROLES);
    const declared = (this.engine.getManager<ConfigurationManager>('ConfigurationManager')
      ?.getProperty('ngdpbase.roles.definitions', {}) ?? {}) as Record<string, { name?: unknown }>;
    for (const [key, def] of Object.entries(declared)) {
      names.add(key.toLowerCase());
      if (typeof def?.name === 'string') names.add(def.name.toLowerCase());
    }
    const records = await this.engine.getManager<{ list(): Promise<Array<{ namedPosition?: string }>> }>('RoleManager')?.list?.()
      .catch(() => []) ?? [];
    for (const role of records) if (typeof role.namedPosition === 'string') names.add(role.namedPosition.toLowerCase());
    return names;
  }

  /** Whether an index entry still holds an author or editor the conversion would change (#2097). No lookup is written. */
  private async authorshipNeedsConversion(identities: IdentityManager, ctx: ActorContext, ref: { author?: string; editor?: string }): Promise<boolean> {
    for (const stored of [ref.author, ref.editor]) {
      if (typeof stored === 'string' && stored && (await identities.convertRecordedUser(ctx, stored)).value !== stored) return true;
    }
    return false;
  }

  /** `ngdpbase.page.authorship-conversion.batch-size`: pages converted between yields (#2097). */
  private authorshipBatchSize(): number {
    const configured = Number(this.engine.getManager<ConfigurationManager>('ConfigurationManager')
      ?.getProperty('ngdpbase.page.authorship-conversion.batch-size', 200));
    return Number.isInteger(configured) && configured > 0 ? configured : 200;
  }

  /** Counts only, never a name (#2097): the log, and the dashboard for orphans and refused pages. */
  private reportAuthorshipConversion(result: AuthorshipConversion, what: string): void {
    if (result.pagesChanged > 0 || result.versionsChanged > 0 || result.tombstonesChanged > 0) {
      logger.info(`[PageManager] Converted ${what} authorship to identity @ids: ${result.pagesChanged} of ${result.pagesVisited} page(s), ${result.versionsChanged} version editor(s), ${result.tombstonesChanged} tombstone value(s), in ${result.ms} ms (#2097)`);
    }
    if (result.shippedOrphans > 0) {
      logger.info(`[PageManager] ${result.shippedOrphans} shipped or add-on ${what} author/editor value(s) name an author with no account on this site; only an administrator acts on those pages (#2097)`);
    }
    if (result.noUser > 0) {
      logger.info(`[PageManager] ${result.noUser} ${what} author/editor value(s) record no user (migrated, unknown, import); only an administrator acts on those pages (#2097)`);
    }
    if (result.orphans > 0) {
      // An orphan is the intended final state and needs nothing from an administrator: info, never needs-attention.
      logger.info(`[PageManager] ${result.orphans} ${what} author/editor/access value(s) are orphaned: their username has no account, so they name nobody (#2097)`);
    }
    if (result.pagesSkipped > 0) {
      const classes = [...new Set(result.skipErrors)].sort().join(', ');
      const reason = `${result.pagesSkipped} ${what}(s) or deleted page(s) were skipped by the authorship conversion (${classes}) and keep their usernames; the next start tries them again (#2097)`;
      logger.warn(`[PageManager] ${reason}`);
      this.markNeedsAttention(`${result.pagesSkipped} ${result.pagesSkipped === 1 ? 'page' : 'pages'} could not be updated to name their authors the new way and still use the old way. Restart the site to try again.`);
    }
    if (result.pagesRefused > 0) {
      logger.info(`[PageManager] ${result.pagesRefused} ${what}(s) kept their username author/editor: their frontmatter could not be rewritten line by line (#2097)`);
    }
  }

  /** The identity store could not answer: nothing more is converted this start, and the next start tries again (#2097). */
  private postponeAuthorshipConversion(why: string): void {
    logger.warn(`[PageManager] Page authorship was not converted to identity @ids: identity store unavailable, conversion postponed to the next start (#2097): ${why}`);
    // #2354: the dashboard says it in plain words; the developer detail is in the line above.
    this.markNeedsAttention('Some pages still name their authors the old way, because the contacts were not available when the site started. Restart the site to try again.');
  }

  /**
   * Rewrite `[Title]` to `[store/Title]` in the private pages that mean it.
   *
   * Only a target naming a page in the SAME store is rewritten — never a
   * public title, never another store — and a target that already parses as a
   * private link is left alone, so a second run writes nothing
   * ({@link rewriteToPrivateLinks}).
   *
   * Each page goes through {@link savePage}, so it is versioned, reindexed and
   * audited as `link-rewrite`. It keeps its `lastModified` (operator,
   * 2026-09-23: a syntax rewrite must not move a page to the top of Recent
   * Changes) and its `editor`: nobody edited it.
   *
   * A store that has been migrated records it beside its own indexes and is
   * skipped from then on. One store's failure never stops the others.
   *
   * @param ctx - Whose reading and writing this is (#1179). Only the stores
   *   this context can open are visited: the system principal reaches the
   *   unencrypted ones, an owner's own unlocked session reaches theirs.
   * @param owner - One user's stores, or every readable store when omitted
   * @returns How many pages were rewritten
   */
  async migratePrivateLinks(ctx: ActorContext, owner?: string): Promise<number> {
    if (!ctx) throw new Error('PageManager.migratePrivateLinks requires an ActorContext');
    if (!this.#provider?.listPrivateStorePages) return 0;

    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    const pagesDirectory = configManager?.getResolvedDataPath?.(
      'ngdpbase.page.provider.filesystem.storagedir',
      './data/pages'
    );
    if (!configManager || !pagesDirectory) return 0;
    const layout = privateStoreLayoutFromConfig((key, fallback) => configManager.getProperty(key, fallback));

    // Titles by store, so each page's links are matched against the pages of
    // the store it is in and no other.
    const byStore = new Map<string, { owner: string; store: string; titles: string[] }>();
    for (const page of await this.#provider.listPrivateStorePages(ctx, owner)) {
      const key = `${page.owner}/${page.store}`;
      const group = byStore.get(key) ?? { owner: page.owner, store: page.store, titles: [] };
      group.titles.push(page.title);
      byStore.set(key, group);
    }

    // #1506: links naming `private/…` are rewritten only when they name a vault that exists.
    const vaults = await this.listVaults();
    const migrations: Array<{ id: string; issue: string; rewrite: (content: string, store: string, titles: string[]) => { content: string; rewritten: number } }> = [
      { id: PRIVATE_LINK_MIGRATION, issue: '#1457', rewrite: (content, store, titles) => rewriteToPrivateLinks(content, store, titles) },
      { id: VAULT_URL_MIGRATION, issue: '#1506', rewrite: (content) => rewriteLegacyVaultUrls(content, vaults) }
    ];

    let rewritten = 0;
    for (const { owner: storeOwner, store, titles } of byStore.values()) {
      const where = { pagesDirectory, owner: storeOwner, store, layout };
      for (const migration of migrations) {
        try {
          if (await storeMigrationDone(ctx, where, migration.id)) continue;
          let pages = 0;
          let refused = false;
          for (const title of titles) {
            try {
              pages += await this.rewritePage(ctx, formatPrivatePageName(storeOwner, store, title), (content) => migration.rewrite(content, store, titles));
            } catch (err) {
              // #1815: refused by the write door — logged by rewritePage; the store stays unmarked.
              if (!(err instanceof PageWriteRefusedError)) throw err;
              refused = true;
            }
          }
          if (refused) continue;
          await recordStoreMigration(ctx, where, migration.id);
          rewritten += pages;
          // #1461: the store is named, the pages in it are only counted.
          if (pages > 0) {
            logger.info(`[PageManager] Links (${migration.id}): rewrote ${pages} of ${titles.length} page(s) in ${layout.privateRoot}/${storeOwner}/${store} (${migration.issue})`);
          }
        } catch (err) {
          logger.warn(`[PageManager] Link migration ${migration.id} failed for ${layout.privateRoot}/${storeOwner}/${store}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    return rewritten;
  }

  /**
   * One page's body rewritten by `rewrite`, saved through the door. Returns 1
   * when it changed, 0 when it did not or could not be read or saved.
   */
  private async rewritePage(
    ctx: ActorContext,
    pageName: string,
    rewrite: (content: string) => { content: string; rewritten: number }
  ): Promise<number> {
    try {
      const page = await this.getPage(pageName, ctx);
      if (!page) return 0;
      const result = rewrite(page.content ?? '');
      if (result.rewritten === 0) return 0;
      // #1121: `link-rewrite` is the one op the door cannot infer — from in
      // here this looks exactly like an ordinary edit.
      await this.savePage(pageName, result.content, { ...page.metadata }, ctx, {
        preserveLastModified: true,
        preserveEditor: true,
        audit: { op: 'link-rewrite' }
      });
      return 1;
    } catch (err) {
      // One page must not stop the rest; they are still fixable, and the
      // migration is marked either way — a page that refuses its own content
      // today refuses it at every boot.
      // #1461: the page is not named here — a private title never reaches a log.
      logger.warn(`[PageManager] Link rewrite failed for a page: ${err instanceof Error ? err.message : String(err)}`);
      // #1815: except when the write door refused it. That is not the page's
      // content but who asked, so the caller leaves the migration unmarked.
      if (err instanceof PageWriteRefusedError) throw err;
      return 0;
    }
  }

  /**
   * Move a private page into another of its owner's vaults (#1505), under the
   * same title. The page, its history and its index entries go with it; it
   * keeps its `lastModified` and `editor`, since nobody edited it. The audit
   * record is a rename, from the old path to the new.
   *
   * Access is decided by the save it makes, as for every write (#1815): an
   * edit of the page where it is and a create in the vault it goes to. A
   * page is never moved out of an encrypted vault
   * into one that is not, since that would write it in the clear.
   *
   * @param pageName - The page's private name, `vaults/{owner}/{vault}/{title}`
   * @param toVault - The vault to move it to
   * @param ctx - Who is acting (#1179)
   * @param changes - Frontmatter to change in the same write, e.g. its `system-category`
   * @returns Where the page landed
   */
  async movePageToVault(
    pageName: string,
    toVault: string,
    ctx: ActorContext,
    changes: Partial<PageFrontmatter> = {}
  ): Promise<PageSaveResult> {
    if (!ctx) throw new Error('PageManager.movePageToVault requires an ActorContext');
    const from = parsePrivatePageName(pageName);
    if (!from) throw new Error('PageManager.movePageToVault: not a private page name');
    if (!isValidStoreId(toVault)) throw new Error(`'${toVault}' is not a vault id`);
    if (toVault === from.store) throw new Error('PageManager.movePageToVault: the page is already in that vault');

    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    const pagesDirectory = configManager?.getResolvedDataPath?.('ngdpbase.page.provider.filesystem.storagedir', './data/pages');
    if (configManager && pagesDirectory) {
      const layout = privateStoreLayoutFromConfig((key, fallback) => configManager.getProperty(key, fallback));
      const [source, target] = await Promise.all([
        storeFileIO(ctx, { pagesDirectory, owner: from.owner, store: from.store, layout }),
        storeFileIO(ctx, { pagesDirectory, owner: from.owner, store: toVault, layout })
      ]);
      if (source.sealed && !target.sealed) {
        throw new Error('A page in an encrypted vault cannot move to one that is not encrypted');
      }
    }

    const page = await this.getPage(pageName, ctx);
    if (!page) throw new Error('PageManager.movePageToVault: the page was not found');
    return this.savePage(
      formatPrivatePageName(from.owner, toVault, from.title),
      page.content ?? '',
      { ...page.metadata, ...changes },
      ctx,
      { moveFrom: pageName, preserveLastModified: true, preserveEditor: true }
    );
  }

  /**
   * Move the captures made before #1505 into the capture vault, with
   * `system-category: capture`. Until then a capture was a `general` page
   * carrying the system keyword `capture`, saved in its author's default
   * vault. A page whose system-category someone changed is left where it is.
   *
   * Runs over the vaults `ctx` can open — at boot, the unencrypted ones — and
   * each vault records that it is done. A page whose title is already taken
   * in the capture vault stays where it is, and is still found there: the
   * capture page looks in the capture vault, then the default one.
   *
   * @returns How many pages moved
   */
  async moveCapturesToCaptureVault(ctx: ActorContext, owner?: string): Promise<number> {
    if (!ctx) throw new Error('PageManager.moveCapturesToCaptureVault requires an ActorContext');
    const captureVault = this.engine.getManager<ValidationManager>('ValidationManager')?.getVaultId('capture');
    if (!captureVault) return 0;
    return this.moveVaultPages(ctx, CAPTURE_VAULT_MIGRATION, '#1505', (md) => {
      const keywords = Array.isArray(md['system-keywords']) ? md['system-keywords'] as unknown[] : [];
      const category = md['system-category'] ?? 'general';
      if (!keywords.some((kw) => String(kw).toLowerCase() === 'capture') || category !== 'general') return null;
      return { toVault: captureVault, changes: { 'system-category': 'capture' } };
    }, owner);
  }

  /**
   * Move private pages made before #1505 into their system-category's own
   * vault (#1507). Until then every private page went to its owner's default
   * vault, whatever its system-category — journal entries included. A page in
   * the default vault whose system-category declares another vault
   * (`storageLocation.privatestore`) moves there; a page in any other vault
   * was put there on purpose and is left alone.
   *
   * Same rules as {@link moveCapturesToCaptureVault}: the vaults `ctx` can
   * open, once per vault, and a page whose title is taken where it would go
   * stays where it is.
   *
   * @returns How many pages moved
   */
  async movePagesToCategoryVaults(ctx: ActorContext, owner?: string): Promise<number> {
    if (!ctx) throw new Error('PageManager.movePagesToCategoryVaults requires an ActorContext');
    const validationManager = this.engine.getManager<ValidationManager>('ValidationManager');
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    if (!validationManager || !configManager) return 0;
    const defaultVault = privateStoreLayoutFromConfig((key, fallback) => configManager.getProperty(key, fallback)).defaultStoreId;
    return this.moveVaultPages(ctx, CATEGORY_VAULT_MIGRATION, '#1507', (md, store) => {
      if (store !== defaultVault) return null;
      const category = typeof md['system-category'] === 'string' ? md['system-category'] : 'general';
      const toVault = validationManager.getVaultId(category);
      return toVault && toVault !== store ? { toVault } : null;
    }, owner);
  }

  /**
   * Every private slug in the `vaults--…` form (#1507), once per vault. A
   * private page's slug is made fresh on every save, so each page whose slug
   * is anything else is saved again, unchanged otherwise: same body,
   * `lastModified` and `editor`. That is `private--…` from before #1507, and a
   * plain slug from before #1456, which could clash with a public page's.
   *
   * @returns How many pages were re-saved
   */
  async migratePrivateSlugs(ctx: ActorContext, owner?: string): Promise<number> {
    if (!ctx) throw new Error('PageManager.migratePrivateSlugs requires an ActorContext');
    return this.visitVaultPages(ctx, VAULT_SLUG_MIGRATION, '#1507', 'slug', async (pageName, page) => {
      const slug = (page.metadata as Record<string, unknown> | undefined)?.slug;
      if (typeof slug === 'string' && slug.startsWith(PRIVATE_SLUG_PREFIX)) return null;
      await this.savePage(pageName, page.content ?? '', { ...page.metadata }, ctx, {
        preserveLastModified: true,
        preserveEditor: true
      });
      return parsePrivatePageName(pageName)?.store ?? null;
    }, owner);
  }

  /**
   * One pass of a vault move: every page in the vaults `ctx` can open is
   * offered to `pick`, which names the vault it goes to (and any frontmatter
   * to change with it), or null to leave it.
   */
  private async moveVaultPages(
    ctx: ActorContext,
    migrationId: string,
    issue: string,
    pick: (metadata: Record<string, unknown>, store: string) => { toVault: string; changes?: Partial<PageFrontmatter> } | null,
    owner?: string
  ): Promise<number> {
    return this.visitVaultPages(ctx, migrationId, issue, 'move', async (pageName, page, store) => {
      const target = pick((page.metadata ?? {}), store);
      if (!target || target.toVault === store) return null;
      await this.movePageToVault(pageName, target.toVault, ctx, target.changes ?? {});
      return target.toVault;
    }, owner);
  }

  /**
   * Visit every page in the vaults `ctx` can open — at boot, the unencrypted
   * ones — once per vault: each vault records `migrationId` when visited, so
   * no later boot reads its pages again. `visit` returns the vault the page
   * was written to, or null when it left the page alone; one page's or one
   * vault's failure never stops the rest.
   *
   * @returns How many pages were written
   */
  private async visitVaultPages(
    ctx: ActorContext,
    migrationId: string,
    issue: string,
    verb: string,
    visit: (pageName: string, page: WikiPage, store: string) => Promise<string | null>,
    onlyOwner?: string
  ): Promise<number> {
    if (!this.#provider?.listPrivateStorePages) return 0;
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    const pagesDirectory = configManager?.getResolvedDataPath?.('ngdpbase.page.provider.filesystem.storagedir', './data/pages');
    if (!configManager || !pagesDirectory) return 0;
    const layout = privateStoreLayoutFromConfig((key, fallback) => configManager.getProperty(key, fallback));

    const byVault = new Map<string, { owner: string; store: string; titles: string[] }>();
    for (const page of await this.#provider.listPrivateStorePages(ctx, onlyOwner)) {
      const key = `${page.owner}/${page.store}`;
      const group = byVault.get(key) ?? { owner: page.owner, store: page.store, titles: [] };
      group.titles.push(page.title);
      byVault.set(key, group);
    }

    let written = 0;
    for (const { owner, store, titles } of byVault.values()) {
      const where = { pagesDirectory, owner, store, layout };
      try {
        if (await storeMigrationDone(ctx, where, migrationId)) continue;
        const counts = new Map<string, number>();
        let refused = false;
        for (const title of titles) {
          const pageName = formatPrivatePageName(owner, store, title);
          try {
            const page = await this.getPage(pageName, ctx);
            const to = page ? await visit(pageName, page, store) : null;
            if (to) counts.set(to, (counts.get(to) ?? 0) + 1);
          } catch (err) {
            // #1815: a write the door refused is not done, so the vault is not marked done either.
            if (err instanceof PageWriteRefusedError) refused = true;
            // #1461: the page is not named — a private title never reaches a log.
            logger.warn(`[PageManager] A page in ${layout.privateRoot}/${owner}/${store} was not written (${migrationId}): ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        if (!refused) await recordStoreMigration(ctx, where, migrationId);
        for (const [to, pages] of counts) {
          written += pages;
          const target = to === store ? '' : ` to ${layout.privateRoot}/${owner}/${to}`;
          logger.info(`[PageManager] Vault ${verb} (${migrationId}): ${pages} page(s) in ${layout.privateRoot}/${owner}/${store}${target} (${issue})`);
        }
      } catch (err) {
        logger.warn(`[PageManager] Vault pass ${migrationId} failed for ${layout.privateRoot}/${owner}/${store}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return written;
  }

  // ── Moving what earlier moves left outside a vault into it (#1842) ────────

  /**
   * Every vault page the startup checks found with data outside its vault —
   * files in the shared pool (#1842), footnotes or comments in the public
   * folders (#1839) — as one list for the repair actions, with whether `ctx`
   * may repair each one here and, if not, why. Read from the checks' last
   * findings, so listing opens no vault. Only what `ctx` may see: every item
   * for someone holding `admin-system` (owner, vault and page uuid, as the
   * subsystem banner already shows), otherwise the items of their own vaults.
   */
  async listVaultRepairs(ctx: ActorContext, opts: { details?: boolean } = {}): Promise<VaultRepairItem[]> {
    if (!ctx) throw new Error('PageManager.listVaultRepairs requires an ActorContext');
    const { attachments, footnotes, comments } = this.repairManagers();
    const items = new Map<string, VaultRepairItem>();
    const item = (owner: string, vault: string, page: string | null): VaultRepairItem => {
      const key = `${owner}/${vault}/${page ?? ''}`;
      const found = items.get(key) ?? { owner, vault, page, files: 0, footnotes: false, comments: false, may: false };
      items.set(key, found);
      return found;
    };
    for (const f of attachments?.vaultPagesUsingPoolFiles() ?? []) item(f.owner, f.vault, f.page).files += f.files;
    for (const f of footnotes?.vaultPageNotesOutside() ?? []) item(f.owner, f.vault, f.uuid).footnotes = true;
    for (const f of comments?.vaultPageNotesOutside() ?? []) item(f.owner, f.vault, f.uuid).comments = true;

    // An affordance: held, never recorded (#1635, #1668). Acting asks the door.
    const admin = await this.adminSystem(ctx, 'holds');
    const out: VaultRepairItem[] = [];
    for (const found of items.values()) {
      if (!admin && !mayActInPrivateContainer(ctx, found.owner, { vault: found.vault })) continue;
      const decided = await this.repairAuthority(ctx, found.owner, found.vault, 'holds');
      const listed: VaultRepairItem = decided.ok ? { ...found, may: true } : { ...found, may: false, refusal: decided.message };
      // Only the vault's own people can read its pages: no one else is asked.
      if (opts.details && mayActInPrivateContainer(ctx, found.owner, { vault: found.vault })) {
        const pages = await this.vaultRepairPages(found, ctx);
        if (pages.length > 0) listed.pages = pages;
      }
      out.push(listed);
    }
    return out;
  }

  /**
   * The pages of one repair item that `ctx` may read, as the reader sees
   * them (#1842): each one read as `ctx` through {@link readPage}, the same
   * door as viewing it, after the unrecorded {@link mayShowPage}, so a refusal
   * never records a page name. Found through the vault stores `ctx` can open,
   * so a sealed vault contributes nothing without its owner's key. Its
   * outside files come from `AttachmentManager.poolFilesOfVaultPage`.
   * Best-effort: a failure shows no details, and is logged without a title.
   */
  private async vaultRepairPages(item: { owner: string; vault: string; page: string | null }, ctx: ActorContext): Promise<VaultRepairPage[]> {
    try {
      if (!this.#provider?.listPrivateStorePages) return [];
      const listed = (await this.#provider.listPrivateStorePages(ctx, item.owner)).filter((p) => p.store === item.vault);
      const names = item.page !== null
        ? listed.filter((p) => p.uuid === item.page).map((p) => formatPrivatePageName(item.owner, item.vault, p.title))
        : (await this.repairManagers().attachments?.poolMentionedVaultPages(item.owner, item.vault) ?? [])
          .filter((name) => listed.some((p) => p.title === parsePrivatePageName(name)?.title));
      const attachments = this.repairManagers().attachments;
      const out: VaultRepairPage[] = [];
      for (const name of names) {
        if (!(await this.mayShowPage(name, ctx))) continue;
        const read = await this.readPage(name, ctx);
        if (!read.ok) continue;
        const files = await attachments?.poolFilesOfVaultPage(name, read.value.content, ctx) ?? [];
        out.push({
          title: parsePrivatePageName(name)?.title ?? name,
          href: pageUrl(name),
          files: files.map((f) => ({ name: f.name, href: f.url }))
        });
      }
      return out;
    } catch (err) {
      // #1461: owner, vault and uuid; never a title or a file name.
      logger.warn(`[PageManager] Vault repair (#1842): the details of ${item.owner}/${item.vault}${item.page ? ` page ${item.page}` : ''} could not be read: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }

  /**
   * Move one vault page's leftovers into its vault (#1842): the shared-pool
   * files it uses (`AttachmentManager.movePoolFilesIntoVault`) and its
   * footnotes and comments from the public folders
   * (`FootnoteManager` / `CommentManager.moveOutside…IntoVault`), each by its
   * own manager through the vault's store I/O — sealed when the vault is. A
   * pool file another public page uses is copied, never taken from it.
   *
   * `page` null is the startup check's "pages named by shared records": every
   * page of that vault a shared-pool record still names, files only.
   *
   * Who may: the vault's owner, in their own session (a sealed vault needs its
   * key, so it must be open); for a vault that isn't sealed, also someone
   * holding `admin-system`. A sealed vault asked for by anyone but its owner
   * is refused, and nothing changes.
   *
   * Recorded as `vault-repair` before anything moves (on-failure refuse), with
   * the counts it is about to move. Then the three checks run again, so the
   * subsystem banner clears once nothing is left.
   */
  async repairVaultPage(
    target: { owner: string; vault: string; page: string | null },
    ctx: ActorContext,
    opts: { recheck?: boolean } = {}
  ): Promise<VaultRepairResult> {
    if (!ctx) throw new Error('PageManager.repairVaultPage requires an ActorContext');
    const { owner, vault, page } = target;
    if (!this.#provider?.listPrivateStorePages || !isSafePathSegment(owner) || !isValidStoreId(vault) || (page !== null && !isSafePathSegment(page))) {
      return { ok: false, refusal: 'not-found', message: 'There is no such vault page.' };
    }
    const decided = await this.repairAuthority(ctx, owner, vault, 'permits');
    if (!decided.ok) return decided;

    const { attachments, footnotes, comments } = this.repairManagers();
    const { pagesDirectory, layout } = this.vaultPaths();
    const where = { owner, store: vault };
    const listed = (await this.#provider.listPrivateStorePages(ctx, owner)).filter((p) => p.store === vault);
    const contentOf = async (name: string): Promise<string> => (await this.#provider?.getPage(name, ctx))?.content ?? '';

    // What to repair: the page asked for, or every page shared records name.
    const work: Array<{ name: string | null; content: string; notesOf: string | null }> = [];
    if (page !== null) {
      const hit = listed.find((p) => p.uuid === page);
      if (!hit && !(await isVaultPageUuid(pagesDirectory, layout, where, page))) {
        return { ok: false, refusal: 'not-found', message: 'There is no such page in this vault.' };
      }
      // A page in the vault's trash has no live name: only its notes move.
      const name = hit ? formatPrivatePageName(owner, vault, hit.title) : null;
      work.push({ name, content: name ? await contentOf(name) : '', notesOf: page });
    } else {
      for (const name of await attachments?.poolMentionedVaultPages(owner, vault) ?? []) {
        const title = parsePrivatePageName(name)?.title;
        work.push({ name, content: listed.some((p) => p.title === title) ? await contentOf(name) : '', notesOf: null });
      }
    }

    const run = async (dryRun: boolean): Promise<VaultRepairCounts> => {
      const counts: VaultRepairCounts = { filesMoved: 0, filesCopied: 0, footnotes: 0, comments: 0 };
      for (const w of work) {
        if (w.name && attachments) {
          const files = await attachments.movePoolFilesIntoVault(w.name, w.content, ctx, { dryRun });
          counts.filesMoved += files.moved;
          counts.filesCopied += files.copied;
        }
        if (w.notesOf) {
          counts.footnotes += await footnotes?.moveOutsideFootnotesIntoVault(where, w.notesOf, ctx, { dryRun }) ?? 0;
          counts.comments += await comments?.moveOutsideCommentsIntoVault(where, w.notesOf, ctx, { dryRun }) ?? 0;
        }
      }
      return counts;
    };

    let counts = await run(true);
    if (counts.filesMoved + counts.filesCopied + counts.footnotes + counts.comments > 0) {
      // Recorded first (on-failure refuse): a repair that can't be recorded doesn't happen.
      const who = actorOf(ctx);
      // #2041: the vault's owner is named by identity @id; a name with no account as written.
      const ownerId = (await this.engine.getManager<IdentityManager>('IdentityManager')
        ?.identityIdOf(systemContext(this.engine, 'record a vault repair: the owner identity @id (#2041)'), owner)) ?? owner;
      await recordAuditEvent(this.engine.getManager('AuditManager'), {
        eventType: AUDIT_EVENT.VAULT_REPAIR,
        ...who,
        action: 'repair',
        result: 'success',
        severity: 'medium',
        resource: page ?? `${owner}/${vault}`,
        resourceType: page ? 'page' : 'vault',
        metadata: { ...who.metadata, owner: ownerId, ownerUser: owner, vault, pageUuid: page, as: decided.as, sealed: decided.sealed, pages: work.length, ...counts }
      });
      counts = await run(false);
      // #1461: owner, vault and uuid; never a title or a file name.
      logger.info(`[PageManager] Vault repair (#1842) in ${owner}/${vault}${page ? ` page ${page}` : ''}: ${counts.filesMoved} file(s) moved, ${counts.filesCopied} copied, ${counts.footnotes} footnote(s), ${counts.comments} comment file(s)`);
    }
    if (opts.recheck !== false) await this.recheckVaultRepairs();
    return { ok: true, as: decided.as, ...counts };
  }

  /**
   * "Repair all I can" (#1842): every listed item `ctx` may repair, one by
   * one through {@link repairVaultPage}; one item's failure never stops the
   * rest. The checks run again once, at the end.
   *
   * @param opts.ownOnly - Only `ctx`'s own vaults (the profile's "Move all into my vaults")
   */
  async repairAllVaultPages(
    ctx: ActorContext,
    opts: { ownOnly?: boolean } = {}
  ): Promise<{ repaired: number; refused: number; failed: number } & VaultRepairCounts> {
    const total = { repaired: 0, refused: 0, failed: 0, filesMoved: 0, filesCopied: 0, footnotes: 0, comments: 0 };
    try {
      const items = (await this.listVaultRepairs(ctx))
        .filter((it) => !opts.ownOnly || mayActInPrivateContainer(ctx, it.owner, { vault: it.vault }));
      for (const it of items) {
        if (!it.may) { total.refused++; continue; }
        try {
          const result = await this.repairVaultPage({ owner: it.owner, vault: it.vault, page: it.page }, ctx, { recheck: false });
          if (!result.ok) { total.refused++; continue; }
          total.repaired++;
          total.filesMoved += result.filesMoved;
          total.filesCopied += result.filesCopied;
          total.footnotes += result.footnotes;
          total.comments += result.comments;
        } catch (err) {
          total.failed++;
          logger.error(`[PageManager] Vault repair (#1842) failed for ${it.owner}/${it.vault}${it.page ? ` page ${it.page}` : ''}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } finally {
      await this.recheckVaultRepairs();
    }
    return total;
  }

  /** The three startup checks, run again (#1842). */
  private async recheckVaultRepairs(): Promise<void> {
    const { attachments, footnotes, comments } = this.repairManagers();
    await attachments?.recheckVaultPagesUsingPoolFiles();
    await footnotes?.recheckVaultPageNotesOutside();
    await comments?.recheckVaultPageNotesOutside();
  }

  private repairManagers(): { attachments: AttachmentManager | null; footnotes: FootnoteManager | null; comments: CommentManager | null } {
    return {
      attachments: this.engine.getManager<AttachmentManager>('AttachmentManager') ?? null,
      footnotes: this.engine.getManager<FootnoteManager>('FootnoteManager') ?? null,
      comments: this.engine.getManager<CommentManager>('CommentManager') ?? null
    };
  }

  private vaultPaths(): { pagesDirectory: string; layout: ReturnType<typeof privateStoreLayoutFromConfig> } {
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    return {
      pagesDirectory: configManager?.getResolvedDataPath?.('ngdpbase.page.provider.filesystem.storagedir', './data/pages') ?? './data/pages',
      layout: privateStoreLayoutFromConfig((key, fallback) => configManager ? configManager.getProperty(key, fallback) : fallback)
    };
  }

  /** `admin-system`, asked of the PDP: `permits` at the door, `holds` for an affordance (#1635). */
  private async adminSystem(ctx: ActorContext, ask: 'permits' | 'holds'): Promise<boolean> {
    const pdp = this.engine.getManager<PolicyDecisionPoint>('PolicyDecisionPoint');
    if (!pdp) return false;
    return ask === 'permits' ? pdp.permits(ctx, 'admin-system') : pdp.holds(ctx, 'admin-system');
  }

  /**
   * Who may move leftovers into `owner`'s vault `vault` (#1842). The owner (the
   * container rule, then `page-edit` in the vault, which `vault-owner` gives),
   * with the vault open when it is sealed; for a vault that isn't sealed, also
   * someone holding `admin-system` — the boot migration's reach (#1460),
   * which writes into unsealed vaults with no owner present. A sealed vault
   * needs its owner's key, so no one else can.
   */
  private async repairAuthority(
    ctx: ActorContext,
    owner: string,
    vault: string,
    ask: 'permits' | 'holds'
  ): Promise<{ ok: true; as: 'owner' | 'admin'; sealed: boolean } | { ok: false; refusal: VaultRepairRefusal; message: string }> {
    const { pagesDirectory, layout } = this.vaultPaths();
    const state = (await readVaultSealState(pagesDirectory, owner, vault, layout).catch(() => null))?.state ?? 'mismatch';
    if (state === 'unopened' || state === 'mismatch') {
      return { ok: false, refusal: 'vault-not-open', message: `Vault '${vault}' is of a sealed kind but isn't sealed yet, so nothing can be written into it until its owner opens it at /stores/${vault}. Nothing was changed.` };
    }
    const sealed = state === 'sealed';
    if (mayActInPrivateContainer(ctx, owner, { vault })) {
      const pdp = this.engine.getManager<PolicyDecisionPoint>('PolicyDecisionPoint');
      if (!(await permitsInVault(pdp, ctx, 'page-edit', { owner, vault, resource: `repair:${vault}` }))) {
        return { ok: false, refusal: 'denied', message: 'You may not change pages in this vault. Nothing was changed.' };
      }
      if (sealed && !unlockedStoreIdsFor(ctx).includes(vault)) {
        return { ok: false, refusal: 'locked', message: `Your vault '${vault}' is locked. Unlock it with your password first; nothing was changed.` };
      }
      return { ok: true, as: 'owner', sealed };
    }
    if (sealed) {
      return { ok: false, refusal: 'owner-only', message: `${owner}'s vault '${vault}' is sealed: only ${owner} can move these into it, signed in with the vault open. Nothing was changed.` };
    }
    if (await this.adminSystem(ctx, ask)) return { ok: true, as: 'admin', sealed: false };
    return { ok: false, refusal: 'denied', message: 'Moving these into the vault needs its owner, or admin-system for a vault that isn\'t sealed. Nothing was changed.' };
  }

  /**
   * Flush any pending write queues in the provider (e.g. page-index writes).
   * Call before process exit to prevent data loss on unclean shutdown.
   */
  async flushWriteQueue(): Promise<void> {
    const provider = this.#provider as { flushWriteQueue?: () => Promise<void> } | null;
    if (provider?.flushWriteQueue) {
      await provider.flushWriteQueue();
    }
  }

  /**
   * Shutdown the PageManager and its provider
   *
   * Cleanly shuts down the provider, closing connections and flushing caches.
   *
   * @async
   * @returns {Promise<void>}
   */
  async shutdown(): Promise<void> {
    if (this.#provider && this.#provider.shutdown) {
      await this.#provider.shutdown();
    }
    logger.info('PageManager shut down');
  }

  /**
   * Backup all pages through the provider
   *
   * Delegates to the provider's backup() method to serialize all page data.
   * The backup includes all page content, metadata, and directory structure.
   *
   * @returns {Promise<BackupData>} Backup data from provider
   */
  async backup(options?: ManagerBackupOptions): Promise<BackupData> {
    logger.info('[PageManager] Starting backup...');

    if (!this.#provider) {
      logger.warn('[PageManager] No provider available for backup');
      return {
        managerName: 'PageManager',
        timestamp: new Date().toISOString(),
        providerClass: null,
        data: null,
        note: 'No provider initialized'
      };
    }

    try {
      let providerBackup: Record<string, unknown> | null = null;
      if (this.#provider.backup) {
        providerBackup = await (options?.archive ? this.#provider.backup(options.archive) : this.#provider.backup());
      }

      const warnings = Array.isArray(providerBackup?.privateWarnings)
        ? (providerBackup.privateWarnings as unknown[]).filter((w): w is string => typeof w === 'string')
        : [];
      return {
        managerName: 'PageManager',
        timestamp: new Date().toISOString(),
        providerClass: this.providerClass,
        providerBackup: providerBackup,
        ...(warnings.length > 0 ? { warnings } : {})
      };
    } catch (error) {
      logger.error('[PageManager] Backup failed:', error);
      throw error;
    }
  }

  /** Pages restore staged for the next start when the active provider supports it (#3399). */
  override restoreIsStaged(): boolean {
    return typeof this.#provider?.stageRestore === 'function';
  }

  /**
   * Restore pages from backup data
   *
   * Delegates to the provider's restore() method to recreate all pages
   * from the backup data.
   *
   * @param {BackupData} backupData - Backup data from backup() method
   * @returns {Promise<void>}
   */
  async restore(backupData: BackupData, options?: ManagerRestoreOptions): Promise<void> {
    logger.info('[PageManager] Starting restore...');

    if (!backupData) {
      throw new Error('PageManager: No backup data provided for restore');
    }

    if (!this.#provider) {
      throw new Error('PageManager: No provider available for restore');
    }

    // Check for provider mismatch
    if (backupData.providerClass && typeof backupData.providerClass === 'string' && backupData.providerClass !== this.providerClass) {
      logger.warn(`[PageManager] Provider mismatch: backup has ${backupData.providerClass}, current is ${this.providerClass}`);
    }

    try {
      if (options?.siteRestore) {
        if (!backupData.providerBackup) {
          logger.warn('[PageManager] No provider backup data found in backup; pages left as they are');
          return;
        }
        if (typeof this.#provider.stageRestore !== 'function') {
          throw new Error(`PageManager: provider ${this.providerClass ?? 'unknown'} does not support staged restore`);
        }
        const result = options.readArchive
          ? await this.#provider.stageRestore(backupData.providerBackup as Record<string, unknown>, options.siteRestore, options.readArchive)
          : await this.#provider.stageRestore(backupData.providerBackup as Record<string, unknown>, options.siteRestore);
        logger.warn('📄 Pages staged — applied at the next start with the rest of the site restore (#3399)');
        if (result?.privateOmitted) {
          const message = `This backup omitted all private stores (${result.privateOmitted.reason}), so private vaults and shared folders were not staged.`;
          logger.error(`📄 [PageManager] ${message}`);
          try {
            await this.engine.getManager<NotificationManager>('NotificationManager')
              ?.notifyAdmins({ level: 'error', title: 'Private stores in the backup were not restored', message });
          } catch (err) {
            logger.error('📄 [PageManager] The notification could not be sent:', err);
          }
        }
        return;
      }

      if (backupData.providerBackup && this.#provider.restore) {
        if (options?.readArchive) await this.#provider.restore(backupData.providerBackup as Record<string, unknown>, options.readArchive);
        else await this.#provider.restore(backupData.providerBackup as Record<string, unknown>);
        logger.info('[PageManager] Restore completed successfully');
      } else {
        logger.warn('[PageManager] No provider backup data found in backup or provider does not support restore');
      }
    } catch (error) {
      logger.error('[PageManager] Restore failed:', error);
      throw error;
    }
  }
}

export default PageManager;
