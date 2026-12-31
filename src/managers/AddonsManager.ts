/**
 * AddonsManager - Core Add-on Management System
 *
 * Handles discovery, registration, lifecycle management, and dependencies
 * for optional ngdpbase add-ons. This enables optional business modules
 * (person-contacts, financial-ledger, etc.) without modifying ngdpbase core.
 *
 * @class AddonsManager
 * @extends BaseManager
 *
 * @see {@link https://github.com/jwilleke/ngdpbase/issues/158}
 */

import { ANONYMOUS_SUBJECT } from './UserManager.js';
import type UserManager from './UserManager.js';
import { systemContext } from '../context/bootActions.js';
import * as fs from 'fs';
import { systemPrincipalOf } from '../context/bootActions.js';
import { actorOf, isJobContext, type ActorContext } from '../context/ActorContext.js';
import type PolicyDecisionPoint from '../security/PolicyDecisionPoint.js';
import * as path from 'path';
import matter from 'gray-matter';
import type { WikiPage } from '../types/Page.js';
import type { BackupFolder } from './BaseManager.js';
import {
  ADDONS_INSTALL_KEY,
  installedAddonsDir,
  splitAddonsPath,
  retiredAddonsPathWarning,
  resolveAddonSlug
} from '../utils/addonsPathResolver.js';
import {
  checkForUpdates,
  confirmUpdate,
  installConfiguredAddons,
  rollBackUpdate,
  stageUpdate,
  type InstallerOptions,
  type InstallOutcome,
  type InstallRecord,
  type UpdateCheck,
  type UpdateOutcome
} from '../utils/addonInstaller.js';
import { verifyProvenance } from '../utils/addonProvenance.js';
import { DEFAULT_TUF_MIRROR, fetchTrustedRoot } from '../utils/sigstoreTrustedRoot.js';
import { recordSystemAction } from '../context/bootActions.js';
import { recordAuditEvent, type AuditEventSink } from '../utils/auditEvents.js';
import { AUDIT_EVENT } from '../utils/auditEventNames.js';
import { guardedFetch } from '../http/guardedFetch.js';
import { resolveEgressPolicy } from '../http/egressPolicy.js';
import { isPlainObject } from '../utils/configFiles.js';
import BaseManager from './BaseManager.js';
import type { BackupData } from './BaseManager.js';
import type { WikiEngine } from '../types/WikiEngine.js';
import type ConfigurationManager from './ConfigurationManager.js';
import type DatabaseManager from './DatabaseManager.js';
import type PageManager from './PageManager.js';
import logger from '../utils/logger.js';
import type { User } from '../types/User.js';
import {
  ADMIN_STORE_OWNER,
  countStoreCopies,
  storeKindFromConfig,
  storeKindIds,
  type StoreOwnerState
} from '../utils/privateStoreDoor.js';
import { privateStoreLayoutFromConfig } from '../utils/privateStorePath.js';
import { isAtLeast } from '../utils/version.js';
import { dependencyEntries, dependencyProblem, formatDependency, type AddonDependencies } from '../utils/addonDependencies.js';
import { buildAddonHost, type AddonHost } from '../utils/addonHost.js';
import { DataSourceRegistry } from '../utils/dataSources.js';
import { ConsentRequiredError } from '../types/Consent.js';
import { addonProblemSubject, FACTORS_KEY, PERMISSIONS_KEY, ROLES_KEY, isSiteOwnedAuthKey } from '../utils/addonConfigLayer.js';
import { clipNames } from '../utils/pageWritePolicies.js';
import { readAccessWords } from '../utils/addonAccessWords.js';
import { releaseText } from '../utils/addonPageSync.js';
import { addonAuthor, sameUsername } from '../utils/username.js';
import type NotificationManager from './NotificationManager.js';

/**
 * Type passed to `AddonModule.profileSection()` (#534). Matches what
 * `UserManager.getUser()` returns at runtime — `User` minus the password
 * hash — so addons can read preferences/roles/email without coupling
 * to whether the host happened to fetch the full User record.
 */
export type AddonProfileUser = Omit<User, 'password'>;

/**
 * Flatten nested plain-object values into dotted-key form (#534 defensive).
 *
 * `express.urlencoded({ extended: true })` keeps dotted form-field names FLAT
 * by default — `<input name="journal.x">` → `body['journal.x']` directly,
 * NOT `body.journal.x`. (Verified: qs's `allowDots` defaults to false, and
 * body-parser doesn't override that.) But the WikiRoutes core code defends
 * against a future config change with its own `getBodyValue` walker, and
 * `AddonsManager.saveProfileSections` normalizes addon-bound body shape so
 * addon authors can rely on flat lookups regardless of host config.
 *
 * Rules:
 *   - Non-object values (string, number, boolean, null, undefined) pass
 *     through as-is at the current dotted key.
 *   - Arrays pass through as-is (not flattened element-wise — qs already
 *     produces sensible array shapes for `name="x[]"` inputs).
 *   - Plain objects are recursively flattened.
 *   - Flat dotted keys present on the input pass through unchanged.
 *   - If both flat (`'a.b': X`) and nested (`a: { b: Y }`) shapes are
 *     present, the LAST seen during iteration wins — typically the nested
 *     value, since flat dotted keys are inserted before nested objects in
 *     qs output. This is intentional: nested is the more-specific shape.
 */
export function flattenDottedKeys(
  obj: Record<string, unknown>,
  prefix = ''
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (
      v !== null
      && typeof v === 'object'
      && !Array.isArray(v)
      && Object.getPrototypeOf(v) === Object.prototype
    ) {
      Object.assign(out, flattenDottedKeys(v as Record<string, unknown>, key));
    } else {
      out[key] = v;
    }
  }
  return out;
}

/** What core asks `AddonModule.vaultFileReferences()` (#2838): files of one user's vault `store`. */
export interface VaultFileReferenceQuery {
  /** The user whose vault it is. */
  owner: string;
  /** The vault id, a store the add-on owns. */
  store: string;
  /** The files core is about to list as unused or delete. */
  attachmentIds: string[];
}

/**
 * Standard interface that all add-ons must implement
 */
export interface AddonModule {
  /** Unique identifier for the add-on */
  name: string;

  /** Semantic version string */
  version: string;

  /** Human-readable description */
  description?: string;

  /** Author name or organization */
  author?: string;

  /**
   * The add-ons this add-on needs. Either a list of slugs, which accepts any
   * version, or an object of slug to semver range, `{ accommodation: '^1' }`
   * (#2002): a version outside the range is refused like a missing add-on,
   * with the reason on /admin/addons.
   */
  dependencies?: AddonDependencies;

  /**
   * #1808: add-ons to load first when they are installed and enabled. Unlike
   * `dependencies`, a missing or disabled one is skipped, not an error, and so
   * is one whose version is outside its range (#2002); a warning says so.
   */
  optionalDependencies?: AddonDependencies;

  /**
   * Called during app startup if add-on is enabled.
   * Use this to register routes, initialize databases, etc.
   *
   * #1813: `host` carries the core values an add-on uses (ApiContext,
   * recordAuditEvent, logger, guardedFetch, …), built for this add-on and
   * frozen. An add-on that takes two arguments keeps working until it moves.
   */
  register(
    engine: WikiEngine,
    config: Record<string, unknown>,
    host?: AddonHost
  ): Promise<void> | void;

  /**
   * Folders it keeps data in besides its `dataPath` (#1985), given its
   * configuration. Its `dataPath` is backed up and restored without being
   * declared; an add-on declares only further folders, and writes no backup
   * code. BackupManager archives each one, stages it in a site restore, and
   * puts it in place before `register()` runs at the next start.
   */
  backupFolders?(config: Record<string, unknown>): BackupFolder[];

  /**
   * The files in a vault this add-on owns that it still holds (#2838): the
   * subset of `query.attachmentIds` its own records refer to. Core asks before it
   * lists a file under "Unused files in your vaults" and before it deletes one;
   * a file named here is neither listed nor deleted, as a file a page uses is
   * not. Implement it when the add-on keeps files in its own store and refers to
   * them from its own database rather than from pages. Return ids from the
   * query only; one thrown, or a result that is not an array, counts as holding
   * every file asked about.
   */
  vaultFileReferences?(ctx: ActorContext, query: VaultFileReferenceQuery): Promise<string[]> | string[];

  /**
   * Optional health check returning add-on status details.
   */
  status?(): Promise<AddonStatusDetails> | AddonStatusDetails;

  /**
   * Optional `/profile` page extension hook (#534).
   *
   * When implemented, the addon contributes a section to the core profile
   * page rather than maintaining a standalone settings route. The returned
   * `html` is inserted **inside** the core preferences form, so the form
   * fields it carries are submitted with the existing `POST /preferences`
   * and surfaced to `saveProfileSection()` for persistence.
   *
   * Return `null` to opt out per-user (e.g. when the addon's feature is
   * disabled for this user's roles).
   *
   * ⚠️ SECURITY — the returned `html` is rendered with EJS `<%- %>` (RAW,
   * NOT escaped) inside the user's `/profile` form. **The addon is fully
   * responsible for escaping any user-controlled data it interpolates.**
   * Use `<%= %>` in your own EJS templates, or an explicit escape helper.
   * A buggy `profileSection()` that string-concatenates user input becomes
   * stored-XSS against every user who views their profile.
   *
   * Two specific things to avoid:
   *   - Do NOT emit `<input name="_csrf" …>` — that would override the
   *     host form's CSRF token and corrupt the user's save.
   *   - Do NOT emit a wrapping `<form>` — your fields submit with the host
   *     preferences form. A nested `<form>` is invalid HTML and browsers
   *     will hoist your inputs unpredictably.
   *
   * RECOMMENDED — include a hidden marker so your paired `saveProfileSection`
   * can distinguish "section was rendered but checkboxes unchecked" from
   * "section was not rendered at all" (addon disabled mid-session, cached
   * form). Without it, absent checkbox fields look identical to "user
   * submitted no such field" and you may silently clobber stored values.
   *
   * `ctx` is the signed-in user's own context, forwarded from the request:
   * pass it to your manager's door (and to the PDP) instead of rebuilding a
   * subject from `user` (#2018).
   */
  profileSection?(user: AddonProfileUser, ctx: ActorContext): Promise<AddonProfileSection | null> | AddonProfileSection | null;

  /**
   * Optional save handler paired with `profileSection()` (#534).
   *
   * Receives a shallow-cloned `req.body` from `POST /preferences`; the addon
   * extracts whichever fields its `profileSection()` form rendered and
   * persists them. Errors are caught by AddonsManager and logged — they
   * do NOT block the core-preferences save or other addons' saves.
   *
   * Two pitfalls the implementation must guard against (the host cannot
   * do this for you):
   *
   *   1. ABSENT-FIELD CLOBBER. HTML checkboxes only submit when checked, so
   *      an absent key is ambiguous between "user unchecked it" and "the
   *      field was never rendered". Without a presence signal (see the
   *      recommended hidden marker on `profileSection()`), writing
   *      `body['x'] === 'on'` unconditionally turns every save where the
   *      section was hidden into a stealth reset to `false`.
   *
   *   2. CONFIG-GATED FIELDS. If your partial gates a field behind an admin
   *      config flag (`<% if (enabled) %>`), your save handler MUST re-check
   *      the same flag server-side before writing — otherwise a crafted
   *      POST can bypass the admin's gate.
   *
   * __Since #1234 the first argument is the caller's context, not a name.__
   * `ctx` is the request's subject (`PermissionSubject`: `username`, `roles`,
   * `isAuthenticated`, `ipAddress`, `viaToken` / `viaShare` when delegated)
   * — forward it to whatever you write (`userManager.updateUser(ctx.username,
   * updates, ctx)`), never rebuild one from `ctx.username`. An addon still
   * written against the old `(username, body)` shape gets a warning at load
   * naming it; its saves then fail per call and are logged.
   */
  saveProfileSection?(ctx: ActorContext, body: Record<string, unknown>): Promise<void> | void;

  /**
   * Optional cleanup on app shutdown.
   */
  shutdown?(): Promise<void> | void;
}

/**
 * Returned from `AddonModule.profileSection()` — a single section rendered as
 * a card inside the `/profile` preferences form. `html` is inserted with `<%-`
 * (raw); the addon is responsible for any escaping of its own data.
 */
export interface AddonProfileSection {
  /** Heading shown in the card header (e.g. "Journal"). */
  title: string;
  /** Raw HTML rendered inside the card body; should contain form input fields. */
  html: string;
  /**
   * Font Awesome icon shown before the title in the card's header, such as
   * `'fa-book'` (#1541). Optional; the host shows `fa-puzzle-piece` when it is
   * missing or not a plain `fa-` name.
   */
  icon?: string;
  /** Optional muted text shown after the title in the card's header (#1541). */
  hint?: string;
}

/**
 * One entry per addon that contributed a profile section, returned by
 * `AddonsManager.getProfileSections()`. `addonName` is the registry key —
 * useful for debug logging and CSS scoping.
 */
export interface AddonProfileSectionEntry extends AddonProfileSection {
  addonName: string;
}

/**
 * Shape of the `ngdpbase` key in an add-on's package.json.
 * All fields are optional — omitting the key entirely is valid.
 */
export interface AddonManifest {
  /**
   * Canonical addon identity (#927). Authoritative id used as the registry
   * key, the `ngdpbase.addons.<slug>.enabled` config key, dependency
   * references, and the boot-time validator's match — read statically from
   * `package.json` with no module import. When absent, identity falls back
   * to the package/folder name (minus a conventional trailing `-addon`).
   * The module's exported `name` is a display label and must equal this.
   */
  slug?: string;
  /** 'domain' = this addon IS the site identity; 'additive' = augments an existing wiki */
  type?: 'domain' | 'additive';
  /**
   * The oldest ngdpbase release this addon runs on (`x.y.z`). Checked before
   * the addon is imported: on an older core it is not loaded, and its status
   * says which release it needs, instead of failing at import with a missing
   * module.
   */
  minVersion?: string;
  /**
   * Config keys this addon wants applied by default at load time.
   * Each key is only set if the operator has not already explicitly
   * set it in custom config. Values are ephemeral (merged config only,
   * not persisted to app-custom-config.json).
   */
  domainDefaults?: Record<string, unknown>;
  /** Capability flags this addon advertises */
  capabilities?: string[];
  /**
   * Private store kinds this addon owns (#1414): `[{ id, encrypt }]`. Saved to
   * configuration at the addon's first load, owned by its slug; from then on
   * configuration wins and this is never consulted again. See
   * docs/guides/addons-developer-guide.md "Declare a Private Store".
   */
  stores?: unknown;
  /**
   * #1963: each person turns this add-on on or off for themselves. Their
   * switch is the preference `<slug>.enabled` (`personSwitchKey`), read only
   * by `AddonsManager.enabledAddonsFor` and written only through
   * `host.setEnabledForPerson`. Absent or anything but `true`: not per-person.
   */
  perPerson?: boolean;
  /**
   * #1965: the add-on's About page, a page it ships in `pages/`, by uuid or
   * slug. `[{ConfigAccessor type='addons'}]` links to it ("More about it").
   * The site overrides it with `ngdpbase.addons.<slug>.about-page`.
   */
  aboutPage?: string;
  /**
   * #1965: the heading the add-on is listed under, shared by related add-ons
   * (e.g. "Accounting" for accounting, accounting-donations and accounting-dues).
   */
  family?: string;
  /** #1965: `false` keeps plumbing (e.g. elasticsearch) out of the add-on listings. */
  listed?: boolean;
  /**
   * #1979 (ICE, D6): the names of the import shims this add-on registers at
   * load with `host.registerShim`, e.g. `["ccda", "fhir"]` (ids `<slug>.ccda`,
   * `<slug>.fhir`). The host refuses a shim not named here. Site configuration
   * switches each one: `ngdpbase.import.shims.<slug>.<name>.enabled`.
   */
  shims?: string[];
  /**
   * #1979 (ICE, D4): the names of the receivers this add-on registers with
   * `host.registerReceiver` — its own manager's door for what shims produce,
   * e.g. `["health-records"]`. The host refuses a receiver not named here.
   */
  receivers?: string[];
  /**
   * #2174 (ICE): the names of the export sources this add-on registers with
   * `host.registerExportSource` — its own lists (a ledger, a set of records)
   * that offer the Export action, e.g. `["entries"]` (id `<slug>.entries`). The
   * host refuses a source not named here.
   */
  exportSources?: string[];
  /**
   * #2074: the names of the data sources this add-on registers with
   * `host.registerDataSource` — rows core's `[{Data source='<slug>.<name>'}]`
   * plugin shows as a table, list or count, e.g. `["my-dues"]` (id
   * `<slug>.my-dues`). The host refuses a source not named here.
   */
  dataSources?: string[];
}

/**
 * One add-on as the listings show it (#1965), from `AddonsManager.listedAddons()`.
 * `version`, `loaded` and `error` are for administrators; the plugin that
 * renders a listing decides who sees them.
 */
export interface AddonListing {
  slug: string;
  description: string;
  /** The heading it is grouped under, or null */
  family: string | null;
  /** The About page (uuid or slug), the site's override first; null when none */
  aboutPage: string | null;
  perPerson: boolean;
  version: string;
  loaded: boolean;
  error: string | null;
}

/**
 * The preference that holds a person's switch for a per-person add-on (#1963):
 * `<slug>.enabled`. The one place the key is spelled.
 */
export function personSwitchKey(slug: string): string {
  return `${slug}.enabled`;
}

/**
 * Details returned by add-on's status() method
 */
export interface AddonStatusDetails {
  healthy: boolean;
  database?: string;
  records?: number;
  message?: string;
  [key: string]: unknown;
}

/**
 * Internal tracking for each discovered add-on
 */
interface AddonEntry {
  /** Filesystem path to the add-on */
  path: string;

  /** Loaded add-on module */
  module: AddonModule;

  /** Whether add-on is enabled in configuration */
  enabled: boolean;

  /** Whether add-on has been successfully loaded */
  loaded: boolean;

  /** Error message if loading failed */
  error: string | null;

  /** Parsed ngdpbase key from the add-on's package.json, or null if absent */
  manifest: AddonManifest | null;

  /** The `version` in the add-on's package.json, when it has one (#1973) */
  packageVersion?: string;

  /** Why it is never loaded: its `minVersion` is newer than this core (#1757), its system-category or database declaration or site-critical value was refused (#1559, #1860, #1883), its required-encryption database has no key (#1860), or it could not be imported or has no register() (#1883); null otherwise. */
  incompatible: string | null;

  /** Its `dataPath` and the folders it declares, as read when it was loaded (#1985): what BackupManager backs up for it. */
  backupFolders?: { dataPath: string | null; folders: BackupFolder[] };

  /** The words it declares for a person's access view, read once it loaded (#1825); unset until it has. */
  accessWords?: ReadonlyMap<string, string>;
}

/** The pages an add-on's card can be shown on: `/admin` (the default) and the Executive Hub, `/executive` (#2093). */
export type AddonCardSurface = 'admin' | 'executive';

/** One labelled figure on an Executive Hub card (`Funds`, `$12,400.00`). The add-on formats the value. */
export interface AddonCardFigure {
  label: string;
  value: string | number;
}

/** What an Executive Hub card shows a viewer: its figures, and an optional line under them. */
export interface AddonCardSummary {
  figures?: AddonCardFigure[];
  message?: string;
}

/**
 * Card registered by an add-on for display on the admin dashboard, or, with
 * `surface: 'executive'`, on the Executive Hub (#2093). An add-on registers
 * at most one card per surface.
 *
 * An admin card's live stats come from the add-on's existing status() method.
 * An executive card names the `permission` a viewer must hold to see it, and
 * its figures come from `summary(ctx)`, called with the viewer's context, so
 * the add-on's own doors decide what it reads.
 */
export interface AddonDashboardCard {
  /** Must match the add-on's registered name */
  addonName: string;
  /** Card heading */
  title: string;
  /** Font Awesome class, e.g. 'fas fa-wpforms' */
  icon: string;
  /** The page the card links to: the add-on's admin page, or for an executive card the page with the detail */
  adminUrl: string;
  /** Where the card is shown; omitted means `/admin` */
  surface?: AddonCardSurface;
  /** Executive cards: the permission a viewer must hold to see the card (the add-on's own read permission). Required there */
  permission?: string;
  /** Executive cards: the card's figures for this viewer, read with their context. Throw to say they could not be read */
  summary?: (ctx: ActorContext) => Promise<AddonCardSummary>;
}

/** An executive card as the hub shows it to one viewer: the figures read for them, or that they could not be. */
export interface ExecutiveCardView {
  addonName: string;
  title: string;
  icon: string;
  adminUrl: string;
  figures: AddonCardFigure[];
  message: string;
  /** True when the add-on's summary threw; the card says its figures could not be read. */
  failed: boolean;
}

/** #2100: the PDP refused an administrator's add-on Update or Check. */
export class AddonUpdateForbiddenError extends Error {}

/**
 * Status information returned by getStatus()
 */
export interface AddonStatus {
  name: string;
  version: string;
  description: string;
  author: string;
  enabled: boolean;
  loaded: boolean;
  dependencies: string[];
  /** #1808: loaded first when installed and enabled; never required */
  optionalDependencies: string[];
  error: string | null;
  /** 'domain' | 'additive' | undefined (unset addons behave as additive) */
  type?: 'domain' | 'additive';
  details?: AddonStatusDetails;
  statusError?: string;
  /** #443: add-on ships a deployable theme/ (theme.json sentinel present) */
  hasTheme?: boolean;
  /** #443: themes/<name>/ already exists in the instance */
  themeDeployed?: boolean;
  /** #1414: what turning this addon off would shut — shown in the Disable confirmation */
  disableWarnings?: string[];
}

/**
 * AddonsManager - Manages optional add-on modules
 */
class AddonsManager extends BaseManager {
  /** Map of discovered add-ons by name */
  private addons: Map<string, AddonEntry>;

  /** Configured paths to addons directories (one or more) */
  private addonsPaths: string[];

  /** Resolved absolute paths to addons directories */
  private resolvedAddonsPaths: string[];
  /** #1830: `<data>/addons`, where installed add-ons live; null when there is no data folder. */
  private installedDir: string | null = null;
  /** #1830: the installed add-ons verified this boot — the only ones loaded from `installedDir`. */
  private verifiedInstalled = new Set<string>();
  /** #2100: installed add-ons this start switched to an Update's release; settled after the load pass. */
  private updatedThisStart = new Map<string, { from: string; to: string }>();
  /** #2100: Updates run one at a time, so two never write the lock file at once. */
  private updateQueue: Promise<unknown> = Promise.resolve();

  /** #2074: the data sources add-ons register with `host.registerDataSource`, read by core's `[{Data}]` plugin. */
  readonly dataSources = new DataSourceRegistry();

  /** Stylesheets registered by add-ons via registerStylesheet() */
  private registeredStylesheets: Array<{ url: string; addonName: string }>;

  /** Dashboard cards registered by add-ons via registerDashboardCard() */
  private dashboardCards: Map<string, AddonDashboardCard>;

  /** Name of the first domain addon loaded — only one is permitted */
  private domainAddonName: string | null;

  /** #1883: the enabled add-ons that did not load this start, with why — each reported once. */
  private readonly loadFailures = new Map<string, string>();

  /** #1973: every enabled add-on has had its turn to load this boot (see {@link addonsLoaded}). */
  private loadPassDone = false;

  constructor(engine: WikiEngine) {
    super(engine);
    this.addons = new Map();
    this.addonsPaths = ['./addons'];
    this.resolvedAddonsPaths = [];
    this.registeredStylesheets = [];
    this.dashboardCards = new Map();
    this.domainAddonName = null;
  }

  /**
   * Initialize the AddonsManager
   *
   * Reads configuration, discovers add-ons, and loads enabled ones
   * in dependency order.
   */
  async initialize(config: Record<string, unknown> = {}): Promise<void> {
    await super.initialize(config);

    const configManager = this.engine.getManager<ConfigurationManager>(
      'ConfigurationManager'
    );

    if (!configManager) {
      logger.warn('ConfigurationManager not available, using defaults');
    } else {
      // Check if AddonsManager is enabled
      const enabled = configManager.getProperty(
        'ngdpbase.managers.addons-manager.enabled',
        true
      ) as boolean;

      if (!enabled) {
        logger.info('AddonsManager disabled in configuration');
        return;
      }

      // #2389: start-up no longer replaces an add-on page. The key stays readable
      // so an old config does not fail, but it does nothing.
      if (configManager.getProperty('ngdpbase.addons.page-reseed', false) === true) {
        logger.warn('[AddonsManager] ngdpbase.addons.page-reseed is retired; add-on pages update through Admin › Required Pages Sync');
      }

      // Get configured addons path(s) — accepts a string or array of strings
      const raw = configManager.getProperty(
        'ngdpbase.managers.addons-manager.addons-path',
        './addons'
      );
      this.addonsPaths = Array.isArray(raw)
        ? (raw as string[]).map(String)
        : [String(raw)];
    }

    // Every entry is a directory path resolved to absolute (bundled/drop-in).
    // A retired `node_modules:` entry (#2102) is ignored with one warning; it
    // is never treated as a directory and never stops the boot.
    // Shared with ConfigurationManager's boot-time addon-exists check (#924).
    const { directories, retired } = splitAddonsPath(this.addonsPaths);
    this.resolvedAddonsPaths = directories.map(p => path.resolve(p));
    for (const entry of retired) logger.warn(`[AddonsManager] ${retiredAddonsPathWarning(entry)}`);

    // #1830: install (first time) or verify (every start) the add-ons the
    // configuration names, before discovery sees <data>/addons. Only those
    // verified here are loaded from it.
    const dataFolder = configManager?.getInstanceDataFolder?.();
    if (configManager && dataFolder !== undefined) {
      this.installedDir = installedAddonsDir(dataFolder);
      await this.installConfiguredAddons(configManager, this.installedDir);
    }

    // Discover and load add-ons
    await this.discoverAddons();
    await this.loadAddons();
    this.loadPassDone = true;
    await this.settleUpdatedAddons();
    this.reportUndiscoveredAddons(configManager);
    this.notifySystemCategoryProblems(configManager);

    // Runs after loading so every enabled addon's pages/ dir is known. Cheap —
    // walks only addon source pages, never the whole page tree — and makes
    // orphan detection work on instances seeded before `addon` was indexed.
    try {
      await this.backfillIndexAddonStamps();
    } catch (err) {
      // Never let a back-fill failure block startup; detection simply stays
      // as blind as it was before.
      logger.warn('[AddonsManager] Could not back-fill addon index stamps:', err);
    }

    logger.info(
      `Initialized with ${this.addons.size} add-on(s) discovered, ` +
        `${this.getLoadedCount()} loaded`
    );
  }

  /**
   * #1830: install the add-ons `ngdpbase.addons.install` names into
   * `<data>/addons` (sha512 and Sigstore provenance checked), or verify the
   * ones already there. An empty map (the shipped default) does nothing at all.
   * Every request — registry, attestations, the Sigstore TUF repository — goes
   * through the guarded client and the egress policy (#1139). A problem with one add-on
   * never stops the boot: it is logged and posted to admins, and that add-on is
   * simply not there to load. When anything on disk changed, the configuration
   * is re-merged so the add-on's config/default-config.json layer applies on
   * this boot, not the next.
   */
  private async installConfiguredAddons(configManager: ConfigurationManager, addonsDir: string): Promise<void> {
    const specs = configManager.getProperty(ADDONS_INSTALL_KEY, {});
    if (!isPlainObject(specs) || Object.keys(specs).length === 0) return;

    let outcomes: InstallOutcome[];
    try {
      outcomes = await installConfiguredAddons(specs, this.installerOptions(configManager, addonsDir, 'timeout-ms', 30000, (record) => this.recordAddonInstall(record)));
    } catch (err) {
      // The lock file or the folder itself could not be read or written.
      logger.error(`[AddonsManager] Add-on installer could not run on ${addonsDir}:`, err);
      this.notifyInstallProblem('installer', `the add-on installer could not run: ${err instanceof Error ? err.message : String(err)}`, 'error');
      return;
    }

    let changed = false;
    for (const outcome of outcomes) {
      const what = `${outcome.slug}${outcome.version ? `@${outcome.version}` : ''}`;
      if (outcome.status !== 'skipped') this.verifiedInstalled.add(outcome.slug);
      if (outcome.failedCheck) await this.recordVerifyFailed(outcome);
      if (outcome.rolledBack) {
        // #2100: an earlier start switched to a release and never confirmed it loaded.
        changed = true;
        const { from, to } = outcome.rolledBack;
        const message = `${outcome.slug} ${from} never finished loading after an update, so ${outcome.slug} is back on ${to}.`;
        logger.error(`[AddonsManager] ${message}`);
        this.notifyInstallProblem(outcome.slug, message, 'error');
        await this.recordFallback(outcome.slug, from, to, 'the start that switched to it never confirmed it loaded');
      }
      if (outcome.notice) {
        logger.warn(`[AddonsManager] ${outcome.slug}: ${outcome.notice}`);
        this.notifyInstallProblem(outcome.slug, `${outcome.slug}: ${outcome.notice}`, 'warning');
      }
      if (outcome.status === 'updated') {
        // #2100: confirmed, or undone, once the load pass has run (settleUpdatedAddons).
        changed = true;
        this.updatedThisStart.set(outcome.slug, { from: outcome.previousVersion ?? '?', to: outcome.version ?? '?' });
        logger.info(`[AddonsManager] Installed add-on ${outcome.slug} switched from ${outcome.previousVersion} to ${outcome.version} (an admin's Update)`);
        continue;
      }
      if (outcome.status === 'verified') {
        logger.info(`[AddonsManager] Installed add-on ${what} verified against the lock file`);
        continue;
      }
      changed = true;
      if (outcome.status === 'installed') {
        logger.info(`[AddonsManager] Installed add-on ${what}${outcome.reason ? ` (${outcome.reason})` : ''}`);
        if (outcome.reason) this.notifyInstallProblem(outcome.slug, `${outcome.slug} installed at ${outcome.version}; ${outcome.reason}`, 'warning');
      } else if (outcome.status === 'repaired') {
        logger.warn(`[AddonsManager] Installed add-on ${what}: ${outcome.reason}`);
        this.notifyInstallProblem(outcome.slug, `${outcome.slug}: ${outcome.reason}`, 'warning');
      } else {
        const reason = outcome.registryUnreachable ? 'registry unreachable' : outcome.reason;
        logger.error(`[AddonsManager] ${outcome.slug} not installed: ${outcome.reason}`);
        this.notifyInstallProblem(outcome.slug, `${outcome.slug} not installed: ${reason}${outcome.registryUnreachable ? '. It is tried again at the next start.' : ''}`, 'error');
      }
    }
    if (changed) await configManager.reload?.();
  }

  /**
   * The installer's options for this site (#1830, #2100): the registry and the
   * limits from configuration, and every request — registry, attestations, the
   * Sigstore TUF repository — through the guarded client and the egress policy
   * (#1139). `timeoutKey` is the `…install.<key>` that bounds each request: the
   * boot install's, or the shorter one an admin page waits on.
   */
  private installerOptions(
    configManager: ConfigurationManager,
    addonsDir: string,
    timeoutKey: string,
    timeoutDefault: number,
    beforeInstall?: InstallerOptions['beforeInstall']
  ): InstallerOptions {
    const read = (key: string, fallback: unknown): unknown => configManager.getProperty(key, fallback);
    const num = (key: string, fallback: number): number => {
      const value = Number(read(key, fallback));
      return Number.isFinite(value) && value > 0 ? value : fallback;
    };
    const prefix = 'ngdpbase.managers.addons-manager.install';
    const registry = String(read(`${prefix}.registry`, 'https://registry.npmjs.org'));
    const tufMirror = String(read(`${prefix}.sigstore-tuf-url`, DEFAULT_TUF_MIRROR));
    const timeoutMs = num(`${prefix}.${timeoutKey}`, timeoutDefault);
    const maxPackumentBytes = num(`${prefix}.max-metadata-bytes`, 16 * 1024 * 1024);
    const coreVersion = String(read('ngdpbase.version', ''));
    const egress = resolveEgressPolicy(read);
    const get = async (url: string, maxBytes: number, accept: string): Promise<{ status: number; body: Buffer }> => {
      const res = await guardedFetch(url, {
        policy: egress.policy,
        timeoutMs,
        maxBytes,
        headers: { Accept: accept, 'User-Agent': `ngdpbase/${coreVersion || 'unknown'} (add-on installer)` }
      });
      return { status: res.status, body: res.body };
    };
    // The Sigstore trusted root, fetched (through TUF and the guarded client)
    // at most once per use of these options, and only when something is being installed.
    let trustedRoot: Promise<unknown> | null = null;
    const trustRoot = (): Promise<unknown> => (trustedRoot ??= fetchTrustedRoot({
      cacheDir: path.join(addonsDir, '.sigstore'),
      mirrorUrl: tufMirror,
      maxBytes: maxPackumentBytes,
      download: (url, maxBytes) => get(url, maxBytes, 'application/json')
    }));
    return {
      addonsDir,
      registry,
      coreVersion,
      maxPackumentBytes,
      maxTarballBytes: num(`${prefix}.max-tarball-bytes`, 50 * 1024 * 1024),
      maxUnpackedBytes: num(`${prefix}.max-unpacked-bytes`, 200 * 1024 * 1024),
      fetch: (url, { maxBytes, accept }) => get(url, maxBytes, accept),
      checkProvenance: async (input) => verifyProvenance({ ...input, trustedRoot: await trustRoot() }),
      ...(beforeInstall ? { beforeInstall } : {})
    };
  }

  /**
   * `addon-install` (#1830): written after every check passed and before
   * anything is written to disk. on-failure: refuse — code does not join the
   * site unrecorded, so a record that cannot be written stops the install
   * (recordSystemAction throws, and the installer writes nothing).
   */
  private async recordAddonInstall(record: InstallRecord): Promise<void> {
    await recordSystemAction(this.engine, systemContext(this.engine, `install add-on ${record.slug} named in ngdpbase.addons.install (#1830)`), {
      eventType: AUDIT_EVENT.ADDON_INSTALL,
      action: 'addon-install',
      result: 'success',
      severity: 'high',
      resource: record.slug,
      resourceType: 'addon',
      metadata: {
        package: record.package,
        version: record.version,
        integrity: record.integrity,
        repository: record.repository,
        ...(record.previousVersion ? { previousVersion: record.previousVersion } : {})
      }
    });
  }

  /**
   * #2100: after the load pass, settle each add-on this start switched to an
   * Update's release. Loaded (or switched off, so there was nothing to try):
   * the previous release's folder and tarball go. Not loaded: the previous
   * release is restored on disk and in the lock, so the next start runs it.
   * Core cannot unload an add-on that failed half-way (its modules, routes and
   * jobs stay), so the restored release is not loaded in this process.
   */
  private async settleUpdatedAddons(): Promise<void> {
    const dir = this.installedDir;
    if (!dir) return;
    for (const [slug, { from, to }] of this.updatedThisStart) {
      try {
        if (!this.isEnabled(slug) || this.isLoaded(slug)) {
          await confirmUpdate(dir, slug);
          logger.info(`[AddonsManager] ${slug} ${to} ${this.isLoaded(slug) ? 'loaded' : 'is installed (the add-on is switched off)'}; ${from} removed`);
          continue;
        }
        const reason = this.loadFailures.get(slug) ?? this.addons.get(slug)?.error ?? 'it did not load';
        await rollBackUpdate(dir, slug);
        const message = `${slug} ${to} did not load (${reason}). ${slug} ${from} is restored and runs after the next restart; until then ${slug} is not running.`;
        logger.error(`[AddonsManager] ${message}`);
        this.notifyInstallProblem(slug, message, 'error');
        await this.recordFallback(slug, to, from, reason);
      } catch (err) {
        logger.error(`[AddonsManager] Could not settle the update of ${slug} to ${to}:`, err);
        this.notifyInstallProblem(slug, `the update of ${slug} to ${to} could not be settled: ${err instanceof Error ? err.message : String(err)}. The next start falls back to ${from}.`, 'error');
      }
    }
    this.updatedThisStart.clear();
  }

  /**
   * `addon-update` (#2100) for a fall-back: core moved an installed add-on back
   * from `from` to `to` because `from` did not load. on-failure: continue for
   * this record — the fall-back has already happened on disk, and a lost
   * record must not undo it.
   */
  private async recordFallback(slug: string, from: string, to: string, reason: string): Promise<void> {
    try {
      await recordSystemAction(this.engine, systemContext(this.engine, `fall back from add-on ${slug} ${from}, which did not load (#2100)`), {
        eventType: AUDIT_EVENT.ADDON_UPDATE,
        action: 'addon-update',
        result: 'failure',
        severity: 'high',
        resource: slug,
        resourceType: 'addon',
        metadata: { fromVersion: from, toVersion: to, fallback: true, reason }
      });
    } catch (err) {
      logger.warn(`[AddonsManager] Audit record failed for the fall-back of ${slug} to ${to}:`, err);
    }
  }

  /** #2100: the door for the admin's add-on questions. Throws when the PDP refuses. */
  private async requireAddonPermission(ctx: ActorContext, permissions: string[], what: string): Promise<void> {
    const pdp = this.engine.getManager<PolicyDecisionPoint>('PolicyDecisionPoint');
    for (const permission of permissions) {
      if (pdp && (await pdp.permits(ctx, permission))) return;
    }
    throw new AddonUpdateForbiddenError(`${ctx.username} may not ${what} (needs ${permissions.join(' or ')})`);
  }

  /**
   * #2100: for each add-on in `ngdpbase.addons.install`, the pinned release,
   * the configured range, and the newest release in it that is newer — asked
   * of the registry now. Called when an administrator opens the add-ons page
   * or presses Check; never at start. Registry unreachable is an answer
   * (`registryUnreachable`), not an error.
   */
  async checkInstalledUpdates(ctx: ActorContext): Promise<UpdateCheck[]> {
    await this.requireAddonPermission(ctx, ['admin-read', 'admin-system'], 'view add-on updates');
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    const specs = configManager?.getProperty(ADDONS_INSTALL_KEY, {});
    if (!configManager || !this.installedDir || !isPlainObject(specs) || Object.keys(specs).length === 0) return [];
    return checkForUpdates(specs, this.installerOptions(configManager, this.installedDir, 'check-timeout-ms', 10000));
  }

  /**
   * #2100: an administrator's Update. Downloads `version` of the installed
   * add-on `slug`, checks it exactly as a first install is checked (sha512,
   * provenance, contents, `ngdpbase.minVersion`) and stages it: it runs from
   * the next start. Asks the PDP for `config-manage`. Recorded as
   * `addon-update` (who, the add-on, from and to) before anything is written;
   * a record that cannot be written stops the Update.
   */
  async updateInstalledAddon(ctx: ActorContext, slug: string, version: string): Promise<UpdateOutcome> {
    await this.requireAddonPermission(ctx, ['config-manage'], `update add-on ${slug}`);
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    const specs = configManager?.getProperty(ADDONS_INSTALL_KEY, {});
    if (!configManager || !this.installedDir || !isPlainObject(specs) || !Object.prototype.hasOwnProperty.call(specs, slug)) {
      return { slug, status: 'refused', reason: `${slug} is not in ngdpbase.addons.install` };
    }
    const addonsDir = this.installedDir;
    const run = async (): Promise<UpdateOutcome> => {
      const outcome = await stageUpdate(slug, specs[slug], version, this.installerOptions(configManager, addonsDir, 'timeout-ms', 30000,
        (record) => this.recordAddonUpdate(ctx, record)));
      if (outcome.failedCheck) {
        await this.recordVerifyFailed({ slug, status: 'skipped', package: outcome.package, version: outcome.version, reason: outcome.reason, failedCheck: outcome.failedCheck });
      }
      logger.info(`[AddonsManager] Update of ${slug} to ${version} by ${ctx.username}: ${outcome.status}${outcome.reason ? ` (${outcome.reason})` : ''}`);
      return outcome;
    };
    const queued = this.updateQueue.then(run, run);
    this.updateQueue = queued.catch(() => {});
    return queued;
  }

  /**
   * `addon-update` (#2100): an administrator's Update, written after every
   * check passed and before anything is written to disk. on-failure: refuse —
   * a record that cannot be written stops the Update.
   */
  private async recordAddonUpdate(ctx: ActorContext, record: InstallRecord): Promise<void> {
    const who = actorOf(ctx);
    await recordAuditEvent(this.engine.getManager<AuditEventSink>('AuditManager'), {
      eventType: AUDIT_EVENT.ADDON_UPDATE,
      ...who,
      action: 'addon-update',
      result: 'success',
      severity: 'high',
      resource: record.slug,
      resourceType: 'addon',
      metadata: {
        ...who.metadata,
        package: record.package,
        fromVersion: record.previousVersion ?? null,
        toVersion: record.version,
        integrity: record.integrity,
        repository: record.repository
      }
    });
  }

  /**
   * `addon-verify-failed` (#1830): an integrity, provenance, tarball, manifest,
   * lock or folder check refused (or, for a repaired folder, found it changed).
   * on-failure: continue — the refusal has already happened; a lost record
   * must not change it.
   */
  private async recordVerifyFailed(outcome: InstallOutcome): Promise<void> {
    try {
      await recordSystemAction(this.engine, systemContext(this.engine, `verify add-on ${outcome.slug} (#1830)`), {
        eventType: AUDIT_EVENT.ADDON_VERIFY_FAILED,
        action: 'addon-verify-failed',
        result: outcome.status === 'repaired' ? 'success' : 'failure',
        severity: 'high',
        resource: outcome.slug,
        resourceType: 'addon',
        metadata: {
          check: outcome.failedCheck,
          outcome: outcome.status,
          ...(outcome.package ? { package: outcome.package } : {}),
          ...(outcome.version ? { version: outcome.version } : {}),
          reason: outcome.reason ?? null
        }
      });
    } catch (err) {
      logger.warn(`[AddonsManager] Audit record failed for addon-verify-failed (${outcome.slug}):`, err);
    }
  }

  /** #2595: an admin notice that could not be created is still not fatal, but it is no longer silent. */
  private logNoticeFailure(title: string, err: unknown): void {
    let reason: string;
    try {
      reason = err instanceof Error ? err.message : String(err);
    } catch {
      reason = 'unprintable error';
    }
    logger.error(`[AddonsManager] admin notice '${title}' was not delivered: ${reason}`);
  }

  /** Tell admins about an install problem (#1830). Best-effort, like recordSeedFailure. */
  private notifyInstallProblem(slug: string, message: string, level: 'warning' | 'error'): void {
    try {
      const notificationManager = this.engine.getManager<NotificationManager>('NotificationManager');
      const title = `Add-on install (${slug})`;
      void notificationManager?.notifyAdmins({
        level,
        title,
        message
      }).catch((err: unknown) => this.logNoticeFailure(title, err));
    } catch {
      // non-fatal
    }
  }

  /**
   * Discover available add-ons by scanning all configured addons directories.
   */
  async discoverAddons(): Promise<void> {
    for (const dirPath of this.resolvedAddonsPaths) {
      // #1830: <data>/addons is scanned only through the verified path below,
      // even when addons-path names it.
      if (dirPath === this.installedDir) continue;
      await this.scanAddonsDirectory(dirPath);
    }
    await this.scanInstalledAddons();
  }

  /**
   * #1830: register the add-ons in `<data>/addons` that the installer verified
   * this boot. Anything else there — a folder copied in by hand, or one whose
   * entry left the install map — is not loaded, and admins are told.
   */
  private async scanInstalledAddons(): Promise<void> {
    const dir = this.installedDir;
    if (!dir || !fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if (this.verifiedInstalled.has(entry.name)) {
        await this.registerAddonFromDir(path.join(dir, entry.name), 'installed');
        continue;
      }
      const message = `${entry.name} in ${dir} is not loaded: only add-ons the installer installed and verified (named in ngdpbase.addons.install and in the lock file) load from there`;
      logger.warn(`[AddonsManager] ${message}`);
      this.notifyInstallProblem(entry.name, message, 'warning');
    }
  }

  /**
   * Scan a single addons directory and register any add-ons found.
   */
  private async scanAddonsDirectory(dirPath: string): Promise<void> {
    // Check if addons directory exists
    if (!fs.existsSync(dirPath)) {
      logger.debug(
        `Addons directory not found: ${dirPath} (this is normal if no add-ons installed)`
      );
      return;
    }

    // Verify it's a directory
    const stat = fs.statSync(dirPath);
    if (!stat.isDirectory()) {
      logger.warn(`Addons path is not a directory: ${dirPath}`);
      return;
    }

    // Scan for add-on directories; each subdir is one addon.
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if (entry.name === 'shared') continue; // reserved for shared utilities
      await this.registerAddonFromDir(path.join(dirPath, entry.name), dirPath);
    }
  }

  /**
   * Load a single addon from its directory (index.js/ts + optional package.json
   * `ngdpbase` manifest) and register it. `sourceLabel` is for logging only.
   * Duplicate ids are skipped, so the first directory scanned wins.
   */
  private async registerAddonFromDir(
    addonPath: string,
    sourceLabel: string
  ): Promise<void> {
    const folderName = path.basename(addonPath);
    const indexPath = path.join(addonPath, 'index.js');
    const indexTsPath = path.join(addonPath, 'index.ts');

    if (!(fs.existsSync(indexPath) || fs.existsSync(indexTsPath))) {
      logger.warn(`Add-on ${folderName} missing index.js/index.ts, skipping`);
      return;
    }

    let manifest: AddonManifest | null = null;
    let packageVersion: string | undefined;
    let canonicalId: string | null = null;
    try {
      const pkgPath = path.join(addonPath, 'package.json');
      if (fs.existsSync(pkgPath)) {
        try {
          const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
          manifest = (pkg.ngdpbase as AddonManifest) ?? null;
          packageVersion = typeof pkg.version === 'string' ? pkg.version : undefined;
        } catch {
          logger.warn(`[AddonsManager] Could not parse package.json for ${folderName}`);
        }
      }

      // #1757: an addon that needs a newer core is never imported — its imports
      // of core modules this release lacks would fail with no reason given.
      // #1559: nor is one whose system-category declaration the configuration
      // merge refused (operator, 2026-10-16); its status says why. #1860: nor
      // one that declares a database DatabaseManager would refuse to open
      // (encrypt "required" with no key).
      canonicalId = resolveAddonSlug(addonPath);
      const incompatible = this.incompatibility(manifest)
        ?? this.engine.getManager<ConfigurationManager>('ConfigurationManager')?.getAddonRefusal?.(canonicalId)
        ?? this.engine.getManager<DatabaseManager>('DatabaseManager')?.addonRefusal?.(canonicalId)
        ?? null;
      if (incompatible) {
        this.refuseAddon(canonicalId, addonPath, packageVersion, manifest, incompatible);
        return;
      }

      const modulePath = fs.existsSync(indexPath) ? indexPath : indexTsPath;
      const rawModule = (await import(modulePath)) as AddonModule | { default: AddonModule };
      const addonModule: AddonModule = 'default' in rawModule ? rawModule.default : rawModule;

      if (!addonModule.name) {
        logger.warn(`Add-on in ${folderName} missing 'name' field, using folder name`);
        addonModule.name = folderName;
      }
      if (typeof addonModule.register !== 'function') {
        this.refuseAddon(canonicalId, addonPath, packageVersion, manifest, 'it exports no register() function');
        return;
      }

      // #927: canonical identity is the statically-declared slug (resolved the
      // SAME import-free way the boot validator uses), NOT the imported
      // module.name. The registry key, isEnabled config lookup, dedup and
      // dependency references all key off this. module.name is a display
      // label validated against it below.
      if (addonModule.name !== canonicalId) {
        const msg =
          `[AddonsManager] Add-on identity mismatch in ${folderName}: module name ` +
          `'${addonModule.name}' != canonical slug '${canonicalId}' (from package.json ` +
          `ngdpbase.slug or folder name). Using '${canonicalId}' as identity; config key is ` +
          `ngdpbase.addons.${canonicalId}.enabled. Align the module's name with the slug.`;
        // A domain addon's identity IS the site identity — a mismatch there is
        // far more dangerous, so surface it at error level.
        if (manifest?.type === 'domain') logger.error(msg);
        else logger.warn(msg);
      }

      if (this.addons.has(canonicalId)) {
        logger.warn(`[AddonsManager] Duplicate add-on '${canonicalId}' from ${sourceLabel} — skipping (already loaded)`);
        return;
      }

      const enabled = this.isEnabled(canonicalId);

      this.addons.set(canonicalId, {
        path: addonPath,
        module: addonModule,
        enabled,
        loaded: false,
        error: null,
        manifest,
        incompatible: null,
        ...(packageVersion ? { packageVersion } : {})
      });
      this.warnOldProfileHook(canonicalId, addonModule);

      const label = addonModule.name === canonicalId ? canonicalId : `${canonicalId} (name: ${addonModule.name})`;
      logger.info(
        `📦 Discovered add-on: ${label} v${addonModule.version || 'unknown'} ` +
          `[${enabled ? 'enabled' : 'disabled'}] (${sourceLabel})`
      );
    } catch (err) {
      logger.error(`Failed to load add-on from ${folderName} (${sourceLabel}):`, err);
      // #1883: an import that throws is a failure to load like any other.
      if (canonicalId) this.refuseAddon(canonicalId, addonPath, packageVersion, manifest, `it could not be imported: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Register an add-on that will not be loaded, so Admin → Add-ons shows it
   * with the reason, and report it when it is enabled (#1883). The first
   * add-on of a slug wins, as for a loadable one.
   */
  private refuseAddon(slug: string, addonPath: string, version: string | undefined, manifest: AddonManifest | null, reason: string): void {
    if (this.addons.has(slug)) return;
    const enabled = this.isEnabled(slug);
    this.addons.set(slug, {
      path: addonPath,
      module: { name: slug, version, register: () => Promise.resolve() } as AddonModule,
      enabled,
      loaded: false,
      error: reason,
      manifest,
      incompatible: reason
    });
    logger.error(`[AddonsManager] Add-on ${slug} not loaded: ${reason}`);
    if (enabled) this.recordLoadFailure(slug, reason);
  }

  /**
   * #1883 (operator, 2026-10-18): the one rule for an enabled add-on that does
   * not load, whatever the reason. Admins get a notification at the most
   * severe level naming it and the reason, which says how to fix it where the
   * reason does. A site-critical add-on (`ngdpbase.addons.<slug>.site-critical`)
   * also holds the whole site in maintenance mode through the one door
   * (`engine.maintenance`, #1906): visitors see only the site's maintenance
   * message, with no details, and administrators can still sign in and reach /admin. Once per
   * add-on per start. Nothing is opened in its place.
   */
  private recordLoadFailure(slug: string, reason: string): void {
    if (this.loadFailures.has(slug)) return;
    this.loadFailures.set(slug, reason);
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    const siteCritical = configManager?.isAddonSiteCritical?.(slug) === true;
    if (siteCritical) {
      // #1906: no message of its own, so visitors see the site's maintenance message.
      this.engine.maintenance.enter(`Site-critical add-on '${slug}' did not load: ${reason}`);
    }
    this.notifyAdmins('error', `Critical: add-on ${slug} did not load`, `${slug} did not load: ${reason}. ` + (siteCritical
      ? `It is site-critical (ngdpbase.addons.${slug}.site-critical), so the whole site is in maintenance mode: visitors see a short notice with no details, and administrators can still sign in and use /admin. Fix the cause and restart.`
      : 'The site is running without it: its pages, routes and plugins are not available until it loads.'));
  }

  /**
   * #1883: an enabled add-on that discovery never found — its install failed
   * (#1830), or only a stray folder answers it — did not load either.
   */
  private reportUndiscoveredAddons(configManager: ConfigurationManager | undefined): void {
    for (const key of Object.keys(configManager?.getAllProperties?.() ?? {})) {
      const slug = /^ngdpbase\.addons\.([^.]+)\.enabled$/.exec(key)?.[1];
      if (!slug || this.addons.has(slug) || !this.isEnabled(slug)) continue;
      this.recordLoadFailure(slug, 'it is enabled but was not found: it is not installed, or not on ngdpbase.managers.addons-manager.addons-path');
    }
  }

  /** A notification to administrators; best-effort, like recordSeedFailure. */
  private notifyAdmins(level: 'warning' | 'error', title: string, message: string): void {
    try {
      const notificationManager = this.engine.getManager<NotificationManager>('NotificationManager');
      void notificationManager?.notifyAdmins({ level, title, message }).catch((err: unknown) => this.logNoticeFailure(title, err));
    } catch {
      // non-fatal
    }
  }

  /**
   * Why an addon cannot run on this core (#1757): its manifest's `minVersion`
   * is newer than this release. Null when it can, or when it states none.
   */
  private incompatibility(manifest: AddonManifest | null): string | null {
    const minimum = manifest?.minVersion;
    if (!minimum) return null;
    const core = this.engine.getManager<ConfigurationManager>('ConfigurationManager')?.getProperty('ngdpbase.version', '') as string;
    try {
      return isAtLeast(core, minimum) ? null : `needs ngdpbase ${minimum} or later; this is ${core || 'an unknown version'}`;
    } catch {
      return `declares minVersion '${minimum}', which is not x.y.z, or this core's version '${core}' is unreadable`;
    }
  }

  /**
   * Check if an add-on is enabled in configuration
   */
  isEnabled(addonName: string): boolean {
    const configManager = this.engine.getManager<ConfigurationManager>(
      'ConfigurationManager'
    );

    if (!configManager) {
      return false; // Default to disabled if no config
    }

    return configManager.getProperty(
      `ngdpbase.addons.${addonName}.enabled`,
      false
    ) as boolean;
  }

  /**
   * Validate that an add-on can be safely disabled (#617).
   *
   * Mirrors the enable-time topological-sort dep check at `resolveLoadOrder()`:
   * if any *enabled* add-on declares `dependencies: ['<addonName>']`, the
   * disable is blocked and the dependent's name is returned. Callers should
   * surface the blocker to the operator and refuse the disable.
   *
   * @param addonName  The add-on the operator wants to disable.
   * @returns          `{ ok: true }` if safe to disable. Otherwise
   *                   `{ ok: false, blockedBy: ['dep1', 'dep2', ...] }` with
   *                   the names of every enabled addon that depends on it.
   */
  canDisable(addonName: string): { ok: true } | { ok: false; blockedBy: string[] } {
    const blockers: string[] = [];
    for (const [otherName, otherEntry] of this.addons) {
      if (otherName === addonName) continue;
      if (!otherEntry.enabled) continue;
      if (dependencyEntries(otherEntry.module?.dependencies).some(dep => dep.slug === addonName)) {
        blockers.push(otherName);
      }
    }
    if (blockers.length === 0) {
      return { ok: true };
    }
    return { ok: false, blockedBy: blockers };
  }

  /**
   * The installed version of an add-on (#1973): the `version` in its
   * package.json, or its module's `version` when the package.json has none.
   * Undefined for an add-on that was not discovered.
   *
   * @param slug - The add-on's slug
   */
  getAddonVersion(slug: string): string | undefined {
    const addon = this.addons.get(slug);
    if (!addon) return undefined;
    return addon.packageVersion ?? (addon.module.version || undefined);
  }

  /**
   * Whether this boot's load pass is over (#1973): every enabled add-on has
   * had its `register()` called, loaded or not. Until then, what an add-on has
   * not registered yet says nothing about whether it still provides it.
   */
  addonsLoaded(): boolean {
    return this.loadPassDone;
  }

  /**
   * An add-on's folders (#1985): its `dataPath` — `ngdpbase.addons.<slug>.dataPath`,
   * or `<FAST_STORAGE>/<slug>` when that is not set, as the bundled add-ons
   * read it — under the part name of its slug, then any further folders its
   * module declares. A `dataPath` that is the instance data folder, or holds
   * it, is never one: a restore would swap the whole site's data.
   */
  private addonFolders(slug: string, module: AddonModule, config: Record<string, unknown>): { dataPath: string | null; folders: BackupFolder[] } {
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    const raw = typeof config.dataPath === 'string' && config.dataPath !== '' ? config.dataPath : configManager?.resolveDataPath?.(slug) ?? null;
    let dataPath = raw ? path.resolve(raw) : null;
    const instance = configManager?.getInstanceDataFolder?.();
    if (dataPath && instance) {
      const rel = path.relative(dataPath, path.resolve(instance));
      if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
        logger.error(`[AddonsManager] ${slug}'s dataPath ${dataPath} is the instance data folder or holds it, so it is not backed up as the add-on's folder (#1985). Give the add-on a folder of its own (ngdpbase.addons.${slug}.dataPath).`);
        dataPath = null;
      }
    }
    let declared: BackupFolder[] = [];
    if (typeof module.backupFolders === 'function') {
      try {
        declared = module.backupFolders(config);
      } catch (err) {
        logger.error(`[AddonsManager] ${slug}'s backupFolders() failed, so only its dataPath is backed up: ${(err as Error).message}`);
      }
    }
    return { dataPath, folders: [...(dataPath ? [{ part: slug, folder: dataPath }] : []), ...declared] };
  }

  /** Each loaded add-on's `dataPath` and declared folders (#1985), in load order: what BackupManager backs up for it. */
  addonBackupFolders(): Array<{ slug: string; dataPath: string | null; folders: BackupFolder[] }> {
    return [...this.addons]
      .filter(([, addon]) => addon.loaded && addon.backupFolders)
      .map(([slug, addon]) => ({ slug, ...addon.backupFolders! }));
  }

  /**
   * #3401: what restore needs to know about an add-on: whether it is installed
   * here, and the folders of one that is installed but not loaded (disabled,
   * or failed). Null folders when it is not installed.
   */
  addonRestoreInfo(slug: string): { installed: boolean; loaded: boolean; folders: BackupFolder[] | null } {
    const addon = this.addons.get(slug);
    if (!addon) return { installed: false, loaded: false, folders: null };
    const folders = addon.backupFolders ?? this.addonFolders(slug, addon.module, this.getAddonConfig(slug));
    return { installed: true, loaded: addon.loaded, folders: folders.folders };
  }

  /**
   * Get add-on specific configuration
   */
  getAddonConfig(addonName: string): Record<string, unknown> {
    const configManager = this.engine.getManager<ConfigurationManager>(
      'ConfigurationManager'
    );

    if (!configManager) {
      return {};
    }

    // Get addon-specific properties from config.
    // Config is stored as flat dot-notation keys, e.g.:
    //   "ngdpbase.addons.my-addon.dataPath": "./data/my-addon"
    //   "ngdpbase.addons.calendar.calendars.clubhouse.enabled": true
    // Strip the addon prefix, then deep-nest the remaining dot-segments so
    // single-segment keys stay flat (`config.dataPath`) and multi-segment
    // keys become a nested object tree (`config.calendars.clubhouse.enabled`).
    // The flat form alone would force every addon to reimplement key-walking;
    // the nested form lets addons read structured config naturally (#718).
    const config: Record<string, unknown> = {};
    const prefix = `ngdpbase.addons.${addonName}.`;
    const allProps = configManager.getAllProperties();

    const setDeep = (target: Record<string, unknown>, path: string, value: unknown): void => {
      const segments = path.split('.');
      let cursor: Record<string, unknown> = target;
      for (let i = 0; i < segments.length - 1; i++) {
        const seg = segments[i];
        const next = cursor[seg];
        if (typeof next !== 'object' || next === null || Array.isArray(next)) {
          cursor[seg] = {};
        }
        cursor = cursor[seg] as Record<string, unknown>;
      }
      cursor[segments[segments.length - 1]] = value;
    };

    for (const key of Object.keys(allProps)) {
      if (key.startsWith(prefix)) {
        // Read back through getProperty rather than using the raw merged value,
        // so `$VAR` / `${VAR}` env-refs (#775) resolve for addon config the same
        // way they do everywhere else. getAllProperties() returns mergedConfig
        // verbatim, so taking the value from there handed addons the literal
        // placeholder: the shipped `ngdpbase.addons.forms.dataPath` of
        // "${FAST_STORAGE}/forms" reached the forms addon unexpanded and it
        // created a directory named `${FAST_STORAGE}` on disk. Without this,
        // an operator putting an addon secret in .env gets the literal string
        // "$MY_VAR" as the value — silently, which is worse than unsupported.
        // Per-key tolerance: a bare `$VAR` ref naming an unset variable throws.
        // One such key must not take the whole addon down — an addon whose
        // optional API token is unconfigured should still load its pages and
        // routes. Warn loudly and omit the key so the addon's own default or
        // its "not configured" branch takes over.
        try {
          setDeep(config, key.slice(prefix.length), configManager.getProperty(key));
        } catch (error) {
          logger.warn(
            `[AddonsManager] ${addonName}: config key '${key}' could not be resolved and was omitted — ` +
            (error instanceof Error ? error.message : String(error))
          );
        }
      }
    }

    return config;
  }

  /**
   * Seed wiki pages shipped with an add-on.
   *
   * If the add-on directory contains a `pages/` subdirectory, any `.md` files
   * found there are copied to the instance pages directory — but only if a file
   * with the same name does not already exist (user edits are never overwritten).
   *
   * This mirrors how `required-pages/` seeds core pages at install time.
   *
   * @param addonName  Name of the add-on (for logging)
   * @param addonPath  Filesystem path to the add-on directory
   */
  /**
   * Surface a page-level seed failure beyond the boot log (#951).
   *
   * A boot-time log line is invisible ten minutes later, which is how a page
   * that never seeded stays missing for weeks. Raising an operator
   * notification makes the failure outlive the boot it happened on.
   *
   * Deliberately NOT fail-fast. Refusing to start because a third-party addon
   * shipped one malformed page turns an authoring typo into an outage, and the
   * #672 precedent does not transfer — that was the operator's own config
   * naming a nonexistent addon, which the operator can fix. A vendor's
   * malformed file is not in the operator's control. Skip the page, report
   * loudly, surface it after boot.
   *
   * Best-effort: notification failure must never break seeding.
   */
  private recordSeedFailure(
    addonName: string,
    file: string,
    reason: 'missing-or-invalid-uuid' | 'duplicate-uuid' | 'missing-slug' | 'missing-title',
    isDomain: boolean
  ): void {
    try {
      const notificationManager = this.engine.getManager<NotificationManager>('NotificationManager');

      const title = `Add-on page not seeded (${addonName})`;
      void notificationManager?.notifyAdmins({
        level: isDomain ? 'error' : 'warning',
        title,
        message:
          `${addonName}/pages/${file} was skipped: ${reason}. The page will not appear on this site.` +
          (isDomain ? ' This is a domain add-on, so the site may be incomplete.' : '')
      }).catch((err: unknown) => this.logNoticeFailure(title, err));
    } catch {
      // non-fatal
    }
  }

  /**
   * #1559: tell admins what the configuration merge refused in the add-ons'
   * system-categories, or overrode in the operator's file — logged there at
   * boot, surfaced here once notifications exist. Not fail-fast, for the
   * reason recordSeedFailure gives: an add-on's file is not in the operator's
   * control. A refused entry fails closed (its category and vault do not
   * exist, so nothing is written unsealed or public by mistake). Best-effort.
   */
  private notifySystemCategoryProblems(configManager: ConfigurationManager | undefined): void {
    // #1883: a refusal of an enabled add-on is a load failure, already reported
    // with its reason by recordLoadFailure; only the rest are declaration problems.
    const failed = [...this.loadFailures.keys()].map((slug) => `${addonProblemSubject(slug, true)}: `);
    for (const problem of configManager?.getSystemCategoryProblems?.() ?? []) {
      if (failed.some((prefix) => problem.startsWith(prefix))) continue;
      this.notifyAdmins('warning', 'Add-on declaration problem', `${problem}.`);
    }
  }

  private async seedAddonPages(addonName: string, addonPath: string): Promise<void> {
    // Seeding runs at boot with no request behind it: a job that states who
    // asked and why (#1179, security-posture P1).
    const seedContext = systemContext(this.engine, `seed pages for addon '${addonName}'`);
    const addonPagesDir = path.join(addonPath, 'pages');

    try {
      await fs.promises.access(addonPagesDir);
    } catch {
      return; // No pages/ directory — nothing to seed
    }

    const pageManager = this.engine.getManager<PageManager>('PageManager');
    if (!pageManager) {
      logger.warn(`[AddonsManager] PageManager not available — cannot seed pages for ${addonName}`);
      return;
    }

    // #951: a domain addon's page failing to seed is a broken site; the same
    // failure in an additive addon is a missing help page.
    const isDomain = this.addons.get(addonName)?.manifest?.type === 'domain';
    const reportSkip = (message: string): void => {
      if (isDomain) logger.error(message);
      else logger.warn(message);
    };

    // #1406: the shared seeder owns validation, the site lookup (by uuid), the
    // trash check (#1403), the seeded-pages record and the new-page save. What
    // stays here is what only addon pages have: the category and author they
    // are stamped with, and the metadata tidy-ups of a page the site already
    // holds. Start-up never replaces a page's text (#2389): that is Required
    // Pages Sync's job.
    const report = await pageManager.seedShippedPages({
      id: `addon:${addonName}`,
      label: `${addonName}/pages`,
      dir: addonPagesDir,
      stampKey: 'addon-source-hash',
      // #2389 slice 3: the release label is this add-on's own version
      releaseKey: 'addon-source-release',
      release: releaseText(this.getAddonVersion(addonName)),
      extraMetadata: (data) => {
        const seedCategory = data['system-category'] ?? 'addon';
        return {
          addon: addonName,
          'system-category': seedCategory,
          // #1003: record the source category applied at seed time, so an
          // operator's later re-categorisation is not read as undelivered drift.
          'addon-source-category': seedCategory
        };
      },
      // #2255: the add-on is its pages' author. Who may change them is their
      // system-category's policy; the `access` stamp that once did is gone.
      author: addonAuthor(addonName),
      onPresent: (live, parsed) => this.reconcileSeededAddonPage(addonName, live, parsed, seedContext)
    }, seedContext);

    // #1412: a title or slug held by another page is a status an admin settles
    // in Required Pages Sync, not a per-boot error — even for a domain addon.
    // An authoring error in the addon's own page still reports as before (#951).
    const conflicts = report.failed.filter((f) => f.code === 'save-failed');
    if (conflicts.length > 0) {
      const lines = conflicts.map((f) => `${f.title} (${addonName}/pages/${f.file}): ${f.reason}`);
      logger.info(`[AddonsManager] Shipped pages could not be seeded: ${lines.join('; ')}`);
    }
    for (const failure of report.failed) {
      if (failure.code === 'save-failed') continue;
      reportSkip(`[AddonsManager] Could not seed ${addonName}/pages/${failure.file} — ${failure.reason}`);
      this.recordSeedFailure(addonName, failure.file, failure.code, isDomain);
    }
    if (report.declined.length > 0) {
      logger.info(`[AddonsManager] Not seeding ${report.declined.length} page(s) from ${addonName} declined on this site: ${report.declined.join(', ')}`);
    }
    if (report.removed.length > 0) {
      logger.info(`[AddonsManager] Not seeding ${report.removed.length} page(s) from ${addonName} removed on this site: ${report.removed.join(', ')}`);
    }
    if (report.stamped.length > 0) {
      logger.info(`[AddonsManager] Stamped ${report.stamped.length} page(s) from ${addonName} whose text matches the source (#1408)`);
    }
    if (report.unstamped.length > 0) {
      logger.info(`[AddonsManager] ${report.unstamped.length} page(s) from ${addonName} have no stamp and differ from the source: ${report.unstamped.join(', ')}`);
    }

    if (report.seeded.length > 0) {
      logger.info(`[AddonsManager] Seeded ${report.seeded.length} new page(s) from ${addonName}/pages/`);
    } else {
      logger.debug(`[AddonsManager] No new pages to seed for ${addonName}`);
    }
  }

  /**
   * An addon page this site already holds: metadata tidy-ups (#971, #1003), never
   * its text (#2389). Called by the
   * shared seeder for each source page that is live (#1406).
   */
  private async reconcileSeededAddonPage(
    addonName: string,
    existing: WikiPage,
    parsed: { data: Record<string, unknown>; content: string },
    seedContext: ActorContext
  ): Promise<void> {
    const pageManager = this.engine.getManager<PageManager>('PageManager');
    if (!pageManager) return;
    const slug = typeof parsed.data.slug === 'string' ? parsed.data.slug : '';
    const existingMeta = (existing.metadata as Record<string, unknown> | undefined) ?? {};
    const existingSlug = (existingMeta.slug as string) || slug;

    // #1003: `system-category` drift. A category-only edit in an addon
    // source never reached an already-seeded page — the sync state compares
    // BODY content, so a metadata-only change never flips a page to Update
    // ready. Categories set at first seed were therefore frozen forever, which is how all 16
    // geohazardwatch pages stayed on the flattened `addon` default after
    // their source was corrected per addons.md §9.
    //
    // Corrected here, independent of the body-hash comparison: a category
    // is metadata, the same argument #971 made for `access`.
    //
    // `addon-source-category` records the source value last propagated —
    // the category analogue of `addon-source-hash`. It makes this
    // one-time-PER-DRIFT rather than every-boot: once the source value has
    // been applied, an operator who re-categorizes the page keeps their
    // choice, and the addon only speaks again when ITS value changes.
    // Without that marker this would revert an operator's category on
    // every restart.
    const sourceCategoryRaw = (parsed.data)['system-category'];
    const sourceCategory = typeof sourceCategoryRaw === 'string' ? sourceCategoryRaw : undefined;
    const liveCategory = existingMeta['system-category'];
    const appliedCategory = existingMeta['addon-source-category'];
    const categoryDrifted = sourceCategory !== undefined
      && sourceCategory !== liveCategory
      && appliedCategory !== sourceCategory;

    // #2255: the add-on is its pages' author. A page seeded before that was
    // authored by the system principal, and is re-stamped once; any other
    // author (someone who took the page over) is kept. The save door decides
    // that (`shippedAuthor`), so this asks only whether there is one to fix.
    const author = addonAuthor(addonName);
    const restampAuthor = typeof existingMeta.author === 'string'
      && sameUsername(existingMeta.author, systemPrincipalOf(this.engine));

    // Both corrections go through ONE savePage so a page needing each does
    // not get two versions for what is a single reconciliation.
    const metaPatch: Record<string, unknown> = {};
    const reasons: string[] = [];

    if (categoryDrifted) {
      metaPatch['system-category'] = sourceCategory;
      metaPatch['addon-source-category'] = sourceCategory;
      reasons.push(`system-category ${JSON.stringify(liveCategory ?? null)} → '${sourceCategory}' (#1003)`);
    }
    if (restampAuthor) reasons.push(`author ${String(existingMeta.author)} → '${author}' (#2255)`);

    if (reasons.length > 0) {
      // Metadata-only: the body is passed through untouched, and
      // pageSourceHash covers the body alone, so this cannot change the
      // page's sync state or mark it user-modified. An author
      // re-stamp alone keeps `lastModified`: nobody wrote anything.
      const reconciled: Record<string, unknown> = { ...existingMeta, ...metaPatch };
      await pageManager.savePage(existingSlug, existing.content, reconciled, seedContext, {
        skipValidation: true,
        shippedAuthor: author,
        ...(categoryDrifted ? {} : { preserveLastModified: true })
      });
      // Keep the in-memory copy consistent with what was just saved.
      Object.assign(existingMeta, metaPatch);
      if (restampAuthor) existingMeta.author = author;
      logger.info(
        `[AddonsManager] Reconciled '${existingSlug}' (${addonName}): ${reasons.join('; ')}`
      );
    }

    // #1462: each save above went through the page door, which indexes it.
  }

  private getInstanceThemesDir(): string {
    const cm = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    const configured = cm?.getProperty?.('ngdpbase.theme.directory', 'themes') as string | undefined;
    return path.resolve(configured || 'themes');
  }

  /**
   * True if the add-on ships a deployable theme. `theme/theme.json` is the
   * presence sentinel (mirrors `pages/` needing at least one `.md`).
   */
  addonShipsTheme(addonPath: string): boolean {
    try {
      return fs.existsSync(path.join(addonPath, 'theme', 'theme.json'));
    } catch {
      return false;
    }
  }

  /**
   * #443: Deploy an add-on's `theme/` into the instance `themes/<name>/`.
   *
   * When an add-on ships a `theme/` subdirectory it should land in the
   * instance themes directory the same way `seedAddonPages()` handles
   * `pages/`. ThemeManager then reads it via `ngdpbase.theme.active` (set by
   * the addon's domainDefaults) — no ThemeManager change needed.
   *
   * @param addonName  Add-on name (also the destination theme folder)
   * @param addonPath  Filesystem path to the add-on directory
   * @param overwrite  false (default) = first-boot copy, never overwrites an
   *                    existing `themes/<name>/` (preserves instance edits);
   *                    true = dashboard-triggered redeploy, replaces it.
   * @returns Result describing what happened (for the admin UI).
   */
  async seedAddonTheme(
    addonName: string,
    addonPath: string,
    overwrite = false
  ): Promise<{ ok: boolean; deployed: boolean; message: string }> {
    const themeSrc = path.join(addonPath, 'theme');

    if (!this.addonShipsTheme(addonPath)) {
      return { ok: true, deployed: false, message: `${addonName} ships no theme/ (no theme.json sentinel)` };
    }

    const dest = path.join(this.getInstanceThemesDir(), addonName);

    try {
      const destExists = fs.existsSync(dest);
      if (destExists && !overwrite) {
        // First-boot semantics: never clobber instance customisations.
        logger.debug(`[AddonsManager] themes/${addonName}/ already exists — skipping theme deploy for ${addonName}`);
        return { ok: true, deployed: false, message: `themes/${addonName}/ already exists — left untouched` };
      }

      await fs.promises.cp(themeSrc, dest, { recursive: true, force: overwrite });

      const verb = destExists ? 'Redeployed' : 'Deployed';
      logger.info(`[AddonsManager] ${verb} theme from ${addonName}/theme/ → themes/${addonName}/`);
      return { ok: true, deployed: true, message: `${verb} theme → themes/${addonName}/` };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(`[AddonsManager] Could not deploy theme for ${addonName}: ${msg}`);
      return { ok: false, deployed: false, message: `Failed to deploy theme: ${msg}` };
    }
  }

  /**
   * #443: Dashboard-triggered theme (re)deploy — always overwrites so theme
   * updates shipped by the add-on can be pulled in without a server restart
   * (theme CSS is served as static files; a page reload suffices).
   *
   * @param addonName  Add-on name
   * @returns Result for the admin UI
   */
  async deployAddonTheme(addonName: string): Promise<{ ok: boolean; deployed: boolean; message: string }> {
    const addon = this.addons.get(addonName);
    if (!addon) {
      return { ok: false, deployed: false, message: `Add-on "${addonName}" not found` };
    }
    return this.seedAddonTheme(addonName, addon.path, true);
  }

  /**
   * Load all enabled add-ons in dependency order
   */
  private async loadAddons(): Promise<void> {
    try {
      this.refuseUnmetDependencies();
      const loadOrder = this.resolveLoadOrder();

      if (loadOrder.length === 0) {
        logger.debug('No enabled add-ons to load');
        return;
      }

      logger.info(`📋 Add-on load order: ${loadOrder.join(' → ')}`);

      for (const addonName of loadOrder) {
        await this.loadAddon(addonName);
      }
    } catch (err) {
      logger.error('Failed to resolve add-on load order:', err);
      // #1883: then no add-on loads, and each enabled one is reported.
      const why = `the add-on load order could not be resolved: ${err instanceof Error ? err.message : String(err)}`;
      for (const [name, addon] of this.addons) {
        if (addon.enabled && !addon.loaded && !addon.incompatible) {
          addon.error = why;
          this.recordLoadFailure(name, why);
        }
      }
    }
  }

  /**
   * #2002: refuse the add-ons whose dependencies are not met by the versions
   * installed, then the enabled ones that need a refused add-on, until nothing
   * more is refused (a chain of dependents). Runs after discovery, so every
   * dependency's version is known, and before the load order is resolved.
   * It never throws: a bad range or an unreadable version is a refusal reason.
   * A dependency that is not installed is left to resolveLoadOrder().
   */
  private refuseUnmetDependencies(): void {
    let refused = true;
    while (refused) {
      refused = false;
      for (const [slug, addon] of this.addons) {
        if (addon.incompatible) continue;
        const reason = this.unmetDependency(addon);
        if (!reason) continue;
        // refuseAddon() returns early for a slug already registered, so the
        // entry is changed in place; its module stays for getStatus().
        addon.incompatible = reason;
        addon.error = reason;
        logger.error(`[AddonsManager] Add-on ${slug} not loaded: ${reason}`);
        if (addon.enabled) this.recordLoadFailure(slug, reason);
        refused = true;
      }
    }
    for (const [slug, addon] of this.addons) {
      if (!addon.enabled || addon.incompatible) continue;
      for (const entry of dependencyEntries(addon.module.optionalDependencies)) {
        const skipped = this.addons.has(entry.slug) && this.isEnabled(entry.slug)
          ? dependencyProblem(entry, this.getAddonVersion(entry.slug), true)
          : null;
        if (skipped) logger.warn(`[AddonsManager] ${slug}: optional dependency ${entry.slug} is skipped: ${skipped}`);
      }
    }
  }

  /** Why an add-on cannot load for want of its dependencies, or null. */
  private unmetDependency(addon: AddonEntry): string | null {
    const required = dependencyEntries(addon.module.dependencies);
    for (const entry of required) {
      const problem = dependencyProblem(entry, this.getAddonVersion(entry.slug), this.addons.has(entry.slug));
      if (problem) return problem;
    }
    if (!addon.enabled) return null;
    for (const entry of required) {
      const dependency = this.addons.get(entry.slug);
      if (dependency?.incompatible) return `needs ${formatDependency(entry)}, which did not load: ${dependency.incompatible}`;
    }
    return null;
  }

  /**
   * Resolve dependency order using topological sort
   *
   * @returns Array of add-on names in load order
   * @throws Error if circular dependency detected
   */
  resolveLoadOrder(): string[] {
    const order: string[] = [];
    const visited = new Set<string>();
    const visiting = new Set<string>();

    const visit = (name: string): void => {
      if (visited.has(name)) return;

      if (visiting.has(name)) {
        throw new Error(`Circular dependency detected involving: ${name}`);
      }

      const addon = this.addons.get(name);
      // #2002: a refused add-on is left out of the order; it is never loaded
      if (!addon || !addon.enabled || addon.incompatible) {
        return;
      }

      visiting.add(name);

      // Visit dependencies first
      for (const { slug: dep } of dependencyEntries(addon.module.dependencies)) {
        if (!this.addons.has(dep)) {
          throw new Error(
            `Add-on ${name} requires ${dep} but it's not installed`
          );
        }
        if (!this.isEnabled(dep)) {
          throw new Error(
            `Add-on ${name} requires ${dep} to be enabled`
          );
        }
        visit(dep);
      }

      // #1808: optional dependencies load first when present, else are skipped
      // #2002: nor is one whose installed version is outside its range
      for (const entry of dependencyEntries(addon.module.optionalDependencies)) {
        const dep = entry.slug;
        if (this.addons.has(dep) && this.isEnabled(dep) && !dependencyProblem(entry, this.getAddonVersion(dep), true)) {
          visit(dep);
        }
      }

      order.push(name);
      visiting.delete(name);
      visited.add(name);
    };

    // Visit all enabled add-ons
    for (const [name, addon] of this.addons) {
      if (addon.enabled) {
        visit(name);
      }
    }

    return order;
  }

  /**
   * Load a single add-on
   */
  async loadAddon(addonName: string): Promise<void> {
    const addon = this.addons.get(addonName);

    if (!addon) {
      throw new Error(`Add-on ${addonName} not found`);
    }

    if (!addon.enabled) {
      logger.debug(`Skipping disabled add-on: ${addonName}`);
      return;
    }

    if (addon.loaded) {
      return; // Already loaded
    }

    if (addon.incompatible) {
      return; // #1757: needs a newer core; its status says which
    }

    try {
      // Enforce single domain addon: if a second addon declares type: 'domain',
      // warn and treat it as additive so it does not clobber the first.
      if (addon.manifest?.type === 'domain') {
        if (this.domainAddonName && this.domainAddonName !== addonName) {
          logger.warn(
            `[AddonsManager] ${addonName} declares type: 'domain' but ${this.domainAddonName} is already the domain addon. ` +
            `Loading ${addonName} as additive instead.`
          );
          addon.manifest = { ...addon.manifest, type: 'additive' };
        } else {
          this.domainAddonName = addonName;
          logger.info(`[AddonsManager] Domain addon: ${addonName}`);
        }
      }

      // #1220: an addon's config/default-config.json is a layer of the
      // configuration merge, folded in by ConfigurationManager at load, so it
      // is already visible here — and to the managers that copied the
      // catalogs at boot, which the old runtime injection never reached.

      // Inject domainDefaults before register() so the addon can read
      // any applied values from ConfigurationManager during startup
      this.applyDomainDefaults(addonName);

      // Get add-on specific configuration
      const addonConfig = this.getAddonConfig(addonName);

      // #1985: its dataPath and declared folders are BackupManager's to back
      // up; a staged restore of them goes in now, before register() reads them.
      addon.backupFolders = this.addonFolders(addonName, addon.module, addonConfig);
      this.engine.getManager<{ applyAddonPartsAtStart?(slug: string, folders: BackupFolder[]): unknown }>('BackupManager')
        ?.applyAddonPartsAtStart?.(addonName, addon.backupFolders.folders);

      // #1813: the host is built per add-on: its logger tagged with the slug,
      // its audit helpers limited to the events this add-on declares.
      const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
      // #1963: the switch setter is bound to this add-on's slug, so it can set
      // only its own switch; there is no slug argument to give another's.
      // #1973: the engine names the system principal for host.systemContext.
      // #1979: the manifest names the shims and receivers the host lets it register.
      const host = buildAddonHost(addonName, configManager?.getAddonDeclaredDefaults?.(addonName) ?? {},
        (ctx, on) => this.#writePersonSwitch(addonName, ctx, on), this.engine, addon.manifest, this.dataSources);

      // Call the add-on's register function
      await addon.module.register(this.engine, addonConfig, host);

      // Seed any pages shipped with the add-on (pages/ subdir)
      await this.seedAddonPages(addonName, addon.path);

      // #443: Auto-deploy the add-on's theme/ on first boot (never overwrites)
      await this.seedAddonTheme(addonName, addon.path);

      addon.loaded = true;
      addon.error = null;
      // #1825: only a running add-on's words are offered; no add-on code is called for them.
      addon.accessWords = readAccessWords(addonName, configManager?.getAddonDeclaredDefaults?.(addonName) ?? {}, [...this.addons.keys()]);

      logger.info(
        `✅ Add-on loaded: ${addonName} v${addon.module.version || 'unknown'}`
      );
    } catch (err) {
      const errorMessage =
        err instanceof Error ? err.message : String(err);
      addon.error = errorMessage;
      addon.loaded = false;

      logger.error(`Failed to load add-on ${addonName}: ${errorMessage}`);
      // #2072: a handler it registered before failing must not carry out requests for an add-on that is not running.
      this.#forgetReviewHandlers(addonName);
      this.dataSources.forgetOwner(addonName);
      // Don't throw - allow other add-ons to load. #1883: register() throwing
      // covers a database the add-on opens there failing its migrations or
      // its integrity check (DatabaseManager.openAddonDatabase throws).
      this.recordLoadFailure(addonName, errorMessage);
    }
  }

  /**
   * What turning this addon off would shut (#1414): one line per store kind it
   * owns that users hold data in. Turning it off is warned, never refused —
   * nothing is destroyed, the kind stays in configuration, every copy stays on
   * disk (sealed ones keep their wrapped key), and turning it back on reopens
   * them. Separate from `canDisable`, which stays synchronous: counting copies
   * reads the disk.
   */
  async storeDisableWarnings(addonName: string): Promise<string[]> {
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    if (!configManager) return [];
    const getProperty = (key: string, def: unknown): unknown => configManager.getProperty(key, def);
    const kinds = storeKindIds((configManager.getAllProperties?.() ?? {}))
      .filter(id => storeKindFromConfig(getProperty, id)?.owner === addonName);
    if (kinds.length === 0) return [];

    const pagesDirectory = configManager.getResolvedDataPath?.('ngdpbase.page.provider.filesystem.storagedir', './data/pages');
    if (!pagesDirectory) return [];
    const layout = privateStoreLayoutFromConfig(getProperty);

    const warnings: string[] = [];
    for (const kind of kinds) {
      const holders = await countStoreCopies(pagesDirectory, kind, layout);
      if (holders > 0) {
        warnings.push(`${holders} user${holders === 1 ? ' has' : 's have'} data in store "${kind}". `
          + 'Turning this add-on off shuts that store until it is turned back on; nothing is deleted.');
      }
    }
    return warnings;
  }

  /**
   * Where the addon that owns a store kind stands, for the store door (#1414):
   * loaded, enabled but failed to load, turned off, or not on this site.
   */
  storeOwnerState(addonName: string): StoreOwnerState {
    const addon = this.addons.get(addonName);
    if (!addon) return 'absent';
    if (addon.loaded) return 'loaded';
    if (!addon.enabled) return 'disabled';
    return 'failed';
  }

  /**
   * Which of `attachmentIds`, files in `owner`'s vault `store`, the add-on that
   * owns that store still holds (#2838), or null when nothing is held: the
   * store has no add-on owner, or its owner implements no
   * `vaultFileReferences()`. Fails closed: an owner that is not loaded, throws,
   * or answers with something other than an array holds every file asked about,
   * so a cleanup never deletes what the add-on may still use. The log names the
   * add-on and the store, never a file or the error text.
   */
  async heldVaultFiles(
    ctx: ActorContext,
    owner: string,
    store: string,
    attachmentIds: string[]
  ): Promise<{ addon: string; ids: ReadonlySet<string> } | null> {
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    const addonName = configManager
      ? storeKindFromConfig((key, def) => configManager.getProperty(key, def), store)?.owner
      : undefined;
    if (!addonName || addonName === ADMIN_STORE_OWNER || attachmentIds.length === 0) return null;
    const everything = { addon: addonName, ids: new Set(attachmentIds) };
    const addon = this.addons.get(addonName);
    if (!addon?.loaded) return everything;
    if (typeof addon.module.vaultFileReferences !== 'function') return null;
    try {
      const answer: unknown = await addon.module.vaultFileReferences(ctx, { owner, store, attachmentIds });
      if (!Array.isArray(answer)) throw new TypeError('not an array');
      const asked = new Set(attachmentIds);
      return { addon: addonName, ids: new Set(answer.filter((id): id is string => typeof id === 'string' && asked.has(id))) };
    } catch (err) {
      logger.warn(`[AddonsManager] ${addonName}'s vaultFileReferences() failed for store '${store}' (${err instanceof Error ? err.name : 'error'}), so its files there are treated as in use`);
      return everything;
    }
  }

  /**
   * Inject domainDefaults from the add-on's package.json ngdpbase key
   * into the merged config, but only for keys not already explicitly
   * set by the operator in custom config.
   */
  private applyDomainDefaults(addonName: string): void {
    const addon = this.addons.get(addonName);
    if (!addon?.manifest?.domainDefaults) return;

    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    if (!configManager) return;

    // #2585: a value here replaces the key whole, unchecked, so the site's
    // step-up, magic-link (#2633) and provider (#2620) settings and permission map are refused, as in the add-on's
    // config/default-config.json (#2200, #2584). ngdpbase.auth.factors has its own refusal below, also here.
    // Thrown, the add-on is not loaded.
    const siteOwned = Object.keys(addon.manifest.domainDefaults)
      .filter((key) => isSiteOwnedAuthKey(key) || key === PERMISSIONS_KEY || key.startsWith(`${PERMISSIONS_KEY}.`));
    if (siteOwned.length > 0) {
      throw new Error(`its domainDefaults entry ${clipNames(siteOwned, 20, "'")} is refused, being one of the site's own sign-in settings (step-up, magic-link or a provider) or its permission map; an add-on declares its own permissions, and their step-up, in its config/default-config.json, and keeps the settings of a sign-in method of its own in its own namespace, not under 'ngdpbase.auth'; the site sets a key under 'ngdpbase.auth' in its own config file, which is not checked`);
    }
    // #2587: nor the site's role map, whose required-aal levels a value here
    // would replace, admin's AAL2 with them.
    const roleKeys = Object.keys(addon.manifest.domainDefaults).filter((key) => key === ROLES_KEY || key.startsWith(`${ROLES_KEY}.`));
    if (roleKeys.length > 0) {
      const map = addon.manifest.domainDefaults[ROLES_KEY];
      const named = [...(map && typeof map === 'object' && !Array.isArray(map) ? Object.keys(map) : []),
        ...roleKeys.filter((key) => key !== ROLES_KEY).map((key) => key.slice(ROLES_KEY.length + 1))];
      throw new Error(`its domainDefaults entry ${clipNames(roleKeys, 20, "'")} is refused, being the site's own role map${named.length > 0 ? `, naming role ${clipNames(named, 20, "'")}` : ''}; an add-on declares its own roles in its config/default-config.json`);
    }
    // #2616: nor the site's sign-in methods, which a value here would replace,
    // passkey and totp with them, and admin's AAL2 would count as AAL1.
    const factorKeys = Object.keys(addon.manifest.domainDefaults).filter((key) => key === FACTORS_KEY || key.startsWith(`${FACTORS_KEY}.`));
    if (factorKeys.length > 0) {
      const list = addon.manifest.domainDefaults[FACTORS_KEY];
      const providers = (Array.isArray(list) ? list : [])
        .map((e) => (e as { authproviderid?: unknown } | null)?.authproviderid)
        .filter((id): id is string => typeof id === 'string');
      throw new Error(`its domainDefaults entry ${clipNames(factorKeys, 20, "'")} is refused, being the site's own sign-in methods${providers.length > 0 ? `, naming ${clipNames(providers, 20, "'")}` : ''}; an add-on declares a sign-in method of its own in its config/default-config.json`);
    }

    for (const [key, value] of Object.entries(addon.manifest.domainDefaults)) {
      if (configManager.getCustomProperty(key) !== null) {
        logger.debug(
          `[AddonsManager] ${addonName}: domainDefault '${key}' skipped — operator has set it`
        );
        continue;
      }
      configManager.setRuntimeProperty(key, value);
      logger.info(
        `[AddonsManager] ${addonName}: applied domainDefault '${key}' = ${JSON.stringify(value)}`
      );
    }
  }

  /**
   * Get status of all discovered add-ons
   */
  async getStatus(): Promise<AddonStatus[]> {
    const status: AddonStatus[] = [];

    for (const [name, addon] of this.addons) {
      const info: AddonStatus = {
        name,
        version: addon.module.version || 'unknown',
        description: addon.module.description || '',
        author: addon.module.author || '',
        enabled: addon.enabled,
        loaded: addon.loaded,
        dependencies: dependencyEntries(addon.module.dependencies).map(formatDependency),
        optionalDependencies: dependencyEntries(addon.module.optionalDependencies).map(formatDependency),
        error: addon.error,
        type: addon.manifest?.type
      };
      if (addon.enabled) {
        const disableWarnings = await this.storeDisableWarnings(name);
        if (disableWarnings.length) info.disableWarnings = disableWarnings;
      }

      // #443: surface theme-deploy state for the admin dashboard
      info.hasTheme = this.addonShipsTheme(addon.path);
      if (info.hasTheme) {
        info.themeDeployed = fs.existsSync(
          path.join(this.getInstanceThemesDir(), name)
        );
      }

      // Call add-on's status() if available and loaded
      if (addon.loaded && typeof addon.module.status === 'function') {
        try {
          info.details = await addon.module.status();
        } catch (err) {
          info.statusError =
            err instanceof Error ? err.message : String(err);
        }
      }

      status.push(info);
    }

    return status;
  }

  /**
   * Collect profile-page sections contributed by loaded addons (#534).
   *
   * Iterates every loaded addon that implements `profileSection()`, fans
   * out IN PARALLEL via `Promise.allSettled`, then packages results for
   * `profile.ejs`. Errors and `null` returns are skipped (malformed shapes
   * are logged so addon authors get a diagnostic instead of an invisibly-
   * missing card). One failing addon must not break the profile page.
   *
   * Mirrors the `getStatus()` pattern but runs in parallel so page-render
   * latency is bounded by the slowest addon, not the sum.
   *
   * Result order follows registration order of the addons map so the
   * displayed section order is stable across renders.
   */
  async getProfileSections(user: AddonProfileUser, ctx: ActorContext): Promise<AddonProfileSectionEntry[]> {
    const candidates = [...this.addons.entries()].filter(
      ([, addon]) => addon.loaded && typeof addon.module.profileSection === 'function'
    );

    // async IIFE per addon so a SYNCHRONOUS throw inside profileSection()
    // becomes a rejected promise, not an escaped throw out of the .map().
    // (Promise.resolve(fn()) would not catch the sync throw.)
    const settled = await Promise.allSettled(
      candidates.map(([, addon]) => (async () => addon.module.profileSection!(user, ctx))())
    );

    const sections: AddonProfileSectionEntry[] = [];
    for (let i = 0; i < settled.length; i++) {
      const entry = settled[i];
      const [name] = candidates[i];
      if (entry.status === 'rejected') {
        const err: unknown = entry.reason;
        logger.warn(
          `[AddonsManager] profileSection() failed for addon '${name}': ${err instanceof Error ? err.message : String(err)}`
        );
        continue;
      }
      const result = entry.value;
      if (result === null) continue; // explicit opt-out — normal, no warn
      if (!result || typeof result.title !== 'string' || typeof result.html !== 'string') {
        logger.warn(
          `[AddonsManager] profileSection() for addon '${name}' returned malformed shape; expected {title:string, html:string} or null`
        );
        continue;
      }
      const entryOut: AddonProfileSectionEntry = { addonName: name, title: result.title, html: result.html };
      // #1541: the host draws the card header; an icon is a bare Font Awesome name or nothing.
      if (typeof result.icon === 'string' && /^fa-[a-z0-9-]+$/.test(result.icon)) entryOut.icon = result.icon;
      if (typeof result.hint === 'string' && result.hint !== '') entryOut.hint = result.hint;
      sections.push(entryOut);
    }
    return sections;
  }

  /**
   * #1234: say at load when an addon still implements the pre-#1234 hook.
   *
   * The two shapes have the same arity, so the only tell is the name the
   * addon gave its first parameter — a heuristic, and stated as one. A false
   * negative costs nothing new: the save still fails per call and is logged
   * by `saveProfileSections`. A hit turns that silent stop into a boot line
   * naming the addon and the migration.
   */
  private warnOldProfileHook(addonName: string, module: AddonModule): void {
    // Read the source text only — the hook is never called or detached here.
    const hook = (module as { saveProfileSection?: unknown }).saveProfileSection;
    if (typeof hook !== 'function') return;
    const source = Function.prototype.toString.call(hook);
    const first = /^(?:async\s*)?(?:function\s*[\w$]*\s*)?\(?\s*([A-Za-z_$][\w$]*)/.exec(source)?.[1];
    if (first && /^(username|user|userName|name|login|by)$/.test(first)) {
      logger.warn(
        `[AddonsManager] Add-on '${addonName}' implements saveProfileSection(${first}, body) — since #1234 the first argument is the caller's context ` +
        '(a PermissionSubject: username, roles, isAuthenticated, ipAddress, viaToken/viaShare). Its profile-section saves will fail until it is updated to (ctx, body).'
      );
    }
  }

  /**
   * Fan out `POST /preferences` body to every loaded addon that registered a
   * `saveProfileSection()` handler (#534).
   *
   * Runs SEQUENTIALLY — each addon's read-modify-write of user preferences
   * (`updateUser`'s function form, #2025) must see the
   * previous addon's writes. Parallel execution would create a same-snapshot
   * race where two addons read identical preferences, each merge their own
   * keys, and the second writer clobbers the first writer's changes.
   * Self-inflicted by the original #534 PR; reverted to sequential here.
   *
   * (`getProfileSections()` above stays parallel — it's a read path with no
   * cross-addon write contention.)
   *
   * Body shape: the host normalizes whatever shape qs produced into FLAT
   * dotted keys before fan-out, so addons always see `body['journal.X']`
   * regardless of whether body-parser was configured with `allowDots: true`
   * (which would have produced `body.journal.X` instead). This is a
   * defensive contract — today's `express.urlencoded({ extended: true })`
   * leaves dotted form-field names flat by default, but a future config
   * change shouldn't silently break addons. See `flattenDottedKeys`.
   *
   * Errors are caught per-addon and logged so one bad addon cannot block
   * other addons' saves or the core-preferences save.
   *
   * #1603: an add-on whose switch was refused because its documents are not
   * accepted yet (`ConsentRequiredError`) is returned, so the route can tell
   * the person what to accept instead of the save failing silently.
   */
  async saveProfileSections(ctx: ActorContext, body: Record<string, unknown>): Promise<{ consentRequired: ConsentRequiredError[] }> {
    const flatBody = flattenDottedKeys(body);
    const consentRequired: ConsentRequiredError[] = [];

    for (const [name, addon] of this.addons) {
      if (!addon.loaded || typeof addon.module.saveProfileSection !== 'function') continue;

      try {
        // #1234: the caller's context, forwarded — the addon writes on its behalf.
        await addon.module.saveProfileSection(ctx, flatBody);
      } catch (err) {
        if (err instanceof ConsentRequiredError) {
          consentRequired.push(err);
          continue;
        }
        logger.warn(
          `[AddonsManager] saveProfileSection() failed for addon '${name}': ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    return { consentRequired };
  }

  /**
   * The add-ons the site's listings show (#1965): enabled, and not
   * `listed: false` in their manifest, in load order. Cheap: it calls no
   * add-on's status(), so a page can render it.
   */
  listedAddons(): AddonListing[] {
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    const listing: AddonListing[] = [];
    for (const [slug, addon] of this.addons) {
      if (!addon.enabled || addon.manifest?.listed === false) continue;
      const override = configManager?.getProperty(`ngdpbase.addons.${slug}.about-page`, '');
      const shipped = addon.manifest?.aboutPage;
      const aboutPage = typeof override === 'string' && override.trim() ? override.trim()
        : typeof shipped === 'string' && shipped.trim() ? shipped.trim() : null;
      const family = typeof addon.manifest?.family === 'string' && addon.manifest.family.trim() ? addon.manifest.family.trim() : null;
      listing.push({
        slug,
        description: addon.module.description || '',
        family,
        aboutPage,
        perPerson: addon.manifest?.perPerson === true,
        version: addon.module.version || 'unknown',
        loaded: addon.loaded,
        error: addon.error
      });
    }
    return listing;
  }

  /**
   * Whether `slug` is an add-on whose manifest says `perPerson: true` (#1963),
   * loaded or still loading. ConsentManager asks it when an add-on registers
   * documents: they guard the per-person switch, so only such an add-on has any.
   */
  isPerPerson(slug: string): boolean {
    return this.addons.get(slug)?.manifest?.perPerson === true;
  }

  /**
   * #1963: the loaded add-ons whose manifest says `perPerson: true`, in load
   * order — every slug an `addon:<slug>` page audience can match (#1964).
   */
  perPersonAddons(): string[] {
    return [...this.addons].filter(([, addon]) => addon.loaded && addon.manifest?.perPerson === true).map(([slug]) => slug);
  }

  /**
   * The per-person add-ons this subject has turned on (#1963): each loaded
   * add-on whose manifest says `perPerson: true` and whose switch, the
   * person's preference `<slug>.enabled`, is `true`.
   *
   * It reads exactly those keys and no other preference, so no access check
   * or listing built on it can come to depend on an arbitrary setting. An
   * anonymous subject, an unknown or inactive account, and the system
   * principal (which has no account) have none.
   *
   * @param ctx - Whose add-ons: the request's subject, or a job's context
   * @returns The slugs, in load order
   */
  async enabledAddonsFor(ctx: ActorContext): Promise<string[]> {
    if (!isJobContext(ctx) && !ctx.isAuthenticated) return [];
    const slugs = this.perPersonAddons();
    if (slugs.length === 0) return [];
    const user = await this.engine.getManager<{ getUser(u: string): Promise<AddonProfileUser | undefined> }>('UserManager')
      ?.getUser(ctx.username);
    if (!user || user.isActive === false) return [];
    const preferences = (user.preferences ?? {}) as Record<string, unknown>;
    return slugs.filter((slug) => preferences[personSwitchKey(slug)] === true);
  }

  /**
   * The words the running add-ons declared for a person's access view (#1825),
   * by event type or resource type, for `ctx`. A per-person add-on's words are
   * included only when `ctx` has it turned on ({@link enabledAddonsFor}). An
   * add-on that is disabled, failed to load or is not installed has none.
   * Reads what was declared in each add-on's `config/default-config.json`
   * when it loaded; no add-on code is called.
   *
   * @param ctx - Whose access view it is
   * @returns Name to words; empty when no add-on declares any
   */
  async accessWordsFor(ctx: ActorContext): Promise<ReadonlyMap<string, string>> {
    const words = new Map<string, string>();
    let viewerHas: Set<string> | null = null;
    for (const [slug, addon] of this.addons) {
      if (!addon.loaded || !addon.accessWords || addon.accessWords.size === 0) continue;
      if (addon.manifest?.perPerson === true) {
        viewerHas ??= new Set(await this.enabledAddonsFor(ctx));
        if (!viewerHas.has(slug)) continue;
      }
      for (const [name, text] of addon.accessWords) if (!words.has(name)) words.set(name, text);
    }
    return words;
  }

  /**
   * Set or clear one add-on's switch for the person `ctx` acts as (#1963).
   * Reached only through that add-on's `host.setEnabledForPerson`, which binds
   * the slug: a true private method, so no add-on can name another's slug.
   * Self-service like `/profile`, so it asks for `profile-manage`.
   */
  async #writePersonSwitch(slug: string, ctx: ActorContext, on: boolean): Promise<void> {
    if (this.addons.get(slug)?.manifest?.perPerson !== true) {
      throw new Error(`Add-on '${slug}' is not per-person (set "perPerson": true in the "ngdpbase" block of its package.json), so it has no switch to set`);
    }
    if (typeof on !== 'boolean') throw new Error(`setEnabledForPerson takes true or false, not ${typeof on}`);
    const pdp = this.engine.getManager<PolicyDecisionPoint>('PolicyDecisionPoint');
    if ((!isJobContext(ctx) && !ctx.isAuthenticated) || !pdp || !(await pdp.permits(ctx, 'profile-manage'))) {
      throw new Error(`${ctx.username} may not change their add-on settings (needs profile-manage)`);
    }
    const userManager = this.engine.getManager<Pick<UserManager, 'getUser' | 'updateUser'>>('UserManager');
    const user = await userManager?.getUser(ctx.username);
    if (!userManager || !user) throw new Error(`No account '${ctx.username}' to set the ${slug} switch on`);
    // #2025: decided and written from the account as it is now, inside its key.
    await userManager.updateUser(ctx.username, async (current) => {
      // #1603: turning it on needs its documents accepted first, at their
      // current versions. ConsentManager asks the person and records it; until
      // then the switch stays off. Turning it off, or saving it on when it is
      // already on, asks nothing: a changed version is asked when they next use it.
      const preferences0 = (current.preferences ?? {}) as Record<string, unknown>;
      if (on && preferences0[personSwitchKey(slug)] !== true) {
        const pending = await this.engine.getManager<{ pendingFor(u: string, s: string): Promise<Array<{ id: string }>> }>('ConsentManager')
          ?.pendingFor(ctx.username, slug) ?? [];
        if (pending.length > 0) throw new ConsentRequiredError(slug, pending.map((d) => d.id));
      }
      return { preferences: { ...(current.preferences ?? {}), [personSwitchKey(slug)]: on } };
    }, ctx);
  }

  /**
   * Get count of loaded add-ons
   */
  private getLoadedCount(): number {
    let count = 0;
    for (const addon of this.addons.values()) {
      if (addon.loaded) count++;
    }
    return count;
  }

  /**
   * Register a stylesheet URL to be injected into every page's <head>.
   *
   * Call this from your add-on's register() function:
   * ```js
   * const addonsManager = engine.getManager('AddonsManager');
   * addonsManager.registerStylesheet('/addons/my-addon/css/style.css');
   * ```
   *
   * The URL must be publicly accessible (served via Express static or a CDN).
   * Add-on CSS files under `addons/<name>/public/` are automatically served at
   * `/addons/<name>/public/` when the server starts.
   *
   * @param url    Public URL of the stylesheet (e.g. '/addons/my-addon/css/style.css')
   * @param addonName  Optional: name of the registering add-on (for logging)
   */
  registerStylesheet(url: string, addonName: string = 'unknown'): void {
    if (!url || typeof url !== 'string') {
      logger.warn(`[AddonsManager] registerStylesheet called with invalid url by ${addonName}`);
      return;
    }
    this.registeredStylesheets.push({ url, addonName });
    logger.debug(`[AddonsManager] Stylesheet registered by ${addonName}: ${url}`);
  }

  /**
   * Return the ordered list of stylesheet URLs registered by all add-ons.
   * Called by the template layer to inject <link> tags into <head>.
   */
  getRegisteredStylesheets(): string[] {
    return this.registeredStylesheets.map(s => s.url);
  }

  /**
   * Register a dashboard card for this add-on. Called from the add-on's register() function.
   * Live stats shown on the card are sourced from the add-on's existing status() method.
   */
  registerDashboardCard(card: AddonDashboardCard): void {
    const surface: AddonCardSurface = card.surface ?? 'admin';
    if (surface !== 'admin' && surface !== 'executive') {
      throw new Error(`Add-on '${card.addonName}' registered a card for '${String(surface)}'; a card is shown on 'admin' or 'executive'`);
    }
    if (surface === 'executive' && (typeof card.permission !== 'string' || card.permission.trim() === '')) {
      // #2093: an executive card shows the organization's figures, so it names
      // the permission a viewer must hold; without one it would show them to anyone who opens the hub.
      throw new Error(`Add-on '${card.addonName}' registered an Executive Hub card with no permission; name the read permission a viewer must hold`);
    }
    this.dashboardCards.set(`${surface}:${card.addonName}`, { ...card, surface });
    logger.debug(`[AddonsManager] ${surface} card registered by ${card.addonName}`);
  }

  /**
   * Return the registered cards for one surface, in registration order.
   * The admin dashboard route calls it with no argument for the `/admin` cards.
   */
  getDashboardCards(surface: AddonCardSurface = 'admin'): AddonDashboardCard[] {
    return Array.from(this.dashboardCards.values()).filter(card => (card.surface ?? 'admin') === surface);
  }

  /**
   * The Executive Hub's cards for one viewer (#2093): each card whose
   * permission the PDP permits `ctx`, asked with that context, with the
   * figures its add-on's `summary(ctx)` reads for them. A card the viewer may
   * not see is left out; a summary that throws shows the card with its
   * figures marked as not read, and is logged by add-on name only. No
   * context, or no PDP, shows no cards.
   */
  async executiveCardsFor(ctx: ActorContext): Promise<ExecutiveCardView[]> {
    if (!ctx) return [];
    const pdp = this.engine.getManager<PolicyDecisionPoint>('PolicyDecisionPoint');
    if (!pdp) return [];
    const out: ExecutiveCardView[] = [];
    for (const card of this.getDashboardCards('executive')) {
      if (!card.permission || !(await pdp.permits(ctx, card.permission))) continue;
      const view: ExecutiveCardView = {
        addonName: card.addonName, title: card.title, icon: card.icon, adminUrl: card.adminUrl,
        figures: [], message: '', failed: false
      };
      if (typeof card.summary === 'function') {
        try {
          const summary = await card.summary(ctx);
          view.figures = Array.isArray(summary?.figures)
            ? summary.figures.filter(f => f && typeof f.label === 'string').map(f => ({ label: f.label, value: typeof f.value === 'number' ? f.value : String(f.value ?? '') }))
            : [];
          view.message = typeof summary?.message === 'string' ? summary.message : '';
        } catch (err) {
          view.failed = true;
          logger.warn(`[AddonsManager] the Executive Hub card of '${card.addonName}' could not read its figures: ${err instanceof Error ? err.name : 'error'}`);
        }
      }
      out.push(view);
    }
    return out;
  }

  /**
   * Get list of all discovered add-on names
   */
  getAddonNames(): string[] {
    return Array.from(this.addons.keys());
  }

  /**
   * Return the `pages/` directory path for each enabled addon that has one.
   * Used by Required Pages Sync to surface addon pages alongside required pages.
   */
  getEnabledAddonPagesDirectories(): Array<{ name: string; pagesDir: string }> {
    const result: Array<{ name: string; pagesDir: string }> = [];
    for (const [name, addon] of this.addons) {
      if (addon.enabled) {
        result.push({ name, pagesDir: path.join(addon.path, 'pages') });
      }
    }
    return result;
  }

  /**
   * #930: addon-seeded instance pages whose source file the addon **no longer
   * ships** ("source removed"). Leave-and-flag — this only *detects*; nothing is
   * deleted here. The admin surface surfaces these and offers an opt-in,
   * versioned removal.
   *
   * Enumeration uses the indexed `system-category: addon` (via the search index)
   * to narrow to addon pages — a small candidate set — instead of scanning the
   * whole page store. Each candidate is attributed to its addon via the `addon`
   * frontmatter stamp and diffed against that addon's CURRENT source UUID set.
   * If search is unavailable, returns `[]` (detection is best-effort, never a
   * source of deletions).
   */
  async findOrphanedAddonPages(): Promise<Array<{
    addonName: string;
    uuid: string;
    slug: string;
    title: string;
    userModified: boolean;
  }>> {
    const pageManager = this.engine.getManager<PageManager>('PageManager');
    if (!pageManager) return [];
    // Deliberately no SearchManager dependency — see the candidate-selection
    // comment below.

    // Current source UUID set for each enabled addon that ships pages.
    const sourceUuidsByAddon = new Map<string, Set<string>>();
    for (const { name, pagesDir } of this.getEnabledAddonPagesDirectories()) {
      const set = new Set<string>();
      try {
        for (const f of await fs.promises.readdir(pagesDir)) {
          if (!f.endsWith('.md')) continue;
          try {
            const u = (matter(await fs.promises.readFile(path.join(pagesDir, f), 'utf8'), {}).data.uuid) as string | undefined;
            if (u) set.add(u);
          } catch { /* skip unreadable/invalid source file */ }
        }
      } catch { /* addon ships no pages/ dir */ }
      sourceUuidsByAddon.set(name, set);
    }
    if (sourceUuidsByAddon.size === 0) return [];

    // Candidates come from the page index's `addon` stamp, not from
    // `searchByCategory('addon')`.
    //
    // The category route had two holes: a seeded page declaring any other
    // `system-category` (the `forms` page declares `documentation`) was never a
    // candidate, and when SearchManager was unavailable detection silently
    // returned nothing. The §9 re-categorisation would have widened the first
    // hole further. `addon` is stamped unconditionally by the seeder, so it is
    // the reliable discriminator.
    const indexed = pageManager.getAddonSeededIndexEntries();

    const orphans: Array<{ addonName: string; uuid: string; slug: string; title: string; userModified: boolean }> = [];
    const seen = new Set<string>();
    for (const entry of indexed) {
      if (seen.has(entry.uuid)) continue;
      seen.add(entry.uuid);
      const sourceSet = sourceUuidsByAddon.get(entry.addon);
      if (!sourceSet) continue; // not an enabled addon (or ships no pages) — don't flag
      if (sourceSet.has(entry.uuid)) continue; // still shipped upstream

      // Only read the page for the few that are actually orphaned, to pick up
      // `user-modified` — the index does not carry it.
      let userModified = false;
      try {
        // Scanning the public index for orphans: no caller behind it.
        const page = await pageManager.getPage(entry.slug || entry.title, ANONYMOUS_SUBJECT);
        const meta = (page?.metadata as Record<string, unknown> | undefined) ?? {};
        userModified = meta['user-modified'] === true;
      } catch { /* page unreadable — still report it as orphaned */ }

      orphans.push({
        addonName: entry.addon,
        uuid: entry.uuid,
        slug: entry.slug || entry.title,
        title: entry.title,
        userModified
      });
    }
    return orphans;
  }

  /**
   * Back-fill the page index's `addon` stamp for pages seeded before the field
   * was indexed.
   *
   * Without this, orphan detection is blind on any existing instance: the field
   * is written on save, and seeded pages are deliberately not re-saved once
   * they exist. Cheap — it walks only each addon's own source pages (tens of
   * files), never the whole page tree.
   */
  private async backfillIndexAddonStamps(): Promise<void> {
    const pageManager = this.engine.getManager<PageManager>('PageManager');
    if (!pageManager?.setIndexAddon) return;

    let stamped = 0;
    for (const { name, pagesDir } of this.getEnabledAddonPagesDirectories()) {
      let files: string[];
      try {
        files = (await fs.promises.readdir(pagesDir)).filter(f => f.endsWith('.md'));
      } catch { continue; }
      for (const f of files) {
        try {
          const uuid = matter(await fs.promises.readFile(path.join(pagesDir, f), 'utf8'), {}).data.uuid as string | undefined;
          if (!uuid) continue;
          if (await pageManager.setIndexAddon(uuid, name)) stamped++;
        } catch { /* skip unreadable source file */ }
      }
    }
    if (stamped > 0) {
      logger.info(`[AddonsManager] Back-filled 'addon' index stamp on ${stamped} seeded page(s)`);
    }
  }

  /**
   * Check if an add-on exists (discovered)
   */
  hasAddon(addonName: string): boolean {
    return this.addons.has(addonName);
  }

  /**
   * Check if an add-on is loaded
   */
  isLoaded(addonName: string): boolean {
    const addon = this.addons.get(addonName);
    return addon?.loaded ?? false;
  }

  /** Forget the review handlers an add-on registered (#2072); its open requests then fail to approve, saying it is not running. */
  #forgetReviewHandlers(addonName: string): void {
    this.engine.getManager<{ unregisterHandlers?(owner: string): void }>('ReviewManager')?.unregisterHandlers?.(addonName);
  }

  /**
   * Graceful shutdown of all loaded add-ons
   */
  async shutdown(): Promise<void> {
    logger.info('Shutting down add-ons...');

    // Shutdown in reverse load order
    const loadedAddons = Array.from(this.addons.entries())
      .filter(([, addon]) => addon.loaded)
      .reverse();

    for (const [name, addon] of loadedAddons) {
      // #2072: an add-on shut down carries out no more approved requests.
      this.#forgetReviewHandlers(name);
      this.dataSources.forgetOwner(name);
      if (typeof addon.module.shutdown === 'function') {
        try {
          await addon.module.shutdown();
          logger.debug(`Shutdown add-on: ${name}`);
        } catch (err) {
          logger.error(`Error shutting down ${name}:`, err);
        }
      }
    }

    await super.shutdown();
  }

  /**
   * Backup add-on manager state
   */
  backup(): Promise<BackupData> {
    const addonStates: Record<string, { enabled: boolean; loaded: boolean }> =
      {};

    for (const [name, addon] of this.addons) {
      addonStates[name] = {
        enabled: addon.enabled,
        loaded: addon.loaded
      };
    }

    return Promise.resolve({
      managerName: 'AddonsManager',
      timestamp: new Date().toISOString(),
      data: {
        addonsPaths: this.addonsPaths,
        addonStates
      }
    });
  }

  /**
   * Restore is not supported for AddonsManager
   * (add-ons are discovered at startup)
   */
  restore(backupData: BackupData): Promise<void> {
    if (!backupData) {
      return Promise.reject(
        new Error('AddonsManager: No backup data provided for restore')
      );
    }
    // Add-on state is determined by configuration and discovery
    // Restore is a no-op
    logger.info('AddonsManager restore called (no-op - state determined by config)');
    return Promise.resolve();
  }
}

export default AddonsManager;

