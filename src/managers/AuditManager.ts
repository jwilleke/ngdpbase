
/**
 * The caller may not query the audit log (#1116, #1165).
 *
 * A distinct type rather than a bare Error so a route can tell an
 * authorization refusal from a genuine fault. #1165 was hard to diagnose
 * precisely because it could not: the route's catch-all turned this refusal
 * into `500 Error loading audit logs`, so "you may not read this" and
 * "auditing is broken" were the same plain-text page.
 *
 * Matching on the message string would work today and break the first time
 * somebody rewords it, which is why this is a type.
 */
export class AuditQueryForbiddenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuditQueryForbiddenError';
  }
}
/**
 * AuditManager - Comprehensive audit trail system for access control and security monitoring
 *
 * Extends BaseManager following the JSPWiki modular manager pattern with provider architecture.
 * Follows the provider pattern established in CacheManager, AttachmentManager, PageManager.
 * Supports pluggable audit storage backends (file, database, cloud logging).
 *
 * @class AuditManager
 * @extends BaseManager
 *
 * @property {BaseAuditProvider|null} provider - The active audit provider
 * @property {string|null} providerClass - The class name of the loaded provider
 *
 * @see {@link BaseManager} for base functionality
 * @see {@link FileAuditProvider} for default provider implementation
 *
 * @example
 * const auditManager = engine.getManager('AuditManager');
 * await auditManager.logAccess('admin', 'Main', 'view', 'granted');
 */
import BaseManager, { type BackupData, type BackupPartRecord, type ManagerBackupOptions, type ManagerRestoreOptions, type SiteRestoreStaging } from './BaseManager.js';
import { attributedTo, drainBootActions, systemContext, systemPrincipalOf } from '../context/bootActions.js';
import { actorOf, isJobContext, type ActorContext } from '../context/ActorContext.js';
import type { PermissionSubject } from './UserManager.js';
import type { ProviderInfo } from '../types/Provider.js';
import logger from '../utils/logger.js';
import { auditDeclarationsFrom, auditEventDeclarations, bindAuditEvents } from '../utils/auditRegistry.js';
import { AUDIT_EVENT, AUDIT_EVENT_NAME_PATTERN, auditEventNames, type AuditEventName } from '../utils/auditEventNames.js';
import { WikiEngine } from '../types/WikiEngine.js';
import type ConfigurationManager from './ConfigurationManager.js';
import type IdentityManager from './IdentityManager.js';
import type { ReportedValues } from './AuthManager.js';
import type { AuditReport, SignInActivityRead } from '../providers/BaseAuditProvider.js';
import { assessPreviousRun, buildLifecycleAuditEvent, type LifecycleRecord, type PreviousRun } from '../utils/auditLifecycle.js';
import { recordAuditEvent, type AuditEventSink, type AuditRecordOutcome } from '../utils/auditEvents.js';
import { resolveTlsConfig } from '../utils/tlsConfig.js';
import { resolvePosture } from '../utils/securityPosture.js';
import { flattenPosture, diffPostures, describePostureDiff, type FlatPosture } from '../utils/postureRecord.js';
import { redactPrivateNamesDeep } from '../utils/redactPrivateNames.js';

/**
 * Base audit event structure
 */
interface AuditEvent {
  eventType: AuditEventName;
  user: string;
  userId?: string;
  sessionId?: string;
  ipAddress?: string;
  userAgent?: string;
  resource?: string;
  resourceType?: string;
  action?: string;
  result?: string;
  reason?: string;
  policyId?: string;
  policyName?: string;
  severity?: 'low' | 'medium' | 'high' | 'critical';
  duration?: number;
  context?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  timestamp?: string;
}

/**
 * User information for audit events
 */
interface AuditUser {
  username?: string;
  id?: string;
  roles?: string[];
  attributes?: Record<string, unknown>;
}

/**
 * Context for access control decisions
 */
interface AccessContext {
  user?: AuditUser;
  sessionId?: string;
  ipAddress?: string;
  userAgent?: string;
  resource?: string;
  resourceType?: string;
  action?: string;
  requestMethod?: string;
  requestPath?: string;
  timestamp?: string;
}

/**
 * Policy information
 */
interface PolicyInfo {
  id: string;
  name: string;
}

/**
 * Context for authentication events
 */
interface AuthenticationContext {
  username?: string;
  ipAddress?: string;
  userAgent?: string;
  loginMethod?: string;
  attemptedUsername?: string;
  /** #1633: an outside provider's reported `amr` / `acr`, and whether it is trusted; never a token. */
  reported?: ReportedValues;
  /** #1523 slice 1c: the second-factor prompt was skipped on a remembered browser. Not a factor. */
  knownDevice?: boolean;
  /** #1523: the RFC 8176 methods of a completed sign-in, so a remembered browser's row can be checked against it. */
  amr?: string[];
}

/**
 * What a remembered browser's row is checked against (#1523): the fields of
 * one `authentication-success` record, never the rest of it.
 */
export interface AuthenticationRecordSummary {
  id: string;
  user: string;
  loginMethod?: string;
  amr?: string[];
}

/**
 * Context for security events
 */
interface SecurityContext {
  /**
   * The context the event happened in (#1762 slice 4): the row's "who" is
   * built from it (`actorOf`), so under a proxy grant it names both people.
   * Mandatory: null only for a caller with no context (a sign-in throttle,
   * before anyone is signed in). Never stored on the row itself.
   */
  subject: ActorContext | null;
  /** The named user, for a caller with no context (a sign-in throttle, before anyone is signed in). */
  user?: AuditUser;
  ipAddress?: string;
  userAgent?: string;
  [key: string]: unknown;
}

/**
 * Filters for searching audit logs
 */
interface AuditFilters {
  user?: string;
  /** The person who actually acted, under a proxy grant (#1762). */
  actor?: string;
  eventType?: string;
  result?: string;
  severity?: 'low' | 'medium' | 'high' | 'critical';
  startDate?: string | Date;
  endDate?: string | Date;
  resource?: string;
  action?: string;
}

/**
 * Options for searching audit logs
 */
interface AuditSearchOptions {
  limit?: number;
  offset?: number;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
}

/**
 * Search results structure
 */
interface AuditSearchResults {
  results: AuditEvent[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

/**
 * Audit statistics structure
 */
interface AuditStats {
  totalEvents: number;
  eventsByType: Record<string, number>;
  eventsByResult: Record<string, number>;
  eventsBySeverity: Record<string, number>;
  eventsByUser: Record<string, number>;
  recentActivity: AuditEvent[];
  securityIncidents: number;
}

/**
 * Who is asking for audit records (#1116): the request's subject (#1762
 * slice 4), so the decision is the PDP's for the subject as it is — under a
 * proxy grant, bounded by the grant and the actor — and the export row names
 * both people. The permission decision is derived inside AuditManager, never
 * passed in.
 */
export type AuditQueryCaller = PermissionSubject;

/**
 * Base audit provider interface
 */
interface BaseAuditProvider {
  initialize(): Promise<void>;
  logAuditEvent(event: AuditEvent): Promise<string>;
  searchAuditLogs(filters: AuditFilters, options: AuditSearchOptions): Promise<AuditSearchResults>;
  getAuditStats(filters: AuditFilters): Promise<AuditStats>;
  exportAuditLogs(filters: AuditFilters, format: string): Promise<string>;
  flush(): Promise<void>;
  cleanup(): Promise<void>;
  close(): Promise<void>;
  isHealthy(): Promise<boolean>;
  getProviderInfo(): ProviderInfo;
  searchEntriesAbout?(person: string, options: { limit?: number; offset?: number; ownerId?: string; since?: string; view?: 'normal' | 'all' }): Promise<AuditSearchResults>;
  findRecordById?(id: string): Promise<Record<string, unknown> | null>;
  credentialAddRead?(resource?: string): Promise<{ results: unknown[]; truncated: boolean; oldestTimestamp: string | null }>;
  signInActivityRead?(person: string, options: { ownerId?: string; since?: string }): Promise<SignInActivityRead>;
}

/**
 * Constructor type for audit providers
 */
type AuditProviderConstructor = new (engine: WikiEngine) => BaseAuditProvider;

class AuditManager extends BaseManager {
  private provider: BaseAuditProvider | null;
  private providerClass: string | null;

  /**
   * Creates a new AuditManager instance
   *
   * @constructor
   * @param {WikiEngine} engine - The wiki engine instance
   */
  constructor(engine: WikiEngine) {
    super(engine);
    this.provider = null;
    this.providerClass = null;
  }

  /**
   * Initialize the AuditManager and load the configured provider
   *
   * @async
   * @param {Record<string, unknown>} [config={}] - Configuration object (unused, reads from ConfigurationManager)
   * @returns {Promise<void>}
   * @throws {Error} If ConfigurationManager is not available or provider fails to load
   */
  async initialize(config: Record<string, unknown> = {}): Promise<void> {
    await super.initialize(config);

    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    if (!configManager) {
      throw new Error('AuditManager requires ConfigurationManager');
    }

    // #1200/#1638: the event registry is the `audit` field of `ngdpbase.permissions.definitions`. Bound here, before
    // any provider loads, so every on-failure rule consulted from now on — by
    // recordAuditEvent and by the provider's fsync decision — is the
    // operator's configuration rather than the shipped defaults.
    bindAuditEvents((key, defaultValue) => configManager.getProperty(key, defaultValue));

    // #1205, #1638: an enabled event the build cannot emit is a fatal
    // configuration entry. What this build can emit is what it declares: the
    // shipped map (generated into AUDIT_EVENT, every name with an emitter —
    // lint:audit holds that) plus the map of every ENABLED addon, read through
    // the addon layer (getDeclaredProperty: shipped ⊕ addons, before custom).
    // An addon's emitters are its own: lint:audit proves them for the bundled
    // addons, an external addon's CI must. The operator's file may tune any
    // declared entry, but a name only it declares would claim a record
    // nothing can write. Never silent, and not survivable: the instance boots
    // into maintenance mode (docs/guides/security-developer-guide.md D9, D10) with the name in the
    // reason.
    const declared = auditDeclarationsFrom((key, fallback) => configManager.getDeclaredProperty(key, fallback));
    const known = new Set<string>([...auditEventNames(), ...Object.keys(declared)]);
    for (const [name, d] of Object.entries(auditEventDeclarations())) {
      // #1218: `tier` was renamed to `on-failure`. A custom configuration still
      // carrying the old field would be silently ignored otherwise — and a
      // value outside refuse | continue means nobody decided.
      const rule = (d as unknown as Record<string, unknown>)['on-failure'];
      if ('tier' in (d as unknown as Record<string, unknown>) || (rule !== 'refuse' && rule !== 'continue')) {
        this.engine.maintenance.enter(
          `the audit declaration for '${name}' must declare on-failure: refuse | continue` +
          ('tier' in (d as unknown as Record<string, unknown>) ? ' (the field was called tier before #1218; critical is refuse, standard and volume are continue)' : '') +
          '. Fix it in app-custom-config.json.'
        );
      }
      if (d.enabled === false) continue;
      if (!AUDIT_EVENT_NAME_PATTERN.test(name)) {
        this.engine.maintenance.enter(
          `the audit declarations include '${name}', which is not a {target}-{action} name. ` +
          'Rename it or remove it from app-custom-config.json.'
        );
      } else if (!known.has(name)) {
        this.engine.maintenance.enter(
          `the audit declaration enables '${name}', which nothing in this build emits: neither the shipped defaults nor an enabled addon declare it. ` +
          'Set enabled: false on it, or remove it from app-custom-config.json, until an emitter exists.'
        );
      }
    }

    // #1203: the per-event switch replaced the one-off key. A custom
    // configuration still setting it is silently ignored otherwise, which is
    // the failure this project does not allow — say where the setting went.
    // A sentinel rather than `undefined`: `getProperty(key, undefined)` falls
    // into the parameter default and answers `null`, which read as "set" on
    // every boot the first time this shipped.
    const unset = Symbol('unset');
    if (configManager.getProperty('ngdpbase.audit.read-events', unset) !== unset) {
      logger.warn(
        '[audit] ngdpbase.audit.read-events is retired and ignored (#1203). ' +
        'Set ngdpbase.permissions.definitions["page-read"].audit.enabled in app-custom-config.json instead.'
      );
    }

    // Check if audit is enabled (ALL LOWERCASE)
    const auditEnabled = configManager.getProperty('ngdpbase.audit.enabled', true) as boolean;
    if (!auditEnabled) {
      // #1118: a deliberate choice, on the record. Not degraded.
      logger.info('📋 AuditManager: Auditing disabled by configuration');
      // Load NullAuditProvider when disabled
      this.providerClass = 'NullAuditProvider';
      await this.loadProvider();
      return;
    }

    // Load provider with fallback (ALL LOWERCASE)
    const defaultProvider = configManager.getProperty('ngdpbase.audit.provider.default', 'fileauditprovider') as string;
    const providerName = configManager.getProperty('ngdpbase.audit.provider', defaultProvider) as string;

    // Normalize provider name to PascalCase for class loading
    // fileauditprovider -> FileAuditProvider
    this.providerClass = this.normalizeProviderName(providerName);

    logger.info(`📋 Loading audit provider: ${providerName} (${this.providerClass})`);

    // Load and initialize provider
    await this.loadProvider();

    // #1149: record that this process started, and what it can establish
    // about how the previous one ended. Emitted here rather than from app.ts
    // because it must go through the provider that has just been loaded, and
    // because an instance whose auditing is off should not emit it at all —
    // the null provider makes that decision for us.
    await this.recordStart();

    // #1197: everything the instance did to itself before this sink existed —
    // the required-pages seed, the bootstrap admin, the start-up purge — is
    // waiting in the boot ledger, attributed to the system principal. Flush it.
    await drainBootActions(this as unknown as AuditEventSink);

    // #1118: one line saying what auditing this instance actually does.
    const posture = this.getAuditPosture();
    logger.info(
      `📋 AuditManager initialized — provider=${posture.provider}` +
      (posture.degraded ? ` (DEGRADED: configured ${posture.configured}, ${posture.reason})` : '')
    );

    if (!this.provider) {
      throw new Error('Audit provider not initialized');
    }
    const providerInfo = this.provider.getProviderInfo();
    if (providerInfo.features && providerInfo.features.length > 0) {
      logger.info(`📋 Provider features: ${providerInfo.features.join(', ')}`);
    }
  }

  /**
   * Load the audit provider dynamically
   *
   * @private
   * @returns {Promise<void>}
   */
  /**
   * Whether auditing is running degraded — configured but not actually working
   * (#1118).
   *
   * Distinct from auditing being OFF. An operator who selects
   * `nullauditprovider`, or sets `ngdpbase.audit.enabled: false`, has made a
   * decision that is on the record. An instance whose configured provider
   * failed has not, and until this existed it had no way to say so: the server
   * booted healthy, the audit page rendered empty, and the only thing that
   * would have recorded the problem was the thing that failed.
   */
  private degraded: { configured: string; reason: string } | null = null;

  /** True when audit is configured but not working. */
  isDegraded(): boolean {
    return this.degraded !== null;
  }

  /** Why audit is degraded, or null. */
  degradedReason(): string | null {
    return this.degraded?.reason ?? null;
  }

  /**
   * What this instance's auditing actually does right now (#1118).
   *
   * Reportable rather than inferable: a security property that has to be
   * deduced from configuration is not one an instance can be assessed on.
   */
  getAuditPosture(): {
    provider: string;
    configured: string;
    degraded: boolean;
    reason: string | null;
    guarantees: AuditReport | null;
    } {
    const withGuarantees = this.provider as unknown as {
      getGuarantees?: () => AuditReport;
    } | null;
    return {
      provider: this.provider?.getProviderInfo().name ?? 'none',
      configured: this.degraded?.configured ?? this.providerClass ?? 'none',
      degraded: this.isDegraded(),
      reason: this.degradedReason(),
      // #1119: what the ACTIVE provider guarantees — which is not the same as
      // what the configured one would have, and a degraded instance must not
      // be able to claim the guarantees it lost.
      guarantees: withGuarantees?.getGuarantees?.() ?? null
    };
  }

  /**
   * Begin a new audit chain, recording that the old one was abandoned (#1124).
   *
   * Exposed so the operator command can reach it. Never called automatically —
   * a system that silently repairs its own audit chain is worse than one that
   * stays visibly broken.
   */
  async restartAuditChain(reason: string, ctx: ActorContext): Promise<string> {
    const withRestart = this.provider as unknown as {
      restartChain?: (reason: string, ctx: ActorContext) => Promise<string>;
    } | null;
    if (!withRestart?.restartChain) {
      throw new Error('The active audit provider does not support chain restart');
    }
    return withRestart.restartChain(reason, ctx);
  }

  /**
   * Fall back to the inert provider, recording that we did (#1118).
   *
   * @private
   */
  private async degradeToNull(configured: string, reason: string): Promise<void> {
    const NullModule = await import('../providers/NullAuditProvider.js') as unknown as { default: AuditProviderConstructor };
    const NullAuditProvider = NullModule.default;
    this.provider = new NullAuditProvider(this.engine);
    if (!this.provider) {
      throw new Error('Failed to create fallback NullAuditProvider');
    }
    await this.provider.initialize();
    this.degraded = { configured, reason };
    logger.error(
      `🚨 AUDIT DEGRADED: ${configured} could not be used (${reason}). ` +
      'Events are being DISCARDED. Set ngdpbase.audit.on-failure=refuse-boot to make this fatal.'
    );
  }

  private async loadProvider(): Promise<void> {
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    // #1144: the profile preset and its divergence warning are gone. There is
    // one security posture — the settings the instance is actually running —
    // so this key is read from configuration and nothing else, and the shipped
    // 'continue' is the effective policy until an operator changes it.
    //
    // Nothing is lost. The preset half was already unreachable in a stock
    // install: app-default-config.json ships a real value here, so the
    // `configured ||` fallback never reached the profile's default. Only the
    // warning ran, and it warned about a preset that had not applied.
    const onFailure =
      ((configManager?.getProperty('ngdpbase.audit.on-failure', 'continue') as string) ?? 'continue').trim()
      || 'continue';

    const fail = async (reason: string): Promise<void> => {
      const configured = this.providerClass ?? 'unknown';
      if (onFailure === 'refuse-boot') {
        // #1152: recorded, not thrown. The guarantee is unchanged — an
        // instance whose auditing is broken serves nobody — but it is
        // delivered by maintenance mode rather than a dead process, so the
        // provider can be fixed through the admin UI instead of over SSH.
        // Throwing here aborted initialize() partway, so the very screens an
        // operator needed were never registered.
        //
        // The value keeps its name (D14): the site stays closed to everyone,
        // administrators included, except /admin, /login and /logout, so it
        // never serves as a working system. The process stays alive to say why.
        this.engine.maintenance.enter(
          `Audit provider ${configured} could not be used: ${reason}. ` +
          'Auditing is configured but not working, and ngdpbase.audit.on-failure=refuse-boot. ' +
          'Fix the provider, choose another, or set ngdpbase.audit.provider=nullauditprovider to run without auditing deliberately.'
        );
      }
      await this.degradeToNull(configured, reason);
    };

    try {
      const ProviderModule = await import(/* @vite-ignore */ `../providers/${this.providerClass}.js`) as { default: AuditProviderConstructor };
      const ProviderClass = ProviderModule.default;

      this.provider = new ProviderClass(this.engine);
      if (!this.provider) {
        throw new Error('provider constructor returned nothing');
      }
      await this.provider.initialize();

      if (!(await this.provider.isHealthy())) {
        await fail('health check failed');
      }
    } catch (error) {
      // An error thrown by fail() above is the refusal itself — rethrow it
      // rather than treating it as one more reason to fall back.
      if (error instanceof Error && error.message.startsWith('Audit provider ')) throw error;
      await fail(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Normalize provider name to PascalCase class name
   *
   * @param {string} providerName - Lowercase provider name (e.g., 'fileauditprovider')
   * @returns {string} PascalCase class name (e.g., 'FileAuditProvider')
   * @private
   */
  private normalizeProviderName(providerName: string): string {
    if (!providerName) {
      throw new Error('Provider name cannot be empty');
    }

    // Convert to lowercase first to ensure consistency
    const lower = providerName.toLowerCase();

    // Handle special cases for known provider names
    const knownProviders: Record<string, string> = {
      fileauditprovider: 'FileAuditProvider',
      databaseauditprovider: 'DatabaseAuditProvider',
      cloudauditprovider: 'CloudAuditProvider',
      nullauditprovider: 'NullAuditProvider',
      null: 'NullAuditProvider',
      disabled: 'NullAuditProvider'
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
   * Log an audit event
   *
   * @param {AuditEvent} auditEvent - Audit event data
   * @returns {Promise<string>} Event ID
   */
  async logAuditEvent(auditEvent: AuditEvent): Promise<string> {
    if (!this.provider) {
      throw new Error('Audit provider not initialized');
    }
    // #1461: every audit write comes through here; a private page is recorded
    // with its owner and store, never its title.
    return await this.provider.logAuditEvent(redactPrivateNamesDeep(auditEvent));
  }

  /**
   * The one door for the helpers below (#1205): through `recordAuditEvent`,
   * so the `enabled` switch, the on-failure rule, and the outcome are the same as for
   * every other emitter. Calling `logAuditEvent` directly skipped all three.
   */
  private async record(auditEvent: AuditEvent): Promise<AuditRecordOutcome> {
    return (await this.recordWithId(auditEvent)).outcome;
  }

  /** {@link record}, and the stored record's id when it was recorded (#1523). */
  private async recordWithId(auditEvent: AuditEvent): Promise<{ outcome: AuditRecordOutcome; id?: string }> {
    let id: string | undefined;
    const sink: AuditEventSink = {
      logAuditEvent: async (event) => (id = await this.logAuditEvent(event as unknown as AuditEvent)),
      flushAuditQueue: () => this.flushAuditQueue()
    };
    const outcome = await recordAuditEvent(
      sink,
      auditEvent as unknown as Parameters<typeof recordAuditEvent>[1],
      (err) => logger.warn(`[AuditManager] Audit record failed for ${auditEvent.eventType}:`, err)
    );
    return outcome === 'recorded' && id ? { outcome, id } : { outcome };
  }

  /**
   * Log access control decision
   *
   * @param {AccessContext} context - Access context
   * @param {string} result - 'allow', 'deny', 'error'
   * @param {string} reason - Reason for the decision
   * @param {PolicyInfo | null} policy - Policy that made the decision
   * @returns What became of the record (#1205)
   */
  async logAccessDecision(context: AccessContext, result: string, reason: string, policy: PolicyInfo | null = null): Promise<AuditRecordOutcome> {
    const auditEvent: AuditEvent = {
      // #1115: `{target}.{action}`, and result-aware. An allow and a deny are
      // different events to anyone filtering, so they get different names
      // rather than one name plus a field nobody remembers to check.
      eventType: result === 'deny' ? AUDIT_EVENT.AUTHORIZATION_DENY : AUDIT_EVENT.AUTHORIZATION_ALLOW,
      user: context.user?.username || 'anonymous',
      userId: context.user?.id,
      sessionId: context.sessionId,
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      resource: context.resource,
      resourceType: context.resourceType || 'unknown',
      action: context.action,
      result: result,
      reason: reason,
      policyId: policy?.id,
      policyName: policy?.name,
      context: {
        userRoles: context.user?.roles,
        userAttributes: context.user?.attributes,
        requestMethod: context.requestMethod,
        requestPath: context.requestPath,
        timestamp: context.timestamp
      },
      severity: result === 'deny' ? 'medium' : 'low'
    };

    return await this.record(auditEvent);
  }

  /**
   * Log policy evaluation
   *
   * @param {AccessContext} context - Evaluation context
   * @param {PolicyInfo[]} policies - Policies evaluated
   * @param {string} finalResult - Final result
   * @param {number} duration - Evaluation duration in ms
   * @returns What became of the record (#1205)
   */
  async logPolicyEvaluation(context: AccessContext, policies: PolicyInfo[], finalResult: string, duration: number): Promise<AuditRecordOutcome> {
    const auditEvent: AuditEvent = {
      eventType: AUDIT_EVENT.POLICY_EVALUATE,
      user: context.user?.username || 'anonymous',
      resource: context.resource,
      action: context.action,
      result: finalResult,
      reason: `Evaluated ${policies.length} policies`,
      context: {
        policyCount: policies.length,
        policies: policies.map((p) => ({ id: p.id, name: p.name })),
        evaluationTime: duration
      },
      duration: duration,
      severity: duration > 1000 ? 'medium' : 'low' // Flag slow evaluations
    };

    return await this.record(auditEvent);
  }

  /**
   * Log authentication event
   *
   * @param {AuthenticationContext} context - Authentication context
   * @param {string} result - 'success', 'failure', 'logout'
   * @param {string} reason - Reason for result
   * @returns What became of the record (#1205), and its id when it was
   *   recorded: a remembered browser's row names its sign-in's record (#1523)
   */
  async logAuthentication(context: AuthenticationContext, result: string, reason: string): Promise<{ outcome: AuditRecordOutcome; id?: string }> {
    const auditEvent: AuditEvent = {
      // #1115: three outcomes, three names. `authentication` with a result
      // field meant the docs said authentication-failed and the code said
      // something else, for the same event.
      eventType: result === 'failure' ? AUDIT_EVENT.AUTHENTICATION_FAILED
        : result === 'logout' ? AUDIT_EVENT.AUTHENTICATION_LOGOUT
          : AUDIT_EVENT.AUTHENTICATION_SUCCESS,
      user: context.username || 'unknown',
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      result: result,
      reason: reason,
      severity: result === 'failure' ? 'high' : 'low',
      context: {
        loginMethod: context.loginMethod,
        attemptedUsername: context.attemptedUsername,
        ...(context.knownDevice ? { knownDevice: true } : {}),
        ...(context.amr ? { amr: context.amr } : {})
      },
      ...(context.reported ? { metadata: { reported: context.reported } } : {})
    };

    return await this.recordWithId(auditEvent);
  }

  /**
   * The `authentication-success` record with this id, or null (#1523): a
   * remembered browser counts only while the record of the sign-in that
   * remembered it says the same as its row. Only the fields that check needs
   * leave this method, so it is not an audit query and asks no caller; a
   * record of any other kind is null. Null too when the provider cannot look
   * a record up by id.
   */
  async authenticationRecord(id: string): Promise<AuthenticationRecordSummary | null> {
    if (!id || !this.provider?.findRecordById) return null;
    let found: Record<string, unknown> | null;
    try {
      found = await this.provider.findRecordById(id);
    } catch (err) {
      logger.warn(`[AuditManager] could not look up audit record ${id}:`, err);
      return null;
    }
    if (!found || found.id !== id || found.eventType !== AUDIT_EVENT.AUTHENTICATION_SUCCESS || typeof found.user !== 'string') return null;
    const context = (found.context ?? {}) as { loginMethod?: unknown; amr?: unknown };
    return {
      id,
      user: found.user,
      ...(typeof context.loginMethod === 'string' ? { loginMethod: context.loginMethod } : {}),
      ...(Array.isArray(context.amr) ? { amr: context.amr.map(String) } : {})
    };
  }

  /**
   * What each of one account's credentials was added with, from its
   * `credential-add` entries, by credential id: the label and `how` (the way
   * it was added, null when the entry names none) (#2721). For the start-up
   * backfill, which must tell a second-factor enrolment from an address added
   * for notices after the person renamed the row. A credential with no entry
   * in the log is absent from the map; a log that cannot be searched throws,
   * so "no entry" and "could not look" are never the same answer. Not an
   * audit query for a caller: it answers labels to the boot job and nothing
   * else, and refuses every other context, so it is not a way to read the log.
   */
  async credentialAddEntries(ctx: ActorContext, username: string): Promise<Map<string, { label: string | null; how: string | null }>> {
    if (!isJobContext(ctx) || ctx.origin !== 'boot' || ctx.viaToken || ctx.viaShare || ctx.viaProxy) {
      throw new AuditQueryForbiddenError('A credential\'s added label is read by the start-up job only (#2721)');
    }
    if (!this.provider) throw new Error('Audit provider not initialized');
    const entries = new Map<string, { label: string | null; how: string | null }>();
    if (!username) return entries;
    // #2736: the provider reads the live log and its archives, not only the window it keeps in memory.
    if (!this.provider.credentialAddRead) throw new Error('The audit provider cannot read the credential-add entries');
    const found = await this.provider.credentialAddRead(username);
    for (const entry of found.results ?? []) {
      const metadata = (entry as { metadata?: { credentialId?: unknown; label?: unknown; how?: unknown } }).metadata;
      if (typeof metadata?.credentialId !== 'string' || entries.has(metadata.credentialId)) continue;
      entries.set(metadata.credentialId, {
        label: typeof metadata.label === 'string' ? metadata.label : null,
        how: typeof metadata.how === 'string' ? metadata.how : null
      });
    }
    return entries;
  }

  /**
   * How far back the audit log reaches, for the start-up backfill (#2736):
   * whether it may be missing entries (`truncated`: empty, or a file could not
   * be read) and the oldest record it holds. A credential made before that
   * instant has no entry left to find, so the backfill reads its editable label
   * as unresolved. The window only, never an entry; the boot job's door, like
   * {@link credentialAddEntries}. A log that cannot be read throws, so "could
   * not look" is never read as a complete log.
   */
  async credentialAddWindow(ctx: ActorContext): Promise<{ truncated: boolean; oldestTimestamp: string | null }> {
    if (!isJobContext(ctx) || ctx.origin !== 'boot' || ctx.viaToken || ctx.viaShare || ctx.viaProxy) {
      throw new AuditQueryForbiddenError('How far back the audit log reaches is read by the start-up job only (#2736)');
    }
    if (!this.provider) throw new Error('Audit provider not initialized');
    if (!this.provider.credentialAddRead) throw new Error('The audit provider cannot say how far back its log reaches');
    const { truncated, oldestTimestamp } = await this.provider.credentialAddRead();
    return { truncated, oldestTimestamp };
  }

  /**
   * Log security event
   *
   * @param {SecurityContext} context - Security context
   * @param {string} eventType - Type of security event
   * @param {string} severity - 'low', 'medium', 'high', 'critical'
   * @param {string} description - Event description
   * @returns What became of the record (#1205)
   */
  async logSecurityEvent(context: SecurityContext, eventType: string, severity: 'low' | 'medium' | 'high' | 'critical', description: string): Promise<AuditRecordOutcome> {
    // #1762 slice 4: the "who" is the context's when the caller has one — both
    // people under a proxy grant — else the named user, else 'system'. The
    // context itself is not stored: it carries roles and the sign-in.
    const { subject, ...facts } = context;
    const who = subject
      ? actorOf(subject)
      : { user: facts.user?.username || 'system', ipAddress: facts.ipAddress, metadata: {} };
    const auditEvent: AuditEvent = {
      eventType: AUDIT_EVENT.SECURITY_EVENT,   // the specific kind is in metadata.securityEventType
      ...who,
      ipAddress: facts.ipAddress ?? who.ipAddress,
      userAgent: facts.userAgent,
      severity: severity,
      reason: description,
      context: facts,
      metadata: {
        ...who.metadata,
        securityEventType: eventType,
        timestamp: new Date().toISOString()
      }
    };

    return await this.record(auditEvent);
  }

  /**
   * #1116: the gate on every audit query, inside the door.
   *
   * The audit list was the counterexample to the list-gate rule: this manager
   * applied no authorization of its own, safe only because one admin-system
   * check gated the whole page at the route — exactly the reasoning that
   * stops working the moment a second caller appears. The caller supplies its
   * subject; the decision is derived here, by the PDP (#1762 slice 4: the
   * subject as it is, so a person acting for someone is bounded by the grant
   * and by what they hold themselves, never by the represented person's roles
   * alone). Fail closed: no caller, no username, no PDP, or no permission all
   * refuse. The audit log has no per-record narrowing, and a list that
   * cannot be narrowed refuses rather than returning everything.
   */
  private async assertQueryCallerAllowed(caller?: AuditQueryCaller, permission: 'admin-system' | 'audit-export' | 'profile-manage' = 'admin-system'): Promise<AuditQueryCaller> {
    const username = caller?.username;
    if (caller && username) {
      // #1762 slice 4: `permits` with the subject, not `userHoldsPermission`
      // with its username — a username alone is the represented person under
      // a proxy grant, and would query the log with their roles unbounded.
      const pdp = this.engine.getManager('PolicyDecisionPoint') as
        { permits(subject: PermissionSubject, permission: string): Promise<boolean> } | null;
      if (pdp && await pdp.permits(caller, permission)) {
        return caller;
      }
    }
    throw new AuditQueryForbiddenError(
      `Audit queries require a ${permission} caller; refused for '${username ?? 'anonymous'}' (#1116)`
    );
  }

  /**
   * Search audit logs
   *
   * @param {AuditFilters} filters - Search filters
   * @param {AuditSearchOptions} options - Search options
   * @param {AuditQueryCaller} caller - Who is asking: the request's subject (the decision is made here)
   * @returns {Promise<AuditSearchResults>} Search results
   */
  async searchAuditLogs(filters: AuditFilters = {}, options: AuditSearchOptions = {}, caller?: AuditQueryCaller): Promise<AuditSearchResults> {
    await this.assertQueryCallerAllowed(caller);
    if (!this.provider) {
      throw new Error('Audit provider not initialized');
    }

    // #1201: records are read under the name they were written with. The
    // #1115 legacy resolver mapped retired snake_case names forward; the
    // hyphen rename retired the dotted names without a mapping, on the
    // operator's decision that the trail was days old and may die.
    return await this.provider.searchAuditLogs(filters, options);
  }

  /**
   * The audit entries about one person, newest first, a page at a time
   * (#1537): the one audit log, filtered to the rows where the person is the
   * `user` (the account acted on, or the person represented under a proxy
   * grant), the `actor` (who actually did it under a proxy grant), or the
   * owner of the resource the row names (`metadata.owner`: the user's
   * identity `@id` on rows from #2041 on, their username on older rows).
   * Nothing is removed from the log by reading it.
   *
   * Decided by the PDP with the caller's subject: a person asking about
   * themselves needs `profile-manage` (granted to every account); asking about
   * anyone else is reading the audit log, `admin-system`. Under a proxy grant
   * the subject's username is the person represented, and the PDP bounds the
   * answer by the grant. Refused with {@link AuditQueryForbiddenError}.
   *
   * @param person - The username whose entries are listed
   * @param options - `limit` (capped by the provider), `offset`, and `view` (`normal` leaves out the person's own actions, #1825)
   * @param caller - Who is asking: the request's subject
   */
  async searchEntriesAbout(person: string, options: { limit?: number; offset?: number; view?: 'normal' | 'all'; since?: string } = {}, caller?: AuditQueryCaller): Promise<AuditSearchResults> {
    if (!person) throw new Error('searchEntriesAbout needs the person whose entries are listed');
    await this.assertQueryCallerAllowed(caller, caller?.username === person ? 'profile-manage' : 'admin-system');
    if (!this.provider) {
      throw new Error('Audit provider not initialized');
    }
    if (!this.provider.searchEntriesAbout) {
      throw new Error(`The audit provider ${this.provider.getProviderInfo().name} cannot list the entries about one person`);
    }
    // #2041: rows from this release on name a resource's owner by identity
    // @id, rows before by username, and none is rewritten; both are the user's.
    // Core's own lookup, after the caller was decided above.
    const ownerId = await this.engine.getManager<IdentityManager>('IdentityManager')
      ?.identityIdOf(systemContext(this.engine, 'list the audit entries about a user: their identity @id (#2041)'), person);
    const opened = ownerId ? { ...options, ownerId } : { ...options };
    // #3153: a username outlives its account. A person reading their own
    // entries gets only the rows made since their account was created, so a
    // new account with a reused name sees none of the old one's. An
    // administrator reading someone else's is not bounded. A creation time
    // that cannot be read lists nothing rather than everything.
    if (caller?.username === person) {
      const since = await this.accountCreatedAt(person);
      if (!since) {
        logger.warn('[audit] listed no entries about a person: their account creation time could not be read (#3153)');
        return { results: [], total: 0, limit: options.limit ?? 100, offset: options.offset ?? 0, hasMore: false };
      }
      opened.since = since;
    } else {
      delete opened.since;
    }
    return await this.provider.searchEntriesAbout(person, opened);
  }

  /** When `username`'s account was created, ISO 8601, or null when it cannot be read (#3153). */
  private async accountCreatedAt(username: string): Promise<string | null> {
    try {
      const users = this.engine.getManager<{ getUser(name: string): Promise<{ createdAt?: string } | undefined> }>('UserManager');
      const createdAt = (await users?.getUser(username))?.createdAt;
      // A value with no zone parses in the host's local time and would move the bound by up to 14 hours: unreadable.
      const parsed = typeof createdAt === 'string' && /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(createdAt) ? new Date(createdAt) : null;
      return parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : null;
    } catch {
      return null;
    }
  }

  /**
   * One person's own sign-in activity, newest first (#1766): their sign-ins and
   * failed attempts, changes to their credentials and tokens, and what was done
   * for them under a proxy grant, from the one audit log and its whole
   * retention. Only ever the caller's own: the caller must be `person`, and the
   * PDP decides `profile-manage` with their subject. Another person's is refused
   * with {@link AuditQueryForbiddenError} whatever the caller holds, an
   * administrator included; the audit search is how an administrator reads the log.
   *
   * @param person - The username whose activity is listed
   * @param caller - Who is asking: the request's subject
   */
  async signInActivity(person: string, caller?: AuditQueryCaller): Promise<SignInActivityRead> {
    if (!person) throw new Error('signInActivity needs the person whose activity is listed');
    if (caller?.username !== person) {
      throw new AuditQueryForbiddenError(`Sign-in activity is the person's own; refused for '${caller?.username ?? 'anonymous'}' (#1766)`);
    }
    await this.assertQueryCallerAllowed(caller, 'profile-manage');
    if (!this.provider) {
      throw new Error('Audit provider not initialized');
    }
    if (!this.provider.signInActivityRead) {
      throw new Error(`The audit provider ${this.provider.getProviderInfo().name} cannot list the sign-in activity of one person`);
    }
    // #2041: a token row names its owner by identity @id or, before, by username. Core's own lookup, after the caller was decided above.
    const ownerId = await this.engine.getManager<IdentityManager>('IdentityManager')
      ?.identityIdOf(systemContext(this.engine, 'list the sign-in activity of a user: their identity @id (#2041)'), person);
    // #3437: the same bound as the entries about a person (#3153). A username
    // outlives its account, so a new account with a reused name lists only
    // activity since it was created; a creation time that cannot be read lists nothing.
    const since = await this.accountCreatedAt(person);
    if (!since) {
      logger.warn('[audit] listed no sign-in activity for a person: their account creation time could not be read (#3437)');
      return { results: [], truncated: false };
    }
    return await this.provider.signInActivityRead(person, ownerId ? { ownerId, since } : { since });
  }

  /**
   * Get audit statistics
   *
   * @param {AuditFilters} filters - Optional filters
   * @returns {Promise<AuditStats>} Audit statistics
   */
  async getAuditStats(filters: AuditFilters = {}, caller?: AuditQueryCaller): Promise<AuditStats> {
    await this.assertQueryCallerAllowed(caller);
    if (!this.provider) {
      throw new Error('Audit provider not initialized');
    }
    return await this.provider.getAuditStats(filters);
  }

  /**
   * Export audit logs
   *
   * @param {AuditFilters} filters - Export filters
   * @param {string} format - Export format ('json', 'csv')
   * @param {AuditQueryCaller} caller - Who is asking (#1116)
   * @returns {Promise<string>} Exported data
   */
  async exportAuditLogs(filters: AuditFilters = {}, format = 'json', caller?: AuditQueryCaller): Promise<string> {
    // #1638: exporting is its own action, audit-export; reading stays admin-system.
    const exporter = await this.assertQueryCallerAllowed(caller, 'audit-export');
    if (!this.provider) {
      throw new Error('Audit provider not initialized');
    }
    const exported = await this.provider.exportAuditLogs(filters, format);
    // #1215: a copy of the trail left the system. Who, what format, what
    // filter — never the content, which is the trail itself.
    // #1762 slice 4: the caller's subject names the row — both people under a proxy grant.
    const who = actorOf(exporter);
    await this.record({
      eventType: AUDIT_EVENT.AUDIT_EXPORT,
      ...who,
      action: 'audit-export',
      result: 'success',
      severity: 'medium',
      metadata: { ...who.metadata, format, filters: { ...filters } }
    });
    return exported;
  }

  /**
   * Flush audit queue to disk
   *
   * @returns {Promise<void>}
   */
  async flushAuditQueue(): Promise<void> {
    if (!this.provider) {
      return;
    }
    return await this.provider.flush();
  }

  /**
   * Clean up old audit logs based on retention policy
   *
   * @returns {Promise<void>}
   */
  async cleanupOldLogs(): Promise<void> {
    if (!this.provider) {
      return;
    }
    return await this.provider.cleanup();
  }

  /**
   * The most recent record of a lifecycle phase, or null (#1149).
   *
   * A provider that cannot be searched returns null rather than throwing: an
   * instance must still boot when its audit history is unreadable, and
   * `assessPreviousRun` already treats missing evidence as `none` or `unknown`
   * rather than inventing a verdict.
   */
  private async lastLifecycleRecord(eventType: AuditEventName): Promise<LifecycleRecord | null> {
    try {
      const found = await this.provider?.searchAuditLogs({ eventType }, { limit: 1 });
      // Results are timestamp-descending, so the first is the most recent.
      return (found?.results?.[0] as LifecycleRecord | undefined) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Record that this process started, and what became of the previous one
   * (#1149).
   *
   * The assessment is read BEFORE the new start is written, or the record
   * being written would be the one it found.
   */
  private async recordStart(): Promise<void> {
    const [lastStart, lastShutdown] = await Promise.all([
      this.lastLifecycleRecord(AUDIT_EVENT.SYSTEM_START),
      this.lastLifecycleRecord(AUDIT_EVENT.SYSTEM_SHUTDOWN)
    ]);
    const previousRun = assessPreviousRun(lastStart, lastShutdown);

    if (previousRun === 'unclean') {
      // Say it in the application log too. An operator investigating a restart
      // should not have to read the audit log to learn that records from the
      // previous run may be missing (#1148).
      logger.warn(
        '⚠️  The previous run ended without recording a shutdown. Audit records buffered at that ' +
        'moment may be missing — see ngdpbase.audit.flushinterval.'
      );
    }

    await this.emitLifecycle('start', previousRun);
    await this.recordPosture();
  }

  /**
   * Record the security posture, and compare it against the previous start
   * (#1156, D19).
   *
   * `config-change` audits what goes through `setProperty()`. This closes the
   * two holes that leaves: an `app-custom-config.json` edited directly on disk
   * emits nothing, and the state an instance STARTED in was never stated.
   * Comparing consecutive boots surfaces an edit nothing observed.
   *
   * Emitted after `system-start`, deliberately: the start record establishes
   * that this run began, and the posture record says what it began with.
   */
  private async recordPosture(): Promise<void> {
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    const current = flattenPosture(
      resolvePosture((key, fallback) => configManager?.getProperty?.(key, fallback))
    );

    // An instance with no posture configured has nothing to record. Emitting an
    // empty one every boot would be noise that teaches a reader to skip it.
    if (Object.keys(current).length === 0) return;

    const previousRecord = await this.lastLifecycleRecord(AUDIT_EVENT.POSTURE_RECORDED);
    const previous = (previousRecord as { metadata?: { posture?: FlatPosture } } | null)
      ?.metadata?.posture ?? null;

    const diff = diffPostures(previous, current);
    const description = describePostureDiff(diff);

    const drifted = diff.comparable
      && (diff.changed.length > 0 || diff.added.length > 0 || diff.removed.length > 0);

    if (drifted) {
      // Say it in the application log too. A change nothing observed is exactly
      // what an operator wants told to them, not filed away.
      logger.warn(`⚠️  ${description}`);
    } else {
      logger.info(`📋 ${description}`);
    }

    try {
      // #1197: attributed to the system principal, origin boot.
      const recorder = systemContext(this.engine, 'record the security posture at start-up (D19)');
      await recordAuditEvent(this as unknown as AuditEventSink, {
        eventType: AUDIT_EVENT.POSTURE_RECORDED,
        ...attributedTo(recorder),
        ipAddress: undefined,
        action: 'posture-recorded',
        result: 'success',
        // A drift found at boot is what a reader scanning by severity is
        // looking for; an unchanged posture is not.
        severity: drifted ? 'high' : 'low',
        metadata: {
          ...attributedTo(recorder).metadata,
          posture: current,
          comparedWithPrevious: diff.comparable,
          ...(drifted
            ? { changed: diff.changed, added: diff.added, removed: diff.removed }
            : {})
        }
      });
    } catch (err) {
      logger.error(
        `[audit] could not record the security posture: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  /** Record that this process is stopping (#1149). */
  private async recordShutdown(): Promise<void> {
    await this.emitLifecycle('shutdown');
  }

  private async emitLifecycle(phase: 'start' | 'shutdown', previousRun?: PreviousRun): Promise<void> {
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    const version = (configManager?.getProperty('ngdpbase.version', 'unknown') as string) ?? 'unknown';

    try {
      // The manager IS the sink here, unlike every other producer, which
      // reaches it through the engine. Same shape, one hop shorter.
      // #1153: the transport this instance actually bound. Resolved from the
      // same configuration app.ts used rather than threaded through, so the two
      // cannot disagree. "This instance is serving HTTP" is a security fact and
      // the log had no record of it.
      const tls = resolveTlsConfig((key, fallback) => configManager?.getProperty?.(key, fallback));

      await recordAuditEvent(this as unknown as AuditEventSink, buildLifecycleAuditEvent({
        phase,
        version,
        pid: process.pid,
        previousRun,
        scheme: tls.mode === 'https' ? 'https' : 'http',
        principal: systemPrincipalOf(this.engine)
      }));
    } catch (err) {
      // Declared critical, so recordAuditEvent rethrows on failure. A lifecycle
      // record is worth shouting about and is not worth refusing to boot or
      // refusing to stop over — an instance that will not shut down because it
      // could not log the shutdown is worse than the missing record.
      logger.error(
        `[audit] could not record system.${phase}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  /** The active provider's file backup and staged restore, when it keeps files (FileAuditProvider, #1876). */
  private fileProvider(): {
    backupFiles(options: ManagerBackupOptions): Promise<{ data: BackupPartRecord; warnings: string[] }>;
    stageRestore(data: BackupPartRecord, options: ManagerRestoreOptions & { siteRestore: SiteRestoreStaging }): Promise<void>;
  } | null {
    const p = this.provider as unknown as { backupFiles?: unknown; stageRestore?: unknown } | null;
    return p && typeof p.backupFiles === 'function' && typeof p.stageRestore === 'function' ? p as ReturnType<AuditManager['fileProvider']> : null;
  }

  /**
   * The audit log in a backup (#1876): the provider's own files beside the
   * document, with the hash chain they carry (`FileAuditProvider.backupFiles`).
   * A provider that keeps no files is not in the file backup: the database
   * provider's records are in the application database, which DatabaseManager
   * backs up after writing the audit queue (#1537).
   */
  override async backup(options?: ManagerBackupOptions): Promise<BackupData> {
    const base = { managerName: 'AuditManager', timestamp: new Date().toISOString() };
    const files = this.fileProvider();
    if (!files) {
      const where = this.providerClass === 'DatabaseAuditProvider'
        ? 'its records are in the application database, backed up by DatabaseManager'
        : 'its records are not in the file backup';
      return { ...base, data: null, note: `The audit provider ${this.providerClass ?? 'none'} keeps no files; ${where}` };
    }
    if (!options?.directory || !options.stem) throw new Error('AuditManager writes its files beside the backup document, so it is backed up through BackupManager (#1876)');
    const { data, warnings } = await files.backupFiles(options);
    return { ...base, data, ...(warnings.length > 0 ? { warnings } : {}) };
  }

  /**
   * Staged for the next start with the rest of a site restore (#1876); the
   * live log keeps recording until then.
   *
   * A site whose audit provider keeps no files (the database provider, #1537)
   * stages nothing from a backup's audit files and does not fail the restore:
   * its audit records are restored with the databases, and the file part is
   * left out, so BackupManager reports "the audit log" as not restored. The
   * files stay in the backup.
   */
  override async restore(backupData: BackupData, options?: ManagerRestoreOptions): Promise<void> {
    await super.restore(backupData);
    const data = backupData.data as BackupPartRecord | null;
    if (!data) {
      logger.warn('[AuditManager] The backup holds no audit files; the audit log on this site is kept (#1876)');
      return;
    }
    const files = this.fileProvider();
    if (!files) {
      logger.warn(`[AuditManager] The backup holds audit files, but this site's audit provider (${this.providerClass ?? 'none'}) keeps none, so they are not restored; ` +
        'a database-provider site restores its audit records with the databases (#1537)');
      return;
    }
    if (!options?.siteRestore || !options.directory) throw new Error("AuditManager's restore is staged with the rest of the site, so it is restored through BackupManager (#1876)");
    await files.stageRestore(data, { ...options, siteRestore: options.siteRestore });
  }

  override restoreIsStaged(): boolean {
    return true;
  }

  /**
   * Shutdown the audit manager
   *
   * @returns {Promise<void>}
   */
  async shutdown(): Promise<void> {
    logger.info('📋 AuditManager shutting down...');

    // #1149: before the provider closes, not after. This record is what lets
    // the NEXT boot say the previous run ended cleanly — written afterwards it
    // would have nowhere to go, and a clean shutdown would be indistinguishable
    // from a crash.
    await this.recordShutdown();

    if (this.provider) {
      await this.provider.close();
      this.provider = null;
    }

    await super.shutdown();
    logger.info('📋 AuditManager shut down successfully');
  }
}

export default AuditManager;
