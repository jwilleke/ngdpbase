/**
 * Private-store paths (#1383, epic #1382).
 *
 * On-disk join (law): resolved pages `storagedir` + `privateroot` + userid + storeid + file.
 * That is `{pagesDirectory}/{privateroot}/{user}/{store}/…` — a segment under the
 * existing pages directory (SLOW), not `${SLOW_STORAGE}/private` and not FAST_STORAGE.
 * User catalogs (`user-index.json` and siblings) live in that same user dir.
 *
 * Helpers take an optional layout override so unit tests need no live engine.
 *
 * ## What a store holds, and where these names are set
 *
 * A store is self-contained: everything about its pages is inside it, so a
 * takeout is "copy this directory" and nothing of it sits in a shared index.
 *
 * ```
 * private/{user}/user-keys.json        the user's wrapped keys (#1414)
 * private/{user}/user-index.json       legacy: read once at unlock, then removed (#1385, #1456)
 * private/{user}/{store}/store.json    this store: its kind, encrypt, wrapped DEK (#1414)
 * private/{user}/{store}/pages-index.json    its pages (#1456)
 * private/{user}/{store}/files-index.json    its files (#1400)
 * private/{user}/{store}/search-index.json   its saved search index (#1458)
 * private/{user}/{store}/deleted-index.json  its trash (#1459)
 * private/{user}/{store}/migrations.json     the one-time migrations it has had (#1457)
 * private/{user}/{store}/{uuid}.md           a page
 * private/{user}/{store}/versions/{uuid}/    that page's history
 * private/{user}/{store}/deleted/{uuid}.md   a deleted page, until it is purged
 * private/{user}/{store}/attachments/        its files (#1400)
 * private/{user}/{store}/footnotes/{uuid}.json   a page's footnotes (#1839)
 * private/{user}/{store}/comments/{uuid}/        a page's comments (#1839)
 * ```
 *
 * Every one of those names is DEFINED HERE, in
 * {@link DEFAULT_PRIVATE_STORE_LAYOUT} — not in `config/app-default-config.json`.
 * They are a disk convention this code owns, not a setting anyone tunes. An
 * instance that must override one may still set the matching
 * `ngdpbase.page.provider.filesystem.private.files.*` key (see
 * {@link privateStoreLayoutFromConfig}); the default it overrides lives here.
 *
 * Every file but `store.json` is written through the store's `StoreFileIO`, so
 * it is ciphertext at rest exactly when the store is encrypted. `store.json` is
 * the one that cannot be: it holds the wrapped key needed to open the rest.
 */

import path from 'path';
import { privateAsBoolean } from './pageFrontmatter.js';
import { SITE_ENCRYPT } from './systemCategoryRules.js';

export type PrivateStoreLayoutFiles = {
  userkeys: string;
  userindex: string;
  storemeta: string;
  /** A store's own file index, beside `store.json` (#1400). */
  storefiles: string;
  /** A store's own page index, beside `store.json` (#1456). */
  storepages: string;
  /** A store's own saved search index, beside its page index (#1458). */
  storesearch: string;
  /** Which one-time migrations this store has had, beside its indexes (#1457). */
  storemigrations: string;
  /** A store's own trash record, beside its page index (#1459). */
  storedeleted: string;
};

export type PrivateStoreLayout = {
  privateRoot: string;
  defaultStoreId: string;
  versionsDir: string;
  deletedDir: string;
  /** Non-page files inside a store: `{store}/{attachmentsDir}/{uuid}.ext` (#1400) */
  attachmentsDir: string;
  /** A page's footnotes: `{store}/{footnotesDir}/{uuid}.json` (#1839) */
  footnotesDir: string;
  /** A page's comments: `{store}/{commentsDir}/{uuid}/{id}.json` (#1839) */
  commentsDir: string;
  files: PrivateStoreLayoutFiles;
  /**
   * The vault ids whose kind is sealed: the system-category entries that
   * declare the vault with `encrypt: true` (#1834). Read from configuration
   * with the rest of the layout, so every store I/O decision — which already
   * carries the layout — consults the kind as well as the vault's
   * `store.json`, and a sealed kind's vault without a sealed `store.json`
   * fails closed instead of being read and written in the clear.
   */
  sealedVaults: readonly string[];
};

export type PrivateStoreLayoutOverrides = Partial<Omit<PrivateStoreLayout, 'files'>> & {
  files?: Partial<PrivateStoreLayoutFiles>;
};

export const DEFAULT_PRIVATE_STORE_LAYOUT: PrivateStoreLayout = {
  privateRoot: 'vaults',
  defaultStoreId: 'default',
  versionsDir: 'versions',
  deletedDir: 'deleted',
  attachmentsDir: 'attachments',
  footnotesDir: 'footnotes',
  commentsDir: 'comments',
  files: {
    userkeys: 'user-keys.json',
    userindex: 'user-index.json',
    storemeta: 'store.json',
    storefiles: 'files-index.json',
    storepages: 'pages-index.json',
    storesearch: 'search-index.json',
    storemigrations: 'migrations.json',
    storedeleted: 'deleted-index.json'
  },
  sealedVaults: []
};

export const DEFAULT_PRIVATE_STORE = DEFAULT_PRIVATE_STORE_LAYOUT.defaultStoreId;
export const STORE_META_FILENAME = DEFAULT_PRIVATE_STORE_LAYOUT.files.storemeta;

export function resolvePrivateStoreLayout(
  overrides?: PrivateStoreLayoutOverrides
): PrivateStoreLayout {
  if (!overrides) return DEFAULT_PRIVATE_STORE_LAYOUT;
  return {
    privateRoot: overrides.privateRoot ?? DEFAULT_PRIVATE_STORE_LAYOUT.privateRoot,
    defaultStoreId: overrides.defaultStoreId ?? DEFAULT_PRIVATE_STORE_LAYOUT.defaultStoreId,
    versionsDir: overrides.versionsDir ?? DEFAULT_PRIVATE_STORE_LAYOUT.versionsDir,
    deletedDir: overrides.deletedDir ?? DEFAULT_PRIVATE_STORE_LAYOUT.deletedDir,
    attachmentsDir: overrides.attachmentsDir ?? DEFAULT_PRIVATE_STORE_LAYOUT.attachmentsDir,
    footnotesDir: overrides.footnotesDir ?? DEFAULT_PRIVATE_STORE_LAYOUT.footnotesDir,
    commentsDir: overrides.commentsDir ?? DEFAULT_PRIVATE_STORE_LAYOUT.commentsDir,
    files: {
      ...DEFAULT_PRIVATE_STORE_LAYOUT.files,
      ...overrides.files
    },
    sealedVaults: overrides.sealedVaults ?? DEFAULT_PRIVATE_STORE_LAYOUT.sealedVaults
  };
}

/** The user-level catalog filenames from layout (not a second hardcoded list). */
export function privateUserCatalogFiles(layout?: PrivateStoreLayoutOverrides): Set<string> {
  const files = resolvePrivateStoreLayout(layout).files;
  return new Set([files.userkeys, files.userindex]);
}

export const PRIVATE_USER_CATALOG_FILES = privateUserCatalogFiles();

/**
 * A system-category's vault, read from its `storageLocation.privatestore`
 * (#1504): `pages/vaults/{user}/journal/` → `{ root: 'vaults', vaultId: 'journal' }`.
 * The shape is fixed — `pages/`, the vaults' parent folder, the `{user}`
 * placeholder, the vault id — and `null` for anything else, so a malformed
 * entry never names a folder.
 */
export function parsePrivatestore(value: unknown): { root: string; vaultId: string } | null {
  if (typeof value !== 'string') return null;
  const parts = value.replace(/\/$/, '').split('/');
  if (parts.length !== 4 || parts[0] !== 'pages' || parts[2] !== '{user}') return null;
  const [, root, , vaultId] = parts;
  if (!isSafePathSegment(root) || !isValidStoreId(vaultId)) return null;
  return { root, vaultId };
}

/** One `ngdpbase.system-category` entry that declares a vault. */
export interface SystemCategoryVault {
  key: string;
  root: string;
  vaultId: string;
  isDefault: boolean;
  /**
   * Whether a copy of this vault is sealed: the entry's own `encrypt`, or for
   * `"site"` (#3090) the default system-category's, resolved here so every
   * reader gets a boolean.
   */
  encrypt: boolean;
}

/** The entries of `ngdpbase.system-category` that declare a vault, in config order. */
export function systemCategoryVaults(categories: unknown): SystemCategoryVault[] {
  if (!categories || typeof categories !== 'object') return [];
  const vaults: SystemCategoryVault[] = [];
  // #3090: `"site"` follows the default system-category's own `encrypt`, which
  // is a boolean and nothing else (the default entry cannot say "site").
  const defaultEntry = Object.values(categories as Record<string, unknown>)
    .find((entry) => (entry as { default?: unknown } | null)?.default === true) as { encrypt?: unknown } | undefined;
  const defaultEncrypt = defaultEntry?.encrypt === true;
  for (const [key, entry] of Object.entries(categories as Record<string, unknown>)) {
    const e = entry as { default?: unknown; encrypt?: unknown; storageLocation?: { privatestore?: unknown } } | null;
    const parsed = parsePrivatestore(e?.storageLocation?.privatestore);
    const isDefault = e?.default === true;
    // `encrypt` is read as the boolean it is and nothing else: a string "true" is not a switch.
    // `"site"` is the one word: the site's default setting, on a non-default entry.
    const encrypt = e?.encrypt === SITE_ENCRYPT && !isDefault ? defaultEncrypt : e?.encrypt === true;
    if (parsed) vaults.push({ key, ...parsed, isDefault, encrypt });
  }
  return vaults;
}

/**
 * The vault ids whose kind is sealed (#1834). Where two entries name the
 * same vault, the first is the kind, as `storeKindFromConfig` reads it.
 */
function sealedVaultIds(vaults: SystemCategoryVault[]): string[] {
  const seen = new Set<string>();
  const sealed: string[] = [];
  for (const v of vaults) {
    if (seen.has(v.vaultId)) continue;
    seen.add(v.vaultId);
    if (v.encrypt) sealed.push(v.vaultId);
  }
  return sealed;
}

export function privateStoreLayoutFromConfig(
  getProperty: (key: string, defaultValue: string) => unknown
): PrivateStoreLayout {
  const str = (key: string, fallback: string): string => {
    const value = getProperty(key, fallback);
    return typeof value === 'string' && value.length > 0 ? value : fallback;
  };
  const d = DEFAULT_PRIVATE_STORE_LAYOUT;
  // #1504: where the vaults live, and which one is a person's ordinary vault,
  // are said once — by the system-category entries' privatestore — not by
  // settings of their own. Startup refuses entries that disagree on the parent
  // (ValidationManager), so the first vault's parent is every vault's.
  const vaults = systemCategoryVaults(getProperty('ngdpbase.system-category', ''));
  return {
    privateRoot: vaults[0]?.root ?? d.privateRoot,
    defaultStoreId: vaults.find((v) => v.isDefault)?.vaultId ?? d.defaultStoreId,
    versionsDir: str('ngdpbase.page.provider.filesystem.versionsdir', d.versionsDir),
    deletedDir: str('ngdpbase.page.provider.filesystem.deleteddir', d.deletedDir),
    attachmentsDir: str('ngdpbase.page.provider.filesystem.attachmentsdir', d.attachmentsDir),
    footnotesDir: str('ngdpbase.page.provider.filesystem.footnotesdir', d.footnotesDir),
    commentsDir: str('ngdpbase.page.provider.filesystem.commentsdir', d.commentsDir),
    files: {
      userkeys: str('ngdpbase.page.provider.filesystem.private.files.userkeys', d.files.userkeys),
      userindex: str('ngdpbase.page.provider.filesystem.private.files.userindex', d.files.userindex),
      storemeta: str('ngdpbase.page.provider.filesystem.private.files.storemeta', d.files.storemeta),
      storefiles: str('ngdpbase.page.provider.filesystem.private.files.storefiles', d.files.storefiles),
      storepages: str('ngdpbase.page.provider.filesystem.private.files.storepages', d.files.storepages),
      storesearch: str('ngdpbase.page.provider.filesystem.private.files.storesearch', d.files.storesearch),
      storemigrations: str(
        'ngdpbase.page.provider.filesystem.private.files.storemigrations',
        d.files.storemigrations
      ),
      storedeleted: str(
        'ngdpbase.page.provider.filesystem.private.files.storedeleted',
        d.files.storedeleted
      )
    },
    sealedVaults: sealedVaultIds(vaults)
  };
}

/** A store id is a plain slug — an addon slug or `default` — never a path (#1383). */
const STORE_ID_SOURCE = '[a-z0-9]+(?:-[a-z0-9]+)*';
const STORE_ID_PATTERN = new RegExp(`^${STORE_ID_SOURCE}$`);

export function isValidStoreId(store: string): boolean {
  return STORE_ID_PATTERN.test(store);
}

/**
 * A private page's name (#1456, operator 2026-09-22): `vaults/{owner}/{store}/{title}` —
 * the same string as its URL without the leading slash. Wherever the system
 * passes a page name, a private page is named this way; a plain title always
 * means a public page. Titles never contain `/` (#1455), so the parts are
 * unambiguous. Was `private/` until #1506.
 */
export const PRIVATE_PAGE_NAME_PREFIX = 'vaults/';

/** The first path segment of a private page's URL: `/vaults/{owner}/{store}/{title}`. */
export const PRIVATE_URL_SEGMENT = PRIVATE_PAGE_NAME_PREFIX.slice(0, -1);

/**
 * The vault parent folder, page-name prefix and URL segment before #1506
 * (operator, 2026-09-28): `pages/private/`, `private/{owner}/{store}/{title}`,
 * `/private/…`. Read only by the one-time move to `vaults` and by the things
 * that must never mistake a leftover `private/` folder for public pages.
 */
export const LEGACY_PRIVATE_ROOT = 'private';

/**
 * The reserved start of a private page's slug: `vaults--{owner}-{vault}-{title}`.
 * No public slug contains `--`, so the two can never collide. Was `private--`
 * until #1507 (operator, 2026-09-29), for the same reason the page name moved
 * from `private/` to `vaults/` in #1506.
 */
export const PRIVATE_SLUG_PREFIX = 'vaults--';

export interface PrivatePageName {
  owner: string;
  store: string;
  title: string;
}

/**
 * The organization's shared folders (#1775, #2125) are kept as one more
 * container under the vaults' parent folder, owned by this reserved name
 * rather than a user: `pages/vaults/shared-folders/{folder}/`, laid out as a
 * vault is. So the page and file doors, the per-folder page, file and search
 * indexes, history, trash, backup and every scanner that keeps vault content
 * out of the shared indexes treat a folder exactly as they treat a vault.
 * What differs is who may act (a permission, `shared-folder-read` /
 * `shared-folder-file` on `shared/{folder}`, never the owner rule:
 * `utils/sharedFolderAccess.ts`), where the key comes from (the server, by
 * SharedFolderManager), and the name: `shared/{folder}/{title}`, which is
 * also its URL. No account can be called this (`RESERVED_USERNAMES`).
 */
export const SHARED_FOLDER_OWNER = 'shared-folders';

/**
 * Whether `id` has the shape a store gives a file (`crypto.randomUUID()`), so
 * a takeout's file can be stored under it again (#2188). Anything else, a
 * path or a pool's content hash among them, is never reused as a file name.
 */
export function isRestorableFileId(id: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id);
}

/** A shared folder page's name, and its URL without the leading slash: `shared/{folder}/{title}`. */
export const SHARED_PAGE_NAME_PREFIX = 'shared/';

/** The first path segment of a shared folder's URL: `/shared/{folder}/{title}`. */
export const SHARED_URL_SEGMENT = SHARED_PAGE_NAME_PREFIX.slice(0, -1);

/** True when `owner` is the shared folders' container, not a user's. */
export function isSharedFolderOwner(owner: unknown): boolean {
  return owner === SHARED_FOLDER_OWNER;
}

export function formatPrivatePageName(owner: string, store: string, title: string): string {
  if (isSharedFolderOwner(owner)) return `${SHARED_PAGE_NAME_PREFIX}${store}/${title}`;
  return `${PRIVATE_PAGE_NAME_PREFIX}${owner}/${store}/${title}`;
}

/**
 * The parts of a private page name, or null when `name` is not one. A shared
 * folder's page, `shared/{folder}/{title}`, reads as the container
 * {@link SHARED_FOLDER_OWNER}'s; `vaults/shared-folders/…` is not a name.
 */
export function parsePrivatePageName(name: unknown): PrivatePageName | null {
  if (typeof name !== 'string') return null;
  if (name.startsWith(SHARED_PAGE_NAME_PREFIX)) {
    const parts = name.slice(SHARED_PAGE_NAME_PREFIX.length).split('/');
    if (parts.length !== 2) return null;
    const [store, title] = parts;
    if (!isValidStoreId(store) || !title.trim()) return null;
    return { owner: SHARED_FOLDER_OWNER, store, title };
  }
  if (!name.startsWith(PRIVATE_PAGE_NAME_PREFIX)) return null;
  const parts = name.slice(PRIVATE_PAGE_NAME_PREFIX.length).split('/');
  if (parts.length !== 3) return null;
  const [owner, store, title] = parts;
  if (!owner || !isSafePathSegment(owner) || isSharedFolderOwner(owner) || !isValidStoreId(store) || !title.trim()) return null;
  return { owner, store, title };
}

/**
 * A page's name for a log line (#1461, #2118, #2178): a private page's title
 * stays out of logs, so it goes by its uuid, from its `metadata` — with its
 * owner and store when its name holds them, and as "uuid unknown" before it
 * has one. A private page saved under its bare title (#1520) is known only by
 * its `metadata`. A public page goes by its name, and its uuid when known.
 * The audit record is not a log line: it keeps the page's name.
 */
export function nameForLog(pageName: string, metadata?: { private?: unknown; uuid?: unknown } | null): string {
  const uuid = typeof metadata?.uuid === 'string' && metadata.uuid ? metadata.uuid : null;
  const byUuid = `(uuid ${uuid ?? 'unknown'})`;
  const vault = parsePrivatePageName(pageName);
  if (vault) return `a page in ${vault.owner}'s store '${vault.store}' ${byUuid}`;
  if (metadata && privateAsBoolean({ ...metadata }).private === true) return `a private page ${byUuid}`;
  return uuid ? `'${pageName}' ${byUuid}` : `'${pageName}'`;
}

/**
 * The name a page an identifier opened is known by: its title — the
 * identifier may be a uuid or slug, and every downstream index is keyed by
 * title — or, for a vault page, its vault name (#1539). A vault page's bare
 * title is a PUBLIC page's name, so the door would judge, and a write would
 * hit, a different page.
 */
export function canonicalPageName(identifier: string, metadata: { title?: string } | null | undefined): string {
  const privateName = parsePrivatePageName(identifier);
  return privateName
    ? formatPrivatePageName(privateName.owner, privateName.store, metadata?.title || privateName.title)
    : metadata?.title || identifier;
}

/**
 * A private page's LINK target, written inside brackets as `{store}/{Title}`
 * (#1457). The store belongs to the owner of the page the link sits in, so the
 * target names no user — {@link formatPrivatePageName} supplies the owner.
 *
 * `null` for anything else, including a target whose first segment is not a
 * store id (`Docs/Setup`) and one with a second `/`: titles never contain one
 * (#1455), so a deeper path is not a private page.
 */
export function parsePrivateLinkTarget(target: string): { store: string; title: string } | null {
  const slash = target.indexOf('/');
  if (slash <= 0) return null;
  const store = target.slice(0, slash);
  const title = target.slice(slash + 1);
  if (!isValidStoreId(store) || !title.trim() || title.includes('/')) return null;
  return { store, title };
}

/**
 * Could this content hold a `[store/Title]` link? A cheap pre-test so only a
 * page that may carry one pays for the owner lookup a render needs (#1457).
 * Non-global, so it is stateless and safe to share.
 */
const PRIVATE_LINK_CANDIDATE = new RegExp(`\\[(?:[^|\\]\\n]*\\|)?${STORE_ID_SOURCE}/[^\\]\\n]+\\]`);

export function mayContainPrivateLink(content: string): boolean {
  return PRIVATE_LINK_CANDIDATE.test(content);
}

/** Refuse a store id that is not a plain slug. Every join below runs it. */
export function assertStoreId(store: string): string {
  if (!isValidStoreId(store)) {
    throw new Error(`Invalid private store id ${JSON.stringify(store)}: must be a lowercase slug`);
  }
  return store;
}

/**
 * A user folder or file name is exactly one path segment. Usernames have no
 * enforced shape, so this refuses only what could leave the folder: empty,
 * `.`, `..`, a separator, or NUL.
 */
export function isSafePathSegment(segment: string): boolean {
  return segment.length > 0 && segment !== '.' && segment !== '..' && !/[/\\\0]/.test(segment);
}

export function assertPathSegment(segment: string, what: string): string {
  if (!isSafePathSegment(segment)) {
    throw new Error(`Invalid private store ${what} ${JSON.stringify(segment)}: must be one path segment`);
  }
  return segment;
}

function pageBasename(uuidOrBasename: string): string {
  return assertPathSegment(
    uuidOrBasename.endsWith('.md') ? uuidOrBasename : `${uuidOrBasename}.md`,
    'file name'
  );
}

export function privatePageFilePath(
  pagesDirectory: string,
  creator: string,
  uuidOrBasename: string,
  store?: string,
  layout?: PrivateStoreLayoutOverrides
): string {
  const L = resolvePrivateStoreLayout(layout);
  const storeId = store ?? L.defaultStoreId;
  return path.join(
    pagesDirectory,
    L.privateRoot,
    assertPathSegment(creator, 'user'),
    assertStoreId(storeId),
    pageBasename(uuidOrBasename)
  );
}

export function privateUserDir(
  pagesDirectory: string,
  username: string,
  layout?: PrivateStoreLayoutOverrides
): string {
  return path.join(
    pagesDirectory,
    resolvePrivateStoreLayout(layout).privateRoot,
    assertPathSegment(username, 'user')
  );
}

export function privateUserKeysPath(
  pagesDirectory: string,
  username: string,
  layout?: PrivateStoreLayoutOverrides
): string {
  const L = resolvePrivateStoreLayout(layout);
  return path.join(privateUserDir(pagesDirectory, username, L), L.files.userkeys);
}

export function privateUserIndexPath(
  pagesDirectory: string,
  username: string,
  layout?: PrivateStoreLayoutOverrides
): string {
  const L = resolvePrivateStoreLayout(layout);
  return path.join(privateUserDir(pagesDirectory, username, L), L.files.userindex);
}

export function privateStoreRoot(
  pagesDirectory: string,
  creator: string,
  store?: string,
  layout?: PrivateStoreLayoutOverrides
): string {
  const L = resolvePrivateStoreLayout(layout);
  return path.join(privateUserDir(pagesDirectory, creator, L), assertStoreId(store ?? L.defaultStoreId));
}

/**
 * Folder for a store's non-page files: `{privateroot}/{user}/{store}/{attachmentsdir}` (#1386).
 * Never the store root — an uploaded `.md` there would scan as a page.
 */
export function privateStoreAttachmentsDir(
  pagesDirectory: string,
  creator: string,
  store?: string,
  layout?: PrivateStoreLayoutOverrides
): string {
  const L = resolvePrivateStoreLayout(layout);
  return path.join(privateStoreRoot(pagesDirectory, creator, store, L), L.attachmentsDir);
}

/** Non-page file in `{privateroot}/{user}/{store}/{attachmentsdir}/{file}` (#1386). */
export function privateStoreFilePath(
  pagesDirectory: string,
  creator: string,
  fileName: string,
  store?: string,
  layout?: PrivateStoreLayoutOverrides
): string {
  return path.join(
    privateStoreAttachmentsDir(pagesDirectory, creator, store, layout),
    assertPathSegment(fileName, 'file name')
  );
}

/**
 * True when `relParts` (path relative to the pages directory, split) names a
 * store's attachments folder: `{privateroot}/{user}/{store}/{attachmentsdir}`.
 * Depth-checked so a user or store that happens to be called `attachments` is not skipped.
 */
export function isPrivateStoreAttachmentsRel(
  relParts: string[],
  layout?: PrivateStoreLayoutOverrides
): boolean {
  const L = resolvePrivateStoreLayout(layout);
  return relParts.length === 4 && relParts[0] === L.privateRoot && relParts[3] === L.attachmentsDir;
}

export function storeMetaPath(
  pagesDirectory: string,
  creator: string,
  store?: string,
  layout?: PrivateStoreLayoutOverrides
): string {
  const L = resolvePrivateStoreLayout(layout);
  return path.join(privateStoreRoot(pagesDirectory, creator, store, L), L.files.storemeta);
}

/** A store's own file index: `{privateroot}/{user}/{store}/{storefiles}` (#1400). */
export function storeFileIndexPath(
  pagesDirectory: string,
  creator: string,
  store?: string,
  layout?: PrivateStoreLayoutOverrides
): string {
  const L = resolvePrivateStoreLayout(layout);
  return path.join(privateStoreRoot(pagesDirectory, creator, store, L), L.files.storefiles);
}

/** A store's own page index: `{privateroot}/{user}/{store}/{storepages}` (#1456). */
export function storePageIndexPath(
  pagesDirectory: string,
  creator: string,
  store?: string,
  layout?: PrivateStoreLayoutOverrides
): string {
  const L = resolvePrivateStoreLayout(layout);
  return path.join(privateStoreRoot(pagesDirectory, creator, store, L), L.files.storepages);
}

/** A store's own saved search index: `{privateroot}/{user}/{store}/{storesearch}` (#1458). */
export function storeSearchIndexPath(
  pagesDirectory: string,
  creator: string,
  store?: string,
  layout?: PrivateStoreLayoutOverrides
): string {
  const L = resolvePrivateStoreLayout(layout);
  return path.join(privateStoreRoot(pagesDirectory, creator, store, L), L.files.storesearch);
}

/**
 * A store's own trash record: `{privateroot}/{user}/{store}/{storedeleted}` (#1459).
 *
 * Beside the store's other indexes, so it is sealed exactly when the store is
 * and travels with it — a deleted private page leaves no trace outside its own
 * store, not in the global trash and not in `page-index.json`.
 */
export function storeDeletedIndexPath(
  pagesDirectory: string,
  creator: string,
  store?: string,
  layout?: PrivateStoreLayoutOverrides
): string {
  const L = resolvePrivateStoreLayout(layout);
  return path.join(privateStoreRoot(pagesDirectory, creator, store, L), L.files.storedeleted);
}

/** A store's record of the one-time migrations it has had (#1457). */
export function storeMigrationsPath(
  pagesDirectory: string,
  creator: string,
  store?: string,
  layout?: PrivateStoreLayoutOverrides
): string {
  const L = resolvePrivateStoreLayout(layout);
  return path.join(privateStoreRoot(pagesDirectory, creator, store, L), L.files.storemigrations);
}

export function privateVersionDirectory(
  pagesDirectory: string,
  creator: string,
  uuid: string,
  store?: string,
  layout?: PrivateStoreLayoutOverrides
): string {
  const L = resolvePrivateStoreLayout(layout);
  return path.join(
    privateStoreRoot(pagesDirectory, creator, store, L),
    L.versionsDir,
    assertPathSegment(uuid, 'page id')
  );
}

/**
 * Where a vault page's footnotes or comments are kept (#1839): a folder of
 * the vault, `{privateroot}/{user}/{store}/{footnotesDir|commentsDir}`, so
 * they are written through the vault's store I/O and sealed exactly when its
 * pages are. A public page's are in the managers' own folders.
 */
export function privateStoreNotesDir(
  pagesDirectory: string,
  creator: string,
  store: string,
  kind: 'footnotes' | 'comments',
  layout?: PrivateStoreLayoutOverrides
): string {
  const L = resolvePrivateStoreLayout(layout);
  return path.join(
    privateStoreRoot(pagesDirectory, creator, store, L),
    kind === 'footnotes' ? L.footnotesDir : L.commentsDir
  );
}

export function privateDeletedDirectory(
  pagesDirectory: string,
  creator: string,
  store?: string,
  layout?: PrivateStoreLayoutOverrides
): string {
  const L = resolvePrivateStoreLayout(layout);
  return path.join(privateStoreRoot(pagesDirectory, creator, store, L), L.deletedDir);
}

/** Pre-#1383 live file: `{pages}/{privateroot}/{user}/{file}.md`. */
export function legacyPrivatePageFilePath(
  pagesDirectory: string,
  creator: string,
  uuidOrBasename: string,
  layout?: PrivateStoreLayoutOverrides
): string {
  return path.join(
    privateUserDir(pagesDirectory, creator, layout),
    pageBasename(uuidOrBasename)
  );
}

/** Legacy `pages/versions/private` = join(versionsdir, privateroot). No extra key. */
export function legacyPrivateVersionsRoot(
  pagesDirectory: string,
  layout?: PrivateStoreLayoutOverrides
): string {
  const L = resolvePrivateStoreLayout(layout);
  return path.join(pagesDirectory, L.versionsDir, L.privateRoot);
}

/**
 * True when `filePath` is inside the private root of `pagesDirectory`. Measured
 * from the pages directory, not by searching the absolute path for `/private/`
 * — which matched every page on a host whose data sits under `/private/var`
 * or `/private/tmp` (macOS).
 */
export function pathContainsPrivateRoot(
  pagesDirectory: string,
  filePath: string,
  layout?: PrivateStoreLayoutOverrides
): boolean {
  return isUnderPrivateRoot(path.relative(pagesDirectory, filePath).split(path.sep), layout);
}

/**
 * Relative path from the pages directory, split on the platform separator.
 * `{privateroot}/{user}/{store}/{file}.md` → store layout.
 * `{privateroot}/{user}/{file}.md` → legacy layout (pre-#1383).
 *
 * `null` for anything else, including a store folder whose name is not a valid
 * store id. A caller that finds `null` for a path under the private root must
 * skip the file, never treat it as a public page ({@link isUnderPrivateRoot}).
 */
export function parsePrivatePageRel(
  relParts: string[],
  layout?: PrivateStoreLayoutOverrides
): { creator: string; store: string } | null {
  const L = resolvePrivateStoreLayout(layout);
  if (relParts[0] !== L.privateRoot) return null;
  const last = relParts[relParts.length - 1];
  if (!last || !last.toLowerCase().endsWith('.md')) return null;
  if (!isSafePathSegment(relParts[1] ?? '')) return null;
  if (relParts.length === 4) {
    return isValidStoreId(relParts[2]) ? { creator: relParts[1], store: relParts[2] } : null;
  }
  if (relParts.length === 3) {
    return { creator: relParts[1], store: L.defaultStoreId };
  }
  return null;
}

/**
 * The store that holds a file at any depth — the live page, a version blob,
 * a trash record or an attachment: `{privateroot}/{user}/{store}/…`. `null`
 * for a file that is not inside a store, including the user-level catalogues
 * beside the stores (#1415).
 */
export function parsePrivateStoreRel(
  relParts: string[],
  layout?: PrivateStoreLayoutOverrides
): { creator: string; store: string } | null {
  const L = resolvePrivateStoreLayout(layout);
  if (relParts.length < 4 || relParts[0] !== L.privateRoot) return null;
  if (!isSafePathSegment(relParts[1]) || !isValidStoreId(relParts[2])) return null;
  return { creator: relParts[1], store: relParts[2] };
}

/** True when a path relative to the pages directory is inside the private root. */
export function isUnderPrivateRoot(
  relParts: string[],
  layout?: PrivateStoreLayoutOverrides
): boolean {
  return relParts[0] === resolvePrivateStoreLayout(layout).privateRoot;
}
