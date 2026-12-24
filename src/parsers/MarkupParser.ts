import crypto from 'crypto';
import { createMarkdownConverter, renderInlineMarkdown } from '../rendering/markdownConverter.js';
import { HTML_POLICY_KEY, asHtmlPolicy, filterAuthorHtml } from '../rendering/htmlPolicy.js';
import BaseManager from '../managers/BaseManager.js';
import { HandlerRegistry } from './handlers/HandlerRegistry.js';
import BaseSyntaxHandler from './handlers/BaseSyntaxHandler.js';
import FilterChain from './filters/FilterChain.js';
import { DOMParser as WikiDOMParser } from './dom/DOMParser.js';
import DOMVariableHandler from './dom/handlers/DOMVariableHandler.js';
import DOMPluginHandler from './dom/handlers/DOMPluginHandler.js';
import DOMLinkHandler from './dom/handlers/DOMLinkHandler.js';
import logger from '../utils/logger.js';
import { ParserPerformanceHistory, rollupSamples, countChecks, ROLLUP_WINDOWS, type PerformanceReport } from './ParserPerformanceHistory.js';
import { importLegacyAlerts, legacyStats, readLegacyAlerts, type LegacyAlertSource } from './ParserPerformanceLegacyAlerts.js';
import JSPWikiPreprocessor from './handlers/JSPWikiPreprocessor.js';
import PluginSyntaxHandler from './handlers/PluginSyntaxHandler.js';
import { findBodyPluginPairs } from './bodyPluginPairs.js';
import WikiTagHandler from './handlers/WikiTagHandler.js';
import WikiFormHandler from './handlers/WikiFormHandler.js';
import LinkParserHandler from './handlers/LinkParserHandler.js';
import { NOT_ALERT_MARKER, NOT_TASK_MARKER, UNESCAPED_BRACKET, insideMarkdownLinkText, markdownLinkTextRanges } from './LinkParser.js';

/** A CommonMark autolink at the start of the text: `<scheme:…>` or `<user@host>` (#1726). */
const AUTOLINK = /^<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^<>\s]*|[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)>/;

/**
 * A line inside would-be code-span content that starts a new block (#1726): a
 * blank line, a list item, a quote, an ATX heading, a setext underline, or a
 * table row (`|` / `||`, a block in NCM).
 */
const CROSSES_BLOCK = /\n[ \t]*(?:\n|(?:[-*+]|\d{1,9}[.)])[ \t]|>|\||#{1,6}(?:[ \t]|$)|(?:=+|-+)[ \t]*(?:\n|$))/;
import { parseTableRows } from './jspwikiTableRow.js';
import { STYLE_BLOCK_OPENER, styleBlockClasses } from './styleBlockSyntax.js';
import ParseContext from './context/ParseContext.js';
import WikiDocument from './dom/WikiDocument.js';
import type { LinkedomElement, LinkedomNode } from './dom/WikiDocument.js';
import { convertEmojiShortcodes } from './data/emoji-map.js';
import type RegionCache from '../cache/RegionCache.js';
import CacheDependencies, { BASE_RENDER_TOPICS } from '../cache/CacheDependencies.js';
import type { WikiEngine } from '../types/WikiEngine.js';
import type { ActorContext } from '../context/ActorContext.js';
import { mayContainPrivateLink, parsePrivatePageName } from '../utils/privateStorePath.js';
import { IDENTITY_ID_PREFIX } from '../utils/username.js';
import { aalFactsOf, effectiveAal } from '../utils/policyAttributes.js';
import { systemContext } from '../context/bootActions.js';
import type IdentityManager from '../managers/IdentityManager.js';

// ============================================================================
// Type Definitions
// ============================================================================

/** Configuration for MarkupParser */
export interface MarkupParserConfig extends Record<string, unknown> {
  /** Whether MarkupParser is enabled */
  enabled: boolean;
  /** Whether caching is enabled */
  caching: boolean;
  /** Cache TTL in seconds */
  cacheTTL: number;
  /** Handler registry configuration */
  handlerRegistry: HandlerRegistryConfig;
  /** Handler configurations */
  handlers: Record<string, HandlerConfig>;
  /** Cache configuration */
  cache: CacheConfig;
  /** Performance configuration */
  performance: PerformanceConfig;
  /** Emoji shortcode conversion */
  emoji?: { enabled: boolean };
}

/** Handler registry configuration */
export interface HandlerRegistryConfig {
  /** Whether to enable dependency resolution */
  enableDependencyResolution?: boolean;
  /** Maximum handler priority */
  maxPriority?: number;
  /** Maximum number of handlers */
  maxHandlers?: number;
  /** Whether to allow duplicate priorities */
  allowDuplicatePriorities?: boolean;
  /** Whether to enable conflict detection */
  enableConflictDetection?: boolean;
  /** Default handler timeout in ms */
  defaultTimeout?: number;
}

/** Individual handler configuration */
export interface HandlerConfig {
  /** Whether handler is enabled */
  enabled: boolean;
  /** Handler priority */
  priority: number;
}

/** Cache configuration */
export interface CacheConfig {
  /** Parse results cache strategy */
  parseResults: CacheStrategyConfig;
  /** Whether to enable metrics */
  metricsEnabled: boolean;
}

/** Cache strategy configuration */
export interface CacheStrategyConfig {
  /** Whether this strategy is enabled */
  enabled: boolean;
  /** Time to live in seconds */
  ttl: number;
  /** Maximum cache size */
  maxSize: number;
}

/** Performance configuration */
export interface PerformanceConfig {
  /** Whether performance monitoring is enabled */
  monitoring: boolean;
  /** Alert thresholds */
  alertThresholds: AlertThresholds;
}

/** Performance alert thresholds */
export interface AlertThresholds {
  /** Parse time threshold in milliseconds */
  parseTime: number;
  /** Cache hit ratio threshold (0-1) */
  cacheHitRatio: number;
  /** Error rate threshold (0-1) */
  errorRate: number;
  /** Minimum cache samples for metrics */
  minCacheSamples: number;
}

/** Parse context */
export interface ParseContextData {
  /** Page name */
  pageName?: string;
  /** User name */
  userName?: string;
  /** User context object */
  userContext?: unknown;
  /** Request information */
  requestInfo?: unknown;
  /** Code blocks extracted during parsing */
  codeBlocks?: string[];
  /** Protected HTML blocks */
  protectedBlocks?: string[];
  /** Syntax tokens */
  syntaxTokens?: unknown[];
  /** Additional context properties */
  [key: string]: unknown;
}

/** Extracted JSPWiki element */
export interface ExtractedElement {
  /** Element type */
  type: 'variable' | 'plugin' | 'link' | 'escaped' | 'style' | 'inline-style' | 'footnote-ref' | 'footnote-def' | 'code' | 'fenced-code';
  /** Original syntax */
  syntax: string;
  /** Unique ID */
  id: number;
  /** Position in content */
  position?: number;
  /** Variable name (for variables) */
  varName?: string;
  /** Plugin/tag inner content (for plugins) */
  inner?: string;
  /** Raw text between `[{Name}]` and `[{/Name}]` (#2786), for a plugin written as a pair */
  body?: string;
  /** Link target (for links) */
  target?: string;
  /** Escaped literal content (for escaped) */
  literal?: string;
  /** CSS class name (for style blocks) */
  className?: string;
  /** Style block content (for style blocks) */
  styleContent?: string;
  /** Accumulated CSS classes from parent style blocks (for nested styles) */
  accumulatedClasses?: string[];
  /** Footnote identifier — the id portion of [^id] or [^id]: text */
  footnoteId?: string;
  /** Footnote definition text — the content after [^id]: */
  footnoteText?: string;
  /** Raw text content for inline code spans (`...`) and fenced code blocks (```...```) */
  codeContent?: string;
  /** Language tag from fenced code blocks (e.g. 'javascript' from ```javascript) */
  codeLanguage?: string;
  /** #907: inline-style variant — css | sup | sub | strike | class (#938) */
  inlineVariant?: 'css' | 'sup' | 'sub' | 'strike' | 'class';
  /** #907: raw CSS declarations for inline-style variant 'css' (parenthesis body) */
  cssRaw?: string;
  /** #938: space-separated class list for inline-style variant 'class' */
  classNames?: string;
}

/** Configuration manager interface for type safety */
interface ConfigurationManagerInterface {
  getProperty<T>(key: string, defaultValue: T): T;
  isInitialized(): boolean;
}

/** Cache manager interface for type safety */
interface CacheManagerInterface {
  isInitialized(): boolean;
  region(name: string): RegionCache;
}

/** Rendering manager interface for type safety */
interface RenderingManagerInterface {
  converter?: {
    makeHtml(content: string): string;
  };
}

/** The page door, as a render of a private page asks it about links (#1457). */
interface PrivateTitleReader {
  readablePrivateTitles?(owner: string, ctx: ActorContext): Promise<Map<string, Set<string>>>;
}

/** Result of extraction */
export interface ExtractionResult {
  /** Sanitized content with placeholders */
  sanitized: string;
  /** Extracted JSPWiki elements */
  jspwikiElements: ExtractedElement[];
  /** Unique UUID for this extraction */
  uuid: string;
}

/** Parser metrics */
export interface ParserMetrics {
  /** Number of parses performed */
  parseCount: number;
  /** Total parse time in milliseconds */
  totalParseTime: number;
  /** Number of errors */
  errorCount: number;
  /** Number of cache hits */
  cacheHits: number;
  /** Number of cache misses */
  cacheMisses: number;
  /** Cache metrics by strategy */
  cacheMetrics: Map<string, CacheMetrics>;
}

/** Cache metrics for a strategy */
export interface CacheMetrics {
  /** Number of cache hits */
  hits: number;
  /** Number of cache misses */
  misses: number;
  /** Number of cache sets */
  sets: number;
}

/** Performance monitor state */
export interface PerformanceMonitor {
  /** Performance alerts */
  alerts: PerformanceAlert[];
  /** Last check timestamp */
  lastCheck: number;
  /** Check interval in milliseconds */
  checkInterval: number;
  /** Recent parse times */
  recentParseTimes: ParseTimeEntry[];
  /** Recent error rates */
  recentErrorRates: number[];
  /** Maximum recent entries to keep */
  maxRecentEntries: number;
  /** The kept checks (#2468); null when no folder is configured */
  history: ParserPerformanceHistory | null;
  /** The counters as they stood at the last check, so each check sees only its own minute (#2468) */
  lastCounts: { parse: number; hits: number; misses: number; errors: number };
  /** For each limit, when it was crossed; null while it is kept (#2468) */
  overSince: Record<PerformanceLimit, number | null>;
}

/** How long a page building report is reused, in milliseconds (#2468). */
const REPORT_CACHE_MS = 60_000;

/** The three limits the once-a-minute check holds the parser to. */
export type PerformanceLimit = 'SLOW_PARSING' | 'LOW_CACHE_HIT_RATIO' | 'HIGH_ERROR_RATE';

/** Performance alert */
export interface PerformanceAlert {
  /** Alert type */
  type: string;
  /** Alert message */
  message: string;
  /** Timestamp */
  timestamp: string;
  /** Related metrics */
  metrics: unknown;
}

/** Parse time entry */
export interface ParseTimeEntry {
  /** Parse time in milliseconds */
  time: number;
  /** Whether this was a cache hit */
  cacheHit: boolean;
  /** Timestamp */
  timestamp: number;
}

/** Extended metrics returned by getMetrics() */
export interface ExtendedMetrics extends ParserMetrics {
  /** Average parse time */
  averageParseTime: number;
  /** Cache hit ratio */
  cacheHitRatio: number;
  /** Handler registry stats */
  handlerRegistry?: unknown;
  /** Filter chain stats */
  filterChain?: unknown;
  /** Cache strategies stats */
  cacheStrategies?: Record<string, unknown>;
  /** Performance monitoring stats */
  performance?: unknown;
}

/**
 * MarkupParser - Comprehensive markup parsing engine for JSPWiki compatibility
 *
 * ============================================================================
 * RENDERING PIPELINE (Issue #120, Issue #185):
 * ============================================================================
 *
 * **WikiDocument DOM Extraction Pipeline** (Issues #115-#120):
 * 1. Extract JSPWiki syntax before markdown parsing (extractJSPWikiSyntax())
 * 2. Create WikiDocument DOM nodes (createDOMNode())
 * 3. Parse markdown with markdown-it (makeHtml())
 * 4. Merge DOM nodes into HTML (mergeDOMNodes())
 *
 * This pipeline fixes the markdown heading bug (#110, #93) and provides
 * robust JSPWiki syntax processing without order dependencies.
 *
 * The legacy 7-phase string-based pipeline was removed in Issue #185.
 *
 * ============================================================================
 *
 * Related Issues:
 * - #185 - Remove deprecated 7-phase legacy parser pipeline
 * - #114 - WikiDocument DOM Solution (Epic)
 * - #115-#120 - Implementation Phases
 * - #110, #93 - Markdown heading bug fixes
 */

/**
 * Safely extract error message from unknown error type
 */
function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === 'string') {
    return error;
  }
  if (error && typeof error === 'object' && 'message' in error) {
    const msg = (error).message;
    if (typeof msg === 'string') {
      return msg;
    }
  }
  return 'Unknown error';
}

class MarkupParser extends BaseManager {
  /** Handler registry for syntax handlers */
  handlerRegistry: HandlerRegistry;

  /** Content filter chain */
  filterChain: FilterChain | null;

  /** Parse result cache */
  cache: RegionCache | null;

  /** Caching strategies by content type */
  cacheStrategies: Record<string, RegionCache>;

  /** Performance monitoring state */
  performanceMonitor: PerformanceMonitor | null;
  /** The last page building report and when it was made (#2468), reused for a minute. */
  private performanceReportCache: { at: number; report: Promise<PerformanceReport> } | null = null;

  /** Parser performance metrics */
  metrics: ParserMetrics;

  /** DOM-based parser for JSPWiki syntax */
  domParser: WikiDOMParser;

  /** Variable expansion handler */
  domVariableHandler: DOMVariableHandler;

  /** Plugin execution handler */
  domPluginHandler: DOMPluginHandler;

  /** Link resolution handler */
  domLinkHandler: DOMLinkHandler;

  /** Parser configuration - overrides BaseManager's generic config */
  protected declare config: MarkupParserConfig;

  /**
   * Creates a new MarkupParser instance
   */
  constructor(engine: WikiEngine) {
    super(engine);
    this.handlerRegistry = new HandlerRegistry(engine);
    // #1117: the chain is owned by FilterManager; resolved in initialize().
    this.filterChain = null;
    this.cache = null;
    this.cacheStrategies = {};
    this.performanceMonitor = null;
    this.metrics = {
      parseCount: 0,
      totalParseTime: 0,
      errorCount: 0,
      cacheHits: 0,
      cacheMisses: 0,
      cacheMetrics: new Map()
    };

    // Initialize DOM-based parser (Phase 2 migration - GitHub Issue #93)
    this.domParser = new WikiDOMParser({
      debug: false,
      throwOnError: false
    });

    // Initialize DOM-based variable handler (Phase 3 migration - GitHub Issue #93)
     
    this.domVariableHandler = new DOMVariableHandler(engine);

    // Initialize DOM-based plugin handler (Phase 4 migration - GitHub Issue #107)
     
    this.domPluginHandler = new DOMPluginHandler(engine);

    // Initialize DOM-based link handler (Phase 5 migration - GitHub Issue #108)
     
    this.domLinkHandler = new DOMLinkHandler(engine);
  }

  /**
   * Initialize the MarkupParser
   */
  async initialize(config: Partial<MarkupParserConfig> = {}): Promise<void> {
    await super.initialize(config);

    // Load configuration from ConfigurationManager
    this.loadConfiguration();

    // Initialize advanced cache integration
    await this.initializeAdvancedCaching();

    // HandlerRegistry uses default configuration
    // (config property is private, no public setter available)

    // Initialize performance monitoring
    this.initializePerformanceMonitoring();
    await this.openPerformanceHistory();

    // #1117: FilterManager owns the chain — registration, built-ins, and the
    // contributed path all live there. The parser only consumes it. Absent
    // manager (or pipeline disabled) → null chain → both process() calls in
    // the pipeline are skipped by their existing guards.
    const filterManager = this.engine.getManager('FilterManager') as
      { getFilterChain?: () => FilterChain | null } | null;
    this.filterChain = filterManager?.getFilterChain?.() ?? null;

    // Initialize DOM handlers
    await this.domVariableHandler.initialize();
    await this.domPluginHandler.initialize();
    await this.domLinkHandler.initialize();

    // Register default handlers
    await this.registerDefaultHandlers();

    logger.debug('✅ MarkupParser initialized with DOM extraction pipeline');
    logger.debug(`⚙️  Configuration loaded: ${this.config.enabled ? 'enabled' : 'disabled'}`);
    logger.debug(`🗄️  Cache strategies: ${Object.keys(this.cacheStrategies).join(', ')}`);
  }

  /**
   * Check if MarkupParser is initialized (required for RenderingManager integration)
   * @returns {boolean} - True if initialized
   */
  isInitialized(): boolean {
    // #1117: the filter chain is no longer required — it belongs to
    // FilterManager, and a parser without one still parses (filtering off).
    return !!(this.initialized && this.config && this.handlerRegistry);
  }

  /**
   * Register default syntax handlers based on configuration
   */
  async registerDefaultHandlers(): Promise<void> {
    if (!this.config.enabled) {
      return;
    }

    // NOTE: EscapedSyntaxHandler and VariableSyntaxHandler removed in favor of DOM-based parsing
    // See Issue #110 - JSPWiki Variable Syntax
    // The DOM parser (Phase 0) handles escaping and variables without regex interference

    // Register JSPWikiPreprocessor (Phase 1) - processes %%.../%% blocks and tables BEFORE markdown
    const jspwikiPreprocessor = new JSPWikiPreprocessor(this.engine);

    try {
      await this.registerHandler(jspwikiPreprocessor);
      logger.debug('📋 JSPWikiPreprocessor registered successfully (Phase 1)');
    } catch (error) {
      logger.warn('⚠️  Failed to register JSPWikiPreprocessor:', getErrorMessage(error));
    }

    // Register PluginSyntaxHandler if enabled
    if (this.config.handlers.plugin.enabled) {
      const pluginHandler = new PluginSyntaxHandler(this.engine);
      pluginHandler.priority = this.config.handlers.plugin.priority;

      try {
        await this.registerHandler(pluginHandler);
        logger.debug(`🔌 PluginSyntaxHandler registered (priority: ${pluginHandler.priority})`);
      } catch (error) {
        logger.warn('⚠️  Failed to register PluginSyntaxHandler:', getErrorMessage(error));
      }
    }

    // Register WikiTagHandler if enabled
    if (this.config.handlers.wikitag.enabled) {
      const wikiTagHandler = new WikiTagHandler(this.engine);
      wikiTagHandler.priority = this.config.handlers.wikitag.priority;

      try {
        await this.registerHandler(wikiTagHandler);
        logger.debug(`🏷️  WikiTagHandler registered (priority: ${wikiTagHandler.priority})`);
      } catch (error) {
        logger.warn('⚠️  Failed to register WikiTagHandler:', getErrorMessage(error));
      }
    }

    // Register WikiFormHandler if enabled
    if (this.config.handlers.form.enabled) {
      const wikiFormHandler = new WikiFormHandler(this.engine);
      wikiFormHandler.priority = this.config.handlers.form.priority;

      try {
        await this.registerHandler(wikiFormHandler);
        logger.debug(`📝 WikiFormHandler registered (priority: ${wikiFormHandler.priority})`);
      } catch (error) {
        logger.warn('⚠️  Failed to register WikiFormHandler:', getErrorMessage(error));
      }
    }

    // InterWikiLinkHandler is now replaced by unified LinkParserHandler
    // Registration moved to after WikiStyleHandler for optimal priority

    // AttachmentHandler was retired (#1231). Every `[{ATTACH …}]` form is
    // extracted into a placeholder by JSPWikiPreprocessor (95) before Phase
    // 2.6 reaches a handler at 75, and AttachPlugin (#274) renders all of
    // them — the handler's permission check and thumbnail write path were
    // unreachable, which is how they hid a fabricated principal (#1181).

    // WikiStyleHandler and WikiTableHandler are DEPRECATED
    // Replaced by JSPWikiPreprocessor which runs in Phase 1 (before markdown)
    // This ensures table headers stay together and aren't wrapped in <p> tags
    //
    // Old registration code kept for reference (disabled):
    // if (this.config.handlers.style.enabled) {
    //   const WikiStyleHandler = require('./handlers/WikiStyleHandler');
    //   const styleHandler = new WikiStyleHandler(this.engine);
    //   await this.registerHandler(styleHandler);
    // }
    // const WikiTableHandler = require('./handlers/WikiTableHandler');
    // const tableHandler = new WikiTableHandler(this.engine);
    // await this.registerHandler(tableHandler);

    // Register LinkParserHandler (unified link processing replacing WikiLinkHandler + InterWikiLinkHandler)
    const linkParserHandler = new LinkParserHandler(this.engine);

    try {
      await this.registerHandler(linkParserHandler);
      logger.debug('🔗 LinkParserHandler registered successfully (unified link processing for all link types)');
    } catch (error) {
      logger.warn('⚠️  Failed to register LinkParserHandler - CRITICAL ISSUE:', getErrorMessage(error));
    }

    const handlerCount = this.getHandlers().length;
    logger.debug(`🎯 Registered ${handlerCount} syntax handlers total`);
    
    if (handlerCount > 0) {
      const handlerNames = this.getHandlers().map(h => (h as { handlerId: string }).handlerId).join(', ');
      logger.debug(`📋 Active handlers: ${handlerNames}`);
    }
  }

  /**
   * Load configuration from ConfigurationManager
   */
  loadConfiguration(): void {
    const configManager = this.engine.getManager<ConfigurationManagerInterface>('ConfigurationManager');
    
    // Default configuration
    this.config = {
      enabled: true,
      caching: true,
      cacheTTL: 300,
      handlerRegistry: {
        maxHandlers: 100,
        allowDuplicatePriorities: true,
        enableDependencyResolution: true,
        enableConflictDetection: true,
        defaultTimeout: 5000
      },
      handlers: {
        plugin: { enabled: true, priority: 90 },
        wikitag: { enabled: true, priority: 95 },
        form: { enabled: true, priority: 85 },
        interwiki: { enabled: true, priority: 80 },
        style: { enabled: true, priority: 70 },
        wikilink: { enabled: true, priority: 50 }, // ESSENTIAL for basic functionality
        search: { enabled: true, priority: 65 },
        rss: { enabled: true, priority: 60 }
      },
      // #1117: filter configuration moved to FilterManager with the chain.
      cache: {
        parseResults: { enabled: true, ttl: 300, maxSize: 1000 },
        metricsEnabled: true
      },
      performance: {
        monitoring: true,
        alertThresholds: {
          parseTime: 100, // ms
          cacheHitRatio: 0.2, // 20%
          errorRate: 0.05, // 5%
          minCacheSamples: 50 // Minimum cache operations before alerting
        }
      },
      emoji: { enabled: true }
    };

    // Load from configuration manager if available
    if (configManager) {
      try {
        this.config.enabled = configManager.getProperty('ngdpbase.markup.enabled', this.config.enabled);
        this.config.caching = configManager.getProperty('ngdpbase.markup.caching', this.config.caching);
        this.config.cacheTTL = configManager.getProperty('ngdpbase.markup.cache-ttl', this.config.cacheTTL);
        // Propagate global cache-ttl as the parse-results TTL default;
        // the strategy-specific key (read below) overrides it.
        this.config.cache.parseResults.ttl = this.config.cacheTTL;

        // Handler registry configuration
        this.config.handlerRegistry.maxHandlers = configManager.getProperty('ngdpbase.markup.handler-registry.max-handlers', this.config.handlerRegistry.maxHandlers);
        this.config.handlerRegistry.allowDuplicatePriorities = configManager.getProperty('ngdpbase.markup.handler-registry.allow-duplicate-priorities', this.config.handlerRegistry.allowDuplicatePriorities);
        this.config.handlerRegistry.enableDependencyResolution = configManager.getProperty('ngdpbase.markup.handler-registry.enable-dependency-resolution', this.config.handlerRegistry.enableDependencyResolution);
        this.config.handlerRegistry.enableConflictDetection = configManager.getProperty('ngdpbase.markup.handler-registry.enable-conflict-detection', this.config.handlerRegistry.enableConflictDetection);
        this.config.handlerRegistry.defaultTimeout = configManager.getProperty('ngdpbase.markup.handler-registry.default-timeout', this.config.handlerRegistry.defaultTimeout);
        
        // Individual handler configuration
        for (const handlerName of Object.keys(this.config.handlers)) {
          const handler = this.config.handlers[handlerName];
          handler.enabled = configManager.getProperty(`ngdpbase.markup.handlers.${handlerName}.enabled`, handler.enabled);
          handler.priority = configManager.getProperty(`ngdpbase.markup.handlers.${handlerName}.priority`, handler.priority);
        }
        
        // Advanced cache configuration
        this.config.cache.parseResults.enabled = configManager.getProperty('ngdpbase.markup.cache.parse-results.enabled', this.config.cache.parseResults.enabled);
        this.config.cache.parseResults.ttl = configManager.getProperty('ngdpbase.markup.cache.parse-results.ttl', this.config.cache.parseResults.ttl);
        this.config.cache.parseResults.maxSize = configManager.getProperty('ngdpbase.markup.cache.parse-results.max-size', this.config.cache.parseResults.maxSize);
        this.config.cache.metricsEnabled = configManager.getProperty('ngdpbase.markup.cache.metrics-enabled', this.config.cache.metricsEnabled);
        
        // Performance monitoring configuration
        this.config.performance.monitoring = configManager.getProperty('ngdpbase.markup.performance.monitoring', this.config.performance.monitoring);
        this.config.performance.alertThresholds.parseTime = configManager.getProperty('ngdpbase.markup.performance.alert-thresholds.parse-time', this.config.performance.alertThresholds.parseTime);
        this.config.performance.alertThresholds.cacheHitRatio = configManager.getProperty('ngdpbase.markup.performance.alert-thresholds.cache-hit-ratio', this.config.performance.alertThresholds.cacheHitRatio);
        this.config.performance.alertThresholds.errorRate = configManager.getProperty('ngdpbase.markup.performance.alert-thresholds.error-rate', this.config.performance.alertThresholds.errorRate);
        this.config.performance.alertThresholds.minCacheSamples = configManager.getProperty('ngdpbase.markup.performance.alert-thresholds.min-cache-samples', this.config.performance.alertThresholds.minCacheSamples);

        // Emoji shortcode conversion
        this.config.emoji = { enabled: configManager.getProperty('ngdpbase.markup.emoji.enabled', true) };

      } catch (err) {
        logger.warn('⚠️  Failed to load MarkupParser config from ConfigurationManager, using defaults:', getErrorMessage(err));
      }
    }
  }

  /**
   * Configure handler registry with loaded configuration
   * NOTE: Removed - HandlerRegistry.config is private, no public setter available.
   * HandlerRegistry uses default configuration which is sufficient.
   */
  // configureHandlerRegistry() {
  //   // Apply configuration to handler registry
  //   this.handlerRegistry.config = {
  //     ...this.handlerRegistry.config,
  //     ...this.config.handlerRegistry
  //   };
  // }

  /**
   * Initialize advanced caching integration with multiple cache strategies
   */
  async initializeAdvancedCaching(): Promise<void> {
    if (!this.config.caching) {
      logger.debug('🗄️  MarkupParser caching disabled by configuration');
      return;
    }
    
    const cacheManager = this.engine.getManager<CacheManagerInterface>('CacheManager');
    if (!cacheManager || !cacheManager.isInitialized()) {
      logger.warn('⚠️  CacheManager not available, parsing will not be cached');
      return;
    }

    // Initialize multiple cache strategies
    this.cacheStrategies = {};

    // Parse Results Cache - Full content parsing results
    if (this.config.cache.parseResults.enabled) {
      this.cacheStrategies.parseResults = cacheManager.region('MarkupParser-ParseResults');
      this.metrics.cacheMetrics.set('parseResults', { hits: 0, misses: 0, sets: 0 });
    }

    // No handler-results, patterns or variables regions (#1751): the parse-results
    // region is the one page cache.

    // Set legacy cache reference for backward compatibility
    this.cache = this.cacheStrategies.parseResults || null;

    const strategiesCount = Object.keys(this.cacheStrategies).length;
    logger.debug(`🗄️  MarkupParser advanced caching initialized with ${strategiesCount} strategies`);
    logger.debug(`📊 Cache TTL: parse=${this.config.cache.parseResults.ttl}s`);
  }

  /**
   * Initialize performance monitoring system
   */
  initializePerformanceMonitoring(): void {
    if (!this.config.performance.monitoring) {
      return;
    }

    this.performanceMonitor = {
      alerts: [],
      lastCheck: Date.now(),
      checkInterval: 60000, // 1 minute
      
      // Performance tracking
      recentParseTimes: [],
      recentErrorRates: [],
      maxRecentEntries: 100,
      history: null,
      lastCounts: { parse: 0, hits: 0, misses: 0, errors: 0 },
      overSince: { SLOW_PARSING: null, LOW_CACHE_HIT_RATIO: null, HIGH_ERROR_RATE: null }
    };

    logger.debug('📊 Performance monitoring initialized with alert thresholds:', this.config.performance.alertThresholds);
  }

  /**
   * Open the page building history (#2468): `ngdpbase.markup.performance.history.dir`.
   * Without a ConfigurationManager that resolves data paths there is no folder to
   * keep it in, and the checks run as before, unrecorded.
   */
  private async openPerformanceHistory(): Promise<void> {
    if (!this.performanceMonitor) {
      return;
    }
    const configManager = this.engine.getManager<{ getResolvedDataPath?(key: string, fallback: string): string }>('ConfigurationManager');
    const dir = configManager?.getResolvedDataPath?.('ngdpbase.markup.performance.history.dir', './data/parser-performance');
    if (!dir) {
      return;
    }
    const history = new ParserPerformanceHistory(dir);
    if (!(await history.open())) {
      return; // no folder to keep checks in: not recording, and the old notifications stay where they are
    }
    this.performanceMonitor.history = history;

    // #2468: the old "MarkupParser Performance Alert" notifications: keep their numbers, then delete them.
    const notifications = this.engine.getManager<Partial<LegacyAlertSource>>('NotificationManager');
    if (typeof notifications?.getAllNotifications === 'function' && typeof notifications.removeByTitles === 'function') {
      await importLegacyAlerts(dir, notifications as LegacyAlertSource, Date.now());
    }
  }

  /**
   * What the "Page building speed" admin page shows (#2468): the kept checks summed up for the last
   * hour, 24 hours, 7 days and 30 days, the numbers of the old over-limit alerts, and the limits the
   * checks are held to. With no folder to keep the checks in (none set, or it could not be made),
   * `recording` is false and there is nothing to sum up. Reading 30 days of files is the costly part,
   * so a report is reused for a minute, which is as often as a check is made.
   */
  async getPerformanceReport(now: number = Date.now()): Promise<PerformanceReport> {
    const cached = this.performanceReportCache;
    if (cached && now >= cached.at && now - cached.at < REPORT_CACHE_MS) {
      return cached.report;
    }
    const report = this.buildPerformanceReport(now);
    this.performanceReportCache = { at: now, report };
    report.catch(() => {
      if (this.performanceReportCache?.report === report) this.performanceReportCache = null;
    });
    return report;
  }

  private async buildPerformanceReport(now: number): Promise<PerformanceReport> {
    const history = this.performanceMonitor?.history ?? null;
    const limits = this.config.performance.alertThresholds;
    const samples = history ? await history.read(now - ROLLUP_WINDOWS.month) : [];
    const legacy = history ? await readLegacyAlerts(history.dir) : null;
    return {
      rollup: rollupSamples(samples, now),
      checks: countChecks(samples, now),
      legacy: legacyStats(legacy?.samples ?? [], now),
      limits: { parseTime: limits.parseTime, cacheHitRatio: limits.cacheHitRatio, errorRate: limits.errorRate },
      recording: history !== null
    };
  }

  /** The configured `ngdpbase.markup.html-policy`, read when it is needed (#1623). */
  private configuredHtmlPolicy(): unknown {
    return this.engine.getManager<{ getProperty(k: string, d?: unknown): unknown }>('ConfigurationManager')
      ?.getProperty(HTML_POLICY_KEY, null);
  }

  /**
   * Main parsing method - uses WikiDocument DOM extraction pipeline
   * @param content - Raw content to parse
   * @param context - Parsing context (page, user, etc.)
   * @returns Processed HTML content
   */
  async parse(content: string, context: Record<string, unknown> = {}): Promise<string> {
    if (!content) {
      return '';
    }

    // Check if MarkupParser is enabled
    if (!this.config.enabled) {
      logger.debug('🔧 MarkupParser disabled, falling back to basic rendering');
      // Fall back to basic markdown conversion
      const renderingManager = this.engine.getManager<RenderingManagerInterface>('RenderingManager');
      if (renderingManager && renderingManager.converter) {
        return renderingManager.converter.makeHtml(content);
      }
      return filterAuthorHtml(content, asHtmlPolicy(this.configuredHtmlPolicy()));
    }

    const startTime = Date.now();
    this.metrics.parseCount++;

    try {
      logger.debug('🔄 Using WikiDocument DOM extraction pipeline');

      // #1423: the parse cache is one map every reader of this process shares,
      // and an entry outlives the session that made it. A sealed page's HTML
      // would therefore stay in memory after its owner logs out, which is the
      // one thing an encrypted store promises not to do. Same rule as #1419:
      // a page that does not resolve for the anonymous subject is not cacheable.
      const cacheable = this.isSharedIndexable(context);

      // #1751: read-through. A cached page is served while the data its
      // plugins read is unchanged; a manager's bump re-renders it, and a
      // volatile plugin keeps it out of the cache.
      const cacheKey = this.generateCacheKey(content, context);
      const parseResults = cacheable ? this.cacheStrategies.parseResults : null;
      if (parseResults) {
        // #2579: an Insert or include renders in a parse of its own, handed the
        // enclosing render's dependencies; a volatile render here makes that one volatile too.
        const enclosing = context.cacheDependencies instanceof CacheDependencies ? context.cacheDependencies : null;
        let hit = false;
        const html = await parseResults.getOrSetVersioned(
          cacheKey,
          async (deps) => {
            for (const topic of BASE_RENDER_TOPICS) deps.dependsOn(topic);
            const rendered = await this.renderUncached(content, { ...context, cacheDependencies: deps }, startTime);
            if (deps.isVolatile()) enclosing?.markVolatile();
            return rendered;
          },
          {
            ttl: this.config.cache.parseResults.ttl,
            enclosing, // #2712: the enclosing render depends on what this one read
            onResult: (fromCache) => { hit = fromCache; }
          }
        );
        this.updateCacheMetrics('parseResults', hit ? 'hit' : 'miss');
        if (hit) {
          this.metrics.cacheHits++;
          this.updatePerformanceMetrics(Date.now() - startTime, true);
          logger.debug(`✅ Cache hit for extraction pipeline (${Date.now() - startTime}ms)`);
        } else {
          this.metrics.cacheMisses++;
          this.updateCacheMetrics('parseResults', 'set');
        }
        return html;
      }
      // #2580: an uncacheable render (a private page, #1423) inside a shared host
      // would leave the host cached with this body in it; it makes the host volatile.
      if (!cacheable && context.cacheDependencies instanceof CacheDependencies) {
        context.cacheDependencies.markVolatile();
      }
      return await this.renderUncached(content, context, startTime);
    } catch (error) {
      logger.error('❌ Extraction pipeline error:', error);
      this.metrics.errorCount++;

      // Return original content on critical failure — held to the HTML policy,
      // because this is author source reaching the page without markdown-it (#1623).
      return filterAuthorHtml(content, asHtmlPolicy(this.configuredHtmlPolicy()));
    }
  }

  /**
   * Render without the page cache: expand the template variables, run the
   * extraction pipeline, record the timing. #1751 split this out of parse()
   * so the read-through calls it; parse() still owns the error fallback.
   */
  private async renderUncached(content: string, context: Record<string, unknown>, startTime: number): Promise<string> {
    // Expand ${pagename} / ${username} context variables before DOM extraction.
    // These are template-style variables (not JSPWiki [{$var}] syntax) that are
    // replaced with values from the parse context. Code blocks are protected by
    // the extraction pipeline; variables in code blocks will not be expanded.
    //
    // Context may arrive nested (view path: { pageContext: { pageName, ... }, engine })
    // or flat (preview path: { pageName, userName, ... }). Normalize before reading.
    const pageCtxData = ((context.pageContext ?? context) as Record<string, unknown>);
    const resolvedPageName = (pageCtxData.pageName ?? context.pageName) as string | undefined;
    const resolvedUserCtx = (pageCtxData.userContext ?? context.userContext) as Record<string, unknown> | undefined;
    const resolvedUserName = (resolvedUserCtx?.username ?? resolvedUserCtx?.userName ?? pageCtxData.userName ?? context.userName) as string | undefined;
    if (resolvedPageName !== undefined) {
      content = content.replace(/\$\{pagename\}/gi, String(resolvedPageName));
      // ${pageslug} — the current page's slug (keyword/URL form). Bridges the
      // name-vs-slug gap: keywords follow slug convention ("2026-trip-west")
      // while ${pagename} yields the display name ("2026 trip west"), so
      // self-scoping plugins like [{Search user-keywords='${pageslug}'}] and
      // [{MediaPlugin keyword='${pageslug}'}] match. Authoritative (stored
      // slug) with generateSlug fallback; only looked up when the token is
      // actually present (hot path).
      if (/\$\{pageslug\}/i.test(content)) {
        let slug = '';
        try {
          const pm = this.engine.getManager<{ getPageMetadata?: (id: string) => Promise<{ slug?: string } | null> }>('PageManager');
          const meta = pm?.getPageMetadata ? await pm.getPageMetadata(String(resolvedPageName)) : null;
          if (meta?.slug) slug = meta.slug;
        } catch { /* fall through to derived slug */ }
        if (!slug) {
          const vm = this.engine.getManager<{ generateSlug?: (t: string) => string }>('ValidationManager');
          slug = vm?.generateSlug
            ? vm.generateSlug(String(resolvedPageName))
            : String(resolvedPageName).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
        }
        content = content.replace(/\$\{pageslug\}/gi, slug);
      }
    }
    if (resolvedUserName !== undefined) {
      content = content.replace(/\$\{username\}/gi, String(resolvedUserName));
    }

    // Parse using extraction pipeline
    const result = await this.parseWithDOMExtraction(content, context);


    // Update metrics
    const processingTime = Date.now() - startTime;
    this.metrics.totalParseTime += processingTime;
    this.updatePerformanceMetrics(processingTime, false);

    logger.debug(`✅ Extraction pipeline completed (${processingTime}ms)`);

    // Warn if parse time is slow
    if (processingTime > 100) {
      const slowPageCtx = ((context.pageContext ?? context) as Record<string, unknown>);
      const rawPageName = slowPageCtx.pageName ?? context.pageName;
      const slowPageName = typeof rawPageName === 'string' ? rawPageName : 'unknown';
      logger.warn(`⚠️  Slow parse: ${processingTime}ms for page ${slowPageName}`);
    }

    return result;
  }

  /**
   * Register a syntax handler
   * @param handler - Handler instance
   * @param options - Registration options
   * @returns True if registration successful
   */
  async registerHandler(handler: BaseSyntaxHandler, options: Record<string, unknown> = {}): Promise<boolean> {
    // Check if handler type is enabled in configuration
    const handlerType = this.getHandlerTypeFromId(handler.handlerId);
    if (handlerType && this.config.handlers[handlerType] && !this.config.handlers[handlerType].enabled) {
      logger.debug(`🔧 Handler ${handler.handlerId} disabled by configuration, skipping registration`);
      return false;
    }
    
    return await this.handlerRegistry.registerHandler(handler, options);
  }

  /**
   * Get handler type from handler ID for configuration lookup (modular mapping)
   * @param handlerId - Handler ID
   * @returns Handler type or null
   */
  getHandlerTypeFromId(handlerId: string): string | null {
    const typeMap: Record<string, string> = {
      // Phase 2 handlers
      'PluginSyntaxHandler': 'plugin',
      'WikiTagHandler': 'wikitag',
      'WikiFormHandler': 'form',

      // Phase 3 handlers (advanced) — AttachmentHandler retired (#1231)
      'WikiStyleHandler': 'style',
      'LinkParserHandler': 'linkparser', // Unified handler replacing both WikiLinkHandler and InterWikiLinkHandler
      'SearchPluginHandler': 'search',
      'RSSHandler': 'rss',
      
      // Future Phase 4 handlers (filters)
      'SpamFilterHandler': 'filter-spam',
      'SecurityFilterHandler': 'filter-security',
      'ValidationFilterHandler': 'filter-validation'
    };
    
    return typeMap[handlerId] || null;
  }

  /**
   * Get configuration for a specific handler type
   * @param handlerType - Handler type (plugin, wikitag, etc.)
   * @returns Handler configuration
   */
  getHandlerConfig(handlerType: string): HandlerConfig {
    return this.config.handlers[handlerType] || { enabled: true, priority: 100 };
  }

  /**
   * Unregister a syntax handler
   * @param handlerId - Handler identifier
   * @returns True if unregistration successful
   */
  async unregisterHandler(handlerId: string): Promise<boolean> {
    return await this.handlerRegistry.unregisterHandler(handlerId);
  }

  /**
   * Get handler by ID
   * @param handlerId - Handler identifier
   * @returns Handler or null if not found
   */
  getHandler(handlerId: string): unknown {
    return this.handlerRegistry.getHandler(handlerId);
  }

  /**
   * Get all handlers sorted by priority
   * @param enabledOnly - Only return enabled handlers
   * @returns Handlers sorted by priority
   */
  getHandlers(enabledOnly = true): unknown[] {
    return this.handlerRegistry.getHandlersByPriority(enabledOnly);
  }

  /**
   * Get the FilterChain (#596), which FilterManager owns (#1117).
   *
   * A delegating view kept for existing callers (the admin stats route,
   * legacy save-path lookups). New code should ask FilterManager directly.
   * Returns null when the pipeline is disabled or the manager is absent —
   * callers should treat a null chain as "validation skipped, proceed".
   *
   * @returns The FilterChain instance, or null
   */
  getFilterChain(): FilterChain | null {
    return this.filterChain;
  }

  /**
   * Enable handler by ID
   * @param handlerId - Handler identifier
   * @returns True if successful
   */
  enableHandler(handlerId: string): boolean {
    return this.handlerRegistry.enableHandler(handlerId);
  }

  /**
   * Disable handler by ID
   * @param handlerId - Handler identifier
   * @returns True if successful
   */
  disableHandler(handlerId: string): boolean {
    return this.handlerRegistry.disableHandler(handlerId);
  }

  /**
   * Generate cache key for content and context
   * @param content - Content to cache
   * @param context - Parse context
   * @returns Cache key
   */
  /**
   * #907: sanitize a raw inline-CSS declaration string against the security
   * config. Returns validated `prop: val; …` (empty when disabled or nothing
   * passes). Shared by the DOM inline-style node builder.
   *
   * Gate: `ngdpbase.style.security.allow-inline-css`. Each property must be in
   * `ngdpbase.style.security.allowed-properties`; values with `javascript:`,
   * `url(`, `expression(`, or angle brackets are dropped.
   */
  private sanitizeInlineCss(cssRaw: string): string {
    const cfg = this.engine.getManager<ConfigurationManagerInterface>('ConfigurationManager');
    const allow = cfg ? cfg.getProperty('ngdpbase.style.security.allow-inline-css', false) : false;
    if (!allow) return '';
    const allowedProps = new Set(
      String(cfg?.getProperty('ngdpbase.style.security.allowed-properties', 'color,background-color,font-weight,font-style,text-align') ?? '')
        .split(',').map(p => p.trim().toLowerCase()).filter(Boolean)
    );
    const unsafe = /javascript:|url\(|expression\(|[<>]/i;
    return cssRaw.split(';')
      .map(d => d.trim())
      .filter(Boolean)
      .map(d => {
        const idx = d.indexOf(':');
        if (idx < 0) return null;
        const prop = d.slice(0, idx).trim().toLowerCase();
        const val = d.slice(idx + 1).trim();
        if (!prop || !val || !allowedProps.has(prop) || unsafe.test(val)) return null;
        return `${prop}: ${val}`;
      })
      .filter((d): d is string => d !== null)
      .join('; ');
  }

  /**
   * #907: build a DOM node for an inline JSPWiki style — the unified path that
   * replaced the Step 0.55 string replacements. `variant` selects the wrapper
   * (`css` → `<span style>`, `sup` → `<sup>`, `sub` → `<sub>`, `strike` →
   * `<del>`); `inner` is resolved for wiki syntax via appendWikiNodes (parity
   * with block styles). For `css` with inline CSS disabled or no safe
   * declarations, the wrapper degrades to a plain `<span>` (content preserved,
   * never leaked as literal markup). Used by BOTH the top-level extraction
   * resolver and the cell/block scanner (appendWikiNodes).
   */
  private async buildInlineStyleNode(
    variant: 'css' | 'sup' | 'sub' | 'strike' | 'class',
    cssRaw: string,
    inner: string,
    context: ParseContext | undefined,
    wikiDocument: WikiDocument,
    idStart: number,
    outerId?: number,
    classNames?: string
  ): Promise<ReturnType<typeof WikiDocument.prototype.createElement>> {
    const attrs: Record<string, string> = {};
    if (outerId !== undefined) attrs['data-jspwiki-id'] = outerId.toString();
    let tag: string;
    if (variant === 'sup') tag = 'sup';
    else if (variant === 'sub') tag = 'sub';
    else if (variant === 'strike') tag = 'del';
    else if (variant === 'class') {
      // #938: class names are already constrained to [A-Za-z][\w-]* runs by the
      // extraction regex, so there is nothing injectable to escape here.
      tag = 'span';
      if (classNames) attrs['class'] = classNames;
    }
    else {
      tag = 'span';
      const style = this.sanitizeInlineCss(cssRaw);
      if (style) attrs['style'] = style;
    }
    const el = wikiDocument.createElement(tag, attrs);
    await this.appendWikiNodes(inner, el, context, wikiDocument, idStart, true);
    return el;
  }

  /**
   * Whether this parse may be cached in a map the whole process shares
   * (#1423). A page in an encrypted store resolves only through its owner's
   * unlocked session, so `PageManager.isSharedIndexable` — the same question
   * #1419 asks of the search index and the link graph — answers false for it.
   *
   * A parse with no page name behind it (a preview, a snippet, an addon
   * rendering a string) is cacheable as before: there is no page to be sealed.
   */
  private isSharedIndexable(context: ParseContextData): boolean {
    const pageCtx = (context.pageContext ?? context) as Record<string, unknown>;
    const pageName = (pageCtx.pageName ?? context.pageName) as string | undefined;
    if (!pageName) return true;
    const pageManager = this.engine?.getManager<{ isSharedIndexable?(id: string): boolean }>('PageManager');
    if (!pageManager?.isSharedIndexable) return true;
    try {
      return pageManager.isSharedIndexable(String(pageName));
    } catch {
      // A provider that cannot answer must not turn into a cache write.
      return false;
    }
  }

  /**
   * What a `[store/Title]` link on THIS page is resolved against (#1457):
   * the private titles the reader can see in the page owner's stores.
   *
   * Only on a private page. Its HTML is never cached for sharing — the same
   * `isSharedIndexable` question above is false for every private name — so
   * its links may be answered for the reader in front of them, and the owner
   * of a page that is not there gets a red link to its editor. A public page's
   * render is shared by role and keeps one appearance for everyone (operator,
   * 2026-09-23).
   *
   * One lookup per render, as the reader — the context as it arrived, never
   * rebuilt and never defaulted. With no reader, no page manager, or a lookup
   * that throws there is no answer, and every link stays neutral rather than
   * claiming a page is missing.
   */
  private async resolvePrivateLinkTitles(
    content: string,
    context: ParseContext
  ): Promise<Map<string, Set<string>> | null> {
    const owner = parsePrivatePageName(context.wikiContext.pageName)?.owner;
    if (!owner || !mayContainPrivateLink(content)) return null;

    const reader = context.wikiContext.userContext;
    const pageManager = this.engine?.getManager<PrivateTitleReader>('PageManager');
    if (!reader || !pageManager?.readablePrivateTitles) return null;

    try {
      return await pageManager.readablePrivateTitles(owner, reader);
    } catch (error) {
      // #1461: the store is not named here, and neither is any title.
      logger.warn('Could not resolve private link targets:', getErrorMessage(error));
      return null;
    }
  }

  /**
   * The username a PUBLIC page's author names, for a `[store/Title]` link on
   * it (#1457, #2097): the author is stored as an identity @id, and a vault is
   * named by its owner's username, so the @id is resolved once per parse
   * through IdentityManager. Null when a caller already said who the owner
   * is, on a private page (its name carries the owner), on a page with no
   * such link, and for an author that names no account.
   */
  private async resolveAuthorOwner(content: string, context: ParseContext): Promise<string | null> {
    const told = (context.pageContext as { pageOwner?: unknown } | undefined)?.pageOwner;
    if (typeof told === 'string' && told) return null;
    if (parsePrivatePageName(context.wikiContext.pageName) || !mayContainPrivateLink(content)) return null;
    const author = context.wikiContext.pageMetadata?.author;
    if (typeof author !== 'string' || !author.startsWith(IDENTITY_ID_PREFIX)) return null;
    const identities = this.engine?.getManager<IdentityManager>('IdentityManager');
    if (!identities) return null;
    return identities.usernameOf(systemContext(this.engine, 'resolve [vault/Title] links: the page author username (#2097)'), author);
  }

  /**
   * The viewer's effective `subject:aal` and step-up freshness, read the way the PolicyDecisionPoint reads them (#2682).
   * A `roles`, `stepUpRoles` or `signIn.factors` that is not an array counts as empty (and so not fresh), never a throw.
   */
  private signInFacts(userCtx: Record<string, unknown> | undefined): { aal: number | null; stepUpFresh: boolean | null } {
    if (!userCtx) return { aal: null, stepUpFresh: null };
    const facts = { ...aalFactsOf(userCtx), isAuthenticated: userCtx['isAuthenticated'] === true || userCtx['authenticated'] === true };
    const told = userCtx['stepUpRoles'] ?? userCtx['roles'];
    const roles = Array.isArray(told) ? (told as string[]) : [];
    const rawSignIn = userCtx['signIn'];
    const signIn = rawSignIn && typeof rawSignIn === 'object' && !Array.isArray((rawSignIn as { factors?: unknown }).factors) ? { ...rawSignIn, factors: [] } : rawSignIn;
    const auth = this.engine?.getManager<{ signInFresh?(signIn: unknown, roles: readonly string[], delegated: boolean, now?: number, cap?: number): boolean }>('AuthManager');
    const cap = typeof userCtx['aalCap'] === 'number' ? userCtx['aalCap'] : undefined;
    return {
      aal: effectiveAal(facts) ?? null,
      stepUpFresh: auth?.signInFresh ? auth.signInFresh(signIn, roles, Boolean(userCtx['viaToken'] || userCtx['viaShare']), undefined, cap) : null
    };
  }

  /**
   * The delegation the viewer acts under, read the way the PolicyDecisionPoint bounds a decision by it (#2719):
   * a token's id and scopes, a proxy's kind, actor, grant and scopes, a share's id and actions. All three slots
   * are kept as they are found, never collapsed into one, so a subject that carries a proxy and a token or a
   * share (which `proxyCeiling` refuses) or a proxy claim of another kind cannot share an entry with a plain
   * proxy. `null` when none is set. A `scopes` or `actions` that is not an array is `null`, not an empty list.
   */
  private delegationOf(userCtx: Record<string, unknown> | undefined): { token: unknown; proxy: unknown; share: unknown } | null {
    if (!userCtx) return null;
    const claim = (value: unknown): Record<string, unknown> | null =>
      value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
    const list = (value: unknown): string[] | null => (Array.isArray(value) ? value.map(String).sort() : null);
    const slot = (value: unknown, pick: (c: Record<string, unknown>) => Record<string, unknown>): unknown => {
      if (!value) return null;
      const c = claim(value);
      return c ? pick(c) : { malformed: true };
    };
    const token = slot(userCtx['viaToken'], c => ({ id: c['id'] ?? null, scopes: list(c['scopes']) }));
    const proxy = slot(userCtx['viaProxy'], c => ({ kind: c['kind'] ?? null, actor: c['actor'] ?? null, grantId: c['grantId'] ?? null, scopes: list(c['scopes']) }));
    const share = slot(userCtx['viaShare'], c => ({ id: c['id'] ?? null, actions: list(c['actions']) }));
    return token === null && proxy === null && share === null ? null : { token, proxy, share };
  }

  generateCacheKey(content: string, context: ParseContextData): string {
    const contentHash = crypto.createHash('md5').update(content).digest('hex');

    // Context may arrive nested ({ pageContext: { pageName, requestInfo } }) or flat.
    // Handle both so the cache key is correct regardless of call site.
    const pageCtx = (context.pageContext ?? context) as Record<string, unknown>;
    const requestInfo = (pageCtx.requestInfo ?? context.requestInfo) as Record<string, unknown> | undefined;
    // Include query-string params so paginated pages (?page=2) get distinct cache entries
    const query = (requestInfo?.['query'] ?? {}) as Record<string, unknown>;

    // Include user preferences that affect rendering ({$date}, {$time}, {$timestamp})
    const userCtx = (pageCtx.userContext ?? context.userContext) as Record<string, unknown> | undefined;
    const prefs = userCtx?.['preferences'] as Record<string, unknown> | undefined;

    // #1433: the viewer, resolved the same way `parse()` resolves it for
    // ${username} — `userContext.username` FIRST. The view path arrives from
    // `WikiContext.toParseOptions()`, which supplies `userContext` and never a
    // top-level `userName`, so reading `userName` alone yielded `undefined` for
    // every viewer and collapsed them onto one key. The preference fields below
    // then carried the whole separation by accident: two subjects whose
    // preferences are untouched — `admin` and anonymous on a fresh install —
    // hashed identically and shared one cached render.
    const userName = (userCtx?.['username'] ?? userCtx?.['userName'] ?? pageCtx.userName ?? context.userName);

    // #2682: what a policy condition reads about the sign-in, which `roles` does not carry:
    // `subject:aal` (the level the PDP reads) and whether the sign-in is fresh enough for a
    // `step-up: true` permission. Computed per render; never part of a shared entry across levels.
    // When the sign-in cannot be read the key is unique to this call: a render that cannot say which
    // level it was made for must not be stored where another viewer can find it.
    let signIn: { aal: number | null; stepUpFresh: boolean | null };
    let volatile: string | undefined;
    try {
      signIn = this.signInFacts(userCtx);
    } catch (error) {
      logger.warn('Parse cache key: could not read the sign-in facts, using a one-off key (#2682):', getErrorMessage(error));
      signIn = { aal: null, stepUpFresh: null };
      volatile = crypto.randomUUID();
    }

    // #2719: the token, proxy or share the viewer acts under. The PDP bounds every decision by it, so a render
    // made for the account's own session must not be served to a delegate of the account, nor one delegate's to another.
    let delegation: ReturnType<MarkupParser['delegationOf']> = null;
    try {
      delegation = this.delegationOf(userCtx);
    } catch (error) {
      logger.warn('Parse cache key: could not read the delegation, using a one-off key (#2719):', getErrorMessage(error));
      volatile = volatile ?? crypto.randomUUID();
    }

    const contextHash = crypto.createHash('md5')
      .update(JSON.stringify({
        pageName: pageCtx.pageName ?? context.pageName,
        userName,
        aal: signIn.aal,
        stepUpFresh: signIn.stepUpFresh,
        delegation,
        volatile,
        // #1751: what the viewer may see is decided by their roles, which change
        // without the username changing (a role revoked, a weaker sign-in).
        roles: Array.isArray(userCtx?.['roles']) ? [...(userCtx['roles'] as string[])].sort() : [],
        query,
        // Preferences affecting date/time variable rendering (#341)
        userLocale: (prefs?.['locale'] ?? userCtx?.['locale']),
        userTimezone: (prefs?.['timezone'] ?? userCtx?.['timezone']),
        userDateFormat: prefs?.['dateFormat'],
        userTimeFormat: prefs?.['timeFormat'],
        // Pinned pages affect LeftMenu rendering (#537)
        navPinnedPages: prefs?.['nav.pinnedPages'],
        timestamp: Math.floor(Date.now() / 300000) // 5-minute buckets
      }))
      .digest('hex');

    return `parse:${contentHash}:${contextHash}`;
  }

  /**
   * Extract style blocks using state-stack parsing for proper nesting support
   *
   * Uses JSPWiki-style state tracking:
   * - When %%class-name found: push to stack with accumulated classes from parents
   * - When /% found: pop from stack, create element with all accumulated classes
   *
   * @param content - Content to extract style blocks from
   * @param elements - Array to push extracted elements into
   * @param uuid - UUID for placeholders
   * @param startId - Starting ID for elements
   * @returns Object with processed content and next available ID
   */
  private extractStyleBlocksWithStack(
    content: string,
    elements: ExtractedElement[],
    uuid: string,
    startId: number
  ): { content: string; nextId: number } {
    const lines = content.split('\n');
    const result: string[] = [];
    const stack: Array<{
      className: string;
      startLine: number;
      contentLines: string[];
      accumulatedClasses: string[];
      /** #907: raw CSS for a block-form `%%(css)` opener (vs a class opener). */
      cssRaw?: string;
    }> = [];

    let id = startId;
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      // Check for style block opening: %%class-name (on its own line).
      // Multiple space-separated classes are allowed (e.g. %%btn btn-sm) —
      // they all land on the one wrapper element, matching how CSS utility
      // frameworks compose.
      const openMatch = line.match(STYLE_BLOCK_OPENER);
      if (openMatch) {
        const className = styleBlockClasses(openMatch[1]);
        // Calculate accumulated classes from parent blocks
        const parentClasses = stack.map(s => s.className).filter(Boolean);
        stack.push({
          className,
          startLine: i,
          contentLines: [],
          accumulatedClasses: [...parentClasses, className]
        });
        i++;
        continue;
      }

      // #907: block-form inline CSS opener — `%%(prop:val; …)` on its own line
      // wrapping following block content (e.g. `%%(font-size:.9;)` around a
      // table). Emits a styled block wrapper, symmetric with the inline form.
      const openCssMatch = line.match(/^\s*%%(\((?:[^()]|\([^()]*\))*\))[ \t]*$/);
      if (openCssMatch) {
        const parentClasses = stack.map(s => s.className).filter(Boolean);
        stack.push({
          className: '',
          startLine: i,
          contentLines: [],
          accumulatedClasses: [...parentClasses],
          cssRaw: openCssMatch[1].slice(1, -1)
        });
        i++;
        continue;
      }

      // Check for style block closing: /% or %% (on its own line)
      // JSPWiki supports both syntaxes for closing style blocks
      if (/^\s*(?:\/%|%%)\s*$/.test(line)) {
        if (stack.length > 0) {
          const block = stack.pop()!;
          const blockContent = block.contentLines.join('\n');

          // Create element with accumulated classes (all parent + this)
          elements.push({
            type: 'style',
            syntax: `%%${block.cssRaw ? `(${block.cssRaw})` : block.className}\n${blockContent}\n/%`,
            className: block.className,
            styleContent: blockContent,
            accumulatedClasses: block.accumulatedClasses,
            cssRaw: block.cssRaw, // #907: block-form inline CSS
            id: id++,
            position: block.startLine
          });

          // Create placeholder
          const placeholder = `<span data-jspwiki-placeholder="${uuid}-${id - 1}"></span>`;

          if (stack.length > 0) {
            // Nested block: add placeholder to parent's content
            stack[stack.length - 1].contentLines.push(placeholder);
          } else {
            // Top-level block: add to result
            result.push(placeholder);
          }
        }
        i++;
        continue;
      }

      // Regular content line
      if (stack.length > 0) {
        // Inside a block: accumulate content
        stack[stack.length - 1].contentLines.push(line);
      } else {
        // Outside any block: pass through
        result.push(line);
      }
      i++;
    }

    // Handle unclosed blocks (error tolerance - output as-is)
    while (stack.length > 0) {
      const block = stack.pop()!;
      // Prepend the opening tag and content to result
      result.unshift(`%%${block.cssRaw ? `(${block.cssRaw})` : block.className}`);
      result.push(...block.contentLines);
    }

    return {
      content: result.join('\n'),
      nextId: id
    };
  }

  /**
   * Extract JSPWiki-specific syntax from content for DOM-based processing
   *
   * This method implements the pre-extraction strategy from Issue #114.
   * Instead of tokenizing both markdown and JSPWiki syntax (which causes conflicts),
   * we extract ONLY JSPWiki syntax and let markdown-it handle all markdown.
   *
   * Extraction order:
   * 1. Variables: [{$username}] → __JSPWIKI_uuid_0__
   * 2. Plugins: [{TableOfContents}] → __JSPWIKI_uuid_1__
   * 3. Escaped: [[{$var}] → __JSPWIKI_uuid_2__ (stores literal [{$var}])
   * 4. Wiki links: [PageName] → __JSPWIKI_uuid_3__ (but not markdown [text](url))
   *
   * Code blocks are already protected by Phase 1 preprocessing, so JSPWiki syntax
   * inside code blocks won't be extracted.
   *
   * @param {string} content - Raw wiki content
   * @param {ParseContext} context - Parse context (for code block protection)
   * @returns {Object} - { sanitized, jspwikiElements, uuid }
   *
   * Related: #114 (WikiDocument DOM Solution), #115 (Phase 1 Implementation)
   *
   * @example
   * const input = "## Heading\n\nUser: [{$username}]";
   * const { sanitized, jspwikiElements, uuid } = parser.extractJSPWikiSyntax(input);
   * // sanitized: "## Heading\n\nUser: <span data-jspwiki-placeholder="abc123-0"></span>"
   * // jspwikiElements: [{ type: 'variable', varName: '$username', id: 0, ... }]
   * // uuid: "abc123"
   */
  extractJSPWikiSyntax(content: string, _context: Record<string, unknown> = {}): { sanitized: string; jspwikiElements: ExtractedElement[]; uuid: string } {
    const jspwikiElements: ExtractedElement[] = [];
    const uuid = crypto.randomUUID().substring(0, 8);
    let sanitized = content;
    let id = 0;

    // IMPORTANT: Extraction order matters!

    // Step 0: Extract code blocks as DOM nodes so their content is never re-parsed.
    // Both fenced code blocks and inline code spans are extracted here.
    // Using DOM nodes (textContent setter) is the only safe guarantee — restoring
    // raw content back into the text pipeline (the old __CODEBLOCK_N__ approach)
    // allowed PluginSyntaxHandler (Phase 2.6) to execute plugins inside code blocks.

    // Fenced code blocks — line-scanner instead of regex.
    // The regex approach failed on CRLF line endings (view path reads pages from disk
    // with \r\n; preview path receives \n-normalized text from the browser editor).
    // The scanner normalises line endings, finds opening/closing ``` fences reliably,
    // and pushes each block directly into the WikiDocument node pipeline as literal text.
    {
      const inputLines = sanitized.split(/\r?\n/);
      const outputLines: string[] = [];
      let li = 0;
      // #1726: an indented code block (four spaces or a tab, after a blank
      // line or at the start, outside a list) holds its lines as text, so a
      // fence or a `[link]` written in it is code, not markup.
      let prevBlank = true;
      let inList = false;
      let inFootnote = false;
      while (li < inputLines.length) {
        const here = inputLines[li];
        // A footnote body written under `[^id]:` is that footnote's, not code.
        if (prevBlank && !inList && !inFootnote && /^(?: {4}|\t)/.test(here) && here.trim() !== '') {
          const startLine = li;
          const block: string[] = [];
          while (li < inputLines.length && (inputLines[li].trim() === '' || /^(?: {4}|\t)/.test(inputLines[li]))) {
            block.push(inputLines[li]);
            li++;
          }
          // Blank lines at the end belong to what follows, not to the block.
          const trailing: string[] = [];
          while (block.length > 0 && block[block.length - 1].trim() === '') trailing.push(block.pop() as string);
          const codeContent = block.map((l) => l.replace(/^(?: {1,4}|\t)/, '')).join('\n') + '\n';
          jspwikiElements.push({
            type: 'fenced-code',
            syntax: block.join('\n'),
            codeLanguage: '',
            codeContent,
            id: id++,
            position: startLine
          });
          outputLines.push(`<span data-jspwiki-placeholder="${uuid}-${id - 1}"></span>`);
          // A blank line closes the block, so a `---` straight after it is not
          // read as the underline of a heading made of the placeholder.
          outputLines.push(...(trailing.length > 0 || li >= inputLines.length ? trailing : ['']));
          prevBlank = true;
          continue;
        }
        if (here.trim() === '') {
          prevBlank = true;
        } else {
          prevBlank = false;
          if (/^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]/.test(here)) inList = true;
          else if (!/^[ \t]/.test(here)) inList = false;
          if (/^\[\^[^\]\s]+\]:/.test(here)) inFootnote = true;
          else if (!/^[ \t]/.test(here)) inFootnote = false;
        }
        // #1335: a fence may be indented — a code block inside a list item sits
        // at the item's content indent — and may have a space before its
        // language (```` ``` text ````). Both are CommonMark. The old test,
        // /^(`{3,})(\S*)\s*$/, took only column-0 fences with the language
        // glued on; anything else fell through to the inline-code scanner
        // below, which paired the two ``` runs into ONE inline span — the
        // whole block on a single line, language name included.
        // #1726: a `~~~` fence too, and a fence opened on a list item's
        // marker line (`- ```` `), both CommonMark. Only backtick fences at a
        // line's start were taken, so the inline-code scanner below found the
        // backticks inside a `~~~` block, or the fence after a marker, and its
        // placeholder was printed into the page.
        const fenceOpen = inputLines[li].match(/^([ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?)(`{3,}|~{3,})[ \t]*([^\s`]*)(.*)$/);
        const fenceValid = fenceOpen && !(fenceOpen[2].startsWith('`') && fenceOpen[4].includes('`'));
        if (fenceOpen && fenceValid) {
          const marker = fenceOpen[1];
          // Code lines align with the list item's content, so the marker
          // counts as indent; the placeholder keeps the marker itself.
          const indent = ' '.repeat(marker.length);
          const fence = fenceOpen[2]; // the actual fence run (``` or longer, or ~~~)
          const lang = fenceOpen[3] || '';
          // A closing fence may be indented up to the opening fence's indent,
          // or 3 spaces, whichever is more — never further. That keeps an
          // example fence written inside a column-0 block (four spaces in, as
          // on FootnoteExample) from closing the block around it. It is a run
          // of the same character at least as long as the opener (#1726).
          const closeIndentMax = Math.max(3, indent.length);
          const closeRe = new RegExp(`^([ \\t]{0,${closeIndentMax}})${fence[0] === '`' ? '`' : '~'}{${fence.length},}\\s*$`);
          const contentLines: string[] = [];
          const startLine = li;
          li++;
          // Collect lines until matching closing fence (same length, no language tag)
          while (li < inputLines.length && !closeRe.test(inputLines[li])) {
            // Strip the fence's own indent from each code line, so indented
            // code is not shifted right by the list it sits in.
            const line = inputLines[li];
            let strip = 0;
            while (strip < indent.length && strip < line.length && (line[strip] === ' ' || line[strip] === '\t')) strip++;
            contentLines.push(line.slice(strip));
            li++;
          }
          if (li < inputLines.length) li++; // skip closing fence line
          const codeContent = contentLines.join('\n') + (contentLines.length > 0 ? '\n' : '');
          const syntax = `${fence}${lang}\n${codeContent}${fence}`;
          jspwikiElements.push({
            type: 'fenced-code',
            syntax,
            codeLanguage: lang,
            codeContent,
            id: id++,
            position: startLine
          });
          // Keep the fence's indent on the placeholder so an indented block
          // stays inside the list item it was written in.
          const placeholder = `<span data-jspwiki-placeholder="${uuid}-${id - 1}"></span>`;
          // Four spaces in, `~~~` would read as text; that shape never joined the quote.
          const afterQuote = marker.length < 4 && /^[ \t]*>/.test(outputLines[outputLines.length - 1] ?? '');
          if (afterQuote) {
            // #1726: a bare placeholder line after a quote is that quote's lazy
            // continuation, which pulled the block into the quote. A fence
            // ends the quote, so write the placeholder as a one-line fence;
            // placeRendered swaps the rendered block in for it.
            outputLines.push(`${marker}~~~`, `${indent}${placeholder}`, `${indent}~~~`);
          } else {
            outputLines.push(`${marker}${placeholder}`);
          }
          prevBlank = false;
        } else {
          outputLines.push(inputLines[li]);
          li++;
        }
      }
      sanitized = outputLines.join('\n');
    }

    // Step 0.4 (#2786): a body plugin, `[{Name params}]body[{/Name}]`, is one
    // plugin call that carries its body. It is lifted out here, after fenced
    // code is protected and before anything reads the body's own syntax, so
    // the body reaches the plugin as written and the plugin renders it through
    // the parser. The end tag has to be paired before Step 3 takes each
    // `[{...}]` as a call of its own.
    const bodyPairs = findBodyPluginPairs(sanitized);
    const bodyPlaceholders: string[] = [];
    for (const pair of bodyPairs) {
      const consumed = new Set<number>();
      // #3001: a fence that followed a quote was written as `~~~`, placeholder, `~~~` above so the
      // quote would end. The body wants the fence as the author wrote it, so those two lines go.
      const wrapped = new RegExp(
        `(^|\\n)([ \\t]*(?:(?:[-*+]|\\d{1,9}[.)])[ \\t]+)?)~~~\\n[ \\t]*<span data-jspwiki-placeholder="${uuid}-(\\d+)"></span>\\n[ \\t]*~~~(?=\\n|$)`, 'g');
      const body = pair.body.replace(wrapped, (whole: string, lead: string, marker: string, n: string) => {
        const lifted = jspwikiElements.find((e) => e.id === Number(n));
        if (lifted?.type !== 'fenced-code') return whole;
        consumed.add(lifted.id);
        return `${lead}${marker}${lifted.syntax}`;
      }).replace(new RegExp(`<span data-jspwiki-placeholder="${uuid}-(\\d+)"></span>`, 'g'),
        (placeholder: string, n: string) => {
          const lifted = jspwikiElements.find((e) => e.id === Number(n));
          if (!lifted) return placeholder;
          consumed.add(lifted.id);
          return lifted.syntax;
        });
      for (let i = jspwikiElements.length - 1; i >= 0; i--) {
        if (consumed.has(jspwikiElements[i].id)) jspwikiElements.splice(i, 1);
      }
      jspwikiElements.push({
        type: 'plugin',
        syntax: sanitized.slice(pair.start, pair.end),
        inner: pair.inner,
        body,
        id: id++,
        position: pair.start
      });
      bodyPlaceholders.push(`<span data-jspwiki-placeholder="${uuid}-${id - 1}"></span>`);
    }
    // Replace from the end so each pair's offsets still hold.
    for (let i = bodyPairs.length - 1; i >= 0; i--) {
      sanitized = `${sanitized.slice(0, bodyPairs[i].start)}${bodyPlaceholders[i]}${sanitized.slice(bodyPairs[i].end)}`;
    }

    // #940/#944: mask `%` inside inline code spans before ANY style extraction.
    //
    // A style run must never close on a `/%` that belongs to a code span. On
    // docs/haddock-styles this line:
    //
    //   you can use %%tip-predefinedStyles Use the `%~%style../%` markup.
    //
    // let the run swallow into the backticks and close on the `/%` *inside*
    // them. That tore the code span apart; the orphaned backtick then paired
    // with a later one, forming a <code> spanning lines, and every subsequent
    // extraction landed in that broken context — 81 unrestored placeholders
    // across the page, none of which reproduced when any single line was
    // rendered alone.
    //
    // Masking rather than extracting: code spans cannot be pulled out here,
    // because the block-style extractor below must still see raw backtick
    // pairs (table-cell content is resolved by appendWikiNodes, which needs
    // them intact). Substituting a same-length sentinel for `%` preserves
    // every offset while making the span invisible to the style patterns.
    // Restored immediately after block extraction, before backtick handling.
    //
    // Written as an escape, never as a literal NUL byte in this file: a raw NUL
    // makes grep treat MarkupParser.ts as binary and silently suppress matches.
    const CODE_PCT = '\u0000';
    sanitized = sanitized.replace(/`[^`\n]*`/g, (span) => span.replace(/%/g, CODE_PCT));

    // #907: inline styles %%(css)…/%, %%sup…/%, %%sub…/%, %%strike…/% become
    // typed `inline-style` elements resolved to DOM nodes (no more Step 0.55
    // string passes). Innermost-first loop so nesting resolves bottom-up: the
    // inner match's placeholder contains no %% or /%, so the outer matches next
    // round. Content that reaches here without a close is left untouched.
    //
    // MUST run BEFORE the block-style stack extractor: inline `%%… /%` runs
    // (e.g. per-row colour swatches inside a table) each carry their own `/%`,
    // which would otherwise be mis-paired as the closing of an enclosing
    // `%%class` block. Replacing them with placeholders first leaves the block
    // extractor a clean open/close structure.
    {
      // Paren body allows one level of nested parens so functional CSS values
      // (`url(x)`, `rgb(…)`) don't truncate extraction — they're still security-
      // stripped at node build, but the whole style extracts and safe
      // declarations survive rather than the run rendering as literal text.
      // Close syntax: `/%` or `%%` (both valid JSPWiki closers, #592). The `%%`
      // closer must NOT be another opener (`%%(`, `%%sup/sub/strike`) — that
      // disambiguation lets a nested run's inner style match first (its content
      // has no opener/closer), so nesting resolves bottom-up.
      // The `%%` closer must not itself be an opener. #938 widened what counts
      // as an opener to include bare class names, so the lookahead has to
      // exclude `%%class ` too — otherwise `%%a %%b X/%` reads the second `%%`
      // as A's closer and emits an empty `<span class="a">` followed by the
      // rest as stray text.
      const NOT_AN_OPENER = String.raw`(?!\(|sup|sub|strike|[A-Za-z][\w-]*(?:\.[A-Za-z][\w-]*)*[ \t])`;
      // After a `(css)` head the text may follow with no space: the style
      // ends at `)`, as in Apache (`%%(color:red)No%%`). It must then start on
      // the same line, or a block-form `%%(css)` opener at the end of its line
      // would be read as inline.
      const inlinePattern = new RegExp(
        String.raw`%%(\((?:[^()]|\([^()]*\))*\)|sup|sub|strike)(?:(?<=\))(?=[^\s])|[ \t]+)((?:(?!%%|\/%)[\s\S])*?)[ \t]*(?:\/%|%%${NOT_AN_OPENER})`
      );
      // #938: bare class-name runs — `%%feed-badge feed-badge--green GREEN/%`.
      // Inner content is `[^\n]` (SAME LINE ONLY), unlike the variants above.
      // That restriction is load-bearing, not cosmetic: this extractor runs
      // BEFORE extractStyleBlocksWithStack, so a multi-line inner would let a
      // *block* opener (`%%table-fit` alone on its line) match here and swallow
      // the block's closing `/%`. A block opener's `/%` is always on a later
      // line, so confining the match to one line makes that impossible.
      // No conflict the other way either: the block opener regex is anchored
      // `^\s*%%…$`, so a same-line run was never a block-opener candidate.
      // #944: the class token runs up to the FIRST space — everything after it
      // is content. Multiple classes are DOT-separated (`%%btn.btn-info.btn-xs`),
      // matching JSPWiki and what docs/haddock-styles documents.
      //
      // The original #939 form accepted space-separated classes inline
      // (`[A-Za-z][\w-]*(?:[ \t]+[A-Za-z][\w-]*)*`) and silently ate the
      // content: `%%lead Hello there/%` produced `class="lead Hello"` with only
      // "there" as the body, and `%%lead one two three four/%` swallowed three
      // words. Inline, space-separation is inherently ambiguous — nothing marks
      // where the class list ends and the content begins. Block form keeps
      // spaces because there the class list IS the whole line.
      const inlineClassPattern = new RegExp(
        String.raw`%%([A-Za-z][\w-]*(?:\.[A-Za-z][\w-]*)*)[ \t]+((?:(?!%%|\/%)[^\n])*?)[ \t]*(?:\/%|%%${NOT_AN_OPENER})`
      );
      let guard = 0;
      for (;;) {
        if (guard++ >= 5000) break;
        const mVariant = inlinePattern.exec(sanitized);
        const mClass = inlineClassPattern.exec(sanitized);
        // Earliest match wins. Nesting still resolves bottom-up regardless of
        // which pattern hits: both forbid `%%`/`/%` inside their inner group,
        // so only an innermost run can match on any given round.
        let m: RegExpExecArray;
        let isClass: boolean;
        if (mVariant && mClass) {
          isClass = mClass.index < mVariant.index;
          m = isClass ? mClass : mVariant;
        } else if (mClass) {
          isClass = true;
          m = mClass;
        } else if (mVariant) {
          isClass = false;
          m = mVariant;
        } else {
          break;
        }
        const head = m[1];
        const inner = m[2] ?? '';
        const isCss = !isClass && head.startsWith('(');
        const variant: 'css' | 'sup' | 'sub' | 'strike' | 'class' = isClass
          ? 'class'
          : (isCss ? 'css' : (head as 'sup' | 'sub' | 'strike'));
        jspwikiElements.push({
          type: 'inline-style',
          syntax: m[0],
          inlineVariant: variant,
          cssRaw: isCss ? head.slice(1, -1) : undefined,
          // #944: `btn.btn-info.btn-xs` -> `class="btn btn-info btn-xs"`.
          classNames: isClass ? head.replace(/\./g, ' ') : undefined,
          inner,
          id: id++,
          position: m.index
        });
        sanitized = sanitized.slice(0, m.index)
          + `<span data-jspwiki-placeholder="${uuid}-${id - 1}"></span>`
          + sanitized.slice(m.index + m[0].length);
      }
    }

    // Step 0.5: Extract JSPWiki style blocks %%class-name ... /%
    // MUST run before inline backtick extraction so that table cell content retains
    // raw backtick pairs — appendWikiNodes resolves them directly to <code> nodes.
    // (If backticks ran first, style block content would contain placeholder spans
    // that populateCell cannot resolve, causing them to render as literal text.)
    const styleResult = this.extractStyleBlocksWithStack(sanitized, jspwikiElements, uuid, id);
    sanitized = styleResult.content;
    id = styleResult.nextId;

    // #940/#944: un-mask the `%` characters hidden inside code spans above.
    // Both style extractors have run, so the sentinel has served its purpose
    // and the literal text must be intact before backtick handling turns these
    // spans into <code>.
    // The sweep must cover the extracted elements too, not just `sanitized`.
    // Both extractors above MOVE text out of `sanitized` into ExtractedElement
    // fields, so a masked `%` that was carried into an element's content would
    // survive every later pass and reach the browser as a raw NUL byte. That is
    // exactly what shipped in the first cut of this fix: the page rendered
    // correctly (0 leaks, all code spans intact) while emitting 40 stray NULs.
    // Un-masking is 1 char -> 1 char, so no recorded offset moves.
    const unmask = (value: string): string => value.split(CODE_PCT).join('%');
    if (sanitized.includes(CODE_PCT)) {
      sanitized = unmask(sanitized);
    }
    for (const element of jspwikiElements) {
      const fields = element as unknown as Record<string, unknown>;
      for (const [key, value] of Object.entries(fields)) {
        if (typeof value === 'string' && value.includes(CODE_PCT)) {
          fields[key] = unmask(value);
        } else if (Array.isArray(value)) {
          fields[key] = (value as unknown[]).map((item) =>
            typeof item === 'string' && item.includes(CODE_PCT) ? unmask(item) : item
          );
        }
      }
    }

    // Inline code spans — CommonMark variable-length backtick delimiters
    // (#753). A run of N backticks opens; a run of *exactly* N backticks
    // closes. Runs of any other length are content. The previous regex
    // `/`([^`]+)`/g` only handled N=1 and orphaned the leftover backticks
    // when N > 1, which then paired with downstream backticks (often inside
    // later fenced placeholders) and leaked `<span data-jspwiki-placeholder>`
    // tags into the rendered HTML.
    //
    // Runs after style block extraction so backticks inside table cells are
    // handled directly by appendWikiNodes rather than pre-converted to
    // placeholder spans.
    {
      const out: string[] = [];
      let i = 0;
      while (i < sanitized.length) {
        // #1726: an autolink is taken before a code span inside it.
        if (sanitized[i] === '<') {
          const autolink = AUTOLINK.exec(sanitized.slice(i, i + 2048));
          if (autolink) {
            out.push(autolink[0]);
            i += autolink[0].length;
            continue;
          }
        }
        if (sanitized[i] !== '`') {
          out.push(sanitized[i]);
          i++;
          continue;
        }
        // #1726: a backslash-escaped backtick is a literal one and opens nothing.
        let backslashes = 0;
        for (let b = i - 1; b >= 0 && sanitized[b] === '\\'; b--) backslashes++;
        if (backslashes % 2 === 1) {
          out.push('`');
          i++;
          continue;
        }
        // Backtick run starts at i. Measure its length.
        const openStart = i;
        while (i < sanitized.length && sanitized[i] === '`') i++;
        const openLen = i - openStart;
        // Look for a closing run of *exactly* openLen backticks.
        let scan = i;
        let closeStart = -1;
        let closeEnd = -1;
        while (scan < sanitized.length) {
          if (sanitized[scan] !== '`') {
            scan++;
            continue;
          }
          const runStart = scan;
          while (scan < sanitized.length && sanitized[scan] === '`') scan++;
          if (scan - runStart === openLen) {
            closeStart = runStart;
            closeEnd = scan;
            break;
          }
          // Different-length run: part of the content, keep scanning.
        }
        // #1726: a code span is inline; it cannot run into the next block (a
        // blank line, a list item, a quote, a heading, a setext underline),
        // which markdown-it will have parsed as its own block.
        if (closeStart !== -1 && CROSSES_BLOCK.test(sanitized.substring(i, closeStart))) closeStart = -1;
        if (closeStart === -1) {
          // No matching close — emit the opening backticks as literal text.
          out.push(sanitized.substring(openStart, i));
          continue;
        }
        // Extract content between the open and close runs. CommonMark: line
        // endings become spaces (#1726); then, if the content has both a
        // leading and trailing space and is not entirely spaces, strip one
        // space from each end.
        const rawContent = sanitized.substring(i, closeStart);
        let content = rawContent.replace(/\r?\n/g, ' ');
        if (
          content.length >= 2 &&
          content.startsWith(' ') &&
          content.endsWith(' ') &&
          /[^ ]/.test(content)
        ) {
          content = content.substring(1, content.length - 1);
        }
        const syntax = sanitized.substring(openStart, closeEnd);
        jspwikiElements.push({
          type: 'code',
          syntax,
          codeContent: content,
          id: id++,
          position: openStart
        });
        out.push(`<span data-jspwiki-placeholder="${uuid}-${id - 1}"></span>`);
        i = closeEnd;
      }
      sanitized = out.join('');
    }

    // Step 0.55 moved — see parseWithDOMExtraction() after Phase 2.5.
    // Running it here (before JSPWikiPreprocessor) caused table cell content
    // converted to <sup>/<sub> to be subsequently destroyed by escapeHtml().

    // Step 0.56: Convert JSPWiki status boxes to Bootstrap alerts
    // These are typically block-level but handled here for consistency
    sanitized = sanitized.replace(
      /%%information\s+([\s\S]*?)\s*(?:\/%|%%)/gi,
      '<div class="alert alert-info" role="alert">$1</div>'
    );
    sanitized = sanitized.replace(
      /%%warning\s+([\s\S]*?)\s*(?:\/%|%%)/gi,
      '<div class="alert alert-warning" role="alert">$1</div>'
    );
    sanitized = sanitized.replace(
      /%%error\s+([\s\S]*?)\s*(?:\/%|%%)/gi,
      '<div class="alert alert-danger" role="alert">$1</div>'
    );

    // Step 0.6: Convert JSPWiki line break syntax
    // In JSPWiki, \\ (two backslashes) forces a line break
    // Must happen after code blocks are protected so we don't break code
    // Three backslashes (\\\ ) forces a flush after images (also converts to <br>)
    sanitized = sanitized.replace(/\\\\\\/g, '<br class="wiki-clearfix">'); // \\\ = flush/clearfix
    // #1370: `\\` ending a line is one break in JSPWiki. As `<br>` it made two —
    // the page profile's `breaks: true` turns the newline into a second one.
    // A lone `\` before the newline is CommonMark's hard break: exactly one.
    sanitized = sanitized.replace(/\\\\[ \t]*(?=\r?\n)/g, '\\');
    sanitized = sanitized.replace(/\\\\/g, '<br>'); // \\ = line break

    // Step 0.7: Convert emoji shortcodes (:name:) to Unicode characters.
    // Runs after Step 0 code extraction so shortcodes inside backticks or
    // fenced blocks are already protected as UUID placeholders and won't fire.
    if (this.config?.emoji?.enabled !== false) {
      sanitized = convertEmojiShortcodes(sanitized);
    }

    // Step 1: Extract ESCAPED syntax FIRST (before anything else)
    // Matches: [[{$var}], [[{Plugin}]
    // Result: Literal [{$var}] or [{Plugin}] in output
    sanitized = sanitized.replace(/\[\[\{([^}]+)\}\]/g, (match: string, inner: string, offset: number) => {
      jspwikiElements.push({
        type: 'escaped',
        syntax: match,
        literal: `[{${inner}}]`, // What should appear in output
        id: id++,
        position: offset
      });
      return `<span data-jspwiki-placeholder="${uuid}-${id - 1}"></span>`;
    });

    // Step 2: Extract variables [{$varname}]
    // Matches: [{$username}], [{$pagename}], etc.
    // Does NOT match: [{Plugin}], [[{$escaped}] (already extracted)
    sanitized = sanitized.replace(new RegExp(`${UNESCAPED_BRACKET}\\[\\{(\\$\\w+)\\}\\]`, 'g'), (match: string, varName: string, offset: number) => {
      jspwikiElements.push({
        type: 'variable',
        syntax: match,
        varName: varName, // Includes the $
        id: id++,
        position: offset
      });
      return `<span data-jspwiki-placeholder="${uuid}-${id - 1}"></span>`;
    });

    // Step 3: Extract plugins [{PluginName params}]
    // Matches: [{TableOfContents}], [{Search query='wiki'}]
    // Does NOT match: [{$variable}] (already extracted), [{] (malformed)
    // Requires: At least one word character after [{
    sanitized = sanitized.replace(new RegExp(`${UNESCAPED_BRACKET}\\[\\{([A-Za-z]\\w*[^}]*)\\}\\]`, 'g'), (match: string, inner: string, offset: number) => {
      jspwikiElements.push({
        type: 'plugin',
        syntax: match,
        inner: inner.trim(),
        id: id++,
        position: offset
      });
      return `<span data-jspwiki-placeholder="${uuid}-${id - 1}"></span>`;
    });

    // Step 3.5: Extract single-line footnote definitions [^id]: text
    // Must run BEFORE Step 4 so the [^id] on a definition line is not extracted
    // as a footnote-ref, leaving a dangling ": text" in the content.
    sanitized = sanitized.replace(/^\[\^([^\]\s]+)\]:\s*(.+)$/mg,
      (match: string, fnId: string, fnText: string, offset: number) => {
        jspwikiElements.push({
          type: 'footnote-def',
          syntax: match,
          footnoteId: fnId,
          footnoteText: fnText,
          id: id++,
          position: offset
        });
        return `<span data-jspwiki-placeholder="${uuid}-${id - 1}"></span>`;
      }
    );

    // Step 3.6: Extract multi-paragraph footnote definitions [^id]: \n    continuation
    sanitized = sanitized.replace(
      /^\[\^([\d\w-]+)\]:\s*((\n+(\s{2,4}|\t).+)+)$/mg,
      (match: string, fnId: string, fnText: string, _a: string, _b: string, offset: number) => {
        jspwikiElements.push({
          type: 'footnote-def',
          syntax: match,
          footnoteId: fnId,
          footnoteText: fnText.trim(),
          id: id++,
          position: offset
        });
        return `<span data-jspwiki-placeholder="${uuid}-${id - 1}"></span>`;
      }
    );

    // Step 4: Universal bracket scanner — extract ALL [content] not followed by (
    // Classification is done on the inner content AFTER extraction, not during matching.
    //   inner starts with [  → escaped literal  [[PageName] → literal [PageName]
    //   inner starts with ^  → footnote-ref     [^1]        → <a href="#footnote-1">
    //   inner is blank       → pass through     [ ]         → task-list checkbox
    //   otherwise            → wiki link        [PageName], [Display|Target]
    // #1708: brackets inside a Markdown link's text are that text, for markdown-it.
    const markdownLinkText = markdownLinkTextRanges(sanitized);
    sanitized = sanitized.replace(new RegExp(`${UNESCAPED_BRACKET}${NOT_TASK_MARKER}${NOT_ALERT_MARKER}\\[((?:[^\\]\\n]|\\n(?![ \\t]*\\n))*)\\](?!\\()`, 'g'),
      (match: string, inner: string, offset: number) => {
        if (insideMarkdownLinkText(markdownLinkText, offset)) return match;

        // Pass through blank brackets (task-list checkboxes [ ])
        if (inner.trim() === '') return match;

        // Pass through malformed JSPWiki syntax [{...  (no closing }])
        // Steps 2 and 3 already consumed valid [{$var}] and [{Plugin}]; anything
        // starting with { here is malformed and should be left as literal text.
        if (inner.startsWith('{')) return match;

        if (inner.startsWith('[')) {
          // [[text] → escaped literal [text]. #1726: anything already lifted
          // out of the text (a plugin, a variable, code) is put back as it
          // was written; its placeholder is not literal text.
          const restored = inner.replace(new RegExp(`<span data-jspwiki-placeholder="${uuid}-(\\d+)"></span>`, 'g'),
            (placeholder: string, n: string) => jspwikiElements.find((e) => e.id === Number(n))?.syntax ?? placeholder);
          jspwikiElements.push({
            type: 'escaped',
            syntax: match,
            literal: restored + ']',  // inner is "[text", restore the closing ]
            id: id++,
            position: offset
          });
        } else if (inner.startsWith('^')) {
          // [^id] → footnote reference
          jspwikiElements.push({
            type: 'footnote-ref',
            syntax: match,
            footnoteId: inner.slice(1),  // drop leading ^
            id: id++,
            position: offset
          });
        } else {
          // Wiki link: [PageName] or [Display|Target]
          jspwikiElements.push({
            type: 'link',
            syntax: match,
            target: inner.trim(),
            id: id++,
            position: offset
          });
        }
        return `<span data-jspwiki-placeholder="${uuid}-${id - 1}"></span>`;
      }
    );

    return {
      sanitized,      // Content with JSPWiki syntax replaced by placeholders
      jspwikiElements, // Array of extracted elements with metadata
      uuid            // Unique identifier for this extraction (prevents collisions)
    };
  }

  /**
   * Creates a text node for escaped JSPWiki syntax
   *
   * This is a helper method for Phase 2 DOM node creation (Issue #116).
   * Escaped syntax like [[{$var}]] should render as literal text [{$var}].
   *
   * @param element - Extracted escaped element
   * @param wikiDocument - WikiDocument to create node in
   * @returns DOM node containing the escaped literal text
   *
   * @example
   * const element = { type: 'escaped', literal: '[{$username}]', id: 0, ... };
   * const node = createTextNodeForEscaped(element, wikiDoc);
   * // Returns: <span class="wiki-escaped" data-jspwiki-id="0">[{$username}]</span>
   */
  createTextNodeForEscaped(element: ExtractedElement, wikiDocument: WikiDocument): unknown {
    // Create a span element to maintain consistency with other handlers
    // (all handlers return elements with data-jspwiki-id for merge phase)
    const node = wikiDocument.createElement('span', {
      'class': 'wiki-escaped',
      'data-jspwiki-id': element.id.toString()
    });

    // Set the literal text content (already extracted in element.literal)
    node.textContent = element.literal ?? '';

    return node;
  }

  /**
   * #1368: when `node`'s only content is one `<p>`, replace the `<p>` with its
   * children. Leaves anything else — several paragraphs, a list, text beside
   * the paragraph — as it is.
   */
  private static unwrapSoleParagraph(node: ReturnType<typeof WikiDocument.prototype.createElement>): void {
    const children = Array.from(node.childNodes as ArrayLike<LinkedomNode>)
      .filter((c) => !(c.nodeType === 3 && !(c.textContent ?? '').trim()));
    const only = children[0] as LinkedomElement | undefined;
    if (children.length !== 1 || only?.nodeType !== 1 || only.tagName?.toLowerCase() !== 'p') return;
    while (only.firstChild) node.insertBefore(only.firstChild, only);
    only.remove();
    for (const c of Array.from(node.childNodes as ArrayLike<LinkedomNode>)) {
      if (c.nodeType === 3 && !(c.textContent ?? '').trim()) node.removeChild(c);
    }
  }

  /**
   * Creates a DOM node from a JSPWiki style block (%%class-name ... /%)
   *
   * This handles table-related style classes (table-striped, sortable, etc.)
   * by parsing JSPWiki table syntax and creating HTML tables with proper styling.
   * For non-table styles, wraps content in a styled div/span.
   *
   * @param element - Extracted style element
   * @param context - Rendering context
   * @param wikiDocument - WikiDocument to create node in
   * @returns DOM node for the styled content
   *
   * @example
   * // For table styles:
   * const element = { type: 'style', className: 'table-striped', styleContent: '|| H1 ||\n| D1 |' };
   * const node = createNodeFromStyleBlock(element, context, wikiDoc);
   * // Returns: <table class="table table-striped">...</table>
   */
  async createNodeFromStyleBlock(element: ExtractedElement, context: ParseContext, wikiDocument: WikiDocument): Promise<unknown> {
    // Use accumulated classes (from nested styles) if available, otherwise single class
    const classes = element.accumulatedClasses || [element.className ?? ''];
    const classString = classes.filter(c => c).join(' ');
    const content = element.styleContent ?? '';

    // Check if content has JSPWiki table syntax (|| header || or | cell |)
    const hasTableSyntax = /^\s*\|/m.test(content);

    if (hasTableSyntax) {
      // Generate table with all accumulated classes
      return await this.createTableNode(content, classString, element.id, wikiDocument, context);
    }

    // #1368: JSPWiki's rule is about the opener, not the content — a class
    // alone on its line opens a <div> (JSPWikiMarkupParser.handleDiv). Step 0.5
    // extracts only that form, so every style element here is a block. Picking
    // span or div from the content made a one-line block a <span>, and styles
    // selected as div.x (commentbox, collapse, columns, text-center …) lost it.
    const hasPlaceholder = content.includes('data-jspwiki-placeholder');
    const isMultiLine = content.includes('\n') ||
                        /^\s*[-*#]+\s/m.test(content) ||  // List syntax (`**Bold**` is not one)
                        hasPlaceholder;  // Nested block placeholder

    const tagName = 'div';
    const nodeAttrs: Record<string, string> = { 'data-jspwiki-id': element.id.toString() };
    if (classString) nodeAttrs['class'] = classString;
    // #907: block-form inline CSS (%%(css) … /%) — sanitised style attribute.
    if (element.cssRaw) {
      const style = this.sanitizeInlineCss(element.cssRaw);
      if (style) nodeAttrs['style'] = style;
    }
    const node = wikiDocument.createElement(tagName, nodeAttrs);

    // Use innerHTML for content with placeholders (nested style block nodes — resolved by mergeDOMNodes)
    // For all other content, scan for all wiki syntax and resolve directly to DOM nodes.
    if (MarkupParser.isRawCodeBlock(classes, content)) {
      // Raw code/CSS dump — no markdown pass. The innerHTML write is the one
      // place author text becomes markup without passing markdown-it, so it
      // meets the HTML policy here (#1623); the nested placeholders survive.
      if (hasPlaceholder) node.innerHTML = filterAuthorHtml(content, asHtmlPolicy(this.configuredHtmlPolicy()));
      else await this.appendWikiNodes(content, node, context, wikiDocument, element.id * 1000);
    } else if (hasPlaceholder) {
      // Nested blocks. This path has always written content through innerHTML,
      // so raw HTML passes through — 10 pages depend on it, almost all for
      // <sup>/<sub> in chemistry and units notation. Markdown runs WITHOUT
      // escaping here so that stays true: the trust level is unchanged, markdown
      // is simply added. (Escaping here instead would have rendered `m<sup>2</sup>`
      // as visible tags on those pages.)
      await this.appendMarkdownBlockNodes(content, node, context, wikiDocument, element.id * 1000, false);
    } else {
      // #1039: block content also gets the markdown pass. Style-block content is
      // lifted out at Step 0.5, before markdown-it runs on the document, so a
      // heading, list or **bold** inside `%%information … /%` reached the reader
      // as literal source.
      await this.appendMarkdownBlockNodes(content, node, context, wikiDocument, element.id * 1000);
      // #1368: one line of text is the block's content, not a paragraph in it —
      // `%%warning` / `Block text.` / `/%` is <div class="warning">Block text.</div>.
      if (!isMultiLine) MarkupParser.unwrapSoleParagraph(node);
    }
    return node;
  }

  /**
   * Creates an HTML table node from JSPWiki table syntax
   *
   * @param content - JSPWiki table content (|| header || and | cell | syntax)
   * @param className - CSS class to apply (e.g., 'table-striped')
   * @param elementId - Element ID for tracking
   * @param wikiDocument - WikiDocument to create node in
   * @returns HTML table element
   */
  /**
   * Named HTML entities decoded inside DOM-built inner text (#907 follow-up).
   * Authors write `&nbsp;`, `&copy;`, etc. as raw entities in wiki source; when
   * that text becomes a real DOM text node its `&` would otherwise serialize to
   * `&amp;` and the literal `&nbsp;` would show. Decoding to the actual char
   * makes serialization round-trip correctly. Kept small on purpose — the
   * common set; numeric `&#…;`/`&#x…;` are handled generically.
   */
  private static readonly NAMED_ENTITIES: Record<string, string> = {
    nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
    copy: '©', reg: '®', trade: '™', mdash: '—',
    ndash: '–', hellip: '…', deg: '°', times: '×',
    laquo: '«', raquo: '»', middot: '·'
  };

  /**
   * Decode a small set of named + all numeric HTML entities in plain text.
   * Single pass, so a double-encoded `&amp;nbsp;` decodes only its outer `&amp;`
   * (never double-decodes). Text nodes re-escape on serialization, so this is
   * display-idempotent and cannot introduce markup. Code spans are NOT run
   * through this — literal `&nbsp;` in backticks stays literal.
   */
  private decodeTextEntities(s: string): string {
    if (s.indexOf('&') === -1) return s;
    return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (m, body: string) => {
      if (body[0] === '#') {
        const cp = (body[1] === 'x' || body[1] === 'X')
          ? parseInt(body.slice(2), 16)
          : parseInt(body.slice(1), 10);
        if (Number.isFinite(cp) && cp > 0 && cp <= 0x10FFFF) {
          try { return String.fromCodePoint(cp); } catch { return m; }
        }
        return m;
      }
      const named = MarkupParser.NAMED_ENTITIES[body];
      return named !== undefined ? named : m;
    });
  }

  /**
   * Scans `content` for all JSPWiki wiki syntax (mirrors Steps 1–4 of extractJSPWikiSyntax)
   * and appends the resolved child nodes directly to `node`. Text between matches is appended
   * as text nodes. Used by createNodeFromStyleBlock and populateCell (via createTableNode).
   *
   * @param content  - Raw cell/block text containing wiki syntax
   * @param node     - Target element to append children to
   * @param context  - ParseContext for variable/plugin resolution
   * @param wikiDocument - WikiDocument for node creation
   * @param idStart  - Starting ID for created elements (must not collide with outer IDs)
   */
  /**
   * Append `text` to `node` with the inline Markdown rules applied and its
   * HTML escaped (#1351) — `renderInlineMarkdown`, parsed into nodes. Text
   * with nothing to render goes in as a plain text node.
   */
  private appendInlineMarkdown(
    node: ReturnType<typeof WikiDocument.prototype.createElement>,
    text: string,
    wikiDocument: WikiDocument
  ): void {
    if (!/[*_~^`[]/.test(text)) {
      node.appendChild(wikiDocument.createTextNode(text));
      return;
    }
    const holder = wikiDocument.createElement('span', {});
    holder.innerHTML = renderInlineMarkdown(text);
    while (holder.firstChild) node.appendChild(holder.firstChild);
  }

  private async appendWikiNodes(
    content: string,
    node: ReturnType<typeof WikiDocument.prototype.createElement>,
    context: ParseContext | undefined,
    wikiDocument: WikiDocument,
    idStart: number,
    lineBreaks = false,
    inlineMarkdown = false
  ): Promise<void> {
    // #1370: `lineBreaks` turns NCM's `\\` / `\\\` in the text into <br>. Inline
    // style runs are lifted out before the document-level rewrite (Step 0.6)
    // sees them, so they ask for it here. Off by default: raw code dumps come
    // through this method too, and a `\\` there is code.
    //
    // #1351: `inlineMarkdown` gives the plain text between wiki elements the
    // inline Markdown rules (bold, italic, strike, sub/sup). Only table cells
    // ask for it — a code dump's asterisks are code.
    const plain = (text: string): void => {
      if (inlineMarkdown) this.appendInlineMarkdown(node, this.decodeTextEntities(text), wikiDocument);
      else node.appendChild(wikiDocument.createTextNode(this.decodeTextEntities(text)));
    };
    const appendText = (raw: string): void => {
      if (!lineBreaks) {
        plain(raw);
        return;
      }
      for (const part of raw.split(/(\\{2,3})/)) {
        if (part === '\\\\\\') node.appendChild(wikiDocument.createElement('br', { class: 'wiki-clearfix' }));
        else if (part === '\\\\') node.appendChild(wikiDocument.createElement('br', {}));
        else if (part) plain(part);
      }
    };
    // Combined pattern — mirrors Steps 0–4 of extractJSPWikiSyntax:
    //   Group 1: `code`            inline code span → <code>
    //   Group 2: [[{inner}]        escaped plugin literal → text [{inner}]
    //   Group 3: [{$varname}]      variable (varname without $)
    //   Group 4: [{PluginName...}] plugin
    //   Group 5: [inner]           bracket (link, escaped [[, blank pass-through)
    //   Group 6: <span data-jspwiki-placeholder="…"></span> — an already-
    //             extracted element (e.g. #907 inline styles hoisted at the
    //             top level that landed inside a table cell). Preserved as a
    //             real element so mergeDOMNodes resolves it later.
    const wikiPattern = /`([^`\n]+)`|\[\[\{([^}]*)\}\]|\[\{\$(\w+)\}\]|\[\{([A-Za-z]\w*[^}]*)\}\]|\[([^\]]*)\](?!\()|<span data-jspwiki-placeholder="([^"]*)"><\/span>/g;

    if (!wikiPattern.test(content)) {
      // A table cell that reaches here has a `[` but no wiki syntax, such as a
      // CommonMark link `[t](https://…)` (#1492): it takes the inline Markdown
      // rules like the rest of the cell, not a literal text node.
      if (lineBreaks || inlineMarkdown) appendText(content);
      else node.textContent = this.decodeTextEntities(content);
      return;
    }

    const handlerContext = (context ?? {}) as unknown as Record<string, unknown>;
    let idCounter = idStart;
    wikiPattern.lastIndex = 0;
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = wikiPattern.exec(content)) !== null) {
      if (match.index > lastIndex) appendText(content.substring(lastIndex, match.index));

      node.appendChild(
        await this.createWikiNodeFromMatch(match, idCounter++, handlerContext, wikiDocument)
      );

      lastIndex = match.index + match[0].length;
    }

    if (lastIndex < content.length) appendText(content.substring(lastIndex));
  }

  /**
   * Build the DOM node for one wikiPattern match — the shared body of
   * appendWikiNodes and appendMarkdownBlockNodes, so both resolve wiki syntax
   * identically. Always returns a node; the literal cases return a text node.
   */
  private async createWikiNodeFromMatch(
    match: RegExpExecArray,
    elemId: number,
    handlerContext: Record<string, unknown>,
    wikiDocument: WikiDocument
  ): Promise<LinkedomNode> {
    const text = (s: string): LinkedomNode => wikiDocument.createTextNode(s);

    if (match[6] !== undefined) {
      // #907: preserve an already-extracted placeholder span (inline style,
      // etc.) so the final mergeDOMNodes pass can resolve it.
      return wikiDocument.createElement('span', { 'data-jspwiki-placeholder': match[6] });
    }

    if (match[1] !== undefined) {
      // Inline code: `content` → <code>content</code>
      const code = wikiDocument.createElement('code', {});
      code.textContent = match[1];
      return code;
    }

    if (match[2] !== undefined) {
      // Escaped plugin literal: [[{inner}] → literal [{inner}]
      return text(`[{${match[2]}}]`);
    }

    if (match[3] !== undefined) {
      // Variable: [{$varname}]
      const varElement = { type: 'variable' as const, syntax: match[0], varName: `$${match[3]}`, id: elemId, position: match.index };
      try {
        return await this.domVariableHandler.createNodeFromExtract(varElement, handlerContext, wikiDocument);
      } catch { return text(match[0]); }
    }

    if (match[4] !== undefined) {
      // Plugin: [{PluginName...}]
      const pluginElement = { type: 'plugin' as const, syntax: match[0], inner: match[4].trim(), id: elemId, position: match.index };
      try {
        return await this.domPluginHandler.createNodeFromExtract(
          pluginElement,
          handlerContext as Parameters<typeof this.domPluginHandler.createNodeFromExtract>[1],
          wikiDocument
        );
      } catch { return text(match[0]); }
    }

    if (match[5] !== undefined) {
      // Bracket: [inner] — classify same as Step 4
      const inner = match[5];
      if (inner.trim() === '' || inner.startsWith('{')) return text(match[0]);
      // Escaped: [[PageName] → literal [PageName]
      if (inner.startsWith('[')) return text(inner + ']');

      const linkElement = { type: 'link' as const, syntax: match[0], target: inner.trim(), id: elemId, position: match.index };
      try {
        // #1457: the link handler needs `pageOwner` to resolve `[store/Title]`,
        // so this path hands it the same context the variable and plugin
        // handlers above already get.
        return await this.domLinkHandler.createNodeFromExtract(linkElement, handlerContext, wikiDocument);
      } catch { return text(match[0]); }
    }

    return text(match[0]);
  }

  /**
   * Is this style block a raw code/CSS dump rather than prose? (#1039)
   *
   * These must NOT go through the markdown pass. `%%add-css` is JSPWiki's
   * convention for a stylesheet, and running markdown-it over CSS corrupts it:
   * a CSS comment's asterisks read as emphasis markers, so a comment around the
   * word `pagination.less` rendered as `/<em>pagination.less</em>/` on nine CSS
   * documentation pages. Those pages exist to show the CSS accurately, so that
   * is a real defect rather than a cosmetic one.
   *
   * Two signals, both cheap: the class name, and a CSS comment anywhere in the
   * content (which catches a stylesheet pasted into a differently-named block).
   * Checked against the full corpus — every mangled block matched, and no block
   * containing real markdown did.
   */
  private static isRawCodeBlock(classes: string[], content: string): boolean {
    if (classes.some((c) => c === 'add-css' || c === 'prettify')) return true;
    return /\/\*/.test(content) && /\*\//.test(content);
  }

  /** `&`, `<`, `>` only — enough to keep source text inert through markdown-it. */
  private escapeForMarkdown(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  /**
   * Resolve a style block's BLOCK content with both the wiki pass and the
   * markdown pass (#1039).
   *
   * Style-block content is lifted out at Step 0.5, before markdown-it runs on the
   * document, and was then handed to appendWikiNodes — which resolves wiki
   * syntax and emits everything else as text nodes. So markdown inside a block
   * reached the reader as literal source: `## Introduction` displayed its own
   * hashes, and `**bold**` its own asterisks, while the identical markup one
   * line outside the block rendered normally. 12 pages were affected.
   *
   * Raw HTML worked in there by accident, which is why it went unnoticed — an
   * author who reached for `<br>` got a line break and had no reason to suspect
   * the block was inert. That is also how the one raw `<br>` that #1038's
   * migration could not convert came to exist.
   *
   * ## Why slots rather than converting each text run
   *
   * Wiki syntax must still resolve to the same nodes it does today, so the two
   * passes have to interleave. Converting each text run between wiki matches
   * separately would cut block constructs in half — a list item containing a
   * link would become a one-item list, a stray fragment, and another list.
   *
   * Instead every wiki match is replaced by an empty slot span, markdown-it runs
   * over the whole scaffold, and the resolved nodes are swapped back in
   * afterwards. Block structure survives because markdown-it sees the block whole.
   *
   * ## Why the text is escaped first
   *
   * Text between matches is escaped before markdown-it sees it, which keeps the
   * exact inertness the text-node path had: `<script>` in a block stays visible
   * text, as it does today. Markdown syntax is untouched by that escaping, so
   * this is strictly additive — it grants markdown without granting raw HTML.
   */
  private async appendMarkdownBlockNodes(
    content: string,
    node: ReturnType<typeof WikiDocument.prototype.createElement>,
    context: ParseContext | undefined,
    wikiDocument: WikiDocument,
    idStart: number,
    escapeText = true
  ): Promise<void> {
    const renderingManager = this.engine.getManager<RenderingManagerInterface>('RenderingManager');
    const converter = renderingManager?.converter;
    if (!converter) {
      // No converter (degraded engine, some unit harnesses) — the wiki pass on
      // its own is still better than nothing, and is what shipped before.
      await this.appendWikiNodes(content, node, context, wikiDocument, idStart);
      return;
    }

    const wikiPattern = /`([^`\n]+)`|\[\[\{([^}]*)\}\]|\[\{\$(\w+)\}\]|\[\{([A-Za-z]\w*[^}]*)\}\]|\[([^\]]*)\](?!\()|<span data-jspwiki-placeholder="([^"]*)"><\/span>/g;
    const handlerContext = (context ?? {}) as unknown as Record<string, unknown>;
    const slots: LinkedomNode[] = [];

    let scaffold = '';
    let lastIndex = 0;
    let idCounter = idStart;
    let match: RegExpExecArray | null;

    const asText = (raw: string): string => {
      const decoded = this.decodeTextEntities(raw);
      return escapeText ? this.escapeForMarkdown(decoded) : decoded;
    };

    while ((match = wikiPattern.exec(content)) !== null) {
      if (match.index > lastIndex) scaffold += asText(content.substring(lastIndex, match.index));
      scaffold += `<span data-md-slot="${slots.length}"></span>`;
      slots.push(await this.createWikiNodeFromMatch(match, idCounter++, handlerContext, wikiDocument));
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < content.length) scaffold += asText(content.substring(lastIndex));

    // NCM line breaks, after escaping so these are the only tags we introduce.
    // Mirrors the document-level rewrite the markup phase performs (see the
    // `\\` / `\\\` handling around MarkupParser:1777).
    scaffold = scaffold
      .replace(/\\{3}/g, '<br class="wiki-clearfix">')
      .replace(/\\{2}[ \t]*(?=\r?\n)/g, '\\') // #1370: one break at a line end, as above
      .replace(/\\{2}/g, '<br>');

    const html = converter.makeHtml(scaffold);

    const holder = wikiDocument.createElement('div', {});
    holder.innerHTML = html;

    for (const slot of holder.querySelectorAll('[data-md-slot]')) {
      const replacement = slots[Number(slot.getAttribute('data-md-slot'))];
      if (replacement) slot.replaceWith(replacement);
    }

    while (holder.firstChild) node.appendChild(holder.firstChild);
  }

  /**
   * Split a table cell on its line breaks — `<br>` or NCM's `\\` / `\\\` —
   * leaving inline code spans intact (#1038).
   *
   * A plain `cell.split(/<br\s*\/?>|\\{2,3}/i)` was the first cut, and it broke
   * the pages that DOCUMENT these sequences. `Using Current Time Plugin` has a
   * SimpleDateFormat reference table whose "escape for text" row carries `\\`
   * as its example value; splitting emptied that cell and put a line break in
   * it, so the page stopped showing the thing it was explaining.
   *
   * Backticking the value does not rescue it on its own. Splitting first cuts
   * `` `\\` `` into two lone backticks, which are no longer a code span by the
   * time the wiki/plain decision runs — the cell then renders literal
   * backticks AROUND a break, which is worse than where it started. Keeping
   * the span whole is what lets appendWikiNodes see it and emit `<code>`.
   *
   * Only %%style tables need this. A plain markdown table reaches
   * JSPWikiPreprocessor, where inline code is placeholder-extracted upstream
   * and never arrives here as backticks at all — which is precisely why a
   * plain-table probe reported this method as redundant. It is not.
   *
   * Code is inert elsewhere in this pipeline for the same reason —
   * SecurityFilter.collectErrors blanks it before scanning, and
   * migrate-br-to-ncm skips it — so a style-block cell should not be the one
   * place a backtick fails to mean "this is a literal".
   *
   * A break outside the span still splits: `` `\\` is an escape\\next `` gives
   * two segments, not three.
   */
  private splitCellOnBreaks(cell: string): string[] {
    // One alternation, code FIRST so a break inside a span is consumed as part
    // of the span rather than matched on its own.
    const token = /`[^`\n]*`|<br\s*\/?>|\\{2,3}/gi;

    const segments: string[] = [];
    let current = '';
    let lastIndex = 0;

    for (const match of cell.matchAll(token)) {
      current += cell.slice(lastIndex, match.index);
      lastIndex = match.index + match[0].length;

      if (match[0].startsWith('`')) {
        current += match[0]; // a code span is content, not a break
      } else {
        segments.push(current);
        current = '';
      }
    }

    segments.push(current + cell.slice(lastIndex));
    return segments;
  }

  private async createTableNode(content: string, className: string, elementId: number, wikiDocument: WikiDocument, context?: ParseContext): Promise<unknown> {
    const lines = content.split('\n').filter(line => /^\s*\|/.test(line));

    // Parse rows using bracket-aware splitting
    const rows = parseTableRows(lines);

    // Build CSS classes - always include 'table' base class
    const classes = ['table'];
    if (className) {
      classes.push(className);
    }

    // Create table element
    const table = wikiDocument.createElement('table', {
      'class': classes.join(' '),
      'data-jspwiki-id': elementId.toString()
    });

    // Separate header and body rows
    const headerRows = rows.filter(r => r.isHeader);
    const bodyRows = rows.filter(r => !r.isHeader);

    // Counter for link element IDs within this table
    let linkIdCounter = elementId * 1000;

    // Helper: populate a table cell, resolving all wiki syntax.
    // For cells with no wiki syntax and possible <br> content, uses a fast path.
    // Otherwise delegates to appendWikiNodes for the combined scanner.
    const populateCell = async (el: ReturnType<typeof wikiDocument.createElement>, cell: string): Promise<void> => {
      // Line breaks are resolved FIRST, before the wiki/plain decision (#1038).
      //
      // Cells used to support no line break at all when they contained wiki
      // syntax: appendWikiNodes emits leftover content as text nodes, which
      // escape by definition, so a break rendered as a literal `&lt;br&gt;`.
      // And `\\` never worked in a %%style table at all, because style-block
      // content is extracted at Step 0.5, before the markup phase rewrites
      // `\\` into a <br> (MarkupParser:1778).
      //
      // Splitting here handles both syntaxes on both paths. It also makes
      // #1037's `no-raw-br` message honest inside a cell: without it those
      // pages render correctly but can never be saved, because the suggested
      // alternative does not work there.
      const segments = this.splitCellOnBreaks(cell);

      for (let i = 0; i < segments.length; i++) {
        if (i > 0) el.appendChild(wikiDocument.createElement('br', {}));
        const segment = segments[i];
        if (segment === '') continue;

        const hasWiki = /`[^`\n]+`|\[\[\{|\[\{\$|\[\{[A-Za-z]|\[|data-jspwiki-placeholder/.test(segment);
        if (!hasWiki) {
          // Plain text: inline Markdown with its HTML escaped (#1351).
          this.appendInlineMarkdown(el, segment, wikiDocument);
          continue;
        }

        await this.appendWikiNodes(segment, el, context, wikiDocument, linkIdCounter, false, true);
        linkIdCounter += 100; // advance past any IDs appendWikiNodes may have used
      }
    };

    // Create thead if there are header rows
    if (headerRows.length > 0) {
      const thead = wikiDocument.createElement('thead', {});
      for (const row of headerRows) {
        const tr = wikiDocument.createElement('tr', {});
        for (const cell of row.cells) {
          const th = wikiDocument.createElement('th', {});
          await populateCell(th, cell);
          tr.appendChild(th);
        }
        thead.appendChild(tr);
      }
      table.appendChild(thead);
    }

    // Create tbody if there are body rows
    if (bodyRows.length > 0) {
      const tbody = wikiDocument.createElement('tbody', {});
      let autoRowNum = 0;
      for (const row of bodyRows) {
        const tr = wikiDocument.createElement('tr', {});
        const hasAutoNum = row.cells.some(c => c === '#');
        if (hasAutoNum) autoRowNum++;
        for (const cell of row.cells) {
          const td = wikiDocument.createElement('td', {});
          await populateCell(td, cell === '#' ? String(autoRowNum) : cell);
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
    }

    return table;
  }

  /**
   * Creates a DOM node from an extracted element (Phase 2 dispatcher)
   *
   * This is the dispatcher method for Phase 2 that routes extracted elements
   * to the appropriate handler based on element type.
   *
   * @param element - Extracted element from extractJSPWikiSyntax()
   * @param context - Rendering context
   * @param wikiDocument - WikiDocument to create node in
   * @returns DOM node for the element
   *
   * @example
   * const element = { type: 'variable', varName: '$username', id: 0 };
   * const node = await createDOMNode(element, context, wikiDoc);
   * // Returns: <span class="wiki-variable">JohnDoe</span>
   */
  async createDOMNode(element: ExtractedElement, context: ParseContext, wikiDocument: WikiDocument): Promise<unknown> {
    // Cast context to Record for handler compatibility (handlers extract what they need)
    const handlerContext = context as unknown as Record<string, unknown>;

    switch (element.type) {
    case 'variable':
      // Variable: [{$username}]
      return await this.domVariableHandler.createNodeFromExtract(
        element as unknown as Parameters<typeof this.domVariableHandler.createNodeFromExtract>[0],
        handlerContext,
        wikiDocument
      );

    case 'plugin':
      // Plugin: [{TableOfContents}]
      return await this.domPluginHandler.createNodeFromExtract(
        element as unknown as Parameters<typeof this.domPluginHandler.createNodeFromExtract>[0],
        handlerContext as Parameters<typeof this.domPluginHandler.createNodeFromExtract>[1],
        wikiDocument
      );

    case 'link':
      // Link: [HomePage] or [Display|Target]
      return await this.domLinkHandler.createNodeFromExtract(
        element as unknown as Parameters<typeof this.domLinkHandler.createNodeFromExtract>[0],
        handlerContext,
        wikiDocument
      );

    case 'escaped':
      // Escaped: [[{$var}]] → [{$var}]  or  [[PageName] → [PageName]
      return this.createTextNodeForEscaped(element, wikiDocument);

    case 'footnote-ref': {
      // [^1] → <a id="footnote-ref-1" href="#footnote-1"><sup>[1]</sup></a>
      //
      // #1125: the id is the back-link target — FootnotesPlugin's sidecar
      // list links each entry to `#footnote-ref-<id>`, which resolved to
      // nothing before this. A page referencing one footnote twice emits the
      // id twice; browsers jump to the first occurrence, which is the wanted
      // destination, so the duplicate-id wart is accepted over threading
      // per-parse state through the render.
      const fnId = element.footnoteId ?? '';
      const refNode = wikiDocument.createElement('a', {
        'id': `footnote-ref-${fnId}`,
        'href': `#footnote-${fnId}`,
        'class': 'footnote-ref',
        'data-jspwiki-id': element.id.toString()
      });
      const sup = wikiDocument.createElement('sup', {});
      sup.textContent = `[${fnId}]`;
      refNode.appendChild(sup);
      return refNode;
    }

    case 'footnote-def': {
      // [^1]: text → <small class="footnote" id="footnote-1"><a href="#footnote-1"><sup>[1]</sup></a>: text</small>
      const fnId = element.footnoteId ?? '';
      const defNode = wikiDocument.createElement('small', {
        'class': 'footnote',
        'id': `footnote-${fnId}`,
        'data-jspwiki-id': element.id.toString()
      });
      const anchor = wikiDocument.createElement('a', { 'href': `#footnote-${fnId}` });
      const defSup = wikiDocument.createElement('sup', {});
      defSup.textContent = `[${fnId}]`;
      anchor.appendChild(defSup);
      defNode.appendChild(anchor);
      // Append definition text safely — textContent escapes HTML entities
      const textSpan = wikiDocument.createElement('span', {});
      textSpan.textContent = `: ${element.footnoteText ?? ''}`;
      defNode.appendChild(textSpan);
      return defNode;
    }

    case 'code': {
      // Inline code span: `content` → <code>content</code>
      // textContent setter safely escapes HTML characters — no wiki syntax can fire
      const codeNode = wikiDocument.createElement('code', {
        'data-jspwiki-id': element.id.toString()
      });
      codeNode.textContent = element.codeContent ?? '';
      return codeNode;
    }

    case 'fenced-code': {
      // Fenced code block: ```lang\ncontent\n``` → <pre><code class="language-lang">content</code></pre>
      // textContent setter safely escapes HTML — no wiki syntax can fire inside code blocks
      const lang = element.codeLanguage ?? '';
      const codeAttrs: Record<string, string> = {};
      if (lang) {
        codeAttrs['class'] = `language-${lang}`;
      }
      const innerCode = wikiDocument.createElement('code', codeAttrs);
      innerCode.textContent = element.codeContent ?? '';
      // data-jspwiki-id must be on the outermost node so mergeDOMNodes can find it
      const preNode = wikiDocument.createElement('pre', { 'data-jspwiki-id': element.id.toString() });
      preNode.appendChild(innerCode);
      return preNode;
    }

    case 'style':
      // Style block: %%class-name ... /%
      return await this.createNodeFromStyleBlock(element, context, wikiDocument);

    case 'inline-style':
      // #907: inline %%(css)/sup/sub/strike … /% → DOM node
      // #938: plus bare class runs → <span class="…">
      return await this.buildInlineStyleNode(
        element.inlineVariant ?? 'css',
        element.cssRaw ?? '',
        element.inner ?? '',
        context,
        wikiDocument,
        element.id * 1000,
        element.id,
        element.classNames
      );

    default: {
      logger.error(`❌ Unknown element type: ${String(element.type)}`);
      // Return error node
      const errorNode = wikiDocument.createElement('span', {
        'class': 'wiki-error',
        'data-jspwiki-id': element.id.toString()
      });
      errorNode.textContent = `[Error: Unknown type ${String(element.type)}]`;
      return errorNode;
    }
    }
  }

  /**
   * Merges DOM nodes back into markdown-it HTML (Phase 3)
   *
   * Replaces HTML comment placeholders (<!--JSPWIKI-uuid-id-->) in the HTML with
   * the rendered DOM nodes. Processes nodes in reverse ID order to
   * handle nested JSPWiki syntax correctly.
   *
   * Uses HTML comments as placeholders to avoid markdown-it interpreting them as markdown.
   *
   * @param html - HTML from markdown-it with placeholders
   * @param nodes - Array of DOM nodes with data-jspwiki-id
   * @param uuid - UUID from extraction phase
   * @returns Final HTML with nodes merged in
   *
   * @example
   * // Input HTML: "<p>User: <!--JSPWIKI-abc123-0--></p>"
   * // Node 0: <span data-jspwiki-id="0">JohnDoe</span>
   * // Output: "<p>User: <span>JohnDoe</span></p>"
   */
  mergeDOMNodes(html: string, nodes: unknown[], uuid: string): string {
    if (!nodes || nodes.length === 0) {
      return html;
    }

    let result = html;

    // Sort nodes by ID (descending) to handle nested replacements correctly
    // Example: Plugin containing variable must be replaced after the plugin
    const sortedNodes = Array.from(nodes).sort((a, b) => {
      const elemA = a as LinkedomElement;
      const elemB = b as LinkedomElement;
      const idA = parseInt(elemA.getAttribute('data-jspwiki-id') || '0');
      const idB = parseInt(elemB.getAttribute('data-jspwiki-id') || '0');
      return idB - idA; // Descending order
    });

    for (const node of sortedNodes) {
      const element = node as LinkedomElement;
      const id = element.getAttribute('data-jspwiki-id');
      const placeholder = `<span data-jspwiki-placeholder="${uuid}-${id}"></span>`;

      // Render node to HTML
      let rendered: string;
      if (element.outerHTML) {
        rendered = element.outerHTML;
      } else if (element.textContent !== undefined) {
        // Fallback for nodes without outerHTML
        rendered = element.textContent ?? '';
      } else {
        // Empty node
        rendered = '';
      }

      // Strip internal routing attribute — never expose it in final HTML
      rendered = rendered.replace(/ data-jspwiki-id="[^"]*"/g, '');

      result = MarkupParser.placeRendered(result, placeholder, rendered);
    }

    return result;
  }

  /**
   * Put rendered HTML where its placeholder sits in markdown-it's output.
   * Shared by DOM nodes and by trusted handler output (#1623).
   */
  private static placeRendered(html: string, placeholder: string, rendered: string): string {
    let result = html;
    const ph = placeholder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    // #1726: a placeholder written inside a one-line fence (to end a quote
    // before it) comes out as a code block holding the escaped placeholder.
    const escaped = placeholder.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    result = result.replace(
      new RegExp(`<pre><code>${escaped.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n</code></pre>`, 'g'),
      () => placeholder
    );

    // #1368: a block element cannot sit inside a <p>. A placeholder alone on
    // its line comes out of markdown-it as a paragraph — or as a line of one,
    // joined to its neighbours by <br> — so dropping the block in there gave
    // <p><div>…</div></p>, which browsers split into stray empty paragraphs.
    // Where the placeholder starts or ends its paragraph, the block goes
    // outside it. A placeholder mid-sentence, or in a list item or table
    // cell, is left where it is.
    if (MarkupParser.BLOCK_START.test(rendered)) {
      result = result
        .replace(new RegExp(`<p>\\s*${ph}\\s*</p>`, 'g'), () => rendered)
        .replace(new RegExp(`<p>\\s*${ph}\\s*<br\\s*/?>\\s*`, 'g'), () => `${rendered}<p>`)
        .replace(new RegExp(`\\s*<br\\s*/?>\\s*${ph}\\s*</p>`, 'g'), () => `</p>${rendered}`)
        // Between two lines of one paragraph: split the paragraph around it —
        // only when the placeholder really is in a <p>, never a list item or cell.
        .replace(new RegExp(`\\s*<br\\s*/?>\\s*${ph}\\s*<br\\s*/?>\\s*`, 'g'), (m: string, offset: number, whole: string) =>
          (MarkupParser.insideParagraph(whole, offset) ? `</p>${rendered}<p>` : m));
    }

    // Replace placeholder with rendered HTML. A function replacer, so a `$&`
    // or `$1` in the page's own text is not read as a replacement pattern.
    return result.replace(new RegExp(ph, 'g'), () => rendered);
  }

  /**
   * #1368: is `offset` inside an open <p>? The nearest tag before it that opens
   * or closes a container decides: `<p>` says yes; `</p>`, a list item, a cell,
   * a quote or a div says no.
   */
  private static insideParagraph(html: string, offset: number): boolean {
    const before = html.slice(0, offset);
    const openP = before.lastIndexOf('<p>');
    if (openP < 0) return false;
    return !/<\/p>|<(?:li|td|th|blockquote|div)\b|<\/(?:li|td|th|blockquote|div)>/i.test(before.slice(openP));
  }

  /**
   * #1368: rendered HTML that starts with a block element. `p` since #1623:
   * trusted handler output (a `<wiki:Include>`) is a rendered page, and a
   * paragraph cannot sit in a paragraph either.
   */
  private static readonly BLOCK_START = /^\s*<(?:p|div|table|pre|ul|ol|dl|blockquote|h[1-6]|hr|figure|section|details|nav|form)\b/i;

  /**
   * Parses wiki markup using DOM extraction strategy (Phase 1-3)
   *
   * This is the new parsing method that implements the WikiDocument DOM solution:
   * 1. Extract JSPWiki syntax (variables, plugins, links, escaped)
   * 2. Create DOM nodes from extracted elements
   * 3. Let markdown-it parse the sanitized markdown
   * 4. Merge DOM nodes back into the HTML
   *
   * This approach fixes the markdown heading bug by letting markdown-it handle
   * ALL markdown parsing while WikiDocument handles ONLY JSPWiki syntax.
   *
   * @param content - Wiki markup content
   * @param context - Rendering context
   * @returns Rendered HTML
   *
   * @example
   * const html = await parser.parseWithDOMExtraction('## Hello\nUser: [{$username}]', context);
   * // Returns: "<h2>Hello</h2>\n<p>User: <span>JohnDoe</span></p>"
   */
  async parseWithDOMExtraction(content: string, context: Record<string, unknown>): Promise<string> {
    logger.debug('🔄 Starting DOM extraction parse...');

    // Create ParseContext to properly extract nested userContext/requestInfo
    const parseContext = new ParseContext(content, context, this.engine);
    parseContext.privateLinkTitles = await this.resolvePrivateLinkTitles(content, parseContext);
    parseContext.pageOwner = await this.resolveAuthorOwner(content, parseContext);

    // Phase 1: Extract JSPWiki syntax
    const { sanitized, jspwikiElements, uuid } = this.extractJSPWikiSyntax(content, parseContext as unknown as Record<string, unknown>);
    logger.debug(`📦 Extracted ${jspwikiElements.length} JSPWiki elements`);

    // Phase 2: Create WikiDocument and build DOM nodes
    const wikiDocument = new WikiDocument(content);

    const nodes = [];
    for (const element of jspwikiElements) {
      try {
        const node = await this.createDOMNode(element, parseContext, wikiDocument);
        nodes.push(node);
      } catch (error) {
        logger.error(`❌ Error creating DOM node for element ${element.id}:`, getErrorMessage(error));
        // Create error node
        const errorNode = wikiDocument.createElement('span', {
          'class': 'wiki-error',
          'data-jspwiki-id': element.id.toString()
        });
        errorNode.textContent = `[Error: ${getErrorMessage(error)}]`;
        nodes.push(errorNode);
      }
    }
    logger.debug(`🔨 Created ${nodes.length} DOM nodes`);

    // #1623: a handler below that emits finished HTML hands it over here
    // rather than writing it into the markdown. Written in, it would reach
    // markdown-it's html tokens and be held to the author HTML policy like
    // something the author typed; handed over, it is merged after markdown-it,
    // as plugin output is.
    const trustedHtml: string[] = [];
    const trustedPlaceholder = (i: number): string => `<span data-jspwiki-placeholder="${uuid}-t${i}"></span>`;
    parseContext.protectHtml = (html: string): string => trustedPlaceholder(trustedHtml.push(html) - 1);

    // Phase 2.5: Run JSPWikiPreprocessor on sanitized content to convert
    // bare JSPWiki table syntax (||/|) to HTML before markdown-it runs.
    // Style-block tables are already handled by extractStyleBlocksWithStack,
    // but bare tables (not in %%.../%% blocks) need processing here.
    let preprocessed = sanitized;
    const jspwikiPreprocessor = this.getHandler('JSPWikiPreprocessor') as BaseSyntaxHandler | null;
    if (jspwikiPreprocessor) {
      try {
        preprocessed = await jspwikiPreprocessor.process(preprocessed, parseContext);
      } catch (error) {
        logger.warn('⚠️  JSPWikiPreprocessor failed, using raw content:', getErrorMessage(error));
      }
    }

    // #907: inline styles (%%(css)/sup/sub/strike … /%) are now extracted to
    // typed `inline-style` elements in Phase 1 and resolved to DOM nodes — the
    // former Step 0.55 string replacements (sup/sub/strike + #906
    // convertInlineCssStyles) are retired. Any inline styles inside table cells
    // are handled by appendWikiNodes during cell population.

    // Phase 2.6: Run all other registered handlers (custom/addon handlers) on preprocessed content.
    // JSPWiki syntax has already been extracted (UUID placeholders), so built-in handlers like
    // PluginSyntaxHandler are no-ops here. Custom handlers with their own patterns will run.
    const allHandlers = this.getHandlers(true) as BaseSyntaxHandler[];
    for (const handler of allHandlers) {
      if ((handler as BaseSyntaxHandler & { handlerId: string }).handlerId === 'JSPWikiPreprocessor') {
        continue; // Already ran above
      }
      try {
        preprocessed = await handler.process(preprocessed, parseContext);
      } catch (error) {
        logger.warn(`⚠️  Handler ${(handler as BaseSyntaxHandler & { handlerId: string }).handlerId ?? 'unknown'} failed:`, getErrorMessage(error));
      }
    }

    // Phase 2.7: Run markup-stage filters (#596 / #614). ValidationFilter and
    // SpamFilter operate on raw markdown/JSPWiki content (their rules look
    // for malformed plugin syntax, blacklisted words, etc.). SecurityFilter
    // is phase:'html' and is skipped here; it runs at Phase 4.5 below.
    if (this.filterChain) {
      try {
        preprocessed = await this.filterChain.process(preprocessed, parseContext, 'markup');
      } catch (error) {
        logger.warn('⚠️  FilterChain.process(markup) failed:', getErrorMessage(error));
      }
    }

    // Phase 3: convert the sanitized markdown — markdown-it, via
    // src/rendering/markdownConverter.ts (#1273).
    const renderingManager = this.engine.getManager<RenderingManagerInterface>('RenderingManager');
    let markdownHtml: string;
    if (renderingManager && renderingManager.converter) {
      markdownHtml = renderingManager.converter.makeHtml(preprocessed);
    } else {
      // No RenderingManager (tests): the degraded-path profile (#1273).
      markdownHtml = createMarkdownConverter('fallback', () => this.configuredHtmlPolicy()).makeHtml(preprocessed);
    }
    logger.debug('📝 Markdown converted');

    // Phase 4: Merge trusted handler output, then DOM nodes, back into the
    // HTML. Trusted output first: it can carry DOM-node placeholders (content
    // inside a <wiki:If> was extracted in Phase 1), which the node merge fills.
    for (let i = trustedHtml.length - 1; i >= 0; i--) {
      markdownHtml = MarkupParser.placeRendered(markdownHtml, trustedPlaceholder(i), trustedHtml[i]);
    }
    const finalHtml = this.mergeDOMNodes(markdownHtml, nodes, uuid);
    logger.debug('✅ Merge complete');

    // Phase 4.5: Run html-stage filters (#614). SecurityFilter (XSS prevention,
    // dangerous-tag stripping, attribute allow-listing) operates on rendered
    // HTML. Markup-stage filters (ValidationFilter, SpamFilter) already ran at
    // Phase 2.7 and don't run here.
    if (this.filterChain) {
      try {
        return await this.filterChain.process(finalHtml, parseContext, 'html');
      } catch (error) {
        logger.warn('⚠️  FilterChain.process(html) failed:', getErrorMessage(error));
        return finalHtml;
      }
    }

    return finalHtml;
  }

  /**
   * Get performance metrics
   */
  getMetrics(): ExtendedMetrics {
    const metrics: ExtendedMetrics = { ...this.metrics, averageParseTime: 0, cacheHitRatio: 0 };
    
    // Calculate averages
    metrics.averageParseTime = this.metrics.parseCount > 0 
      ? this.metrics.totalParseTime / this.metrics.parseCount 
      : 0;
    
    metrics.cacheHitRatio = (this.metrics.cacheHits + this.metrics.cacheMisses) > 0
      ? this.metrics.cacheHits / (this.metrics.cacheHits + this.metrics.cacheMisses)
      : 0;

    // Add handler registry metrics
    metrics.handlerRegistry = this.handlerRegistry.getStats();
    
    // Add filter chain metrics
    if (this.filterChain) {
      metrics.filterChain = this.filterChain.getStats();
    }

    // Add advanced cache metrics
    const cacheStrategies: Record<string, unknown> = {};
    this.metrics.cacheMetrics.forEach((cacheStats, strategy) => {
      const total = cacheStats.hits + cacheStats.misses;
      cacheStrategies[strategy] = {
        ...cacheStats,
        hitRatio: total > 0 ? cacheStats.hits / total : 0,
        total: total
      };
    });
    metrics.cacheStrategies = cacheStrategies;

    // Add performance monitoring data
    if (this.performanceMonitor) {
      // Calculate recent performance stats first
      const recentTimes = this.performanceMonitor.recentParseTimes.slice(-20);
      const nonCachedTimes = recentTimes.filter(entry => !entry.cacheHit);

      const recentStats = recentTimes.length > 0 ? {
        averageParseTime: nonCachedTimes.length > 0
          ? nonCachedTimes.reduce((sum, entry) => sum + entry.time, 0) / nonCachedTimes.length
          : 0,
        cachedParseCount: recentTimes.filter(entry => entry.cacheHit).length,
        nonCachedParseCount: nonCachedTimes.length
      } : null;

      metrics.performance = {
        monitoring: this.config.performance.monitoring,
        alertCount: this.performanceMonitor.alerts.length,
        recentParseCount: this.performanceMonitor.recentParseTimes.length,
        alerts: this.performanceMonitor.alerts.slice(-10), // Last 10 alerts
        recentStats
      };
    }

    return metrics;
  }

  /**
   * Reset performance metrics
   */
  resetMetrics(): void {
    this.metrics = {
      parseCount: 0,
      totalParseTime: 0,
      errorCount: 0,
      cacheHits: 0,
      cacheMisses: 0,
      cacheMetrics: new Map()
    };
  }

  /**
   * Get cached parse result
   * @param cacheKey - Cache key
   * @returns Cached result or null
   */
  async getCachedParseResult(cacheKey: string): Promise<string | null> {
    if (!this.cacheStrategies.parseResults) {
      return null;
    }
    
    try {
      return await this.cacheStrategies.parseResults.get(cacheKey) ?? null;
    } catch (error) {
      logger.warn('⚠️  Cache get failed:', getErrorMessage(error));
      return null;
    }
  }

  /**
   * Cache parse result
   * @param cacheKey - Cache key
   * @param content - Content to cache
   */
  async cacheParseResult(cacheKey: string, content: string): Promise<void> {
    if (!this.cacheStrategies.parseResults) {
      return;
    }
    
    try {
      await this.cacheStrategies.parseResults.set(cacheKey, content, { 
        ttl: this.config.cache.parseResults.ttl 
      });
      this.updateCacheMetrics('parseResults', 'set');
    } catch (error) {
      logger.warn('⚠️  Cache set failed:', getErrorMessage(error));
    }
  }

  /**
   * Update cache metrics for specific strategy
   * @param strategy - Cache strategy name
   * @param operation - Operation type (hit, miss, set)
   */
  updateCacheMetrics(strategy: string, operation: 'hit' | 'miss' | 'set'): void {
    if (!this.config.cache.metricsEnabled) {
      return;
    }
    
    const metrics = this.metrics.cacheMetrics.get(strategy);
    if (metrics) {
      metrics[operation === 'hit' ? 'hits' : operation === 'miss' ? 'misses' : 'sets']++;
    }
  }

  /**
   * Update performance metrics and check thresholds
   * @param processingTime - Processing time in milliseconds
   * @param cacheHit - Whether this was a cache hit
   */
  updatePerformanceMetrics(processingTime: number, cacheHit: boolean): void {
    if (!this.performanceMonitor) {
      return;
    }

    // Track recent parse times
    this.performanceMonitor.recentParseTimes.push({
      time: processingTime,
      cacheHit: cacheHit,
      timestamp: Date.now()
    });

    // Limit recent entries
    if (this.performanceMonitor.recentParseTimes.length > this.performanceMonitor.maxRecentEntries) {
      this.performanceMonitor.recentParseTimes.shift();
    }

    // Check performance thresholds
    this.checkPerformanceThresholds();
  }

  /**
   * Check performance thresholds and generate alerts
   */
  checkPerformanceThresholds(): void {
    if (!this.performanceMonitor) {
      return;
    }

    const now = Date.now();
    
    // Only check every minute
    if (now - this.performanceMonitor.lastCheck < this.performanceMonitor.checkInterval) {
      return;
    }

    this.performanceMonitor.lastCheck = now;

    // #2468: the cache ratio and the error rate are the minute's own, from the counters
    // since the last check. A counter that went backwards (resetMetrics) starts again from zero.
    const limits = this.config.performance.alertThresholds;
    const last = this.performanceMonitor.lastCounts;
    const delta = (current: number, before: number): number => (current >= before ? current - before : current);
    const pages = delta(this.metrics.parseCount, last.parse);
    const hits = delta(this.metrics.cacheHits, last.hits);
    const lookups = hits + delta(this.metrics.cacheMisses, last.misses);
    const failures = delta(this.metrics.errorCount, last.errors);
    this.performanceMonitor.lastCounts = {
      parse: this.metrics.parseCount,
      hits: this.metrics.cacheHits,
      misses: this.metrics.cacheMisses,
      errors: this.metrics.errorCount
    };

    // Average parse time over the last 20 pages that were not served from a stored copy
    const recentTimes = this.performanceMonitor.recentParseTimes
      .filter(entry => !entry.cacheHit)
      .slice(-20);
    const avgTime = recentTimes.length > 0
      ? recentTimes.reduce((sum, entry) => sum + entry.time, 0) / recentTimes.length
      : null;
    const hitRatio = lookups > 0 ? hits / lookups : null;
    const errorRate = pages > 0 ? failures / pages : null;

    // Every check is kept, over its limits or under them.
    void this.performanceMonitor.history?.record({ t: new Date(now).toISOString(), parse: avgTime, hit: hitRatio, err: errorRate, n: pages });

    if (avgTime !== null) {
      const ms = avgTime.toFixed(1);
      this.trackLimit('SLOW_PARSING', avgTime > limits.parseTime, now,
        `Average parse time ${avgTime.toFixed(2)}ms exceeds threshold ${limits.parseTime}ms`,
        `Page building is over its limit: average ${ms} ms for the last ${recentTimes.length} pages, limit ${limits.parseTime} ms.`,
        `Page building is back under its limit: average ${ms} ms, limit ${limits.parseTime} ms.`, 'over');
    }

    // The cache ratio is compared only when the minute had enough lookups to mean something
    if (hitRatio !== null && lookups >= (limits.minCacheSamples || 50)) {
      const pct = (hitRatio * 100).toFixed(1);
      const floor = (limits.cacheHitRatio * 100).toFixed(1);
      this.trackLimit('LOW_CACHE_HIT_RATIO', hitRatio < limits.cacheHitRatio, now,
        `Cache hit ratio ${pct}% below threshold ${floor}%`,
        `Stored copies are used too little: ${pct}% of pages in the last minute, lowest allowed ${floor}%.`,
        `Stored copies are back above their limit: ${pct}% of pages in the last minute, lowest allowed ${floor}%.`, 'below the lowest allowed');
    }

    if (errorRate !== null) {
      const pct = (errorRate * 100).toFixed(1);
      const ceiling = (limits.errorRate * 100).toFixed(1);
      this.trackLimit('HIGH_ERROR_RATE', errorRate > limits.errorRate, now,
        `Error rate ${pct}% exceeds threshold ${ceiling}%`,
        `Page failures are over their limit: ${pct}% of pages in the last minute, limit ${ceiling}%.`,
        `Page failures are back under their limit: ${pct}% of pages in the last minute, limit ${ceiling}%.`, 'over');
    }
  }

  /**
   * Write a line only when a limit changes state (#2468): a crossing is a
   * warning, the return an info line saying how long it lasted. Staying over
   * writes nothing.
   */
  private trackLimit(type: PerformanceLimit, isOver: boolean, now: number, alertMessage: string, crossingLine: string, recoveryLine: string, was: string): void {
    if (!this.performanceMonitor) {
      return;
    }
    const since = this.performanceMonitor.overSince[type];
    if (isOver && since === null) {
      this.performanceMonitor.overSince[type] = now;
      this.generatePerformanceAlert(type, alertMessage, crossingLine);
    } else if (!isOver && since !== null) {
      this.performanceMonitor.overSince[type] = null;
      const minutes = Math.max(1, Math.round((now - since) / 60000));
      logger.info(`${recoveryLine} It was ${was} for ${minutes} minute${minutes === 1 ? '' : 's'}.`);
    }
  }

  /**
   * Record a limit crossing: one entry in the alerts list and one warning line.
   * It no longer sends a notification (#2468).
   * @param type - Alert type
   * @param message - Alert message kept in the list
   * @param logLine - The warning line
   */
  generatePerformanceAlert(type: string, message: string, logLine: string = message): void {
    if (!this.performanceMonitor) {
      return;
    }

    const alert = {
      type,
      message,
      timestamp: new Date().toISOString(),
      metrics: this.getMetrics()
    };

    this.performanceMonitor.alerts.push(alert);

    // Limit alerts to prevent memory issues
    if (this.performanceMonitor.alerts.length > 100) {
      this.performanceMonitor.alerts.shift();
    }

    logger.warn(logLine);
  }

  /**
   * Get performance alerts
   * @returns Array of performance alerts
   */
  getPerformanceAlerts(): unknown[] {
    return this.performanceMonitor ? [...this.performanceMonitor.alerts] : [];
  }

  /**
   * Clear performance alerts
   */
  clearPerformanceAlerts(): void {
    if (this.performanceMonitor) {
      this.performanceMonitor.alerts = [];
    }
  }

  async shutdown(): Promise<void> {
    logger.debug('🔧 MarkupParser shutting down...');
    
    // Clear handler registry
    await this.handlerRegistry.clearAll();
    
    // #1117: drop the reference only — FilterManager owns the chain and
    // shuts it down; a consumer must not destroy shared state.
    this.filterChain = null;
    
    // Clear cache references
    this.cache = null;
    this.cacheStrategies = {};
    
    // Clear performance monitor
    this.performanceMonitor = null;
    
    // Clear phases
    // Phases removed in Issue #185
    
    await super.shutdown();
  }
}

export default MarkupParser;

// Export for CommonJS (Jest compatibility)
