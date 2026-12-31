import fs from 'fs-extra';
import { actorOf, type ActorContext } from '../context/ActorContext.js';
import path from 'path';
import {
  coerceToTypeOf,
  describePropertySource,
  ENV_KEYS_CONFIG_KEY,
  type EnvKeyMap,
  type PropertyDescription
} from '../utils/configEnvKeys.js';
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { WikiConfig } from '../types/Config.js';
import logger from '../utils/logger.js';
import { getDefaultCurrency } from '../utils/defaultCurrency.js';
import { CONFIG_KEY_ALLOWLIST, isProbedKey } from '../utils/configKeyAllowlist.js';
import BaseManager, { BackupData, type ManagerStatus, type ManagerRestoreOptions } from './BaseManager.js';
import { isSet, STORAGE_ENV_NAMES } from '../utils/instanceDataLocation.js';
import { configFilePaths, deepMergeObjects, enabledEntries, installCompletePath, isPlainObject, mergeArrays, readConfigFilesSync } from '../utils/configFiles.js';
import {
  migrateStoredPageWritePolicies,
  NARROWED_WRITES_KEY,
  narrowedRoleWrites,
  narrowedWritesFromRecord,
  clip,
  readNarrowedWrites,
  recordOfNarrowedWrites,
  restoreNarrowedWrites,
  withoutNarrowedWrites,
  type AppliedNarrowing,
  type NarrowedWrite
} from '../utils/pageWritePolicies.js';
import { legacyStoreKeys, legacyStoreKeysReason } from '../utils/legacyStoreKeys.js';
import { backUpBeforeRewrite, clipText, stripPolicyPriority } from '../utils/upgradeLeftovers.js';
import { addonProblemSubject, mergeConfigWithAddons, PERMISSIONS_KEY as PERMISSION_DEFINITIONS_KEY, type AddonDefaults } from '../utils/addonConfigLayer.js';
import type { AddonDatabaseDeclaration } from '../utils/addonDatabaseRules.js';
import type { WikiEngine } from '../types/WikiEngine.js';
import { recordAuditEvent, type AuditEventSink } from '../utils/auditEvents.js';
import { buildConfigChangeAuditEvent, isSecretKey } from '../utils/auditConfigChange.js';
import { hideDeclaredPaths, NO_SECRETS, secretKeys, valueLevels } from '../utils/sensitiveValues.js';
import { envRefName, mapConfigValue, pathString } from '../utils/configPaths.js';
import { AUDIT_EVENT } from '../utils/auditEventNames.js';
import { CONFIG_DATA_TOPIC } from '../cache/CacheDependencies.js';
import { readSharedGroupSetting } from '../utils/secretFileMode.js';

/** The config key naming which other keys hold secrets (#1030). */
import {
  configuredInstallSlugs,
  installedAddonsDir,
  splitAddonsPath,
  resolveAddonSlug
} from '../utils/addonsPathResolver.js';

/** The access policies setting, where the shipped role and category policies and a site's stored copies meet. */
const POLICIES_KEY = 'ngdpbase.access.policies';

interface ConfigManagerBackupData extends BackupData {
  customConfig: Partial<WikiConfig> | null;
  environment?: string;
  defaultConfig?: Partial<WikiConfig> | null;
  mergedConfig?: Partial<WikiConfig> | null;
  paths?: { defaultConfigPath: string; customConfigPath: string };
  statistics?: { defaultPropertiesCount: number; customPropertiesCount: number; mergedPropertiesCount: number };
}

/**
 * ConfigurationManager - Handles JSPWiki-compatible configuration management
 *
 * Implements a two-tier configuration system that merges default settings with
 * instance-specific overrides. This allows for flexible deployment configurations
 * while maintaining sensible defaults.
 *
 * Configuration merge order (later overrides earlier):
 * 1. config/app-default-config.json (base defaults - required, read-only)
 * 2. INSTANCE_DATA_FOLDER/config/app-custom-config.json (instance overrides - optional)
 *
 * INSTANCE_DATA_FOLDER defaults to './data' but can be set via environment variable
 * for Docker/Kubernetes deployments (typically '/app/data').
 *
 * @class ConfigurationManager
 *
 * @property {WikiEngine} engine - Reference to the wiki engine
 * @property {WikiConfig|null} defaultConfig - Default configuration (required)
 * @property {Partial<WikiConfig>|null} customConfig - Custom local overrides (optional)
 * @property {WikiConfig|null} mergedConfig - Final merged configuration
 * @property {string} environment - Current environment (from NODE_ENV)
 * @property {string} defaultConfigPath - Path to default config file
 * @property {string} customConfigPath - Path to custom config file
 *
 * @see {@link BaseManager} for base functionality
 *
 * @example
 * const configManager = engine.getManager('ConfigurationManager');
 * const appName = configManager.getApplicationName();
 * const port = configManager.getServerPort();
 */
class ConfigurationManager extends BaseManager {
  private defaultConfig: WikiConfig | null;
  private customConfig: Partial<WikiConfig> | null;
  private mergedConfig: WikiConfig | null;
  /** #1190: keys already warned about as undeclared; each is warned once per process. */
  private readonly warnedUndeclared = new Set<string>();
  /** #2279: counts every change to `mergedConfig`, so a reader may keep what it derived from a value until the next one. */
  private revision = 0;
  /** #1638: shipped ⊕ enabled addons, before the operator's file — what the build declares. */
  private declaredConfig: WikiConfig | null;
  /** #1813: each enabled addon's own default-config.json, as folded into the merge. */
  private addonLayers: AddonDefaults[];
  /** #1559: add-on system-categories refused, and operator values an owner's declaration overrode; #1860: database declarations refused or overridden. */
  private systemCategoryProblems: string[];
  /** #1559: add-ons that must not load because an entry they declare was refused, by slug, with why; #1860: or their database declaration; #1883: or a site-critical value that is not a boolean. */
  private refusedAddons: Map<string, string>;
  /** #1860: every installed add-on's sound database declaration, on or off. */
  private addonDatabases: AddonDatabaseDeclaration[];
  /** #1883: which add-ons put the site in maintenance mode when they fail to load, by slug. */
  private siteCriticalAddons: Map<string, boolean>;
  private environment: string;
  private defaultConfigPath: string;
  private customConfigPath: string;
  private instanceDataFolder: string;

  /**
   * Creates a new ConfigurationManager instance
   *
   * @constructor
   * @param {any} engine - The wiki engine instance
   */

  constructor(engine: WikiEngine) {
    super(engine);
    this.defaultConfig = null;
    this.customConfig = null;
    this.mergedConfig = null;
    this.declaredConfig = null;
    this.addonLayers = [];
    this.systemCategoryProblems = [];
    this.refusedAddons = new Map();
    this.addonDatabases = [];
    this.siteCriticalAddons = new Map();
    this.environment = process.env.NODE_ENV || 'development';

    // #1214: one derivation of the data folder and both file paths, shared
    // with the pre-engine reader in app.ts. Fast storage holds operational
    // data (sessions, logs, users, search index, config); the shipped defaults
    // stay in the code checkout.
    const paths = configFilePaths();
    this.instanceDataFolder = paths.instanceDataFolder;
    this.defaultConfigPath = paths.defaultConfigPath;
    this.customConfigPath = paths.customConfigPath;
  }

  /**
   * Initialize the configuration manager
   *
   * Loads and merges all configuration files in the correct priority order.
   *
   * @async
   * @returns {Promise<void>}
   * @throws {Error} If default configuration file is not found
   */
  async initialize(config: Record<string, unknown> = {}): Promise<void> {
    await super.initialize(config);
    try {
      // #3400: tests and offline starts that skip bootstrap-env still apply a
      // staged custom config before it is read. A part already applied is a no-op.
      await this.applyStagedCustomConfigBeforeLoad();
      await this.loadConfigurations();
      await this.assertBaseUrlConfigured();
      this.assertContactPageNotLoop();
      this.assertContactRecipientWellFormed();
      this.assertConfiguredAddonsExist();
      // #1711: report a bad currency at boot without stopping the server, so an
      // administrator can still sign in and correct it.
      try {
        getDefaultCurrency(this);
      } catch (error) {
        logger.error(`[config] ${error instanceof Error ? error.message : String(error)}`);
      }
      this.reportLegacyStoreKeys();
      this.reportLeftoverInterwikiFile();
      logger.info(`ConfigurationManager initialized for environment: ${this.environment}`);
      logger.info(`Loaded configs: default + ${this.customConfig && Object.keys(this.customConfig).length > 0 ? 'custom' : 'no custom'}`);
    } catch (error) {
      logger.error('Failed to initialize ConfigurationManager:', error);
      throw error;
    }
  }

  /**
   * #642: returns true if `ngdpbase.application.base-url` was explicitly
   * configured (in customConfig or via the NGDPBASE_BASE_URL env var), as
   * opposed to falling through to the default. Consumers that need to emit
   * absolute URLs to outside parties (magic-link auth, schema.org @ids,
   * email templates) read this to decide whether the configured base URL
   * is trustworthy or whether they should bail out / disable themselves.
   *
   * The migration shim in `migrateLegacyBaseUrl()` writes the canonical key
   * into customConfig before this is called, so legacy `ngdpbase.base-url`
   * and `ngdpbase.baseURL` configs return true here too.
   */
  isBaseUrlExplicit(): boolean {
    const explicitlySetInCustom = !!this.customConfig
      && 'ngdpbase.application.base-url' in this.customConfig;
    const explicitlySetInEnv = !!process.env.NGDPBASE_BASE_URL;
    return explicitlySetInCustom || explicitlySetInEnv;
  }

  /**
   * #642: post-install startup invariant. Once `.install-complete` exists,
   * the operator must have explicitly configured `ngdpbase.application.base-url`.
   * Falling back to the default localhost URL silently emits broken
   * absolute URLs (template variables, magic-link emails, org @ids), so we
   * refuse to start instead.
   *
   * Pre-install (`.install-complete` absent), the default is fine — the
   * install flow will set the value before completing.
   */
  private async assertBaseUrlConfigured(): Promise<void> {
    const installCompletePath = this.getInstallCompletePath();
    const installComplete = await fs.pathExists(installCompletePath);
    if (!installComplete) return;

    if (this.isBaseUrlExplicit()) return;

    throw new Error(
      `[ConfigurationManager] Refusing to start: install is complete (${installCompletePath} exists) ` +
      'but \'ngdpbase.application.base-url\' is not explicitly configured. ' +
      `Set it in ${this.customConfigPath} or export NGDPBASE_BASE_URL. ` +
      'Falling back to the default \'http://localhost:3000\' would silently emit broken ' +
      'absolute URLs (template variables, magic-link emails, organization @ids). (#642)'
    );
  }

  /**
   * #658: refuse to start if `ngdpbase.application.contact.page` is set to
   * `"contact"` — that would make /contact 302-redirect to /view/contact,
   * which (because /view/contact does not exist) ends as a 404 anyway, but
   * earlier intermediate routing or future renames could turn it into an
   * actual redirect loop. Reject explicitly so operators see a clear error
   * instead of a runtime surprise.
   */
  private assertContactPageNotLoop(): void {
    const raw = this.getProperty('ngdpbase.application.contact.page', '') as string;
    const trimmed = (raw ?? '').trim();
    if (trimmed === 'contact') {
      throw new Error(
        '[ConfigurationManager] Refusing to start: ' +
        '\'ngdpbase.application.contact.page\' is set to "contact" — that would ' +
        'make /contact redirect to itself. Set it to a different page slug, or ' +
        'leave it empty to use the built-in /contact form. (#658)'
      );
    }
  }

  /**
   * #670 Phase D: refuse to start if `ngdpbase.application.contact.recipient`
   * contains a malformed address. The string accepts two patterns:
   *
   *   inline CSV         "alice@example.com, bob@example.com"
   *   distribution list  "admins@example.com"
   *
   * The single-address form is just a degenerate CSV. We split on `,`, trim
   * each segment, regex-check the shape, and throw if any segment fails. The
   * regex is the same pragmatic shape check the form uses post-validation —
   * not RFC-perfect; SMTP verifies the rest on send.
   *
   * Empty config is fine (recipient resolves at request time from the admin
   * list — see UserManager.getContactRecipient). Whitespace-only segments
   * (e.g., trailing comma "a@b, ") are treated as malformed because they
   * usually indicate a typo.
   */
  private assertContactRecipientWellFormed(): void {
    const raw = this.getProperty('ngdpbase.application.contact.recipient', '') as string;
    const trimmed = (raw ?? '').trim();
    if (trimmed === '') return;

    // Same pragmatic shape check as src/routes/WikiRoutes.ts processContact validation.
    const emailShape = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const segments = trimmed.split(',').map(s => s.trim());
    const malformed = segments.filter(s => s === '' || !emailShape.test(s));

    if (malformed.length > 0) {
      throw new Error(
        '[ConfigurationManager] Refusing to start: ' +
        '\'ngdpbase.application.contact.recipient\' contains malformed address(es): ' +
        malformed.map(s => JSON.stringify(s)).join(', ') + '. ' +
        'Use a single address ("admins@example.com"), an inline CSV ' +
        '("alice@example.com, bob@example.com"), or leave the key empty to ' +
        'auto-resolve to the first admin user with a non-default email. ' +
        '(#670 Phase D)'
      );
    }
  }

  /**
   * #672: refuse to start if any `ngdpbase.addons.<id>.enabled = true` key
   * references an `<id>` that has no matching addon in any configured
   * `addons-path` directory (bundled/drop-in) and is not named in
   * `ngdpbase.addons.install`. A retired `node_modules:` entry is ignored (#2102).
   * The discovery logic mirrors what `AddonsManager` does at runtime —
   * directory/package present with `index.js` or `index.ts` — but without
   * importing the modules (boot-time speed; `ConfigurationManager.initialize()`
   * runs before any managers). The addons-path parsing AND the
   * canonical-identity resolution are shared with
   * `AddonsManager` via `utils/addonsPathResolver.ts` so the two can no
   * longer drift out of sync (#924).
   *
   * Catches the failure mode that caused the 2026-05-10 geohazardwatch.com
   * outage: the deploy configmap had `ngdpbase.addons.ve-geology.enabled =
   * true` but the on-disk addon was renamed to `geohazardwatch`, so
   * `AddonsManager` silently treated the addon as disabled and registered
   * none of its plugins/managers.
   *
   * #927: identity here is the canonical slug — `package.json`
   * `ngdpbase.slug`, else the folder name minus a conventional trailing
   * `-addon` (`resolvePackagedAddonSlug`). This is the EXACT same import-free
   * resolution `AddonsManager.registerAddonFromDir()` uses as its registry
   * key and `isEnabled` lookup, so this check is now precise rather than a
   * guess: an enabled `<id>` is known iff the runtime would register under
   * that same `<id>`. The only residual imprecision is a module whose
   * exported `name` disagrees with its slug — but since #927 makes the slug
   * (not `name`) the runtime identity too, that disagreement no longer
   * affects either layer's `<id>`; it only earns a load-time warning.
   */
  private assertConfiguredAddonsExist(): void {
    if (!this.mergedConfig) return;

    // 1. Find all enabled-true addon keys.
    const enabledIds: string[] = [];
    for (const [key, value] of Object.entries(this.mergedConfig as Record<string, unknown>)) {
      const m = /^ngdpbase\.addons\.([^.]+)\.enabled$/.exec(key);
      if (m && value === true) enabledIds.push(m[1]);
    }
    if (enabledIds.length === 0) return;

    // 2. Resolve addons-path (string or string[]; default './addons') into
    // filesystem directories; a retired `node_modules:` entry is ignored (#2102)
    // and AddonsManager.initialize() reports it.
    const raw = this.getProperty('ngdpbase.managers.addons-manager.addons-path', './addons');
    const { directories } = splitAddonsPath(raw);
    const resolvedPaths = directories.map(p => path.resolve(p));

    // 3. Enumerate addon directories. Directory name + index.{js,ts} must
    // be present, matching AddonsManager.scanAddonsDirectory(). No module
    // loading at this stage.
    const knownAddons = new Set<string>();
    for (const dirPath of resolvedPaths) {
      if (!fs.existsSync(dirPath)) continue;
      let stat;
      try { stat = fs.statSync(dirPath); } catch { continue; }
      if (!stat.isDirectory()) continue;
      let entries;
      try { entries = fs.readdirSync(dirPath, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'shared') continue;
        const addonDir = path.join(dirPath, entry.name);
        const indexJs = path.join(addonDir, 'index.js');
        const indexTs = path.join(addonDir, 'index.ts');
        if (fs.existsSync(indexJs) || fs.existsSync(indexTs)) {
          // #927: resolve identity the same import-free way AddonsManager
          // registers it — package.json ngdpbase.slug, else the folder name
          // verbatim (directory addons are not stripped).
          knownAddons.add(resolveAddonSlug(addonDir));
        }
      }
    }

    // 3b. #1830: an add-on named in ngdpbase.addons.install is known, installed
    // or not. AddonsManager installs it after this check, and a first install
    // with the registry down must not refuse the boot.
    for (const slug of configuredInstallSlugs(this.mergedConfig)) knownAddons.add(slug);

    // 3c. #1830: a folder in <data>/addons that the install map does not name
    // is never an add-on, and never stops the boot either (operator: warn,
    // never force). An enabled id that only such a folder answers is skipped
    // here with a warning; AddonsManager does not load it and tells admins.
    const strays = new Set<string>();
    const installedDir = installedAddonsDir(this.instanceDataFolder);
    if (!resolvedPaths.includes(installedDir) && fs.existsSync(installedDir)) {
      for (const entry of fs.readdirSync(installedDir, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) strays.add(resolveAddonSlug(path.join(installedDir, entry.name)));
      }
    }

    // 4. Diff. Any enabled id without a matching directory/package is a misconfig.
    const unknown = enabledIds.filter(id => {
      if (knownAddons.has(id)) return false;
      if (strays.has(id)) {
        logger.warn(`[ConfigurationManager] 'ngdpbase.addons.${id}.enabled' is true, but ${id} is only a folder in ${installedDir} that ngdpbase.addons.install does not name; it is not loaded (#1830)`);
        return false;
      }
      return true;
    });
    if (unknown.length === 0) return;

    // 5. Build error with did-you-mean suggestions for likely typos.
    const known = Array.from(knownAddons).sort();
    const suggestions = unknown.map(id => {
      const guess = this.findClosestAddonName(id, known);
      return guess ? `"${id}" (did you mean "${guess}"?)` : `"${id}"`;
    });

    const searchedIn = resolvedPaths;
    throw new Error(
      '[ConfigurationManager] Refusing to start: ' +
      `'ngdpbase.addons.<id>.enabled = true' references unknown addon(s): ${suggestions.join(', ')}. ` +
      `Available addons in [${searchedIn.map(p => `"${p}"`).join(', ')}]: ` +
      `${known.length ? known.join(', ') : '(none discovered)'}. ` +
      'Either rename the config key to match a discovered addon, or remove the enabled key. (#672)'
    );
  }

  /**
   * Levenshtein-distance-based suggestion. Returns the closest candidate
   * within edit distance 2, or null if no candidate is close enough.
   * Used by `assertConfiguredAddonsExist` for did-you-mean error hints
   * on typo-class misconfigs (rename-class misconfigs like
   * "ve-geology" → "geohazardwatch" are too far apart and will return
   * null, which is fine — the error message still lists every available
   * addon so the operator can pick the right one).
   */
  private findClosestAddonName(input: string, candidates: string[]): string | null {
    const dist = (a: string, b: string): number => {
      if (a === b) return 0;
      if (!a.length) return b.length;
      if (!b.length) return a.length;
      const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
      for (let i = 0; i <= a.length; i++) dp[i][0] = i;
      for (let j = 0; j <= b.length; j++) dp[0][j] = j;
      for (let i = 1; i <= a.length; i++) {
        for (let j = 1; j <= b.length; j++) {
          const cost = a[i - 1] === b[j - 1] ? 0 : 1;
          dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
        }
      }
      return dp[a.length][b.length];
    };
    let best: string | null = null;
    let bestDist = 3;
    for (const c of candidates) {
      const d = dist(input, c);
      if (d < bestDist) { best = c; bestDist = d; }
    }
    return best;
  }

  /**
   * Reload configuration from disk
   *
   * @returns {Promise<void>}
   */
  async reload(): Promise<void> {
    await this.loadConfigurations();
    logger.info('ConfigurationManager reloaded');
  }

  /**
   * Load and merge configurations from all sources
   *
   * Loads configurations in priority order and merges them into a single
   * configuration object. Fields starting with '_' are treated as comments
   * and excluded from the final configuration.
   *
   * Priority: default < custom (highest)
   *
   * @async
   * @private
   * @returns {Promise<void>}
   * @throws {Error} If default configuration file cannot be loaded
   */
  private async loadConfigurations(): Promise<void> {
    // #1214: the read and the merge are one implementation in
    // src/utils/configFiles.ts, shared with the pre-engine reader in app.ts.
    // What stays here is what only this manager does: the legacy-key
    // migrations between reading and merging.
    const files = readConfigFilesSync({
      instanceDataFolder: this.instanceDataFolder,
      defaultConfigPath: this.defaultConfigPath,
      customConfigPath: this.customConfigPath
    });
    if (!files.defaultConfig) {
      throw new Error(`Default configuration file not found: ${this.defaultConfigPath}`);
    }
    this.defaultConfig = files.defaultConfig as WikiConfig;
    this.customConfig = files.customConfig;
    if (files.customConfigFound) {
      logger.info(`Loaded custom config: ${this.customConfigPath}`);
    }

    // #642: migrate legacy base-url keys into the canonical
    // ngdpbase.application.base-url. Operates on customConfig before the
    // merge so user intent wins over default.
    this.migrateLegacyBaseUrl();

    // #1117: migrate legacy ngdpbase.markup.filters.* keys onto the
    // ngdpbase.filters.* namespace, same shape and for the same reason.
    this.migrateLegacyFilterNamespace();

    // #1744: the default search provider's settings moved from
    // ngdpbase.search.provider.lunr.* to ngdpbase.search.provider.minisearch.*.
    this.migrateLegacyLunrSearchKeys();

    // #2270: what the site removed from its stored role policies, read before the
    // migration below rewrites them; applied to the category policies after the merge.
    const detected = narrowedRoleWrites(this.customConfig?.[POLICIES_KEY]);

    // #2255: a stored copy of a shipped role policy loses the page writes it
    // held on every page; they now come from the category policies.
    this.migrateStoredPageWritePolicies();

    // #2466: the old `priority` on a stored rule changes nothing; take it out.
    this.removePolicyPriorityFromCustomFile();

    // #1220: shipped ⊕ enabled addons' default-config.json ⊕ custom. The addon
    // layer sits beneath the operator's file, so an addon can add a permission
    // definition or a policy to the catalogs additively and the operator can
    // still override any of it. Discovery follows addons-path and the
    // ngdpbase.addons.<slug>.enabled gate, bundled and external alike.
    // #1559: ngdpbase.system-category is the one key taken from every installed
    // addon, enabled or not, so a turned-off addon's pages and vault stay
    // reachable. Its problems are logged here and posted to admins by
    // AddonsManager once notifications exist.
    // #1860: so is ngdpbase.addons.<slug>.database, kept apart from the merge.
    const { merged, declared, addons, problems, refused, databases, siteCritical } = mergeConfigWithAddons(this.defaultConfig, this.customConfig, process.cwd(), this.instanceDataFolder);
    this.mergedConfig = merged;
    readSharedGroupSetting((key, fallback) => this.getProperty(key, fallback)); // #2747
    this.declaredConfig = declared;
    this.stripPolicyPriorityFromMerged();
    this.applyNarrowedRoleWrites(detected);
    this.addonLayers = addons;
    this.systemCategoryProblems = problems;
    this.refusedAddons = refused;
    this.addonDatabases = databases;
    this.siteCriticalAddons = siteCritical;
    // #2595: a refused add-on is not loaded; its problem line is an error, the rest stay warnings.
    const refusedSubjects = [...refused.keys()].map((slug) => `${addonProblemSubject(slug, true)}:`);
    for (const problem of problems) {
      if (refusedSubjects.some((subject) => problem.startsWith(subject))) logger.error(`[config] ${problem}`);
      else logger.warn(`[config] ${problem}`);
    }
    for (const a of addons) {
      if (a.error) logger.warn(`[config] addon '${a.slug}': ${path.relative(process.cwd(), a.dir)}/config/default-config.json could not be read (${a.error}); it contributes nothing`);
      else logger.info(`[config] addon '${a.slug}' contributed ${Object.keys(a.defaults).length} default key(s)`);
    }

    // Development mode defaults to debug logging unless explicitly overridden
    if (this.environment === 'development' && !this.customConfig?.['ngdpbase.logging.level']) {
      this.mergedConfig['ngdpbase.logging.level'] = 'debug';
    }
    this.revision++;
  }

  /**
   * A number that changes whenever the configuration in force changes (#2279):
   * a load or reload, a save, a reset, a restore, a runtime value an add-on
   * sets. Equal numbers mean nothing was changed through this manager, so
   * what a reader derived from `getProperty` then still holds. A value
   * returned by `getProperty` must not be changed in place; that is the one
   * change this cannot see.
   */
  getRevision(): number {
    return this.revision;
  }

  /** What the #2255 page-write migration rewrote in memory, one sentence each; PolicyDecisionPoint reports it. */
  pageWritePolicyMigration: string[] = [];
  /** Each `pageWritePolicyMigration` line in plain words, for the needs-attention entry. */
  pageWritePolicyMigrationShown: Record<string, string> = {};

  /** Page writes the site removed from its stored role policies and the category policies leave out for it (#2270); the "After updating" item reads it. */
  narrowedRoleWrites: AppliedNarrowing[] = [];

  /**
   * What the removed page writes (#2270) did to the site's own rules, and what could not be read of them; the
   * "After updating" item reads it. Worked out again at every start and every save of the policy list or the
   * pairs, so it stays until the site changes what causes it.
   */
  narrowingNotes: { ownRules: Array<{ id: string; role: string; actions: string[] }>; unreadable: string[] } = { ownRules: [], unreadable: [] };

  /**
   * #2270: what a site removed from its stored role policies, as recorded in its own setting
   * (`NARROWED_WRITES_KEY`) plus `detected`, read from the file before the migration rewrote it. All of it is
   * left out of every category policy in force, for that role only, so a policy added later, and one the site
   * edits or deletes in Admin, cannot give it back. A newly detected narrowing is put in the in-memory custom
   * layer, so the next save of the file, whichever setting it is for, records it; until then it is shown in
   * Admin → After updating and logged, one warning per narrowed role policy.
   */
  private applyNarrowedRoleWrites(detected: NarrowedWrite[]): void {
    this.narrowedRoleWrites = [];
    this.narrowingNotes = { ownRules: [], unreadable: [] };
    if (!this.mergedConfig) return;
    const read = readNarrowedWrites(this.customConfig?.[NARROWED_WRITES_KEY]);
    for (const reason of read.skipped) logger.warn(`[config] ${NARROWED_WRITES_KEY}: ${reason}. It is ignored, so it narrows nothing`);
    const recorded = read.pairs;
    const same = (a: NarrowedWrite, b: NarrowedWrite): boolean => a.role === b.role && a.action === b.action;
    const fresh = detected.filter((n) => !recorded.some((r) => same(r, n)));
    const all = [...recorded, ...fresh];
    this.narrowingNotes.unreadable = read.skipped;
    if (all.length === 0) return;
    const { policies, applied } = withoutNarrowedWrites(this.mergedConfig[POLICIES_KEY], all, new Set());
    this.mergedConfig[POLICIES_KEY] = policies;
    this.noteOwnRules(applied, true);
    if (fresh.length === 0) return;
    const record = recordOfNarrowedWrites(all);
    this.customConfig = this.customConfig ?? {};
    this.customConfig[NARROWED_WRITES_KEY] = record;
    this.mergedConfig[NARROWED_WRITES_KEY] = record;
    this.narrowedRoleWrites = applied.filter((a) => fresh.some((n) => same(n, a)));
    for (const policyId of new Set(this.narrowedRoleWrites.map((a) => a.policyId))) {
      const mine = this.narrowedRoleWrites.filter((a) => a.policyId === policyId);
      logger.warn(`[config] '${policyId}' in custom config lacks ${mine.map((a) => a.action).join(', ')}, which the shipped one had; the category policies no longer give ${mine[0].role} ${mine.length === 1 ? 'it' : 'them'} (${[...new Set(mine.flatMap((a) => a.from))].map(clip).join(', ')}). Save any setting in Admin → Configuration to record the change`);
    }
  }

  /**
   * #2270: the site's own rules, those in its custom policy list that differ from the declared (shipped and
   * add-on) ones, that grant a write the site removed from a role. They are left out like the shipped ones;
   * this notes each, so the site can see why a rule of its own does nothing. `log` writes one warning per rule.
   */
  private noteOwnRules(applied: AppliedNarrowing[], log: boolean): void {
    const custom = this.customConfig?.[POLICIES_KEY];
    const declared = this.declaredConfig?.[POLICIES_KEY];
    const idOf = (p: unknown): unknown => (p && typeof p === 'object' ? (p as { id?: unknown }).id : undefined);
    const ownIds = new Set(
      (Array.isArray(custom) ? (custom as unknown[]) : [])
        .filter((p) => typeof idOf(p) === 'string' && !(Array.isArray(declared) && (declared as unknown[]).some((d) => isDeepStrictEqual(d, p))))
        .map((p) => idOf(p) as string)
    );
    const byRule = new Map<string, Map<string, Set<string>>>();
    for (const a of applied) {
      for (const id of a.from.filter((f) => ownIds.has(f))) {
        const roles = byRule.get(id) ?? new Map<string, Set<string>>();
        roles.set(a.role, (roles.get(a.role) ?? new Set<string>()).add(a.action));
        byRule.set(id, roles);
      }
    }
    this.narrowingNotes.ownRules = [...byRule].flatMap(([id, roles]) => [...roles].map(([role, actions]) => ({ id, role, actions: [...actions] })));
    if (!log) return;
    for (const id of byRule.keys()) {
      const mine = this.narrowingNotes.ownRules.filter((r) => r.id === id);
      logger.warn(`[config] The site's own rule '${clip(id)}' grants ${mine.map((r) => `${r.role} ${r.actions.join(', ')}`).join('; ')}, which the site removed from that role's rules, so it is left out. To give it back, take the pair out of the removed page writes in Admin → Configuration`);
    }
  }

  /**
   * #2255: before the merge, rewrite the custom layer's stored copies of the
   * shipped role policies whose page writes moved to the category policies
   * (`migrateStoredPageWritePolicies`). In memory only, like the other
   * migrations here; one warning per policy changed.
   */
  private migrateStoredPageWritePolicies(): void {
    const key = POLICIES_KEY;
    if (!this.customConfig || !(key in this.customConfig)) return;
    const { policies, report } = migrateStoredPageWritePolicies(this.customConfig[key]);
    if (report.rewritten.length === 0) return;
    this.customConfig[key] = policies;
    this.pageWritePolicyMigration = report.rewritten;
    this.pageWritePolicyMigrationShown = report.shown;
    for (const line of report.rewritten) logger.warn(`[config] ${line}. Save the policy list in Admin → Configuration to store the change`);
  }

  /** The rules whose old `priority` the update removed from the site's own file (#2466), for the needs-attention entry. */
  private priorityRulesRemoved: string[] = [];

  /**
   * #2466: the site's own policy rules in the custom file carry `priority`
   * from before #2330, which changes nothing now. Take it out of the file and
   * out of what the site reads, one log line per rule. The file is read afresh
   * and only that key is changed, so nothing else in it is touched, and a copy
   * of it as it was goes into `upgrade-backups` first. With no copy possible
   * the file is left as it is and the next start tries again. A file with no
   * `priority` is not opened for writing, so a second start changes nothing.
   */
  private removePolicyPriorityFromCustomFile(): void {
    const key = POLICIES_KEY;
    if (!this.customConfig || !(key in this.customConfig)) return;
    const { policies, removed } = stripPolicyPriority(this.customConfig[key]);
    if (removed.length === 0) return;
    this.customConfig[key] = policies;
    try {
      const text = fs.readFileSync(this.customConfigPath, 'utf8');
      const stored = JSON.parse(text) as Record<string, unknown>;
      const fromFile = stripPolicyPriority(stored[key]);
      if (fromFile.removed.length === 0) return;
      stored[key] = fromFile.policies;
      // Written whole to a file beside it first, so a full disk or a read-only folder shows before anything is copied, and the file is never half-written.
      const temp = `${this.customConfigPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      let copy = '';
      let made = false;
      try {
        // Created only if it is not there already, and flushed to disk before it replaces the file, so a crash leaves the old file or the whole new one.
        const fd = fs.openSync(temp, 'wx', fs.statSync(this.customConfigPath).mode & 0o777);
        made = true;
        try {
          fs.writeFileSync(fd, `${JSON.stringify(stored, null, 2)}\n`);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        copy = backUpBeforeRewrite(path.join(this.instanceDataFolder, 'upgrade-backups'), path.basename(this.customConfigPath), text);
        fs.renameSync(temp, this.customConfigPath);
      } catch (err) {
        // The file is as it was, so a copy of it made a moment ago is not kept: a failing start would add one every time.
        if (made) fs.rmSync(temp, { force: true });
        if (copy) fs.rmSync(copy, { force: true });
        throw err;
      }
      for (const id of fromFile.removed) logger.info(`[config] Removed the old priority from access rule '${clipText(id)}' in ${this.customConfigPath}; it changed nothing. The file as it was is saved as ${copy}`);
      this.priorityRulesRemoved = fromFile.removed;
    } catch (err) {
      logger.warn(`[config] The old priority on ${removed.slice(0, 5).map((id) => `'${clipText(id)}'`).join(', ')}${removed.length > 5 ? ` and ${removed.length - 5} more` : ''} could not be removed from ${this.customConfigPath}, so the file is unchanged and this is tried again at the next start (it changes nothing): ${clipText(err)}`);
    }
  }

  /** #2466: a rule from the default or an add-on's settings with a `priority`, dropped from what the site reads. Nothing is written. */
  private stripPolicyPriorityFromMerged(): void {
    if (!this.mergedConfig) return;
    const { policies, removed } = stripPolicyPriority(this.mergedConfig[POLICIES_KEY]);
    if (removed.length === 0) return;
    this.mergedConfig[POLICIES_KEY] = policies;
    // What the layers beneath hold, so a later save of the list does not bring the priority back.
    if (this.declaredConfig) this.declaredConfig[POLICIES_KEY] = stripPolicyPriority(this.declaredConfig[POLICIES_KEY]).policies;
    logger.info(`[config] Ignoring the old priority on access rule ${removed.slice(0, 5).map((id) => `'${clipText(id)}'`).join(', ')}${removed.length > 5 ? ` and ${removed.length - 5} more` : ''}; it changes nothing (#2466)`);
  }

  /**
   * What this start changed that the administrator should know about (#2466),
   * read live by `Engine.getDegradedManagers`. Empty when it changed nothing,
   * so the next start shows none.
   */
  getAttentionItems(): ManagerStatus[] {
    const names = this.priorityRulesRemoved;
    if (names.length === 0) return [];
    const one = names.length === 1;
    return [{
      state: 'degraded',
      kind: 'attention',
      reason: `The update cleaned up ${names.length} access ${one ? 'rule' : 'rules'}: it removed an old priority that never had any effect. Nothing about who can do what changed.`,
      details: [
        ...names.slice(0, 50).map((n) => `${clipText(n)}: removed an old priority that had no effect`),
        ...(names.length > 50 ? [`and ${names.length - 50} more ${names.length - 50 === 1 ? 'rule' : 'rules'}`] : [])
      ]
    }];
  }

  /**
   * #1190: `config/interwiki.json` used to be a second source of InterWiki
   * sites, read by the link handlers. Nothing reads it now; the sites come
   * from `ngdpbase.interwiki.sites`. A site that still has the file is told
   * once at startup. The file is not opened, moved or deleted.
   */
  private reportLeftoverInterwikiFile(): void {
    const file = path.resolve(process.cwd(), 'config', 'interwiki.json');
    if (!fs.existsSync(file)) return;
    logger.warn('[config] config/interwiki.json is no longer read, so the InterWiki sites in it are not used. Add them under ngdpbase.interwiki.sites in Admin → InterWiki, then delete config/interwiki.json (#1190)');
  }

  /**
   * #2246: `ngdpbase.stores.<kind>.owner|encrypt` in the custom config have
   * been ignored since #1505. One warning per key, and one needs-attention
   * entry naming them all. Nothing is changed, carried over or removed.
   */
  private reportLegacyStoreKeys(): void {
    const found = legacyStoreKeys(this.customConfig, this.mergedConfig?.['ngdpbase.system-category']);
    if (found.length === 0) return;
    for (const f of found) logger.warn(`[config] ${f.message}`);
    this.markNeedsAttention(legacyStoreKeysReason(found), found[0]?.key);
  }

  /**
   * #642: One-shot migration shim. If the custom config sets either of the
   * legacy keys `ngdpbase.base-url` or `ngdpbase.baseURL`, copy the value
   * into the canonical `ngdpbase.application.base-url` (unless that key is
   * already set explicitly), then drop the legacy keys. Logs a deprecation
   * warning so operators see they should update their custom config.
   *
   * Precedence when multiple legacy keys are present:
   *   custom application.base-url  >  custom base-url  >  custom baseURL
   */
  private migrateLegacyBaseUrl(): void {
    if (!this.customConfig) return;

    const canonical = 'ngdpbase.application.base-url';
    const legacyKebab = 'ngdpbase.base-url';
    const legacyCamel = 'ngdpbase.baseURL';

    const hasCanonical = canonical in this.customConfig;
    const kebabValue = this.customConfig[legacyKebab];
    const camelValue = this.customConfig[legacyCamel];

    if (!hasCanonical && (kebabValue !== undefined || camelValue !== undefined)) {
      const migratedValue = (kebabValue !== undefined ? kebabValue : camelValue) as string;
      const migratedFrom = kebabValue !== undefined ? legacyKebab : legacyCamel;
      this.customConfig[canonical] = migratedValue;
      logger.warn(
        `[ConfigurationManager] DEPRECATED: '${migratedFrom}' in custom config has been migrated to '${canonical}'. ` +
        `Update ${this.customConfigPath} to use '${canonical}' directly. (#642)`
      );
    } else if (hasCanonical && (kebabValue !== undefined || camelValue !== undefined)) {
      logger.warn(
        `[ConfigurationManager] DEPRECATED: legacy base-url keys present alongside '${canonical}'. ` +
        `Canonical key wins; remove legacy keys from ${this.customConfigPath}. (#642)`
      );
    }

    delete this.customConfig[legacyKebab];
    delete this.customConfig[legacyCamel];
  }

  /**
   * #1117 slice 2: migration shim for the filter namespace. The old
   * `ngdpbase.markup.filters.*` prefix described one consumer (markup
   * rendering) of a capability that also gates saves —
   * `…security.block-on-save` refuses content at the door, and an operator
   * disabling "markup filters" to fix a rendering glitch would not expect to
   * change what the system accepts. Keys now live under `ngdpbase.filters.*`.
   *
   * Every legacy key found in the CUSTOM config is copied to its new name
   * (unless the new name is itself set explicitly — an explicit new key
   * wins), then dropped, with one deprecation warning naming the count.
   * Operating on customConfig before the merge means an operator's explicit
   * legacy setting still overrides the shipped default under the new name —
   * the case that must not silently break is a custom
   * `…security.enabled=true` on an open-registration instance.
   */
  private migrateLegacyFilterNamespace(): void {
    if (!this.customConfig) return;

    const LEGACY_PREFIX = 'ngdpbase.markup.filters.';
    const NEW_PREFIX = 'ngdpbase.filters.';

    const legacyKeys = Object.keys(this.customConfig).filter((k) => k.startsWith(LEGACY_PREFIX));
    if (legacyKeys.length === 0) return;

    for (const legacyKey of legacyKeys) {
      const newKey = NEW_PREFIX + legacyKey.slice(LEGACY_PREFIX.length);
      if (!(newKey in this.customConfig)) {
        this.customConfig[newKey] = this.customConfig[legacyKey];
      }
      delete this.customConfig[legacyKey];
    }

    logger.warn(
      `[ConfigurationManager] DEPRECATED: ${legacyKeys.length} 'ngdpbase.markup.filters.*' key(s) in custom config ` +
      `migrated to 'ngdpbase.filters.*' (e.g. '${legacyKeys[0]}'). ` +
      `Update ${this.customConfigPath} to the new names. (#1117)`
    );
  }

  /**
   * #1744: LunrSearchProvider is now MiniSearchProvider, and its settings
   * moved from ngdpbase.search.provider.lunr.* to
   * ngdpbase.search.provider.minisearch.*. Same shape as the filter
   * namespace migration (#1117): every legacy key in the CUSTOM config is
   * copied to its new name (unless the new name is set explicitly; an
   * explicit new key wins), then dropped, in memory only. The file on disk is
   * not rewritten. One deprecation warning names the count.
   */
  private migrateLegacyLunrSearchKeys(): void {
    if (!this.customConfig) return;

    const LEGACY_PREFIX = 'ngdpbase.search.provider.lunr.';
    const NEW_PREFIX = 'ngdpbase.search.provider.minisearch.';

    const legacyKeys = Object.keys(this.customConfig).filter((k) => k.startsWith(LEGACY_PREFIX));
    if (legacyKeys.length === 0) return;

    for (const legacyKey of legacyKeys) {
      const newKey = NEW_PREFIX + legacyKey.slice(LEGACY_PREFIX.length);
      if (!(newKey in this.customConfig)) {
        this.customConfig[newKey] = this.customConfig[legacyKey];
      }
      delete this.customConfig[legacyKey];
    }

    logger.warn(
      `[ConfigurationManager] DEPRECATED: ${legacyKeys.length} 'ngdpbase.search.provider.lunr.*' key(s) in custom config ` +
      `migrated to 'ngdpbase.search.provider.minisearch.*' (e.g. '${legacyKeys[0]}'). ` +
      `Update ${this.customConfigPath} to the new names. (#1744)`
    );
  }

  /**
   * Get a configuration property value
   *
   * Retrieves a property from the merged configuration with optional default value.
   * Checks environment variables first for specific keys (Docker/Traefik support).
   *
   * Priority order:
   * 1. Environment variables (for Docker/Traefik deployments)
   * 2. Merged configuration (from config files)
   * 3. Default value parameter
   *
   * @param {string} key - Configuration property key
   * @param {*} [defaultValue=null] - Default value if property not found
   * @returns {*} Configuration value or default
   *
   * #1190: a key found in neither the merged config nor the allow-list of
   * deliberately unshipped keys logs one warning per key and still returns the
   * default; it never throws.
   *
   * @example
   * const appName = configManager.getProperty('ngdpbase.application-name', 'MyWiki');
   */
  getProperty(key: string, defaultValue: unknown = null): unknown {
    this.warnIfUndeclared(key);
    // #1089: environment-owned keys are DECLARED in `ngdpbase.config.env-keys`
    // rather than hardcoded here, so the admin configuration screen can see
    // which keys it must render read-only. This used to be a six-entry object
    // literal that nothing outside this method knew about — which is how the UI
    // came to accept and persist edits that could never take effect.
    //
    // Ownership is not conditional on the variable being set: a declared key is
    // env-owned either way, and the shipped value is a boot fallback rather
    // than a setting. See src/utils/configEnvKeys.ts.
    const raw = this.mergedConfig?.[key] ?? defaultValue;

    const envVar = this.getEnvKeyMap()[key];
    if (envVar) {
      const fromEnv = process.env[envVar];
      if (fromEnv !== undefined && fromEnv !== '') {
        return coerceToTypeOf(fromEnv, raw);
      }
    }

    return this.resolveEnvRef(raw, key);
  }

  /**
   * #1190: one warning per key, once per process, for a read of a key that no
   * config declares and `CONFIG_KEY_ALLOWLIST` and `CONFIG_KEY_PROBES` do not explain. Silent before
   * the config is loaded. A key declared with a null value is declared. The
   * read goes on to return its default whatever happens here.
   */
  private warnIfUndeclared(key: string): void {
    if (!this.mergedConfig || key in this.mergedConfig || key in CONFIG_KEY_ALLOWLIST || this.warnedUndeclared.has(key) || isProbedKey(key)) return;
    this.warnedUndeclared.add(key);
    try {
      logger.warn(
        `[config] reads undeclared key '${key}': no shipped or custom config sets it, so the default was used. ` +
        'Declare it in config/app-default-config.json (or the add-on\'s config/default-config.json), or fix the spelling (#1190)'
      );
    } catch {
      // a failing log sink must not turn an optional key into an error
    }
  }

  /**
   * #1889: a value as configured, every `$NAME` reference in it unresolved,
   * for the one kind of reader that must see that a secret IS a reference:
   * AuthManager refuses an outside provider whose client secret is written
   * into configuration rather than named in the environment. Never for
   * display: a literal secret would come back as itself.
   */
  getUnresolvedProperty(key: string, defaultValue: unknown = null): unknown {
    return this.mergedConfig?.[key] ?? defaultValue;
  }

  /**
   * #896: read a property from the SHIPPED defaults only, ignoring instance
   * custom-config overrides. Used by vocabulary providers whose seed must not
   * be shadowed by legacy whole-catalog snapshots in instance config (the
   * #895 propagation bug). No env-override or env-ref resolution — defaults
   * are repo-shipped literals.
   */
  getDefaultProperty(key: string, defaultValue: unknown = null): unknown {
    return this.defaultConfig?.[key] ?? defaultValue;
  }

  /**
   * #1638: read a property as the build declares it — the shipped defaults
   * with every ENABLED addon's default-config.json folded in — ignoring the
   * operator's custom file. A registry check asks this when it must tell an
   * entry the code can act on (shipped, or an enabled addon's) from one only
   * the operator's file names. No env-override or env-ref resolution.
   */
  getDeclaredProperty(key: string, defaultValue: unknown = null): unknown {
    return this.declaredConfig?.[key] ?? defaultValue;
  }

  /**
   * #1559: what was wrong with the system-categories add-ons declare — each
   * entry refused, and each operator value an owner's declaration overrode —
   * one line per problem, naming the entry and the field. #1860: the same for
   * add-on database declarations.
   */
  getSystemCategoryProblems(): readonly string[] {
    return [...this.systemCategoryProblems];
  }

  /**
   * #1559: why this add-on must not load — an entry its default-config.json
   * declares under `ngdpbase.system-category` was refused, or its database
   * declaration was (#1860) — or null. None of its other keys were merged.
   */
  getAddonRefusal(slug: string): string | null {
    return this.refusedAddons.get(slug) ?? null;
  }

  /**
   * #1860: the database each installed add-on declares in its
   * default-config.json (`ngdpbase.addons.<slug>.database`), whether or not it
   * is turned on. A refused declaration is not here; its add-on is refused
   * ({@link getAddonRefusal}). DatabaseManager is the reader.
   */
  getAddonDatabaseDeclarations(): readonly AddonDatabaseDeclaration[] {
    return this.addonDatabases.map((d) => ({ ...d }));
  }

  /**
   * #1883: whether this add-on's failure to load puts the whole site in
   * maintenance mode — `ngdpbase.addons.<slug>.site-critical`, from the
   * operator's file or else the add-on's own, read even when the add-on was
   * refused. A value that is not exactly true or false counts as true (and
   * refuses the add-on, {@link getAddonRefusal}).
   */
  isAddonSiteCritical(slug: string): boolean {
    return this.siteCriticalAddons.get(slug) === true;
  }

  /**
   * #1813: what one enabled addon's own `config/default-config.json` declares,
   * exactly as it was folded into the merge — not the merged view, so the
   * caller can tell what THIS addon said from what core or another addon said.
   * Empty for an addon that ships no file, is disabled, or is unknown.
   */
  getAddonDeclaredDefaults(slug: string): Record<string, unknown> {
    return this.addonLayers.find(a => a.slug === slug)?.defaults ?? {};
  }

  /**
   * `value` with its environment references resolved as `getProperty` would
   * resolve it under `key`, for checking a value before it is saved (#2195).
   * Throws, as `getProperty` would, on a bare `$VAR` that is not set.
   */
  resolveValueAs(key: string, value: unknown): unknown {
    return this.resolveEnvRef(value, key);
  }

  /**
   * Resolve environment-variable references in a string config value.
   *
   * Two forms supported (#775):
   *
   * **`${VAR}` brace form** — embedded references, suitable for path templates
   * like `"${FAST_STORAGE}/sessions"`. Silent on missing: leaves the
   * unresolved placeholder intact (the value flows through to the caller,
   * which typically fails later at point-of-use). Multiple embedded refs in
   * one string work; partial-string refs work. **Use for paths and
   * prefix-based templates.**
   *
   * **`$VAR` bare-whole-value form** — the ENTIRE config value is a single
   * env-var reference. Strict on missing: throws with a clear message so
   * the operator notices immediately at startup or first read. **Use for
   * secrets** (API keys, SMTP passwords, etc.). Operators set these in
   * `.env` alongside `FAST_STORAGE` / `SLOW_STORAGE` / `PORT`.
   *
   * **`$$literal` escape** — for the rare config value that genuinely
   * starts with `$`. `"$$abc"` resolves to `"$abc"`.
   *
   * Inside a map or list (#1889), the bare `$VAR` form and the `$$` escape
   * apply to every string, strictly, the error naming the full path
   * (`key.map-key.field`); the brace form does not. Other non-string values
   * pass through unchanged. Resolution happens at lookup
   * time (per-`getProperty()` call), not at config load — so tests that
   * mutate `process.env` mid-run see the new value on the next read.
   *
   * @param value - The raw config value (any type; only strings are processed)
   * @param key   - The config key being looked up; included in error messages
   *                so operators can find the offending entry.
   * @returns The resolved value, or the input unchanged for non-strings /
   *          non-refs.
   * @throws  When the bare `$VAR` form references an unset env var.
   */
  private resolveEnvRef(value: unknown, key: string): unknown {
    // #1889: inside a map or list, a bare `$NAME` (and the `$$` escape)
    // resolves wherever it sits, by the same strict rule, and an unset
    // variable names the full path. The brace form stays top-level only: a
    // `${...}` deep in a value is far more likely a template of its own than
    // a path under FAST_STORAGE. Copy on write, so a value with no reference
    // is returned as itself; nothing is written back to the configuration.
    if (value !== null && typeof value === 'object') {
      return mapConfigValue(value, (node, below) =>
        typeof node === 'string' && below.length > 0 ? this.resolveNestedRef(node, pathString(key, below)) : undefined);
    }
    if (typeof value !== 'string') return value;

    // Escape hatch — `$$literal` → `$literal`. Must come before the bare-form
    // check so `$$VAR` isn't mistaken for a malformed bare ref.
    if (value.startsWith('$$')) {
      return value.slice(1);
    }

    // Bare whole-value form `$VAR`. Strict: must match the WHOLE string and
    // throw on missing. The regex enforces a valid POSIX-shell-style env var
    // name (uppercase letters, digits, underscores; not starting with digit).
    const varName = envRefName(value);
    if (varName) return this.readEnvRef(varName, key);

    // Brace embedded form `${VAR}`. Legacy behavior preserved from
    // pre-#775: leaves unresolved placeholders intact when the var is
    // unset (silent — appropriate for path templates where the missing
    // value surfaces at filesystem use-time).
    if (value.includes('${')) {
      return value.replace(/\$\{([^}]+)\}/g, (match: string, varName: string) => {
        // A blank storage variable is unset (#3038): `${FAST_STORAGE}/sessions` must not become `/sessions`.
        const blankStorage = (STORAGE_ENV_NAMES as readonly string[]).includes(varName) && !isSet(process.env[varName]);
        if (varName in process.env && !blankStorage) {
          this._envRefHitCount++;
          return process.env[varName] as string;
        }
        // Stay silent on miss — this is the back-compat behavior. The
        // unresolved placeholder propagates to the caller; expected to
        // fail loudly at point-of-use (e.g. filesystem operations on
        // `"${UNSET_VAR}/sessions"` will throw ENOENT).
        this._envRefBraceMissCount++;
        return match;
      });
    }

    return value;
  }

  /** A string inside a map or list (#1889): `$$` escapes, a bare `$NAME` resolves strictly, anything else is itself. */
  private resolveNestedRef(value: string, path: string): string | undefined {
    if (value.charCodeAt(0) !== 36 /* $ */) return value;
    if (value.startsWith('$$')) return value.slice(1);
    const varName = envRefName(value);
    return varName ? this.readEnvRef(varName, path) : value;
  }

  /** The variable a bare `$NAME` reference names; throws, naming the key or path, when it is unset (#775). */
  private readEnvRef(varName: string, path: string): string | undefined {
    if (varName in process.env) {
      this._envRefHitCount++;
      return process.env[varName];
    }
    this._envRefMissCount++;
    throw new Error(
      `Config secret \`${varName}\` referenced by \`${path}\` but env var is unset. ` +
      `Add \`${varName}=...\` to your .env (or k8s Secret) and restart.`
    );
  }

  /** Audit counters for the boot-time env-ref summary log (#775). */
  private _envRefHitCount = 0;
  private _envRefMissCount = 0;
  private _envRefBraceMissCount = 0;

  /**
   * Get a config property with secrets masked to `"***"` for safe logging
   * (#775). Returns the unmasked value for plain literals and brace-form
   * resolved values; only the bare-form `$VAR` secrets return the mask.
   *
   * Use this on any log path that may print a config value. Boot banners,
   * admin /config endpoint listings, debug-level config dumps.
   *
   * @param key          - Config key
   * @param defaultValue - Default when key absent
   * @returns The unmasked value, OR `"***"` if the raw config value was a
   *          bare-form `$VAR` reference (indicating it carries a secret).
   */
  getMaskedProperty(key: string, defaultValue: unknown = null): unknown {
    const raw = this.mergedConfig?.[key] ?? defaultValue;
    // A raw value of `$VAR` indicates this entry is a secret reference.
    // Resolve it (to validate the env var is set — same throw semantics)
    // but return `"***"` to the caller for log-safety.
    if (envRefName(raw)) {
      // Force the resolution to fire (so it throws if the env var is
      // missing — operators want loud failure, not a silent `"***"`).
      this.resolveEnvRef(raw, key);
      return '***';
    }
    // #1889: the same inside a map or list — each bare reference resolves
    // (and throws when unset) but reads as `***`.
    if (raw !== null && typeof raw === 'object') {
      return mapConfigValue(raw, (node, below) => {
        if (typeof node !== 'string' || below.length === 0) return undefined;
        const resolved = this.resolveNestedRef(node, pathString(key, below));
        return envRefName(node) ? '***' : resolved;
      });
    }
    // Everything else (literals, brace-form templates) is non-secret;
    // return the resolved value.
    return this.resolveEnvRef(raw, key);
  }

  /**
   * Set a configuration property (updates custom config)
   *
   * Sets a property value and persists it to the custom configuration file.
   * This allows runtime configuration changes that survive restarts.
   *
   * @async
   * @param {string} key - Configuration property key
   * @param {*} value - Configuration value to set
   * @param ctx - Who is changing it (#1179): the request's subject, or a
   *   JobContext for a change no request drove. Mandatory and positional — a
   *   config change is a security event and its record is read from this.
   * @returns {Promise<void>}
   *
   * @example
   * await configManager.setProperty('ngdpbase.application-name', 'My Custom Wiki', wikiContext.userContext);
   */
  async setProperty(key: string, value: unknown, ctx: ActorContext): Promise<void> {
    if (!this.customConfig) {
      this.customConfig = {};
    }

    // #1150: captured before the write, or the record would compare the new
    // value with itself.
    const before = this.customConfig[key];

    // #2126: what is in force afterwards is what a restart would merge. A
    // list merged by id keeps the shipped and add-on entries beneath the
    // site's; `undefined` takes the key out of the custom file, so the layers
    // beneath are in force again (an empty list would replace them all).
    const declared = this.declaredConfig?.[key];
    const mergedWith = (own: unknown): unknown => {
      if (Array.isArray(declared) && Array.isArray(own)) return mergeArrays(declared, own);
      // #1639: the permission map merges per entry and per field, so a site overlay
      // holding one permission's changed fields leaves every other permission in force, now as after a restart.
      if (key === PERMISSION_DEFINITIONS_KEY && isPlainObject(declared) && isPlainObject(own)) return deepMergeObjects(declared, own);
      return own;
    };
    // #2270: what the site removed is left out of the policies in force whenever either the policy list
    // or the record of it changes, and is never stored in the policy list: a list posted back from the
    // list in force is made into the list it was made from. All worked out here, before anything changes.
    let stored: unknown = value;
    let policiesInForce: unknown;
    let applied: AppliedNarrowing[] | null = null;
    if (key === POLICIES_KEY && value !== undefined) {
      const pairs = narrowedWritesFromRecord(this.customConfig[NARROWED_WRITES_KEY]);
      const own = this.customConfig[POLICIES_KEY];
      stored = restoreNarrowedWrites(value, own === undefined ? declared : mergedWith(own), pairs);
    }
    let inForce: unknown = value === undefined ? declared : mergedWith(stored);
    if (key === POLICIES_KEY) {
      const narrowed = withoutNarrowedWrites(inForce, narrowedWritesFromRecord(this.customConfig[NARROWED_WRITES_KEY]), new Set());
      inForce = narrowed.policies;
      applied = narrowed.applied;
    } else if (key === NARROWED_WRITES_KEY) {
      const declaredPolicies = this.declaredConfig?.[POLICIES_KEY];
      const own = this.customConfig[POLICIES_KEY];
      const merged = Array.isArray(declaredPolicies) && Array.isArray(own) ? mergeArrays(declaredPolicies, own) : (own ?? declaredPolicies);
      const narrowed = withoutNarrowedWrites(merged, narrowedWritesFromRecord(value), new Set());
      policiesInForce = narrowed.policies;
      applied = narrowed.applied;
    }
    if (stored === undefined) {
      delete this.customConfig[key];
    } else {
      this.customConfig[key] = stored;
    }
    if (this.mergedConfig) {
      this.mergedConfig[key] = inForce;
      if (key === NARROWED_WRITES_KEY) this.mergedConfig[POLICIES_KEY] = policiesInForce;
      this.revision++;
    }
    if (applied) {
      this.narrowingNotes.unreadable = readNarrowedWrites(this.customConfig[NARROWED_WRITES_KEY]).skipped;
      this.noteOwnRules(applied, true);
    }

    // Save to custom config file
    await this.saveCustomConfiguration();

    await this.recordConfigChange(key, before, stored, ctx);
  }

  /**
   * Record a configuration change in the audit log (#1150).
   *
   * Emitted here rather than from the routes because this is the single write
   * path — every deliberate change goes through it, and a producer that has to
   * remember to call something is exactly what the #1120 registry exists to
   * stop. The migration code inside this class writes `customConfig` directly
   * and so is correctly not audited: it is not a decision anybody made.
   *
   * Deliberately AFTER the save rather than before. A change refused because
   * its audit record could not be written would leave an operator unable to
   * repair a broken audit configuration through the admin UI — a deadlock that
   * costs more than the missing record. on-failure: continue for the same reason:
   * the drop is counted and surfaced by recordAuditEvent, not fatal.
   */
  private async recordConfigChange(
    key: string,
    before: unknown,
    after: unknown,
    ctx: ActorContext
  ): Promise<void> {
    // Lazily resolved: AuditManager reads configuration, so holding a
    // reference here would invert the boot order. Absent during early boot,
    // which recordAuditEvent already treats as a configuration state rather
    // than a failure.
    const sink = this.engine?.getManager?.('AuditManager') as AuditEventSink | null;
    if (!sink) return;

    // #1889: a key that is not itself secret may hold secrets at declared
    // paths (an account number inside an accounts map); those are hidden in
    // the record, the rest of the change kept.
    const levels = valueLevels((k, d) => this.getProperty(k, d));
    await recordAuditEvent(sink, buildConfigChangeAuditEvent({
      key,
      before: hideDeclaredPaths(key, before, levels, NO_SECRETS),
      after: hideDeclaredPaths(key, after, levels, NO_SECRETS),
      actor: actorOf(ctx),
      secret: isSecretKey(key, secretKeys((k, d) => this.getProperty(k, d)))
    }));
  }

  /**
   * Apply a runtime-only config value (not persisted to custom config).
   *
   * Used by AddonsManager to inject domainDefaults without polluting
   * the operator's app-custom-config.json. Because this only updates
   * mergedConfig, the value disappears on next restart unless the addon
   * is still loaded and re-injects it.
   *
   * @param key   Configuration property key
   * @param value Value to apply
   */
  setRuntimeProperty(key: string, value: unknown): void {
    if (this.mergedConfig) {
      this.mergedConfig[key] = value;
      this.revision++;
    }
  }

  /**
   * Save custom configuration to file
   *
   * Persists the current custom configuration to disk with proper formatting.
   *
   * @async
   * @private
   * @returns {Promise<void>}
   */
  private async saveCustomConfiguration(): Promise<void> {
    const configToSave = {
      _comment: 'This file overrides values from app-default-config.json',
      ...this.customConfig
    };

    await fs.writeJson(this.customConfigPath, configToSave, { spaces: 2 });
    // #2270: what a site removed from its role policies is in the file now; nothing is left to update.
    this.narrowedRoleWrites = [];
    // #1751: cached renders that read configuration (policies, roles, values shown) re-render.
    await this.engine.getManager<{ bump(topic: string): Promise<string> }>('CacheManager')?.bump(CONFIG_DATA_TOPIC);
  }

  /**
   * Get all configuration properties
   *
   * Returns a copy of the entire merged configuration object.
   *
   * @returns {WikiConfig} All merged configuration properties
   *
   * @example
   * const allConfig = configManager.getAllProperties();
   * console.log(JSON.stringify(allConfig, null, 2));
   */
  /**
   * The declared map of environment-owned config keys (#1089).
   *
   * Read straight from `mergedConfig` rather than through `getProperty`, which
   * would recurse — `getProperty` calls this to decide whether the key it was
   * asked for is env-owned.
   */
  private getEnvKeyMap(): EnvKeyMap {
    const raw = this.mergedConfig?.[ENV_KEYS_CONFIG_KEY];
    return (raw && typeof raw === 'object' && !Array.isArray(raw))
      ? (raw as EnvKeyMap)
      : {};
  }

  /**
   * Which keys the environment owns, and the variable that supplies each (#1089).
   *
   * Exposed so the admin configuration screen can render those keys read-only
   * instead of accepting a write that cannot take effect.
   */
  getEnvControlledKeys(): EnvKeyMap {
    return { ...this.getEnvKeyMap() };
  }

  /**
   * Describe where a key's value actually comes from (#1089).
   *
   * The admin screen needs three separate facts that `getProperty` alone cannot
   * express: the effective value, whether the environment owns the key, and
   * which variable does. Without this it displayed `mergedConfig` — the raw JSON
   * — while `getProperty` returned something else entirely, so the *read* side
   * was wrong before anyone edited anything.
   */
  describeProperty(key: string): PropertyDescription {
    const configValue = this.mergedConfig?.[key] ?? null;
    const described = describePropertySource(key, this.getEnvKeyMap(), process.env, configValue);

    // A config-sourced value may still be a `${VAR}` template or a `$VAR`
    // secret ref, so run it through the same resolver getProperty uses.
    if (described.source === 'config') {
      try {
        return { ...described, effective: this.resolveEnvRef(described.effective, key) };
      } catch {
        // A bare ref to an unset variable throws by design. The screen should
        // show that the value is unresolvable, not fail to render.
        return { ...described, effective: null };
      }
    }

    return described;
  }

  getAllProperties(): WikiConfig {
    return { ...this.mergedConfig } as WikiConfig;
  }

  /**
   * Get a property value only if it was explicitly set in the custom config
   * (i.e. not inherited from app-default-config.json).
   * Returns null if the key is not present in the custom config.
   *
   * Use this when a theme or other subsystem should own a value by default and
   * the config should only override it when the operator has explicitly said so.
   *
   * @param {string} key - Configuration key
   * @returns {unknown} Custom config value, or null if not explicitly set
   */
  getCustomProperty(key: string): unknown {
    if (!this.customConfig) return null;
    return (this.customConfig as Record<string, unknown>)[key] ?? null;
  }

  /**
   * Get application name
   *
   * @returns {string} Application name (defaults to 'ngdpbase')
   *
   * @example
   * const name = configManager.getApplicationName(); // 'ngdpbase'
   */
  getApplicationName(): string {
    return this.getProperty('ngdpbase.application-name', 'ngdpbase') as string;
  }

  /**
   * Get base URL for the wiki
   *
   * @returns {string} Base URL (defaults to 'http://localhost:3000')
   */
  getBaseURL(): string {
    return this.getProperty('ngdpbase.application.base-url', 'http://localhost:3000') as string;
  }

  /**
   * Get front page name
   *
   * @returns {string} Front page name (defaults to 'Welcome')
   */
  getFrontPage(): string {
    return this.getProperty('ngdpbase.front-page', 'Welcome') as string;
  }

  /**
   * Get encoding
   * @returns {string} Encoding
   */
  getEncoding(): string {
    return this.getProperty('ngdpbase.encoding', 'UTF-8') as string;
  }

  /**
   * Get server port
   * @returns {number} Server port
   */
  getServerPort(): number {
    return parseInt(this.getProperty('ngdpbase.server.port', '3000') as string);
  }

  /**
   * Get the set of recognised fenced code block language tags.
   * Tags not in this set should be flagged as unknown on page save.
   * @returns {Set<string>} Lower-cased tag names
   */
  getFencedCodeTags(): Set<string> {
    return new Set(enabledEntries(this.getProperty('ngdpbase.markup.fenced-code-tags', [])).map(t => t.toLowerCase()));
  }

  /**
   * Get server host
   * @returns {string} Server host
   */
  getServerHost(): string {
    return this.getProperty('ngdpbase.server.host', 'localhost') as string;
  }

  /**
   * Get session secret.
   *
   * #1194: no literal fallback. `ngdpbase.session.secret` is env-owned and
   * `src/bootstrap-env.ts` guarantees `NGDPBASE_SESSION_SECRET` is set (or
   * exits) before this class loads, so the env-keys path in getProperty()
   * always answers. The shipped config value is a public string and must
   * never be what this returns; an empty string is the honest answer if the
   * guarantee is somehow broken. `app.ts` does not call this — it reads
   * `resolveSessionSecret(process.env)` directly — and nothing else does.
   *
   * @returns {string} Session secret
   */
  getSessionSecret(): string {
    return (this.getProperty('ngdpbase.session.secret', '') as string) ?? '';
  }

  /**
   * Get session max age in milliseconds
   * @returns {number} Session max age
   */
  getSessionMaxAge(): number {
    return parseInt(this.getProperty('ngdpbase.session.max-age', '86400000') as string);
  }

  /**
   * Get session secure flag.
   *
   * #1043: these two compared against the STRING `'true'` while the config
   * values are real booleans, so `getSessionSecure()` returned false even when
   * the key was set to `true`. Nothing called either one — the session cookie
   * is configured in `app.ts`, which reads the keys directly — so the bug was
   * invisible until someone tried to use the accessor the config key advertises.
   *
   * Kept (public API, an embedder may call them) and made boolean-aware, so the
   * next caller gets the answer the config actually holds.
   *
   * @returns {boolean} Session secure flag
   */
  getSessionSecure(): boolean {
    return this.getProperty('ngdpbase.session.secure', false) === true;
  }

  /**
   * Get session httpOnly flag. Defaults to true — the safe direction.
   * @returns {boolean} Session httpOnly flag
   */
  getSessionHttpOnly(): boolean {
    return this.getProperty('ngdpbase.session.http-only', true) !== false;
  }

  /**
   * Get directory paths
   * @returns {Object} Directory configuration
   */
  getDirectories(): {
    pages: unknown;
    templates: unknown;
    resources: unknown;
    data: unknown;
    work: unknown;
    } {
    return {
      pages: this.getProperty('ngdpbase.directories.pages'),
      templates: this.getProperty('ngdpbase.directories.templates'),
      resources: this.getProperty('ngdpbase.directories.resources'),
      data: this.getProperty('ngdpbase.directories.data'),
      work: this.getProperty('ngdpbase.directories.work')
    };
  }

  /**
   * Get the instance data folder path
   *
   * Returns the base folder for all instance-specific data (pages, users,
   * attachments, logs, etc.). This can be configured via the INSTANCE_DATA_FOLDER
   * environment variable, allowing instance data to be stored anywhere on the
   * filesystem.
   *
   * @returns {string} Absolute path to the instance data folder
   *
   * @example
   * const dataFolder = configManager.getInstanceDataFolder();
   * // Returns '/var/lib/ngdpbase/data' if INSTANCE_DATA_FOLDER=/var/lib/ngdpbase/data
   * // Returns resolved './data' path if not set
   */
  getInstanceDataFolder(): string {
    return path.resolve(process.cwd(), this.instanceDataFolder);
  }

  /** This site's install marker (see {@link installCompletePath}). */
  getInstallCompletePath(): string {
    return installCompletePath(this.getInstanceDataFolder());
  }

  /** This site's custom config file: `<instance data folder>/config/<INSTANCE_CONFIG_FILE or app-custom-config.json>`. */
  getCustomConfigPath(): string {
    return path.resolve(process.cwd(), this.customConfigPath);
  }

  /**
   * Resolve a data path relative to the instance data folder
   *
   * Takes a path that may contain './data/' prefix and resolves it relative
   * to the configured INSTANCE_DATA_FOLDER. This allows all data paths in
   * configuration to work correctly regardless of where instance data is stored.
   *
   * @param {string} relativePath - Path to resolve (may include './data/' prefix)
   * @returns {string} Absolute resolved path under instance data folder
   *
   * @example
   * // With INSTANCE_DATA_FOLDER=/var/lib/ngdpbase/data
   * configManager.resolveDataPath('./data/pages');     // '/var/lib/ngdpbase/data/pages'
   * configManager.resolveDataPath('data/users');       // '/var/lib/ngdpbase/data/users'
   * configManager.resolveDataPath('./data/logs/audit.log'); // '/var/lib/ngdpbase/data/logs/audit.log'
   * configManager.resolveDataPath('pages');            // '/var/lib/ngdpbase/data/pages'
   */
  resolveDataPath(relativePath: string): string {
    // Normalize the path by removing ./data/ or data/ prefix
    let normalizedPath = relativePath;

    // Strip leading ./ if present
    if (normalizedPath.startsWith('./')) {
      normalizedPath = normalizedPath.substring(2);
    }

    // Strip leading data/ if present (the base data folder)
    if (normalizedPath.startsWith('data/')) {
      normalizedPath = normalizedPath.substring(5);
    } else if (normalizedPath === 'data') {
      normalizedPath = '';
    }

    // Join with instance data folder and resolve to absolute path
    const instanceFolder = this.getInstanceDataFolder();
    return normalizedPath ? path.join(instanceFolder, normalizedPath) : instanceFolder;
  }

  /**
   * Get a resolved configuration property for data paths
   *
   * Convenience method that gets a configuration property and resolves it
   * if it appears to be a data path (starts with './data' or 'data/').
   *
   * @param {string} key - Configuration property key
   * @param {string} defaultValue - Default value if property not found
   * @returns {string} Resolved path or original value
   *
   * @example
   * const pagesDir = configManager.getResolvedDataPath(
   *   'ngdpbase.page.provider.filesystem.storagedir',
   *   './data/pages'
   * );
   */
  getResolvedDataPath(key: string, defaultValue: string): string {
    return this.resolveConfiguredPath(this.getProperty(key, defaultValue) as string);
  }

  /**
   * Resolve a path as typed, the way the site reads the same text once it is
   * stored: environment references first (`${SLOW_STORAGE}/backups`, as
   * `getProperty` does), then `resolveConfiguredPath`. A value that is checked
   * before it is saved (the backup folder, #2492) goes through this, so the
   * folder checked is the folder `getResolvedDataPath` gives after a restart.
   *
   * @param {string} value - The path as typed
   * @param {string} key - The configuration key it will be saved under; named in the error for an unset `$VAR`
   * @returns {string} Resolved path
   * @throws When the whole value is a bare `$VAR` and that variable is unset, as a read of the stored value would
   */
  resolveTypedPath(value: string, key: string): string {
    return this.resolveConfiguredPath(this.resolveEnvRef(value, key) as string);
  }

  /**
   * Resolve a path value as the site reads it from configuration.
   *
   * `getResolvedDataPath` is this applied to a stored setting; `resolveTypedPath`
   * adds the environment step for text that has not been stored yet.
   *
   * @param {string} value - The path as typed or stored
   * @returns {string} Resolved path, or the value as it is when it is not a data path
   */
  resolveConfiguredPath(value: string): string {
    // If the value still contains an unresolved ${VAR} placeholder (env var not set),
    // extract the path suffix and resolve it under instanceDataFolder to avoid
    // creating literal '${VAR}/...' directories in the cwd.
    if (value && value.includes('${')) {
      const suffix = value.replace(/^\$\{[^}]+\}[/\\]?/, '');
      const base = this.getInstanceDataFolder();
      return suffix ? path.join(base, suffix) : base;
    }

    // Check if this looks like a data path
    if (value && (value.startsWith('./data') || value.startsWith('data/'))) {
      return this.resolveDataPath(value);
    }

    // Return as-is if not a data path (could be absolute or other relative path)
    return value;
  }

  /**
   * Get manager-specific configuration
   *
   * Retrieves all configuration properties for a specific manager,
   * including enabled status and manager-specific settings.
   *
   * @param {string} managerName - Name of the manager
   * @returns {Object} Manager configuration object with enabled flag and settings
   * @returns {boolean} config.enabled - Whether the manager is enabled
   *
   * @example
   * const searchConfig = configManager.getManagerConfig('SearchManager');
   * if (searchConfig.enabled) {
   *   // Use search manager
   * }
   */
  getManagerConfig(managerName: string): { enabled: boolean; [key: string]: unknown } {
    const enabled = this.getProperty(`ngdpbase.managers.${managerName}.enabled`, true) as boolean;
    const config: { enabled: boolean; [key: string]: unknown } = { enabled };

    // Get manager-specific settings
    const allProps = this.mergedConfig || {};
    const keys = Object.keys(allProps).filter((key) => key.startsWith(`ngdpbase.managers.${managerName}.`) && !key.endsWith('.enabled'));

    keys.forEach((key) => {
      const settingName = key.replace(`ngdpbase.managers.${managerName}.`, '');
      config[settingName] = this.getProperty(key);
    });

    return config;
  }

  /**
   * Get feature configuration
   * @param {string} featureName - Name of feature
   * @returns {Object} Feature configuration
   */
  getFeatureConfig(featureName: string): { enabled: boolean; [key: string]: unknown } {
    const enabled = this.getProperty(`ngdpbase.features.${featureName}.enabled`, false) as boolean;
    const config: { enabled: boolean; [key: string]: unknown } = { enabled };

    // Get feature-specific settings
    const allProps = this.mergedConfig || {};
    const keys = Object.keys(allProps).filter((key) => key.startsWith(`ngdpbase.features.${featureName}.`) && !key.endsWith('.enabled'));

    keys.forEach((key) => {
      const settingName = key.replace(`ngdpbase.features.${featureName}.`, '');
      config[settingName] = this.getProperty(key);
    });

    return config;
  }

  /**
   * Get logging configuration
   * @returns {Object} Logging configuration
   */
  getLoggingConfig(): {
    level: unknown;
    dir: unknown;
    maxSize: unknown;
    maxFiles: number;
    } {
    return {
      level: this.getProperty('ngdpbase.logging.level'),
      dir: this.getProperty('ngdpbase.logging.dir'),
      maxSize: this.getProperty('ngdpbase.logging.max-size'),
      maxFiles: parseInt(this.getProperty('ngdpbase.logging.max-files') as string)
    };
  }

  /**
   * Get search configuration
   * @returns {Object} Search configuration
   */
  getSearchConfig(): {
    indexDir: unknown;
    enabled: boolean;
    } {
    return {
      indexDir: this.getProperty('ngdpbase.search.provider.minisearch.indexdir'),
      enabled: this.getProperty('ngdpbase.search.enabled') === true
    };
  }

  /**
   * Get RSS settings
   * @returns {Object} RSS configuration
   */
  getRSSConfig(): {
    generate: unknown;
    fileName: unknown;
    interval: unknown;
    channelTitle: unknown;
    channelDescription: unknown;
    } {
    return {
      generate: this.getProperty('ngdpbase.rss.generate', true),
      fileName: this.getProperty('ngdpbase.rss.file-name', 'rss.xml'),
      interval: this.getProperty('ngdpbase.rss.interval', 3600),
      channelTitle: this.getProperty('ngdpbase.rss.channel-title', 'ngdpbase RSS Feed'),
      channelDescription: this.getProperty('ngdpbase.rss.channel-description', 'RSS feed for ngdpbase updates')
    };
  }

  /**
   * Reset configuration to defaults (admin only)
   *
   * Clears all custom configuration and resets to default values.
   * This operation persists the empty custom configuration to disk.
   *
   * @async
   * @returns {Promise<void>}
   *
   * @example
   * await configManager.resetToDefaults();
   * console.log('Configuration reset to defaults');
   */
  async resetToDefaults(ctx: ActorContext): Promise<void> {
    // #1215: config-reset is CRITICAL — every operator decision discarded at
    // once — so it is recorded and flushed BEFORE the custom file is emptied,
    // and a record that cannot be written refuses the reset. Key NAMES only:
    // a value may be a secret.
    const sink = this.engine?.getManager?.('AuditManager') as AuditEventSink | null;
    const who = actorOf(ctx);
    await recordAuditEvent(sink, {
      eventType: AUDIT_EVENT.CONFIG_RESET,
      ...who,
      action: 'config-reset',
      result: 'success',
      severity: 'high',
      metadata: { ...who.metadata, discardedKeys: Object.keys(this.customConfig ?? {}).sort() }
    }, (err) => logger.warn('[ConfigurationManager] Audit record failed for config-reset:', err));

    this.customConfig = {};
    this.mergedConfig = { ...this.defaultConfig } as WikiConfig;
    // #2270: the removed page writes are in the file that was just emptied, so the shipped rules apply again.
    this.narrowingNotes = { ownRules: [], unreadable: [] };
    this.revision++;
    await this.saveCustomConfiguration();
  }

  /**
   * Get custom configuration for admin UI
   *
   * Returns only the custom overrides, useful for displaying
   * which settings have been customized.
   *
   * @returns {Object} Custom configuration properties only
   *
   * @example
   * const customSettings = configManager.getCustomProperties();
   * console.log('Customized settings:', Object.keys(customSettings));
   */
  getCustomProperties(): Partial<WikiConfig> {
    return { ...this.customConfig };
  }

  /**
   * Get default configuration for comparison
   *
   * Returns the base default configuration, useful for comparison
   * with current settings or resetting individual properties.
   *
   * @returns {WikiConfig} Default configuration properties
   */
  getDefaultProperties(): WikiConfig {
    return { ...this.defaultConfig } as WikiConfig;
  }


  /** Apply a staged custom config before it is read, when bootstrap did not (#3400). */
  private async applyStagedCustomConfigBeforeLoad(): Promise<void> {
    const { applyStagedCustomConfigAtStart, siteRestoreFileAtBoot } = await import('../utils/instanceEnvBackup.js');
    const siteFile = siteRestoreFileAtBoot(this.getInstanceDataFolder());
    const outcome = applyStagedCustomConfigAtStart(this.customConfigPath, siteFile);
    if (outcome?.refused) {
      logger.error('[ConfigurationManager] Staged settings restore refused: ' + outcome.refused);
    } else if (outcome && outcome.applied.length > 0) {
      logger.info('[ConfigurationManager] Applied staged settings restore (#3400)');
    }
  }

  /** Settings restore staged for the next start (#3400). */
  override restoreIsStaged(): boolean {
    return true;
  }

  /**
   * Backup configuration data
   *
   * Backs up the custom configuration (user overrides) which can be restored
   * to recreate the user's configuration settings. We don't backup default or
   * environment configs as those are part of the codebase.
   *
   * @returns {Promise<BackupData>} Backup data containing custom configuration
   */
  async backup(): Promise<ConfigManagerBackupData> {
    logger.info('[ConfigurationManager] Starting backup...');

    try {
      // Count total properties in each config layer
      const defaultPropsCount = this.defaultConfig ? Object.keys(this.defaultConfig).length : 0;
      const customPropsCount = this.customConfig ? Object.keys(this.customConfig).length : 0;
      const mergedPropsCount = this.mergedConfig ? Object.keys(this.mergedConfig).length : 0;

      const backupData = {
        managerName: 'ConfigurationManager',
        timestamp: new Date().toISOString(),
        environment: this.environment,

        // Backup all config layers for reference
        defaultConfig: this.defaultConfig ? { ...this.defaultConfig } : null,
        customConfig: this.customConfig ? { ...this.customConfig } : null,
        mergedConfig: this.mergedConfig ? { ...this.mergedConfig } : null,

        // Config file paths for reference
        paths: {
          defaultConfigPath: this.defaultConfigPath,
          customConfigPath: this.customConfigPath
        },

        // Statistics
        statistics: {
          defaultPropertiesCount: defaultPropsCount,
          customPropertiesCount: customPropsCount,
          mergedPropertiesCount: mergedPropsCount
        }
      };

      logger.info(`[ConfigurationManager] Backed up ${customPropsCount} custom properties`);
      logger.info(`[ConfigurationManager] Total merged properties: ${mergedPropsCount}`);

      return backupData;
    } catch (error) {
      logger.error('[ConfigurationManager] Backup failed:', error);
      throw error;
    }
  }

  /**
   * Restore configuration from backup data
   *
   * Restores the custom configuration (user overrides) from backup data.
   * This will overwrite the current custom configuration file and reload
   * all configurations to rebuild the merged config.
   *
   * @param {BackupData} backupData - Backup data from backup() method
   * @returns {Promise<void>}
   */

  /** Write the backup's custom config beside the live file and record the swap (#3400). */
  private async stageCustomConfig(backupData: ConfigManagerBackupData, siteRestore: NonNullable<ManagerRestoreOptions['siteRestore']>): Promise<void> {
    const live = path.resolve(this.customConfigPath);
    const staged = siteRestore.stagedPathFor(live);
    const { rmSync, writeFileSync, mkdirSync } = await import('node:fs');
    try {
      rmSync(staged, { force: true });
      mkdirSync(path.dirname(staged), { recursive: true });
      const custom = backupData.customConfig && typeof backupData.customConfig === 'object' ? backupData.customConfig : {};
      const configToSave = {
        _comment: 'This file overrides values from app-default-config.json',
        ...custom
      };
      writeFileSync(staged, JSON.stringify(configToSave, null, 2), 'utf8');
      siteRestore.record([{ live, staged }]);
      logger.warn('[ConfigurationManager] Settings staged - applied at the next start with the rest of the site restore (#3400)');
    } catch (err) {
      rmSync(staged, { force: true });
      throw new Error('ConfigurationManager restore was not staged: ' + (err as Error).message, { cause: err });
    }
  }

  async restore(backupData: ConfigManagerBackupData, options?: ManagerRestoreOptions): Promise<void> {
    logger.info('[ConfigurationManager] Starting restore...');

    if (!backupData) {
      throw new Error('ConfigurationManager: No backup data provided for restore');
    }

    try {
      if (options?.siteRestore) {
        await this.stageCustomConfig(backupData, options.siteRestore);
        return;
      }

      // Ensure instance config directory exists
      const instanceConfigDir = path.join(this.getInstanceDataFolder(), 'config');
      await fs.ensureDir(instanceConfigDir);

      // Restore custom configuration (user overrides)
      if (backupData.customConfig) {
        this.customConfig = { ...backupData.customConfig };

        // Save custom config to disk
        await this.saveCustomConfiguration();

        logger.info(`[ConfigurationManager] Restored ${Object.keys(this.customConfig ?? {}).length} custom properties`);
      } else {
        logger.warn('[ConfigurationManager] No custom config in backup, resetting to empty');
        this.customConfig = {};
        await this.saveCustomConfiguration();
      }

      // Reload all configurations to rebuild merged config
      await this.loadConfigurations();

      logger.info('[ConfigurationManager] Restore completed successfully');
      logger.info(`[ConfigurationManager] Total merged properties: ${this.mergedConfig ? Object.keys(this.mergedConfig).length : 0}`);
    } catch (error) {
      logger.error('[ConfigurationManager] Restore failed:', error);
      throw error;
    }
  }
}

export default ConfigurationManager;

