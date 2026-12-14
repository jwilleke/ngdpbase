import { sensitiveValueProblems, usesLegacyName } from './utils/sensitiveValues.js';
import Engine from './core/Engine.js';
import logger, { reconfigureLogger, setLoggingProvider, resolveLoggingProvider } from './utils/logger.js';
import { refreshRedactedSecrets } from './utils/redactSecrets.js';
import { setUserAgentSource, userAgentFromConfig } from './http/userAgent.js';
import type { WikiConfig } from './types/Config.js';
import express, { type Router, type RouterOptions, type RequestHandler } from 'express';

// Managers
import ConfigurationManager from './managers/ConfigurationManager.js';
import DatabaseManager from './managers/DatabaseManager.js';
import NotificationManager from './managers/NotificationManager.js';
import PageManager from './managers/PageManager.js';
import PluginManager from './managers/PluginManager.js';
import RenderingManager from './managers/RenderingManager.js';
import SearchManager from './managers/SearchManager.js';
import UserManager from './managers/UserManager.js';
import PolicyInformationPoint, { systemPrincipalFromConfig } from './security/PolicyInformationPoint.js';
import SchemaManager from './managers/SchemaManager.js';
import VariableManager from './managers/VariableManager.js';
import ValidationManager from './managers/ValidationManager.js';
import PolicyValidator from './managers/PolicyValidator.js';
import PolicyEvaluator from './managers/PolicyEvaluator.js';
import PolicyDecisionPoint from './security/PolicyDecisionPoint.js';
import ExportManager from './managers/ExportManager.js';
import TemplateManager from './managers/TemplateManager.js';
import AttachmentManager from './managers/AttachmentManager.js';
import MediaManager from './managers/MediaManager.js';
import AssetManager from './managers/AssetManager.js';
import AssetService from './managers/AssetService.js';
import BackupManager from './managers/BackupManager.js';
import CacheManager from './managers/CacheManager.js';
import AuditManager from './managers/AuditManager.js';
import AddonsManager from './managers/AddonsManager.js';
import ImportManager from './managers/ImportManager.js';
import AuthManager from './managers/AuthManager.js';
import OidcManager from './managers/OidcManager.js';
import AgentTokenManager from './managers/AgentTokenManager.js';
import EmailManager from './managers/EmailManager.js';
import MetricsManager from './managers/MetricsManager.js';
import SessionStatsManager from './managers/SessionStatsManager.js';
import BackgroundJobManager from './managers/BackgroundJobManager.js';
import CatalogManager from './managers/CatalogManager.js';
import CommentManager from './managers/CommentManager.js';
import FootnoteManager from './managers/FootnoteManager.js';
import FileManager from './managers/FileManager.js';
import ShareManager from './managers/ShareManager.js';
import ConsentManager from './managers/ConsentManager.js';
import ChannelManager from './managers/ChannelManager.js';
import SharedFolderManager from './managers/SharedFolderManager.js';
import RequestManager from './managers/RequestManager.js';
import UpgradeCheckManager from './managers/UpgradeCheckManager.js';
import { shippedLiveChecks, shippedUpgradeChecks } from './upgradeChecks/index.js';
import OrganizationManager from './managers/OrganizationManager.js';
import IdentityManager from './managers/IdentityManager.js';
import RoleManager from './managers/RoleManager.js';

// Parsers
import MarkupParser from './parsers/MarkupParser.js';
import FilterManager from './managers/FilterManager.js';

/**
 * WikiEngine - The core orchestrator for the wiki application
 *
 * Follows JSPWiki's architecture patterns by coordinating all managers
 * and providing a central access point for wiki functionality. This is the
 * main entry point for the application and initializes all 24+ managers
 * in the correct dependency order.
 *
 * @class WikiEngine
 * @extends Engine
 * @implements IWikiEngine
 *
 * @property {WikiConfig|null} config - Configuration object (inherited from Engine)
 * @property {number} startTime - Timestamp when the engine was started
 *
 * The engine holds no request state. A WikiContext is per-request and is passed
 * into manager calls; see {@link ApiContext.from} for the per-request shape.
 *
 * @see {@link Engine} for base functionality
 */
class WikiEngine extends Engine {
  /** Timestamp when the engine was started */
  public readonly startTime: number;

  /**
   * Creates a new WikiEngine instance
   *
   * @constructor
   * @param {WikiConfig} [config={}] - Initial configuration object (not used in constructor)
   */
  constructor(config: WikiConfig = {} as WikiConfig) {
    super();
    this.config = config;
    this.startTime = Date.now(); // Track when the engine was started
  }

  /**
   * Initialize the wiki engine with configuration
   *
   * This method initializes all 24+ managers in the correct dependency order:
   * 1. ConfigurationManager - Core configuration (no dependencies)
   * 2. CacheManager - Caching support (used by many managers)
   * 3. UserManager - User authentication/authorization (critical for security)
   * 4. NotificationManager - Notification system
   * 5. PageManager - Page storage and retrieval
   * 6. TemplateManager - Template rendering
   * 7. PolicyValidator - Policy validation (policies read live, #1431); PolicyEvaluator starts with the PDP, before UserManager (#1930)
   * 8. PolicyInformationPoint - page and subject attributes; starts before UserManager and reads PolicyEvaluator at use (#1431 step 13)
   * 9. PluginManager - Plugin system
   * 10. MarkupParser - Markup parsing
   * 11. RenderingManager - Content rendering (depends on MarkupParser)
   * 12. SearchManager - Full-text search
   * 13. ValidationManager - Schema validation
   * 14. VariableManager - Variable expansion
   * 15. SchemaManager - Schema management
   * 16. ExportManager - Page export
   * 17. AttachmentManager - File attachments
   * 18. AuditManager - Audit logging
   * 19. BackupManager - Backup/restore (must be last)
   *
   * @async
   * @param {WikiConfig} [config={}] - Configuration object (passed to ConfigurationManager)
   * @returns {Promise<WikiEngine>} The initialized engine instance
   * @throws {Error} If any manager fails to initialize
   *
   * @example
   * const engine = new WikiEngine();
   * await engine.initialize();
   * console.log('Engine ready with', engine.getRegisteredManagers().length, 'managers');
   */
  async initialize(config: WikiConfig = {} as WikiConfig): Promise<void> {
    // NOTE: All configuration access MUST use ConfigurationManager.getProperty()
    // The config parameter is passed to ConfigurationManager for any runtime overrides

    // 1. Initialize core managers with no dependencies
    const configManager = new ConfigurationManager(this);
    this.registerManager('ConfigurationManager', configManager);
    await configManager.initialize(config);

    // #1953: the boot refuses without a system principal (#631). Asked here,
    // before any manager writes, so a refused first boot leaves nothing half
    // made. It used to be asked in app.ts after initialize(), by which time the
    // bootstrap admin had been written without its person record.
    systemPrincipalFromConfig(configManager);

    // Reconfigure logger with settings from ConfigurationManager
    // Logger starts with defaults, then reconfigures here after config is available.
    // #169: select the logging provider before rebuilding transports.
    setLoggingProvider(resolveLoggingProvider(
      configManager.getProperty('ngdpbase.logging.provider', 'fileloggingprovider') as string
    ));
    reconfigureLogger({
      level: configManager.getProperty('ngdpbase.logging.level', 'info') as string,
      dir: configManager.getResolvedDataPath('ngdpbase.logging.dir', './data/logs'),
      maxSize: configManager.getProperty('ngdpbase.logging.max-size', '1MB') as string,
      maxFiles: configManager.getProperty('ngdpbase.logging.max-files', 5) as number
    });
    logger.info('Logger reconfigured from ConfigurationManager');

    // #1030: fill the log-redaction table now that config is resolved. The
    // logger bootstraps before ConfigurationManager exists, so it cannot read
    // `ngdpbase.config.sensitive-values` (its `secret` entries) itself — the values are pushed in here
    // instead. Until this line runs nothing is redacted, which is safe because
    // nothing has read a config secret yet.
    //
    // Skipped keys are reported rather than swallowed: a secret silently not
    // being redacted is exactly the state this feature exists to prevent, and
    // `too-short` in particular is really a warning about a weak value.
    const redaction = refreshRedactedSecrets(configManager);
    logger.info(`🔐 Log redaction active for ${redaction.active} configured secret(s)`);
    for (const { key, reason } of redaction.skipped) {
      if (reason === 'unset' || reason === 'env-ref') continue; // ordinary, not worth a line
      logger.warn(`[redact] ${key} will NOT be redacted from logs (${reason})`);
    }
    // #1750: the list was renamed. The old name is still read, so nothing is
    // unmasked, but it should be moved.
    if (usesLegacyName((k, d) => configManager.getProperty(k, d))) {
      logger.warn('[config] ngdpbase.config.secret-keys is still set — rename it to ngdpbase.config.sensitive-values, each entry "secret" (#1750). It is still honoured.');
    }
    // #1947: outbound requests that name no User-Agent get the configured one.
    // guardedFetch has no engine, so it is handed the source; the template is
    // read on every request, so an edit to ngdpbase.http.user-agent applies at once.
    setUserAgentSource(() => userAgentFromConfig(configManager));
    // #1889: an entry that is no key or path, or has no level, hides nothing.
    for (const problem of sensitiveValueProblems((k, d) => configManager.getProperty(k, d))) {
      logger.warn(`[config] ${problem}`);
    }

    // 1a. DatabaseManager (#1536) — the one door to the application database,
    //     open before any manager that stores rows. Off unless
    //     ngdpbase.database.provider is 'sqlite'.
    const databaseManager = new DatabaseManager(this);
    this.registerManager('DatabaseManager', databaseManager);
    await databaseManager.initialize();

    // 1a'. BackgroundJobManager (#1721) — right after the database its job
    //      state may live in, so every manager after it can register its
    //      recurring work as a scheduled job during its own initialize.
    const backgroundJobManager = new BackgroundJobManager(this);
    this.registerManager('BackgroundJobManager', backgroundJobManager);
    await backgroundJobManager.initialize();

    // 1b. Initialize CatalogManager right after ConfigurationManager so all later
    //     managers (including addons) can call getManager('CatalogManager')
    const catalogManager = new CatalogManager(this);
    this.registerManager('CatalogManager', catalogManager);
    await catalogManager.initialize();

    // 2. Initialize CacheManager early so other managers can use caching
    const cacheManager = new CacheManager(this);
    this.registerManager('CacheManager', cacheManager);
    await cacheManager.initialize();

    // 2b. Initialize MetricsManager early so other managers can record metrics
    const metricsManager = new MetricsManager(this);
    this.registerManager('MetricsManager', metricsManager);
    await metricsManager.initialize();
    this.setCapability('metrics', metricsManager.isEnabled());

    // 2b'. SessionStatsManager — in-process session counts for the routes and
    // SessionsPlugin; app.ts attaches the express-session store (#1246).
    const sessionStatsManager = new SessionStatsManager(this);
    this.registerManager('SessionStatsManager', sessionStatsManager);
    await sessionStatsManager.initialize();

    // 2c. OrganizationManager + IdentityManager — canonical core identity
    // records (#617). Loaded before UserManager so downstream managers can
    // resolve the install's anchor org / paired Person from the start.
    const organizationManager = new OrganizationManager(this);
    this.registerManager('OrganizationManager', organizationManager);
    await organizationManager.initialize();

    const identityManager = new IdentityManager(this);
    this.registerManager('IdentityManager', identityManager);
    await identityManager.initialize();

    const roleManager = new RoleManager(this);
    this.registerManager('RoleManager', roleManager);
    await roleManager.initialize();

    // #1431: the Policy Decision Point. One component answers "may this subject
    // do this", with the delegation ceilings running once, inside it. Like the
    // PIP it starts before UserManager (step 14): a permission asked during any
    // later manager's start-up has the decider there, and it reads
    // PolicyEvaluator and the PIP at the moment of each decision.
    const policyDecisionPoint = new PolicyDecisionPoint(this);
    this.registerManager('PolicyDecisionPoint', policyDecisionPoint);

    // #1930: the PDP's matching engine starts with it. It needs only
    // ConfigurationManager, and without it every decision during the later
    // managers' start-up was 'no_evaluator' — the bootstrap admin's person,
    // made through IdentityManager's door under the system principal, was refused.
    const policyEvaluator = new PolicyEvaluator(this);
    this.registerManager('PolicyEvaluator', policyEvaluator);
    await policyEvaluator.initialize();

    // #1431 step 13: the PIP builds subjects — the system principal among them —
    // and UserManager's own start-up needs that (the default admin is created
    // under the system principal, and its name is reserved). It reads every
    // other manager at the moment of use, so it can start this early.
    const policyInformationPoint = new PolicyInformationPoint(this);
    this.registerManager('PolicyInformationPoint', policyInformationPoint);
    await policyInformationPoint.initialize();

    // 3. Initialize UserManager early as it's critical for security and context
    const userManager = new UserManager(this);
    this.registerManager('UserManager', userManager);
    await userManager.initialize();

    // 3a. EmailManager — only register when mail is enabled; magic-link depends on it
    if (configManager.getProperty('ngdpbase.mail.enabled', false)) {
      const emailManager = new EmailManager(this);
      this.registerManager('EmailManager', emailManager);
      await emailManager.initialize();
    }

    // #946: must precede AuthManager — AgentTokenAuthProvider resolves this
    // manager from the engine when it registers.
    const agentTokenManager = new AgentTokenManager(this);
    this.registerManager('AgentTokenManager', agentTokenManager);
    await agentTokenManager.initialize();

    const authManager = new AuthManager(this);
    this.registerManager('AuthManager', authManager);
    await authManager.initialize();

    // #1570: always registered so its state is reported; the oidc-auth-server
    // package is imported only when oidc-auth-server.enabled is true.
    const oidcManager = new OidcManager(this);
    this.registerManager('OidcManager', oidcManager);
    await oidcManager.initialize();

    // 4. Initialize other managers that may depend on the above
    const notificationManager = new NotificationManager(this);
    this.registerManager('NotificationManager', notificationManager);
    await notificationManager.initialize();

    const pageManager = new PageManager(this);
    this.registerManager('PageManager', pageManager);
    await pageManager.initialize();

    const templateManager = new TemplateManager(this);
    this.registerManager('TemplateManager', templateManager);
    await templateManager.initialize();

    // #1431 step 10: there is no PolicyManager. It copied the policies at boot
    // and answered every decision from the copy, so a policy changed in
    // /admin/configuration was saved and audited but not enforced until a
    // restart. The policies are read through ConfigurationManager at decision
    // time, by the PDP — the one component that interprets them (step 14b).

    const policyValidator = new PolicyValidator(this);
    this.registerManager('PolicyValidator', policyValidator);
    await policyValidator.initialize();



    const pluginManager = new PluginManager(this);
    this.registerManager('PluginManager', pluginManager);
    await pluginManager.initialize();

    // Create AddonsManager after PluginManager so it is available via getManager(),
    // but do NOT initialize it here — initialization registers Express routes and must
    // happen after session/userContext middleware are set up in app.ts.
    // Call engine.initializeAddons() from app.ts after session middleware.
    const addonsManager = new AddonsManager(this);
    this.registerManager('AddonsManager', addonsManager);

    // FilterManager owns the content-filter chain (#1117); MarkupParser and
    // ValidationManager both read it from here, so it initializes first.
    const filterManager = new FilterManager(this);
    this.registerManager('FilterManager', filterManager);
    await filterManager.initialize();

    // Initialize MarkupParser before RenderingManager (RenderingManager depends on it)
    const markupParser = new MarkupParser(this);
    this.registerManager('MarkupParser', markupParser);
    await markupParser.initialize();

    const renderingManager = new RenderingManager(this);
    this.registerManager('RenderingManager', renderingManager);
    await renderingManager.initialize();

    const searchManager = new SearchManager(this);
    this.registerManager('SearchManager', searchManager);
    await searchManager.initialize();

    const validationManager = new ValidationManager(this);
    this.registerManager('ValidationManager', validationManager);
    await validationManager.initialize();

    // Add VariableManager to the initialization sequence
    const variableManager = new VariableManager(this);
    this.registerManager('VariableManager', variableManager);
    await variableManager.initialize();

    const schemaManager = new SchemaManager(this);
    this.registerManager('SchemaManager', schemaManager);
    await schemaManager.initialize();

    // Add the missing ExportManager to the initialization sequence
    const exportManager = new ExportManager(this);
    this.registerManager('ExportManager', exportManager);
    await exportManager.initialize();

    // Add ImportManager for importing content from external wiki formats
    const importManager = new ImportManager(this);
    this.registerManager('ImportManager', importManager);
    await importManager.initialize();

    // Add AttachmentManager to the initialization sequence
    const attachmentManager = new AttachmentManager(this);
    this.registerManager('AttachmentManager', attachmentManager);
    await attachmentManager.initialize();

    // Conditionally register MediaManager when ngdpbase.media.enabled is true
    const mediaEnabled = configManager.getProperty('ngdpbase.media.enabled', false) as boolean;
    this.setCapability('media', mediaEnabled);
    if (mediaEnabled) {
      const mediaManager = new MediaManager(this);
      this.registerManager('MediaManager', mediaManager);
      await mediaManager.initialize();
    }

    // AssetManager — provider registry; must come after AttachmentManager/MediaManager
    const assetManager = new AssetManager(this);
    this.registerManager('AssetManager', assetManager);
    await assetManager.initialize();

    // FileManager — the files door (#1852); this step reads only, over AttachmentManager
    const fileManager = new FileManager(this);
    this.registerManager('FileManager', fileManager);
    await fileManager.initialize();

    // AssetService — backward-compatible search facade over AssetManager
    const assetService = new AssetService(this);
    this.registerManager('AssetService', assetService);
    await assetService.initialize();

    // Add AuditManager for audit trail logging
    const auditManager = new AuditManager(this);
    this.registerManager('AuditManager', auditManager);
    await auditManager.initialize();

    // Add CommentManager for page comments
    const commentManager = new CommentManager(this);
    this.registerManager('CommentManager', commentManager);
    await commentManager.initialize();

    // Add FootnoteManager for page footnote sidecar storage
    const footnoteManager = new FootnoteManager(this);
    this.registerManager('FootnoteManager', footnoteManager);
    await footnoteManager.initialize();

    // Add ShareManager for share-link capability tokens (#842)
    const shareManager = new ShareManager(this);
    this.registerManager('ShareManager', shareManager);
    await shareManager.initialize();

    // #1603: what each person has accepted (the site's terms, add-ons' documents), and asking them.
    const consentManager = new ConsentManager(this);
    this.registerManager('ConsentManager', consentManager);
    await consentManager.initialize();

    // #2629: where messages to a person go — channels, verified addresses, the sign-in preference.
    const channelManager = new ChannelManager(this);
    this.registerManager('ChannelManager', channelManager);
    await channelManager.initialize();

    // #2124 (epic #1775): the organization's shared folders — their keys and the recovery words.
    const sharedFolderManager = new SharedFolderManager(this);
    this.registerManager('SharedFolderManager', sharedFolderManager);
    await sharedFolderManager.initialize();

    // #2072: requests for review, filed by add-ons, decided by the holders of a permission. #2798: named RequestManager; getManager('ReviewManager') still answers.
    const requestManager = new RequestManager(this);
    this.registerManager('RequestManager', requestManager);
    await requestManager.initialize();

    // Add BackupManager to the initialization sequence (must be last)
    const backupManager = new BackupManager(this);
    this.registerManager('BackupManager', backupManager);
    await backupManager.initialize();

    // #1405: seed required pages once every manager exists, so a seeded page
    // gets ValidationManager's conflict check and SearchManager indexing — at
    // PageManager.initialize() time neither exists yet.
    await pageManager.seedRequiredPages();

    // #2095: the shipped shared folders (/shared/default, /shared/executive)
    // are made once the recovery words are confirmed; a site that confirmed
    // them before a shipped folder existed gets it here. After the seed, so
    // the words' wording page (ConsentManager's document) is there.
    await sharedFolderManager.ensureShippedFoldersAtBoot();

    // #1457: rewrite `[Title]` to `[store/Title]` in the private pages that
    // mean it, once per store. Here because it is a page write: it goes
    // through the door, which needs the same managers a seed does. Only the
    // unencrypted stores — an encrypted one is unreadable without its owner's
    // key and migrates at their unlock.
    await pageManager.migratePrivateLinksAtBoot();

    // #1458: a private page is in no shared index, so each store keeps its own
    // saved search index. Build the missing ones here, after the link
    // migration, so a store's index describes its pages as they now read.
    // Only the unencrypted stores — an encrypted one is built at its owner's
    // unlock, the same split the migration above uses.
    await pageManager.buildStoreSearchIndexesAtBoot();

    // #1460: an unencrypted private store keeps its own files too, so the
    // private records still sitting in `attachment-metadata.json` move into
    // their stores' own indexes. No unlock split here: a plain store needs no
    // key, so this finishes the job for the stores it is about — an encrypted
    // store's files were never in the shared index (#1400).
    await attachmentManager.migratePrivateFilesAtBoot();

    // #1842: vault pages that still use shared-pool files, from moves made
    // before a page's files went with it. Reported, never moved.
    await attachmentManager.reportVaultPagesUsingPoolFilesAtBoot();

    // #2097: page authorship and file uploaders are stored as identity @ids.
    // The shared pool's uploaders convert here (one file). The public pages
    // convert in the background, in batches, one page at a time with the
    // saves, so a large site is ready to serve meanwhile; a vault's pages and
    // files convert when the vault is opened (WikiRoutes.adoptSealedPages).
    await attachmentManager.convertUploadersAtBoot();
    void pageManager.convertAuthorshipAtBoot();

    // #2040: only users hold roles. Contacts found listed as role members are
    // reported (dashboard, log, one admin notification), never dropped.
    await roleManager.reportContactMembersAtBoot();

    // #1723: a staged database restore was applied (or refused) before any
    // database opened, and the backup key was checked, when the notifications
    // did not exist yet. Say so now.
    await databaseManager.reportAtBoot();

    // #2301: the release's run-once checks, last, once every manager they ask exists.
    const upgradeChecks = new UpgradeCheckManager(this);
    this.registerManager('UpgradeCheckManager', upgradeChecks);
    await upgradeChecks.initialize();
    shippedUpgradeChecks(this).forEach((check) => upgradeChecks.register(check));
    shippedLiveChecks(this).forEach((check) => upgradeChecks.registerLive(check));
    await upgradeChecks.runAtBoot();

    // Mark engine as initialized (required for Engine base class contract)
    this.initialized = true;

    // Record engine initialization duration
    metricsManager.recordEngineInit(Date.now() - this.startTime);

    logger.info('All managers initialized');
  }

  /**
   * Stop the engine. Scheduled jobs are handed off first (#1717): a running
   * job may use any manager, an add-on's included, and the reverse-order stop
   * below would shut those down while it still runs.
   */
  async shutdown(): Promise<void> {
    await this.getManager<BackgroundJobManager>('BackgroundJobManager')?.handOff();
    await super.shutdown();
  }

  /**
   * Initialize the AddonsManager — must be called from app.ts AFTER session and
   * userContext middleware have been registered on the Express app, so that addon
   * route handlers can read req.session and req.userContext normally.
   */
  async initializeAddons(): Promise<void> {
    const addonsManager = this.getManager<AddonsManager>('AddonsManager');
    if (!addonsManager) {
      logger.warn('[WikiEngine] initializeAddons: AddonsManager not registered');
    } else {
      await addonsManager.initialize();
      logger.info('[WikiEngine] Addons initialized');
      // #1964: with add-ons loaded, name each page whose audience names an
      // add-on that can match nobody.
      await this.getManager<PageManager>('PageManager')?.reportUnmatchableAddonAudiences()
        .catch((err: unknown) => logger.warn('[WikiEngine] Could not check pages for addon: audiences:', err));
    }
    // #2269: required pages and add-on pages are seeded by now, so the seeded-pages
    // record is complete and the install stamp on a shipped page is not mistaken
    // for a limit someone set. Outside the add-on branch: it needs no add-ons.
    await this.getManager<PageManager>('PageManager')?.convertLegacyAccessAtBoot();
    await this.getManager<PageManager>('PageManager')?.reportLegacyAccessLimits()
      .catch((err: unknown) => logger.warn('[WikiEngine] Could not check pages for access limits that no longer apply:', err));
    // #2454: the footnote reverse index (which pages cite a source) is built from the page list.
    await this.getManager<FootnoteManager>('FootnoteManager')?.rebuildSourceIndex()
      .catch((err: unknown) => logger.warn('[WikiEngine] Could not build the footnote source index; it is built when first used:', err));
    // #1876: every manager, add-ons included, has now applied its part of a
    // staged restore; say what the restore did, and what it did not bring back.
    await this.getManager<BackupManager>('BackupManager')?.reportRestoreAtBoot();
  }

  /**
   * An Express `Router` built from core's own Express (#1861).
   *
   * Add-ons build their routers here and mount them with `engine.app.use(...)`.
   * They never value-import `express`: an add-on installed into `<data>/addons`
   * resolves imports from its own folder, where there is no Express (and no npm
   * at runtime), and a second bundled copy would miss core's security patches.
   * `import type { Request, Response } from 'express'` stays fine — it is erased.
   * `npm run lint:addons` refuses a value import of `express` in add-on code.
   *
   * @param options - Passed to `express.Router(options)` unchanged
   * @returns A new Router
   *
   * @example
   * const router = engine.createRouter();
   * router.get('/status', (req, res) => { res.json({ ok: true }); });
   * engine.app?.use('/api/my-addon', router);
   */
  createRouter(options?: RouterOptions): Router {
    return express.Router(options);
  }

  /**
   * Static-file middleware from core's own Express (`express.static`), for an
   * add-on's `public/` folder (#1861) — the same reason as {@link createRouter}.
   *
   * @param root - Directory to serve
   * @param options - Passed to `express.static(root, options)` unchanged
   * @returns The middleware
   *
   * @example
   * engine.app?.use('/addons/my-addon', engine.serveStatic(path.join(__dirname, 'public')));
   */
  serveStatic(root: string, options?: Parameters<typeof express.static>[1]): RequestHandler {
    return express.static(root, options);
  }

  /**
   * Create a new WikiEngine with default configuration
   *
   * Factory method for creating and initializing a WikiEngine in one step.
   *
   * @static
   * @async
   * @param {WikiConfig} [overrides={}] - Configuration overrides to apply
   * @returns {Promise<WikiEngine>} Fully initialized WikiEngine instance
   *
   * @example
   * const engine = await WikiEngine.createDefault({
   *   applicationName: 'MyWiki',
   *   port: 3000
   * });
   */
  static async createDefault(overrides: WikiConfig = {} as WikiConfig): Promise<WikiEngine> {
    const engine = new WikiEngine();
    await engine.initialize(overrides);
    return engine;
  }

  /**
   * Get application name from configuration
   *
   * Uses ConfigurationManager to retrieve the application name.
   *
   * @returns {string} Application name (defaults to 'ngdpbase')
   *
   * @example
   * const name = engine.getApplicationName(); // 'ngdpbase'
   */
  getApplicationName(): string {
    try {
      const configManager = this.getManager<ConfigurationManager>('ConfigurationManager');
      if (configManager) {
        const name = configManager.getProperty('ngdpbase.application-name', 'ngdpbase') as string;
        return name || 'ngdpbase';
      }
      return 'ngdpbase';
    } catch {
      // ConfigurationManager not yet initialized
      return 'ngdpbase';
    }
  }

  /**
   * Get configuration instance
   *
   * @deprecated Use engine.getManager('ConfigurationManager').getProperty() instead
   * @throws {Error} Always throws - use ConfigurationManager instead
   *
   * @example
   * // OLD (deprecated):
   * // const config = engine.getConfig();
   * // const value = config.get('key');
   *
   * // NEW (use this instead):
   * const configManager = engine.getManager('ConfigurationManager');
   * const value = configManager.getProperty('ngdpbase.key', 'default');
   */
  getConfig(): never {
    throw new Error(
      'getConfig() is deprecated. Use engine.getManager("ConfigurationManager").getProperty() instead. ' +
        'See Issue #176 for migration guide.'
    );
  }

  /**
   * Convenience method to get PageManager
   *
   * @returns {PageManager | undefined} PageManager instance or undefined if not initialized
   *
   * @example
   * const page = await engine.getPageManager()?.getPage('Main');
   */
  getPageManager(): PageManager | undefined {
    return this.getManager<PageManager>('PageManager');
  }

  /**
   * Convenience method to get PluginManager
   *
   * @returns {PluginManager | undefined} PluginManager instance or undefined if not initialized
   *
   * @example
   * const plugins = engine.getPluginManager()?.getAllPlugins();
   */
  getPluginManager(): PluginManager | undefined {
    return this.getManager<PluginManager>('PluginManager');
  }
}

export default WikiEngine;

