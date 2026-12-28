 
 
 
/**
 * DOMLinkHandler - DOM-based link processing handler
 *
 * Replaces string-based regex link processing with DOM queries.
 * Processes wiki links by querying WikiDocument for .wiki-link elements
 * and updating them with proper href, classes, and attributes based on link type.
 *
 * Part of Phase 5 of WikiDocument DOM Migration (GitHub Issue #108)
 *
 * Supports:
 * - Internal wiki links: [PageName], [Display|Target]
 * - External links: [Display|http://example.com]
 * - InterWiki links: [Display|Wikipedia:Article]
 * - Email links: [Display|mailto:user@example.com]
 * - Anchor links: [Display|#section]
 * - Links with attributes: [Display|Target|class="custom"]
 *
 * Usage:
 *   In wiki markup: [Display|Target] becomes <a class="wiki-link" data-wiki-link="Target">
 *   This handler processes those elements and sets proper href, class, etc.
 */

import { LinkParser, Link } from '../../LinkParser.js';
import { interWikiCaseSensitive } from '../../interWikiLookup.js';
import logger from '../../../utils/logger.js';
import PageNameMatcher from '../../../utils/PageNameMatcher.js';
import { headingSlug } from '../../../utils/SectionUtils.js';
import { allowedUploadTypes, looksLikeFileName, namesUploadType, resolvePublicFileNames } from '../../publicFileNames.js';
import { FILE_NOT_FOUND_CLASS, fileNotFoundText } from '../../../utils/fileNotFound.js';
import { formatPrivatePageName, parsePrivateLinkTarget, parsePrivatePageName } from '../../../utils/privateStorePath.js';
import { pageUrl } from '../../../utils/pageUrl.js';
import { IDENTITY_ID_PREFIX, ORPHAN_PREFIX } from '../../../utils/username.js';
import type WikiDocument from '../WikiDocument.js';
import type { LinkedomElement } from '../WikiDocument.js';

/**
 * Link type enumeration
 */
export type LinkType = 'internal' | 'external' | 'interwiki' | 'email' | 'anchor';

/**
 * Link information object
 */
export interface LinkInfo {
  /** Display text for the link */
  text: string;
  /** Link target */
  target: string;
  /** Link attributes */
  attributes: Record<string, string>;
  /** Original wiki syntax */
  originalText: string;
}

/**
 * InterWiki site configuration
 */
export interface InterWikiSite {
  /** URL template with %s placeholder */
  url: string;
  /** Site description */
  description?: string;
  /** Site icon */
  icon?: string;
  /** Whether site is enabled */
  enabled?: boolean;
  /** Whether to open links in new window */
  openInNewWindow?: boolean;
}

/**
 * Page manager interface
 */
interface PageManager {
  /** Get all page names */
  getAllPages(): Promise<string[]>;
  /** Former titles a link may still be written with (absent on an older manager) */
  getFormerTitleLinkNames?(): Promise<string[]>;
  /** Additional manager methods */
  [key: string]: unknown;
}

/**
 * Configuration manager interface
 */
interface ConfigurationManager {
  /** Get configuration property */
  getProperty(key: string, defaultValue?: unknown): unknown;
  /** Additional manager methods */
  [key: string]: unknown;
}

/**
 * WikiEngine interface (minimal)
 */
interface WikiEngine {
  /** Get a manager by name */
  getManager(name: string): unknown;
  /** Additional engine properties */
  [key: string]: unknown;
}

/**
 * Extracted link element from JSPWiki syntax extraction
 */
export interface ExtractedLinkElement {
  /** Element type */
  type: string;
  /** Link target (may include pipe syntax: "Display|Target") */
  target: string;
  /** Unique ID for tracking */
  id: number;
  /** Original syntax */
  syntax?: string;
  /** Original text */
  originalText?: string;
  /** Start index in content */
  startIndex?: number;
  /** End index in content */
  endIndex?: number;
  /** Additional properties */
  [key: string]: unknown;
}

/**
 * Rendering context
 */
export interface RenderContext {
  /** Page name */
  pageName?: string;
  /** Additional context properties */
  [key: string]: unknown;
}

/**
 * Link statistics by type
 */
export interface LinkTypeStats {
  /** Number of internal links */
  internal: number;
  /** Number of external links */
  external: number;
  /** Number of InterWiki links */
  interwiki: number;
  /** Number of email links */
  email: number;
  /** Number of anchor links */
  anchor: number;
  /** Number of error links */
  error: number;
}

/**
 * Link processing statistics
 */
export interface LinkStatistics {
  /** Total number of links */
  totalLinks: number;
  /** Link counts by type */
  linkTypes: LinkTypeStats;
  /** Number of red links (non-existent pages) */
  redLinks: number;
}

/**
 * The owner of the page being rendered, as `RenderingManager` resolved it
 * (#1457). It arrives flat from a direct caller or under `pageContext` from a
 * `ParseContext` — the same two shapes `pageName` reaches a handler in.
 */
function readPageOwner(context: RenderContext): string | null {
  const pageContext = (context?.pageContext ?? {}) as {
    pageOwner?: unknown;
    pageName?: unknown;
    pageMetadata?: { author?: unknown } | null;
  };
  const text = (value: unknown): string | null =>
    (typeof value === 'string' && value.length > 0 ? value : null);

  // What the render was told, when a caller resolved it (RenderingManager).
  const told = text(context?.pageOwner) ?? text(pageContext.pageOwner);
  if (told) return told;

  // Otherwise the page itself says: a private page's name carries its owner
  // (#1456), and a public page's author owns the store a link means (#1457).
  // Derived here so every render path has it — the page view renders through
  // WikiContext.renderMarkdown, which calls the parser directly.
  const pageName = text(context?.pageName) ?? text(pageContext.pageName);
  const fromName = pageName ? parsePrivatePageName(pageName)?.owner : undefined;
  if (fromName) return fromName;

  const metadata = (context as { pageMetadata?: { author?: unknown } | null })?.pageMetadata
    ?? pageContext.pageMetadata;
  // #2097: an author stored as an identity @id (or an orphan) is no vault
  // owner's name; MarkupParser resolves the @id to a username (`pageOwner`).
  const author = text(metadata?.author);
  return author && !author.startsWith(IDENTITY_ID_PREFIX) && !author.startsWith(ORPHAN_PREFIX) ? author : null;
}

/**
 * The render's one answer about which private pages are there (#1457): the
 * titles the reader can see in the page owner's stores, folded to lower case,
 * by store id.
 *
 * `MarkupParser` resolves it once per parse and only while a private page is
 * being rendered, so node creation stays a lookup in a map. Null — a public
 * page, or a caller that did not resolve it — means the question was not
 * asked, and every private link keeps its one appearance for everyone.
 */
function readPrivateLinkTitles(context: RenderContext): Map<string, Set<string>> | null {
  const titles = (context as { privateLinkTitles?: unknown })?.privateLinkTitles;
  return titles instanceof Map ? titles as Map<string, Set<string>> : null;
}

/**
 * DOMLinkHandler class
 */
class DOMLinkHandler {
  /** WikiEngine instance */
  private engine: WikiEngine;

  /** LinkParser instance */
  private linkParser: LinkParser | null;

  /** PageManager instance */
  private pageManager: PageManager | null;

  /** Set of available page names */
  private pageNames: Set<string>;

  /** Former page titles (lower case) that still lead to a renamed page */
  private formerTitles: Set<string>;

  /** Page name matcher for fuzzy matching */
  private pageNameMatcher: PageNameMatcher | null;

  /**
   * The public file names one render resolved (#3231), by render context: the
   * render asks FileManager once, however many links name a file. Keyed on the
   * context object, so each render must get a fresh one: a caller that reused
   * one context across renders would be served a stale file list.
   */
  private fileNamesByRender: WeakMap<object, Promise<Map<string, string> | null>>;

  /**
   * Creates a new DOMLinkHandler
   *
   * @param {WikiEngine} engine - WikiEngine instance
   */
  constructor(engine: WikiEngine) {
    this.engine = engine;
    this.linkParser = null;
    this.pageManager = null;
    this.pageNames = new Set<string>();
    this.formerTitles = new Set<string>();
    this.pageNameMatcher = null;
    this.fileNamesByRender = new WeakMap();
  }

  /**
   * Whether a link target is a former page title that still leads to a page.
   * Asked only after live page matching has failed, so a live page always wins.
   */
  private isFormerTitle(pageName: string): boolean {
    return this.formerTitles.has(pageName.trim().toLowerCase());
  }

  /**
   * Whether a page or a former title holds exactly this name (#1854): only
   * then does it beat a file of the same name. A page found only by the
   * looser match (another case, a plural) loses to a file of the exact name
   * (Jim, 2026-10-29).
   */
  private pageHoldsExactly(pageName: string): boolean {
    return this.pageNames.has(pageName) || this.isFormerTitle(pageName);
  }

  /**
   * The id of the public file a link to no page names (#3231), or undefined.
   * Called only for a link no page or former title holds exactly, and only for a
   * name with an extension. The lookup is the one LinkParserHandler uses
   * (`publicFileNames.ts`), made once per render and kept on the render's
   * context, so both entry points and every link share it; the render's cache
   * dependencies pick up the file and attachment topics when it runs.
   */
  private async fileIdFor(pageName: string, context: RenderContext): Promise<string | null | undefined> {
    const name = pageName.trim();
    if (!looksLikeFileName(name)) return undefined;
    let files: Promise<Map<string, string> | null>;
    if (context && typeof context === 'object') {
      files = this.fileNamesByRender.get(context) ?? resolvePublicFileNames(this.engine, context);
      this.fileNamesByRender.set(context, files);
    } else {
      files = resolvePublicFileNames(this.engine, context);
    }
    const found = await files;
    if (!found) return undefined;
    const id = found.get(name.normalize('NFC')) ?? null;
    logger.debug(id ? '🔗 link by file name: linked' : '🔗 link by file name: not found');
    return id;
  }

  /**
   * Whether a link no page answers and no file was found for names a file
   * (#1854): only then is it the not-found marker; any other name stays a red
   * page link. `fileId` null means the files were asked and had none.
   */
  private isMissingFile(pageName: string, fileId: string | null | undefined): boolean {
    return fileId === null && namesUploadType(pageName, allowedUploadTypes(this.engine));
  }

  /** The not-found marker (`utils/fileNotFound.ts`) as a node. */
  private fileNotFoundNode(wikiDocument: WikiDocument, pageName: string, attributes: Record<string, string> = {}): LinkedomElement {
    const node = wikiDocument.createElement('span', attributes);
    node.setAttribute('class', FILE_NOT_FOUND_CLASS);
    node.textContent = fileNotFoundText(pageName.trim());
    return node;
  }

  /** Draw `node` as a link to the public file `fileId`. */
  private setFileLink(node: LinkedomElement, fileId: string, pageName: string): void {
    node.setAttribute('href', `/attachments/${encodeURIComponent(fileId)}`);
    node.setAttribute('class', 'wiki-link wikilink-file');
    node.removeAttribute('style');
    node.removeAttribute('title');
    node.setAttribute('data-link-type', 'file');
    node.setAttribute('data-target', pageName);
  }

  /**
   * Load the former titles that still lead to a renamed page (#2520). A
   * failure leaves the earlier list, so links to them are red as before.
   */
  private async loadFormerTitles(): Promise<void> {
    try {
      const names = await this.pageManager?.getFormerTitleLinkNames?.() ?? [];
      this.formerTitles = new Set(names.map((n) => n.trim().toLowerCase()));
      this.linkParser?.setFormerTitles(names);
    } catch (error) {
      logger.warn('⚠️  Failed to load former page titles:', error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Initializes the handler
   */
  async initialize(): Promise<void> {
    // Create LinkParser for link type determination and HTML generation
    this.linkParser = new LinkParser();

    // Get PageManager for page existence checking
    this.pageManager = this.engine.getManager('PageManager') as PageManager | null;

    if (!this.pageManager) {
      logger.warn('⚠️  DOMLinkHandler: PageManager not available - red link detection disabled');
    } else {
      // Load page names for link validation
      await this.loadPageNames();
    }

    // Load InterWiki sites configuration
    this.loadInterWikiConfiguration();

    logger.debug('🔗 DOMLinkHandler initialized');
  }

  /**
   * Load page names from PageManager
   */
  async loadPageNames(): Promise<void> {
    try {
      if (!this.pageManager) {
        return;
      }

      const pageNames = await this.pageManager.getAllPages();
      this.pageNames = new Set(pageNames || []);

      // Get plural matching and CamelCase configuration
      const configManager = this.engine.getManager('ConfigurationManager') as ConfigurationManager | null;
      const matchEnglishPlurals = configManager ?
        configManager.getProperty('ngdpbase.translator-reader.match-english-plurals', true) as boolean :
        true;
      const matchCamelCase = configManager ?
        configManager.getProperty('ngdpbase.translator-reader.camel-case-links', false) as boolean :
        false;

      this.pageNameMatcher = new PageNameMatcher(matchEnglishPlurals, matchCamelCase);
      if (this.linkParser) {
        this.linkParser.setPageNames(pageNames, matchEnglishPlurals, matchCamelCase);
      }
      await this.loadFormerTitles();

      logger.debug(`📄 DOMLinkHandler loaded ${pageNames.length} page names (plural matching: ${matchEnglishPlurals ? 'enabled' : 'disabled'})`);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.warn('⚠️  Failed to load page names:', errorMessage);
    }
  }

  /**
   * Load InterWiki site configuration
   */
  loadInterWikiConfiguration(): void {
    try {
      const cfg = this.engine.getManager('ConfigurationManager') as ConfigurationManager | null;
      const globalEnabled = cfg?.getProperty('ngdpbase.interwiki.enabled', true) as boolean;

      if (!globalEnabled) {
        if (this.linkParser) {
          this.linkParser.setInterWikiSites({});
        }
        return;
      }

      // Get sites from configuration
      const sitesFromCfg = cfg?.getProperty('ngdpbase.interwiki.sites', null) as Record<string, InterWikiSite> | null;

      let sites: Record<string, InterWikiSite> | null = null;
      if (sitesFromCfg && typeof sitesFromCfg === 'object') {
        sites = sitesFromCfg;
      } else {
        // Use default sites
        sites = {
          Wikipedia: { url: 'https://en.wikipedia.org/wiki/%s', enabled: true, openInNewWindow: true },
          JSPWiki:   { url: 'https://jspwiki-wiki.apache.org/Wiki.jsp?page=%s', enabled: true, openInNewWindow: true }
        };
      }

      // Filter enabled sites
      const normalized: Record<string, InterWikiSite> = {};
      for (const [name, def] of Object.entries(sites)) {
        if (!def || !def.url) continue;
        const siteEnabled = def.enabled !== false;
        if (!siteEnabled) continue;
        normalized[name] = {
          url: String(def.url),
          description: def.description || '',
          icon: def.icon || '',
          enabled: true,
          openInNewWindow: def.openInNewWindow !== false
        };
      }

      if (this.linkParser) {
        this.linkParser.setInterWikiSites(normalized);
        this.linkParser.setInterWikiCaseSensitive(interWikiCaseSensitive(cfg?.getProperty('ngdpbase.interwiki.options', {})));
      }
      logger.debug(`🌐 DOMLinkHandler loaded ${Object.keys(normalized).length} InterWiki sites`);

    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.warn('⚠️  Failed to load InterWiki configuration:', errorMessage);
    }
  }

  /**
   * Processes links in a WikiDocument
   *
   * Queries for .wiki-link elements and updates them with proper href and attributes.
   * This is the DOM-based equivalent of LinkParserHandler.process()
   *
   * @param {WikiDocument} wikiDocument - The WikiDocument to process
   * @param {RenderContext} context - Rendering context
   * @returns {Promise<WikiDocument>} Updated WikiDocument
   */
  async processLinks(wikiDocument: WikiDocument, context: RenderContext): Promise<WikiDocument> {
    if (!this.linkParser) {
      logger.warn('⚠️  DOMLinkHandler: Cannot process links without LinkParser');
      return wikiDocument;
    }

    // Query for all link elements
     
    const linkElements = wikiDocument.querySelectorAll('a.wiki-link');

    if (linkElements.length === 0) {
      return wikiDocument;
    }

    logger.debug(`🔍 DOMLinkHandler: Processing ${linkElements.length} links`);

    let processedCount = 0;
    let errorCount = 0;

    // Process each link element - use index-based loop since LinkedomNodeList doesn't support for...of
    for (let i = 0; i < linkElements.length; i++) {
      const linkElement = linkElements[i] as LinkedomElement;
      try {
        // Get link data from element
        const target: string = linkElement.getAttribute('data-wiki-link') || '';
        const displayText: string = linkElement.textContent || target;

        if (!target) {
          logger.warn('⚠️  Link element missing data-wiki-link attribute');
          continue;
        }

        // Create Link object for processing
        const linkInfo: LinkInfo = {
          text: displayText,
          target: target,
          attributes: {},
          originalText: `[${displayText}|${target}]`
        };

        // Create Link object for determineLinkType (requires Link class, not LinkInfo)
        const linkObj = new Link({
          text: displayText,
          target: target,
          originalText: `[${displayText}|${target}]`
        });

        // Determine link type
        const linkType = this.linkParser.determineLinkType(linkObj);

        // Process link based on type
        const missingFile = await this.processLinkByType(linkElement, linkInfo, linkType, context);
        if (missingFile !== null) {
          linkElement.replaceWith(this.fileNotFoundNode(wikiDocument, missingFile));
          processedCount++;
          continue;
        }

        // Apply author attributes from the third link segment
        // ([Text|Target|class='…' …]) AFTER type processing so the custom
        // class extends (not loses) the wiki-link base classes. Parsing and
        // whitelisting delegate to LinkParser.parseAttributes.
        const rawAttrs = linkElement.getAttribute('data-wiki-attrs');
        if (rawAttrs) {
          const parsed = this.linkParser.parseAttributes(rawAttrs);
          for (const [name, value] of Object.entries(parsed)) {
            if (typeof value !== 'string') continue;
            if (name === 'class') {
              linkElement.className = `${linkElement.className} ${value}`.trim();
            } else {
              linkElement.setAttribute(name, value);
            }
          }
          linkElement.removeAttribute('data-wiki-attrs');
        }

        processedCount++;

      } catch (error) {
        errorCount++;
        const errorMessage = error instanceof Error ? error.message : String(error);
        logger.error('❌ Error processing link:', errorMessage);

        // Add error class on error
        linkElement.className = linkElement.className + ' wiki-link-error';
      }
    }

    logger.debug(`✅ DOMLinkHandler: Processed ${processedCount} links, ${errorCount} errors`);

    return wikiDocument;
  }

  /**
   * Process a link element based on its type
   *
   * @param linkElement - The link DOM element
   * @param linkInfo - Link information
   * @param linkType - Link type
   * @param context - Rendering context
   * @returns The file name, when the link names a file that is not found (#1854); else null
   */
  async processLinkByType(linkElement: LinkedomElement, linkInfo: LinkInfo, linkType: LinkType, context: RenderContext): Promise<string | null> {
    switch (linkType) {
    case 'internal':
      this.processInternalLink(linkElement, linkInfo, context);
      return this.linkFileWhenNoPage(linkElement, linkInfo, context);
    case 'external':
      this.processExternalLink(linkElement, linkInfo, context);
      break;
    case 'interwiki':
      this.processInterWikiLink(linkElement, linkInfo, context);
      break;
    case 'email':
      this.processEmailLink(linkElement, linkInfo, context);
      break;
    case 'anchor':
      this.processAnchorLink(linkElement, linkInfo, context);
      break;
    default:
      this.processInternalLink(linkElement, linkInfo, context);
      return this.linkFileWhenNoPage(linkElement, linkInfo, context);
    }
    return null;
  }

  /**
   * A link `processInternalLink` drew to no page, or to a page that only
   * loosely matches; when it names a public file instead, draw it as a link to
   * the file (#3231). A page or former title of the exact name wins (#1854).
   * Returns the name when it is a red link to a file that is not found, for
   * the caller to show the marker instead; else null.
   */
  private async linkFileWhenNoPage(linkElement: LinkedomElement, linkInfo: LinkInfo, context: RenderContext): Promise<string | null> {
    const rawTarget = linkInfo.target || linkInfo.text;
    const hashIdx = rawTarget.indexOf('#');
    const pageName = hashIdx === -1 ? rawTarget : rawTarget.slice(0, hashIdx);
    if (this.pageHoldsExactly(pageName)) return null;
    const fileId = await this.fileIdFor(pageName, context);
    if (fileId) {
      this.setFileLink(linkElement, fileId, pageName);
      return null;
    }
    const red = String(linkElement.className ?? '').split(/\s+/).includes('redlink');
    return red && this.isMissingFile(pageName, fileId) ? pageName : null;
  }

  /**
   * Process internal wiki link
   *
   * @param linkElement - The link DOM element
   * @param linkInfo - Link information
   * @param _context - Rendering context (unused)
   */

  processInternalLink(linkElement: LinkedomElement, linkInfo: LinkInfo, _context: RenderContext): void {
    const rawTarget = linkInfo.target || linkInfo.text;

    // Split off any section fragment: "PageName#slug" or "PageName#section=Heading Name"
    const hashIdx = rawTarget.indexOf('#');
    const pageName = hashIdx === -1 ? rawTarget : rawTarget.slice(0, hashIdx);
    const rawFragment = hashIdx === -1 ? '' : rawTarget.slice(hashIdx + 1);
    const fragment = rawFragment.startsWith('section=')
      ? headingSlug(rawFragment.slice('section='.length))
      : rawFragment;

    // Try fuzzy matching if PageNameMatcher is available
    let matchedPage: string | null;
    if (this.pageNameMatcher && this.pageNames.size > 0) {
      const allPages = Array.from(this.pageNames);
      matchedPage = this.pageNameMatcher.findMatch(pageName, allPages);
    } else {
      // Fallback to exact match
      matchedPage = this.pageNames.has(pageName) ? pageName : null;
    }

    // A live page is matched first; a former title counts only when none matched.
    const exists = matchedPage !== null || this.isFormerTitle(pageName);
    const targetPage = matchedPage || pageName;

    // Set href (append fragment if present)
    const base = exists
      ? `/view/${encodeURIComponent(targetPage)}`
      : `/edit/${encodeURIComponent(pageName)}`;
    const href = fragment ? `${base}#${fragment}` : base;

    linkElement.setAttribute('href', href);

    // Set class
    const baseClass = exists ? 'wikipage' : 'redlink';
     
    linkElement.className = `wiki-link ${baseClass}`;

    // Add red link styling
    if (!exists) {
       
      linkElement.setAttribute('style', 'color: red;');
       
      linkElement.setAttribute('title', `Create page: ${pageName}`);
    }
  }

  /**
   * Process external link
   *
   * @param linkElement - The link DOM element
   * @param linkInfo - Link information
   * @param _context - Rendering context (unused)
   */
  processExternalLink(linkElement: LinkedomElement, linkInfo: LinkInfo, _context: RenderContext): void {
    const url = linkInfo.target || linkInfo.text;

    // Set href
     
    linkElement.setAttribute('href', url);

    // Set class
     
    linkElement.className = 'wiki-link external-link';

    // Set target and rel for security
     
    linkElement.setAttribute('target', '_blank');
     
    linkElement.setAttribute('rel', 'noopener noreferrer');
  }

  /**
   * Process InterWiki link
   *
   * @param linkElement - The link DOM element
   * @param linkInfo - Link information
   * @param _context - Rendering context (unused)
   */
  processInterWikiLink(linkElement: LinkedomElement, linkInfo: LinkInfo, _context: RenderContext): void {
    const target = linkInfo.target || linkInfo.text;

    // Parse InterWiki format: WikiName:PageName
    const match = target.match(/^([A-Za-z0-9]+):(.+)$/);
    if (!match) {
      logger.warn(`⚠️  Invalid InterWiki format: ${target}`);
      return;
    }

    const [, wikiName, pageName] = match;
    if (!this.linkParser) {
      return;
    }
    const siteConfig = this.linkParser.findInterWikiSite(wikiName);

    if (!siteConfig) {
      logger.warn(`⚠️  Unknown InterWiki site: ${wikiName}`);
      return;
    }

    // Generate URL
    const url = siteConfig.url.replace('%s', encodeURIComponent(pageName));

    // Set href
     
    linkElement.setAttribute('href', url);

    // Set class
     
    linkElement.className = `wiki-link interwiki-link interwiki-${wikiName.toLowerCase()}`;

    // Set target and rel
    if (siteConfig.openInNewWindow !== false) {
       
      linkElement.setAttribute('target', '_blank');
       
      linkElement.setAttribute('rel', 'noopener noreferrer');
    }

    // Set title
    if (siteConfig.description) {
       
      linkElement.setAttribute('title', `${siteConfig.description}: ${linkInfo.text}`);
    }
  }

  /**
   * Process email link
   *
   * @param linkElement - The link DOM element
   * @param linkInfo - Link information
   * @param _context - Rendering context (unused)
   */
  processEmailLink(linkElement: LinkedomElement, linkInfo: LinkInfo, _context: RenderContext): void {
    const email = linkInfo.target || linkInfo.text;

    // Set href
     
    linkElement.setAttribute('href', email);

    // Set class
     
    linkElement.className = 'wiki-link email-link';
  }

  /**
   * Process anchor link
   *
   * @param linkElement - The link DOM element
   * @param linkInfo - Link information
   * @param _context - Rendering context (unused)
   */
  processAnchorLink(linkElement: LinkedomElement, linkInfo: LinkInfo, _context: RenderContext): void {
    const anchor = linkInfo.target || linkInfo.text;

    // Resolve "#section=Heading Name" to a slug (#1024); "#slug" passes through
    const rawAnchor = anchor.startsWith('#') ? anchor.slice(1) : anchor;
    const href = rawAnchor.startsWith('section=')
      ? `#${headingSlug(rawAnchor.slice('section='.length))}`
      : anchor;

    // Set href

    linkElement.setAttribute('href', href);

    // Set class
     
    linkElement.className = 'wiki-link anchor-link';
  }

  /**
   * Creates a DOM node from an extracted link element
   *
   * This method is part of the Phase 2 extraction-based parsing (Issue #114).
   * It creates a link node from a pre-extracted element instead of parsing tokens.
   *
   * @param {ExtractedLinkElement} element - Extracted element from extractJSPWikiSyntax()
   * @param {RenderContext} context - Rendering context; `pageOwner` selects the store a `[store/Title]` link resolves in (#1457)
   * @param {WikiDocument} wikiDocument - WikiDocument to create node in
   * @returns {Promise<Element>} DOM node for the link
   *
   * @example
   * const element = { type: 'link', target: 'PageName', id: 0, ... };
   * const node = await handler.createNodeFromExtract(element, context, wikiDoc);
   * // Returns: <a class="wiki-link wikipage" href="/view/PageName" data-jspwiki-id="0">PageName</a>
   *
   * @example
   * const element = { type: 'link', target: 'Click Here|PageName', id: 1, ... };
   * const node = await handler.createNodeFromExtract(element, context, wikiDoc);
   * // Returns: <a class="wiki-link wikipage" href="/view/PageName" data-jspwiki-id="1">Click Here</a>
   */
  async createNodeFromExtract(element: ExtractedLinkElement, context: RenderContext, wikiDocument: WikiDocument): Promise<LinkedomElement> {
    // Get LinkParser dynamically
    if (!this.linkParser) {
      this.linkParser = new LinkParser();
    }

    // Parse display text and target from pipe syntax
    // Format can be:
    // - "PageName" -> display and target are same
    // - "Display|Target" -> custom display text
    // - "Display|Target|attr='value' …" -> author attributes (whitelisted)
    const parts = element.target.split('|').map(s => s.trim());
    const displayText = parts.length > 1 ? parts[0] : parts[0];
    const linkTarget = parts.length > 1 ? parts[1] : parts[0];
    const authorAttrString = parts.length > 2 ? parts.slice(2).join('|') : '';

    // Create Link object for determineLinkType (requires Link class, not LinkInfo)
    const linkObj = new Link({
      text: displayText,
      target: linkTarget,
      originalText: element.syntax || `[${element.target}]`
    });

    // Determine link type (internal, external, interwiki, email, anchor)
    const linkType = this.linkParser.determineLinkType(linkObj);

    // Create anchor element with base attributes
    const node = wikiDocument.createElement('a', {
      'class': 'wiki-link',
      'data-jspwiki-id': element.id.toString()
    });

    node.textContent = displayText;

    // Process based on link type
    switch (linkType) {
    case 'internal': {
      // Internal wiki link - check if page exists.
      // Split off any section fragment first: "PageName#slug" or
      // "PageName#section=Heading Name" (#1024). Without this the fragment is
      // treated as part of the page name and every section link redlinks.
      const hashIdx = linkTarget.indexOf('#');
      const pageName = hashIdx === -1 ? linkTarget : linkTarget.slice(0, hashIdx);
      const rawFragment = hashIdx === -1 ? '' : linkTarget.slice(hashIdx + 1);
      const fragment = rawFragment.startsWith('section=')
        ? headingSlug(rawFragment.slice('section='.length))
        : rawFragment;

      // A private page's link: `[store/Title]` in the store of the page the
      // link is written in (#1457).
      //
      // On a PUBLIC page it renders identically for every reader — no
      // existence lookup, no redlink — because that page's HTML is cached and
      // shared by role, so a per-reader appearance would say whether a private
      // page exists. `/vaults/…` already answers 404 to anyone else.
      //
      // On a PRIVATE page nothing is cached for anyone to read, and only the
      // owner or a delegate is there at all, so the link says what it found
      // (operator, 2026-09-23): a page that is not in the store renders red
      // and points at its editor, which is how the owner creates it — the same
      // affordance a public red link is. `privateLinkTitles` is the render's
      // one answer to that question, resolved as the reader; a store missing
      // from it is one this reader cannot open, and those links stay neutral.
      const owner = readPageOwner(context);
      const privateTarget = owner ? parsePrivateLinkTarget(pageName) : null;
      if (owner && privateTarget) {
        const name = formatPrivatePageName(owner, privateTarget.store, privateTarget.title);
        const known = readPrivateLinkTitles(context)?.get(privateTarget.store);
        const missing = known ? !known.has(privateTarget.title.toLowerCase()) : false;
        const base = pageUrl(name, missing ? 'edit' : 'view');
        node.setAttribute('href', fragment ? `${base}#${fragment}` : base);
        node.setAttribute('class', missing ? 'wiki-link private-link redlink' : 'wiki-link private-link');
        if (missing) node.setAttribute('style', 'color: red;');
        node.setAttribute('title', missing
          ? `Create page: ${pageName}`
          : `Private page in ${privateTarget.store}`);
        node.setAttribute('data-link-type', 'internal');
        node.setAttribute('data-target', pageName);
        break;
      }

      let matchedPage: string | null;

      if (this.pageNameMatcher && this.pageNames.size > 0) {
        const allPages = Array.from(this.pageNames);
        matchedPage = this.pageNameMatcher.findMatch(pageName, allPages);
      } else {
        // Fallback to exact match
        matchedPage = this.pageNames.has(pageName) ? pageName : null;
      }

      // A live page is matched first; a former title counts only when none matched.
      const exists = matchedPage !== null || this.isFormerTitle(pageName);
      const targetPage = matchedPage || pageName;

      // No page of exactly this name: a public file by this name, when there is one (#3231, #1854).
      const fileId = this.pageHoldsExactly(pageName) ? undefined : await this.fileIdFor(pageName, context);
      if (fileId) {
        this.setFileLink(node, fileId, pageName);
        break;
      }
      // No page and no file, and the name is a file's: the not-found marker, never a Create page link (#1854).
      if (!exists && this.isMissingFile(pageName, fileId)) {
        return this.fileNotFoundNode(wikiDocument, pageName, { 'data-jspwiki-id': element.id.toString() });
      }

      // Set href (append fragment if present)
      const base = exists
        ? `/view/${encodeURIComponent(targetPage)}`
        : `/edit/${encodeURIComponent(pageName)}`;
      const href = fragment ? `${base}#${fragment}` : base;
      node.setAttribute('href', href);

      // Set class
      const baseClass = exists ? 'wikipage' : 'redlink';
      node.setAttribute('class', `wiki-link ${baseClass}`);

      // Add red link styling
      if (!exists) {
        node.setAttribute('style', 'color: red;');
        node.setAttribute('title', `Create page: ${pageName}`);
      }

      node.setAttribute('data-link-type', 'internal');
      node.setAttribute('data-target', pageName);
      break;
    }

    case 'external': {
      // External link
      node.setAttribute('href', linkTarget);
      node.setAttribute('class', 'wiki-link external-link');
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
      node.setAttribute('data-link-type', 'external');
      node.setAttribute('data-target', linkTarget);
      break;
    }

    case 'interwiki': {
      // InterWiki link format: WikiName:PageName
      const match = linkTarget.match(/^([A-Za-z0-9]+):(.+)$/);
      if (match) {
        const [, wikiName, pageName] = match;
        const siteConfig = this.linkParser.findInterWikiSite(wikiName);

        if (siteConfig) {
          // Generate URL
          const url = siteConfig.url.replace('%s', encodeURIComponent(pageName));
          node.setAttribute('href', url);
          node.setAttribute('class', `wiki-link interwiki-link interwiki-${wikiName.toLowerCase()}`);

          // Set target and rel
          if (siteConfig.openInNewWindow !== false) {
            node.setAttribute('target', '_blank');
            node.setAttribute('rel', 'noopener noreferrer');
          }

          // Set title
          if (siteConfig.description) {
            node.setAttribute('title', `${siteConfig.description}: ${displayText}`);
          }

          node.setAttribute('data-link-type', 'interwiki');
          node.setAttribute('data-target', linkTarget);
        } else {
          // Unknown InterWiki site - treat as internal link
          logger.warn(`⚠️  Unknown InterWiki site: ${wikiName}`);
          node.setAttribute('href', `/view/${encodeURIComponent(linkTarget)}`);
          node.setAttribute('class', 'wiki-link redlink');
          node.setAttribute('style', 'color: red;');
          node.setAttribute('data-link-type', 'internal');
          node.setAttribute('data-target', linkTarget);
        }
      }
      break;
    }

    case 'email': {
      // Email link
      node.setAttribute('href', linkTarget);
      node.setAttribute('class', 'wiki-link email-link');
      node.setAttribute('data-link-type', 'email');
      node.setAttribute('data-target', linkTarget);
      break;
    }

    case 'anchor': {
      // Same-page anchor link. "#section=Heading Name" resolves to a slug the
      // same way the cross-page form does (#1024); a bare "#slug" passes through.
      const rawAnchor = linkTarget.slice(1);
      const href = rawAnchor.startsWith('section=')
        ? `#${headingSlug(rawAnchor.slice('section='.length))}`
        : linkTarget;
      node.setAttribute('href', href);
      node.setAttribute('class', 'wiki-link anchor-link');
      node.setAttribute('data-link-type', 'anchor');
      node.setAttribute('data-target', linkTarget);
      break;
    }

    default: {
      // Fallback to internal link
      node.setAttribute('href', `/view/${encodeURIComponent(linkTarget)}`);
      node.setAttribute('class', 'wiki-link redlink');
      node.setAttribute('style', 'color: red;');
      node.setAttribute('data-link-type', 'internal');
      node.setAttribute('data-target', linkTarget);
    }
    }

    // Apply author attributes from the third pipe segment AFTER the
    // type-specific processing so a custom class EXTENDS the base classes
    // ([Text|Page|class='btn btn-sm'] renders class="wiki-link wikipage btn
    // btn-sm"). Parsing + whitelisting delegate to LinkParser.parseAttributes.
    if (authorAttrString) {
      const parsed = this.linkParser.parseAttributes(authorAttrString);
      for (const [name, value] of Object.entries(parsed)) {
        if (typeof value !== 'string') continue;
        if (name === 'class') {
          const existing = node.getAttribute('class') ?? '';
          node.setAttribute('class', `${existing} ${value}`.trim());
        } else {
          node.setAttribute(name, value);
        }
      }
    }

    return node;
  }

  /**
   * Gets statistics about link processing
   *
   * @param {WikiDocument} wikiDocument - Document to analyze
   * @returns {LinkStatistics} Statistics
   */
  getStatistics(wikiDocument: WikiDocument): LinkStatistics {
     
    const linkElements = wikiDocument.querySelectorAll('a.wiki-link');

    const stats: LinkStatistics = {
      totalLinks: linkElements.length,
      linkTypes: {
        internal: 0,
        external: 0,
        interwiki: 0,
        email: 0,
        anchor: 0,
        error: 0
      },
      redLinks: 0
    };

    // Use index-based loop since LinkedomNodeList doesn't support for...of
    for (let i = 0; i < linkElements.length; i++) {
      const linkElement = linkElements[i] as LinkedomElement;
      const className: string = linkElement.className || '';

      if (className.includes('error')) {
        stats.linkTypes.error++;
      } else if (className.includes('redlink')) {
        stats.linkTypes.internal++;
        stats.redLinks++;
      } else if (className.includes('wikipage')) {
        stats.linkTypes.internal++;
      } else if (className.includes('external-link')) {
        stats.linkTypes.external++;
      } else if (className.includes('interwiki-link')) {
        stats.linkTypes.interwiki++;
      } else if (className.includes('email-link')) {
        stats.linkTypes.email++;
      } else if (className.includes('anchor-link')) {
        stats.linkTypes.anchor++;
      }
    }

    return stats;
  }

  /**
   * Refresh page names cache (called when pages are added/removed)
   */
  async refreshPageNames(): Promise<void> {
    if (this.pageManager) {
      await this.loadPageNames();
    }
  }

  /**
   * Add a single page name to the known pages set (incremental update on page create/rename).
   * Avoids the full getAllPages() reload cost of refreshPageNames().
   * @param {string} pageName - Page name to add
   */
  addPageName(pageName: string): void {
    this.pageNames.add(pageName);
    if (this.linkParser) {
      this.linkParser.addPageName(pageName);
    }
    // A rename saves the page under its new title and records the old one;
    // pick that up so links written with the old title stay live.
    void this.loadFormerTitles();
  }

  /**
   * Remove a single page name from the known pages set (incremental update on page delete/rename).
   * @param {string} pageName - Page name to remove
   */
  removePageName(pageName: string): void {
    this.pageNames.delete(pageName);
    // LinkParser has no targeted remove; stale entry is harmless until next refreshPageNames()
  }
}

export default DOMLinkHandler;

