/**
 * MiniSearchProvider - Full-text search provider using MiniSearch
 *
 * Provides client-side full-text search with stemming, stopwords, and field boosting.
 * Suitable for small to medium-sized wikis (<10,000 pages).
 *
 * Configuration keys (all lowercase):
 * - ngdpbase.search.provider.minisearch.indexdir - Directory for persisted index
 * - ngdpbase.search.provider.minisearch.stemming - Enable/disable stemming
 * - ngdpbase.search.provider.minisearch.boost.title - Title field boost factor
 * - ngdpbase.search.provider.minisearch.boost.systemcategory - System category boost
 * - ngdpbase.search.provider.minisearch.boost.userkeywords - User keywords boost
 * - ngdpbase.search.provider.minisearch.boost.tags - Tags boost
 * - ngdpbase.search.provider.minisearch.maxresults - Maximum results to return
 * - ngdpbase.search.provider.minisearch.snippetlength - Snippet length in characters
 * - ngdpbase.search.provider.minisearch.flushinterval - Document persistence flush interval (ms)
 *
 * Related: GitHub Issue #102 - Configuration reorganization
 * Related: GitHub Issue #267 - Incremental search index + document persistence
 */

import BaseSearchProvider, { SearchResult, SearchOptions, SearchCriteria, SearchStatistics, BackupData, WikiEngine } from './BaseSearchProvider.js';
import { ANONYMOUS_SUBJECT } from '../managers/UserManager.js';
import { WikiPage } from '../types/index.js';
import lunr from 'lunr';
import MiniSearch from 'minisearch';
import { searchQueryToMiniSearch } from './searchQueryToMiniSearch.js';
import { mayActInPrivateContainer } from '../utils/privateStoreAccess.js';
import { parsePrivatePageName } from '../utils/privateStorePath.js';
import { fileUuidOfSearchKey } from '../utils/fileRecords.js';
import type { ActorContext } from '../context/ActorContext.js';
import logger from '../utils/logger.js';
import fs from 'fs-extra';
import path from 'path';
import type MetricsManager from '../managers/MetricsManager.js';

/**
 * The indexed text fields, in the order the boosts are configured. #1736: the
 * index is MiniSearch, which adds, replaces and removes one page at a time; a
 * Lunr index could only be rebuilt in full, which froze the site for seconds
 * on every save of a large instance. Lunr is kept for its English stemmer and
 * stop-word list only, so a word matches exactly what it matched before.
 */
const INDEXED_FIELDS = ['title', 'content', 'systemCategory', 'knowledgeRole', 'userKeywords', 'tags', 'keywords', 'urlTokens'] as const;

/** When `buildIndex()` last finished, and why (#2955). */
export interface IndexBuildRecord {
  /** ISO time the build finished. */
  at: string;
  /** Why it ran: `startup`, `Reindex by <user>`, `Rebuild by <user>`. */
  trigger: string;
  documents: number;
  /** From the saved `documents.json`, or by reading every page. */
  path: 'saved copy' | 'page scan';
}

/** How long after the last change `documents.json` is written (#1736). */
const PERSIST_DEBOUNCE_MS = 2000;

/**
 * Document structure for indexing
 */
/**
 * Widen the last term of a query to a prefix match (#884).
 *
 * Lunr's `*` wildcard, applied only to the final term: someone mid-word wants
 * completions, someone who submitted a finished query does not. Earlier terms
 * are words the user has already finished typing and stay exact.
 *
 * Left alone when the last term already carries Lunr syntax — a wildcard, a
 * field scope (`title:x`), or a presence operator (`+`/`-`). Appending `*` to
 * those either duplicates an existing wildcard or corrupts the operator, and
 * silently mangling a query the caller wrote deliberately is worse than not
 * helping.
 *
 * @param query - Raw user query
 * @returns The query with its last term widened, or unchanged
 */
export function applyPrefixToLastTerm(query: string): string {
  const trimmed = query.trim();
  if (!trimmed) return query;

  const parts = trimmed.split(/\s+/);
  const last = parts[parts.length - 1];

  if (last.includes('*') || last.includes(':') || last.startsWith('+') || last.startsWith('-')) {
    return query;
  }
  // A term Lunr would tokenise away entirely gains nothing from a wildcard.
  if (!/[a-z0-9]/i.test(last)) return query;

  parts[parts.length - 1] = `${last}*`;
  return parts.join(' ');
}

/**
 * Split URLs found in page content into searchable word tokens (#884).
 *
 * A URL indexed as one opaque string only ever matches if the reader types it
 * in full. Splitting on the separators that carry no meaning — `[/:._\-?&=#]`
 * — turns `https://en.wikipedia.org/wiki/Volcano` into `en wikipedia org wiki
 * volcano`, so the domain and the path words each become findable terms.
 *
 * Deliberately conservative about what counts as a URL: only `http(s)://`
 * matches. Bare domains would drag in ordinary prose containing dots, and
 * abbreviations like "e.g." would tokenise into noise.
 *
 * Numeric-only and single-character fragments are dropped — port numbers, path
 * ids and `v2`-style noise add index weight without ever being searched for.
 *
 * @param content - Page body
 * @returns Space-joined tokens, or '' when the page links nowhere
 */
export function tokenizeUrls(content: string): string {
  if (!content || !content.includes('://')) return '';

  const urls = content.match(/https?:\/\/[^\s)<>"'\]]+/gi);
  if (!urls) return '';

  const seen = new Set<string>();
  for (const url of urls) {
    for (const raw of url.replace(/^https?:\/\//i, '').split(/[/:._\-?&=#]+/)) {
      const token = raw.toLowerCase();
      if (token.length < 2) continue;
      if (/^\d+$/.test(token)) continue;
      seen.add(token);
    }
  }
  return [...seen].join(' ');
}

interface IndexedDocument {
  id: string;
  title: string;
  content: string;
  body: string;
  systemCategory: string;
  /** #706: opt-in knowledge-graph role (source|citation|concept|''). Empty
   *  string when the field is absent — the common case for most pages. */
  knowledgeRole: string;
  userKeywords: string;
  /** #893: machine/automation keywords (comma-joined, mirrors userKeywords).
   *  Filter-only — not an indexed text field. */
  systemKeywords?: string;
  /** #893: editorial lifecycle state (draft|review|published). Empty/absent
   *  means 'published'. Filter-only. */
  status?: string;
  tags: string;
  keywords: string;
  /** #884: URLs found in the body, split into their component words so a
   *  domain or path segment is a searchable term. Empty when the page links
   *  nowhere — the common case for prose pages. */
  urlTokens: string;
  lastModified: string;
  /** ISO 8601 page creation timestamp (#754, v3.33.0). Optional because
   *  pre-migration synthetic test data may omit it. Indexed so #774's
   *  `dateField=created` filter can read it without a separate lookup. */
  created?: string;
  uuid: string;
  /** Original page author (from metadata.author frontmatter field) */
  author?: string;
  /** Last editor (from metadata.editor frontmatter field) */
  editor?: string;
  /** True if this page has location === 'private' in the page index */
  isPrivate?: boolean;
  /** Username that created the page (only set when isPrivate === true) */
  creator?: string;
  /** Frontmatter audience principals (#626) — populated for all pages, consulted at search time when isPrivate */
  audience?: string[];
  /** 'file' on a public file record's document (#3308). Set by the indexer from the file-save path only, never read from front matter. */
  kind?: 'file';
}

/**
 * Provider configuration
 */
interface MiniSearchConfig {
  indexDir: string;
  stemming: boolean;
  boost: {
    title: number;
    urlTokens?: number;
    systemCategory: number;
    knowledgeRole: number;
    userKeywords: number;
    tags: number;
    keywords: number;
  };
  maxResults: number;
  snippetLength: number;
}

/**
 * Configuration Manager interface
 */
interface ConfigurationManager {
  getProperty<T>(key: string, defaultValue: T): T;
  getResolvedDataPath(key: string, defaultValue: string): string;
}

/**
 * Page Manager interface
 */
interface PageManager {
  getAllPages(): Promise<string[]>;
  // #1422/#1419: the caller's context. An index build has no caller, so it
  // reads as ANONYMOUS_SUBJECT by name — and that is also the rule: a shared
  // index must not contain a sealed page, which resolves only through its
  // owner's session.
  getPage(pageName: string, ctx: unknown): Promise<WikiPage | null>;
  /** #3275: the public file records, as `files/{uuid}` and page data, that share this index. */
  listSharedFileSearchData?(): Promise<Array<{ name: string; content: string; metadata: Record<string, unknown> }>>;
}

/**
 * MiniSearchProvider - Full-text search using MiniSearch
 */
class MiniSearchProvider extends BaseSearchProvider {
  private searchIndex: MiniSearch<IndexedDocument> | null;
  private persistTimer: NodeJS.Timeout | null = null;
  private documents: Record<string, IndexedDocument>;
  private config: MiniSearchConfig | null;
  private flushInterval: NodeJS.Timeout | null = null;
  private documentsPath: string | null = null;
  private lastBuildPath: string | null = null;
  private lastBuild: IndexBuildRecord | null = null;

  constructor(engine: WikiEngine) {
    super(engine);
    this.searchIndex = null;
    this.documents = {};
    this.config = null;
  }

  /**
   * Initialize the MiniSearch search provider
   * Loads configuration from ConfigurationManager
   * @returns {Promise<void>}
   */
  async initialize(): Promise<void> {
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    if (!configManager) {
      throw new Error('MiniSearchProvider requires ConfigurationManager');
    }

    // indexDir uses getResolvedDataPath to support INSTANCE_DATA_FOLDER
    const indexDir = configManager.getResolvedDataPath(
      'ngdpbase.search.provider.minisearch.indexdir',
      './search-index'
    );

    // Load provider-specific settings (ALL LOWERCASE)
    this.config = {
      indexDir,
      stemming: configManager.getProperty<boolean>(
        'ngdpbase.search.provider.minisearch.stemming',
        true
      ),
      boost: {
        title: configManager.getProperty<number>(
          'ngdpbase.search.provider.minisearch.boost.title',
          10
        ),
        systemCategory: configManager.getProperty<number>(
          'ngdpbase.search.provider.minisearch.boost.systemcategory',
          8
        ),
        // #706: knowledge-role boost — same weight as system-category since
        // both are short, high-signal axis fields.
        knowledgeRole: configManager.getProperty<number>(
          'ngdpbase.search.provider.minisearch.boost.knowledgerole',
          8
        ),
        userKeywords: configManager.getProperty<number>(
          'ngdpbase.search.provider.minisearch.boost.userkeywords',
          6
        ),
        tags: configManager.getProperty<number>(
          'ngdpbase.search.provider.minisearch.boost.tags',
          5
        ),
        keywords: configManager.getProperty<number>(
          'ngdpbase.search.provider.minisearch.boost.keywords',
          4
        ),
        // #884: below every metadata field and above raw content. A domain
        // match is a real signal — someone searching "wikipedia" wants pages
        // citing it — but weaker than a page actually being *about* the term.
        urlTokens: configManager.getProperty<number>(
          'ngdpbase.search.provider.minisearch.boost.urltokens',
          3
        )
      },
      maxResults: configManager.getProperty<number>(
        'ngdpbase.search.provider.minisearch.maxresults',
        50
      ),
      snippetLength: configManager.getProperty<number>(
        'ngdpbase.search.provider.minisearch.snippetlength',
        200
      )
    };

    // Set up documents persistence
    this.documentsPath = path.resolve(indexDir, 'documents.json');
    fs.mkdirSync(indexDir, { recursive: true });
    await this.loadPersistedDocuments();
    this.lastBuildPath = path.resolve(indexDir, 'index-build.json');
    this.lastBuild = await fs.readJson(this.lastBuildPath).catch(() => null) as IndexBuildRecord | null;

    // Set up periodic flush (default 5 minutes)
    const intervalMs = configManager.getProperty<number>(
      'ngdpbase.search.provider.minisearch.flushinterval',
      300000
    );
    this.flushInterval = setInterval(() => { void this.persistDocuments(); }, intervalMs).unref();

    this.initialized = true;

    logger.info('[MiniSearchProvider] Initialized with stemming=' +
      this.config.stemming + ', maxResults=' + this.config.maxResults);
    logger.info(`[MiniSearchProvider] Documents path: ${this.documentsPath}, flush interval: ${intervalMs}ms`);
  }

  /**
   * Load persisted documents from disk
   */
  private async loadPersistedDocuments(): Promise<void> {
    if (!this.documentsPath) return;
    try {
      const raw = await fs.readFile(this.documentsPath, 'utf8');
      const data = JSON.parse(raw) as { savedAt: string; documents: Record<string, IndexedDocument> };
      this.documents = data.documents;
      // #1458: a `documents.json` written before #1456 holds private page text
      // in plaintext. It is dropped as it is read, so the rest of this process
      // never sees it; the next persist rewrites the file without it.
      const loaded = Object.keys(this.documents).length;
      this.documents = this.sharedDocuments();
      const dropped = loaded - Object.keys(this.documents).length;
      if (dropped > 0) {
        logger.info(`[MiniSearchProvider] Dropped ${dropped} private document(s) found in the persisted index (#1458)`);
        // Written back at once: the point is that the plaintext leaves the
        // disk, not merely that this process stops reading it.
        await this.persistDocuments();
      }
      logger.info(`[MiniSearchProvider] Loaded ${Object.keys(this.documents).length} documents from disk`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        logger.info('[MiniSearchProvider] No persisted documents found, will build from pages');
      } else {
        logger.warn('[MiniSearchProvider] Failed to load persisted documents:', (err as Error).message);
      }
    }
  }

  /**
   * Is this document a private page's (#1458)? Either its name is a private
   * path (#1456) or the document itself says so — a document written before
   * private pages left the shared indexes has the flag and an ordinary title.
   */
  private static isPrivateDocument(name: string, doc: IndexedDocument | undefined): boolean {
    return parsePrivatePageName(name) !== null || doc?.isPrivate === true;
  }

  /**
   * The documents that may be written to a shared place — `documents.json`
   * and the backup that carries it off this host (#1458).
   *
   * Private page text sat in both in plaintext before #1456. This is the one
   * rule that keeps it out, whatever put it in the map: a private page's text
   * lives in its own store's search index and nowhere else.
   */
  private sharedDocuments(): Record<string, IndexedDocument> {
    const out: Record<string, IndexedDocument> = {};
    for (const [name, doc] of Object.entries(this.documents)) {
      if (MiniSearchProvider.isPrivateDocument(name, doc)) continue;
      out[name] = doc;
    }
    return out;
  }

  /**
   * Persist documents to disk — the shared ones only (#1458).
   */
  private async persistDocuments(): Promise<void> {
    if (!this.documentsPath) return;
    const documents = this.sharedDocuments();
    // Nothing in memory and no file on disk: there is nothing to say. When a
    // file DOES exist it is rewritten even for an empty map, so a purge of
    // private documents reaches the disk rather than leaving the old file.
    if (Object.keys(documents).length === 0 && !(await fs.pathExists(this.documentsPath))) return;
    try {
      const data = { savedAt: new Date().toISOString(), documents };
      await fs.writeFile(this.documentsPath, JSON.stringify(data), 'utf8');
      logger.debug(`[MiniSearchProvider] Persisted ${Object.keys(documents).length} documents to disk`);
    } catch (err) {
      logger.error('[MiniSearchProvider] Failed to persist documents:', (err as Error).message);
    }
  }

  /**
   * A term as both the index and a query read it: lower-cased, stop words
   * dropped, and stemmed with Lunr's English stemmer when stemming is on, so a
   * word matches what it matched under Lunr (#1736).
   */
  private processTerm(term: string): string | null {
    const lower = term.toLowerCase();
    const token = new lunr.Token(lower, {});
    if (!lunr.stopWordFilter(token)) return null;
    return this.config?.stemming === false ? lower : lunr.stemmer(token).toString();
  }

  /**
   * Build the index from the in-memory documents: at start-up and after a
   * restore. A save changes one document (`updatePageInIndex`), never this.
   */
  private rebuildSearchIndexFromDocuments(): void {
    if (!this.config) return;
    const index = new MiniSearch<IndexedDocument>({
      fields: [...INDEXED_FIELDS],
      idField: 'id',
      processTerm: (term) => this.processTerm(term)
    });
    index.addAll(Object.values(this.documents));
    this.searchIndex = index;
  }

  /** The configured field boosts, for every search. Content is the 1.0 baseline. */
  private fieldBoosts(): Record<string, number> {
    const b = this.config?.boost;
    if (!b) return {};
    return {
      title: b.title, systemCategory: b.systemCategory, knowledgeRole: b.knowledgeRole,
      userKeywords: b.userKeywords, tags: b.tags, keywords: b.keywords, urlTokens: b.urlTokens ?? 3, content: 1
    };
  }

  /**
   * Write `documents.json` shortly after the last change rather than on every
   * save (#1736). The interval flush and `close()` still write it.
   */
  private schedulePersist(): void {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.persistDocuments();
    }, PERSIST_DEBOUNCE_MS);
    this.persistTimer.unref?.();
  }

  /**
   * Convert page data from WikiRoutes into a IndexedDocument
   */
  private buildDocumentFromPageData(pageName: string, pageData: Record<string, unknown>): IndexedDocument {
    const toStr = (val: unknown, fallback = ''): string => {
      if (typeof val === 'string') return val;
      if (typeof val === 'number' || typeof val === 'boolean') return String(val);
      return fallback;
    };
    const toStrArr = (v: unknown): string[] => {
      if (Array.isArray(v)) return v.map(String).filter(Boolean);
      if (typeof v === 'string' && v) return [v];
      return [];
    };

    const metadata = (pageData.metadata as Record<string, unknown>) || {};
    const userKeywordsRaw = metadata['user-keywords'];
    const userKeywords = Array.isArray(userKeywordsRaw)
      ? userKeywordsRaw.join(',')
      : toStr(userKeywordsRaw);
    // #893: system-keywords (machine bucket) + status stored for filtering,
    // same comma-join shape as userKeywords.
    const systemKeywordsRaw = metadata['system-keywords'];
    const systemKeywords = Array.isArray(systemKeywordsRaw)
      ? systemKeywordsRaw.join(',')
      : toStr(systemKeywordsRaw);
    const status = toStr(metadata['status']);
    const tagsRaw = metadata['tags'];
    const tags = Array.isArray(tagsRaw) ? tagsRaw.join(' ') : toStr(tagsRaw);
    const content = toStr(pageData.content);

    // #802 Slice 4: `private:true` is the sole privacy signal. Legacy
    // `system-location:'private'` fallback retired after the migration.
    // `pageData.isPrivate` is kept as a caller-level convenience for callers
    // that pre-derived the flag from frontmatter (back-compat for in-memory data).
    const isPrivate = metadata.private === true || pageData.isPrivate === true;
    const creator = typeof pageData.creator === 'string' ? pageData.creator
      : typeof metadata.author === 'string' ? metadata.author
        : undefined;
    // #626: denormalize frontmatter audience for all pages so the search-time
    // filter can honor it (mirrors ElasticsearchSearchProvider). Populated
    // unconditionally; consulted only when isPrivate at search time.
    const audience = toStrArr(metadata['audience']);
    // #3308: the marker comes from the indexer's own call (top level of the page data), and only for a
    // `files/{uuid}` key. A page's front matter or its name cannot set it.
    const kind = pageData.kind === 'file' && fileUuidOfSearchKey(pageName) !== null ? 'file' as const : undefined;

    return {
      id: pageName,
      title: toStr(metadata.title) || pageName,
      content,
      body: content,
      systemCategory: toStr(metadata['system-category']),
      knowledgeRole: toStr(metadata['knowledge-role']),
      userKeywords,
      systemKeywords: systemKeywords || undefined,
      status: status || undefined,
      tags,
      keywords: `${userKeywords} ${tags}`,
      urlTokens: tokenizeUrls(content),
      lastModified: toStr(metadata.lastModified),
      created: toStr(metadata.created) || undefined,
      uuid: toStr(metadata.uuid),
      author: toStr(metadata.author) || undefined,
      editor: toStr(metadata.editor) || undefined,
      isPrivate: isPrivate || undefined,
      creator: isPrivate ? creator : undefined,
      audience: audience.length > 0 ? audience : undefined,
      ...(kind ? { kind } : {})
    };
  }

  /**
   * Get provider information
   * @returns {Object} Provider metadata
   */
  getProviderInfo(): { name: string; version: string; description: string; features: string[] } {
    return {
      name: 'MiniSearchProvider',
      version: '1.0.0',
      description: 'Full-text search using MiniSearch',
      features: ['full-text', 'stemming', 'field-boosting', 'snippets', 'suggestions']
    };
  }

  /** The last finished build (#2955): kept in memory and in `index-build.json` beside `documents.json`. */
  getLastBuild(): IndexBuildRecord | null {
    return this.lastBuild;
  }

  private async recordBuild(trigger: string, how: IndexBuildRecord['path']): Promise<void> {
    this.lastBuild = { at: new Date().toISOString(), trigger, documents: Object.keys(this.documents).length, path: how };
    if (!this.lastBuildPath) return;
    try {
      await fs.writeJson(this.lastBuildPath, this.lastBuild);
    } catch (err) {
      logger.warn('[MiniSearchProvider] Could not save the last build record:', (err as Error).message);
    }
  }

  /**
   * Build search index from all pages
   * @param {string} trigger - Why it runs, kept as the last build's trigger
   * @returns {Promise<void>}
   */
  async buildIndex(trigger = 'startup'): Promise<void> {
    const metricsStart = Date.now();

    // Fast path: documents already loaded from disk — skip NAS reads entirely
    if (Object.keys(this.documents).length > 0) {
      // #1419: a document persisted before sealed pages were kept out of the
      // index would otherwise be reloaded on every boot. Drop any entry that
      // is not shared-indexable now; the page list is in memory, no NAS read.
      const pageManager = this.engine.getManager<{ isSharedIndexable(id: string): boolean }>('PageManager');
      // #1456/#1458: a document written for a private page, before private
      // pages left the shared indexes, goes too — even when a public page now
      // has its title. The private half of this test needs no PageManager: a
      // private document is one whatever else is or is not loaded.
      const sealed = Object.keys(this.documents).filter((name) =>
        MiniSearchProvider.isPrivateDocument(name, this.documents[name])
        || (pageManager ? !pageManager.isSharedIndexable(name) : false));
      for (const name of sealed) delete this.documents[name];
      if (sealed.length > 0) {
        logger.info(`[MiniSearchProvider] Dropped ${sealed.length} persisted document(s) that may not be in a shared index`);
        await this.persistDocuments();
      }
    }

    // #3308: an index saved before the marker existed holds file documents with none. Mark each
    // `files/{uuid}` document in place by its key (no record is read), and save once if any changed.
    // A second start finds nothing to mark and writes nothing.
    let marked = 0;
    for (const [name, doc] of Object.entries(this.documents)) {
      if (doc.kind === undefined && fileUuidOfSearchKey(name) !== null) {
        doc.kind = 'file';
        marked++;
      }
    }
    if (marked > 0) {
      logger.info(`[MiniSearchProvider] Marked ${marked} persisted file document(s) as files`);
      await this.persistDocuments();
    }

    // The purge above can empty the map — an instance whose persisted index
    // held only private documents. There is then nothing warm to rebuild
    // from, so the cold path below reads the public pages (#1458).
    if (Object.keys(this.documents).length > 0) {
      this.rebuildSearchIndexFromDocuments();
      this.engine.getManager<MetricsManager>('MetricsManager')
        ?.recordSearchRebuild?.(Date.now() - metricsStart);
      logger.info(`[MiniSearchProvider] Index rebuilt from ${Object.keys(this.documents).length} persisted documents (no NAS reads)`);
      await this.recordBuild(trigger, 'saved copy');
      return;
    }

    // Cold path: no documents in memory — read all pages from NAS (existing logic)
    const pageManager = this.engine.getManager<PageManager>('PageManager');
    if (!pageManager) {
      logger.warn('[MiniSearchProvider] PageManager not available for indexing');
      return;
    }

    try {
      const pageNames = await pageManager.getAllPages();
      const documents: Record<string, IndexedDocument> = {};

      // #626: cold path now uses buildDocumentFromPageData so isPrivate /
      // creator / audience are populated for all pages. Pre-#626 the cold
      // path inlined a partial doc shape that omitted these fields, leaving
      // a window after first index where private pages were searchable as
      // public until the next savePage triggered an incremental re-index.
      for (const pageName of pageNames) {
        const pageData = await pageManager.getPage(pageName, ANONYMOUS_SUBJECT);
        if (!pageData) {
          continue; // Skip if page can't be loaded
        }
        const document = this.buildDocumentFromPageData(
          pageName,
          pageData as unknown as Record<string, unknown>
        );
        // #1458: the cold path is a scan, and a scan must not put private text
        // into a shared index either. A private page's text belongs to its own
        // store's search index and nowhere else.
        if (MiniSearchProvider.isPrivateDocument(pageName, document)) continue;
        documents[pageName] = document;
      }
      // #3275: the public file records share the index with the pages.
      for (const file of (await pageManager.listSharedFileSearchData?.()) ?? []) {
        documents[file.name] = this.buildDocumentFromPageData(file.name, { content: file.content, metadata: file.metadata, kind: 'file' });
      }

      this.documents = documents;
      this.rebuildSearchIndexFromDocuments();

      this.engine.getManager<MetricsManager>('MetricsManager')?.recordSearchRebuild?.(Date.now() - metricsStart);
      logger.info(`[MiniSearchProvider] Index built with ${Object.keys(documents).length} documents`);
      await this.persistDocuments();
      await this.recordBuild(trigger, 'page scan');
    } catch (err) {
      this.engine.getManager<MetricsManager>('MetricsManager')?.recordSearchRebuild?.(Date.now() - metricsStart);
      logger.error('[MiniSearchProvider] Failed to build search index:', err);
      throw err;
    }
  }

  /**
   * Search for pages matching the query
   * @param {string} query - Search query
   * @param {SearchOptions} options - Search options
   * @returns {Promise<SearchResult[]>} Search results
   */
  search(query: string, options: SearchOptions = {}): Promise<SearchResult[]> {
    if (!this.searchIndex || !query) {
      return Promise.resolve([] as SearchResult[]);
    }

    try {
      const maxResults = options.maxResults || this.config?.maxResults || 50;
      const effectiveQuery = options.prefixLastTerm ? applyPrefixToLastTerm(query) : query;
      const parsed = searchQueryToMiniSearch(effectiveQuery, INDEXED_FIELDS);
      if (!parsed) return Promise.resolve([] as SearchResult[]);
      const results = this.searchIndex.search(parsed, { boost: this.fieldBoosts() });

      // Private-page filtering uses the caller's context (isDocVisible).
      const wikiContext = options.wikiContext;

      const searchResults = results
        .map(result => {
          const doc = this.documents[String(result.id)];
          if (!doc) return null;

          // A private page is found only by its owner (isDocVisible).
          if (!this.isDocVisible(doc, wikiContext)) return null;

          // #3306: a file document or a page, as asked, before the limit below.
          if (options.kind && (doc.kind === 'file') !== (options.kind === 'file')) return null;

          // #627: AuthorLocked is intentionally NOT a search-visibility filter.
          // It is an *edit* constraint (parallel to git branch protection) —
          // locked pages remain freely readable. Search is a discovery surface
          // for read access; conflating edit and read on different axes weakens
          // the model. Closed wontfix; see issue for the discussion.

          // Generate snippet
          const snippet = this.generateSnippet(doc.content, query);

          return {
            name: String(result.id),
            title: doc.title,
            score: result.score,
            snippet: snippet,
            metadata: {
              wordCount: doc.content.split(/\s+/).length,
              tags: doc.tags,
              systemCategory: doc.systemCategory,
              knowledgeRole: doc.knowledgeRole,
              userKeywords: doc.userKeywords,
              systemKeywords: doc.systemKeywords,
              status: doc.status,
              lastModified: doc.lastModified,
              created: doc.created,
              author: doc.author,
              editor: doc.editor
            },
            ...(doc.kind ? { kind: doc.kind } : {})
          };
        })
        .filter((r): r is NonNullable<typeof r> => r !== null)
        .slice(0, maxResults);

      return Promise.resolve(searchResults);
    } catch (err) {
      logger.error('[MiniSearchProvider] Search failed:', err);
      return Promise.resolve([] as SearchResult[]);
    }
  }

  /**
   * Private-page visibility (#731/#716, #1382). Used by both the text path in
   * search() and the no-text advancedSearch branch. A private page lives in its
   * owner's private container: it is found only by its owner — no role, and no
   * frontmatter audience, reaches in (docs/private-stores.md, Access;
   * the same rule PolicyInformationPoint applies at Tier 0).
   *
   * This only narrows; it is not the access decision. Audience, `access`
   * rules and the policies are not here: SearchManager puts every hit through
   * the page-list door before it reaches anyone (#1962).
   */
  private isDocVisible(doc: IndexedDocument, wikiContext?: SearchOptions['wikiContext']): boolean {
    if (!doc.isPrivate) return true;
    // The forwarded request subject; SearchOptions declares its own loose shape
    // for it (one of the duplicated identity types #1399 consolidates).
    const subject = wikiContext?.userContext as unknown as ActorContext | undefined;
    return Boolean(subject && doc.creator) && mayActInPrivateContainer(subject as ActorContext, doc.creator as string);
  }

  /**
   * Advanced search with multiple criteria
   * @param {SearchCriteria} options - Search criteria
   * @returns {Promise<SearchResult[]>} Search results
   */
  async advancedSearch(options: SearchCriteria = {}): Promise<SearchResult[]> {
    const {
      query = '',
      categories = [],
      knowledgeRoles = [],
      userKeywords = [],
      systemKeywords = [],
      statuses = [],
      searchIn = ['all'],
      author = '',
      editor = ''
    } = options;
    const maxResults: number = (options.maxResults as number) ?? this.config?.maxResults ?? 50;

    // Normalize arrays
    const categoryList = Array.isArray(categories) ? categories : (categories ? [categories] : []);
    const roleList = Array.isArray(knowledgeRoles) ? knowledgeRoles : (knowledgeRoles ? [knowledgeRoles] : []);
    const keywordList = Array.isArray(userKeywords) ? userKeywords : (userKeywords ? [userKeywords] : []);
    const systemKeywordList = Array.isArray(systemKeywords) ? systemKeywords : (systemKeywords ? [systemKeywords] : []);
    const statusList = Array.isArray(statuses) ? statuses : (statuses ? [statuses] : []);
    const searchInList = Array.isArray(searchIn) ? searchIn : (searchIn ? [searchIn] : ['all']);

    let results: SearchResult[];

    if (query.trim()) {
      // Build field-specific query based on searchIn option
      let searchQuery = query;

      // If not searching all fields, construct field-specific query
      if (!searchInList.includes('all') && searchInList.length > 0) {
        // Map searchIn values to Lunr field names
        const fieldMap: Record<string, string> = {
          'title': 'title',
          'content': 'content',
          'category': 'systemCategory',
          'keywords': 'userKeywords'
        };

        const fields = searchInList
          .filter(field => fieldMap[field])
          .map(field => fieldMap[field]);

        // #740: tokenize the user query, stripping quote/punctuation chars
        // Lunr does not understand (it has no phrase syntax — `"a b"` would
        // otherwise leave a stray `"a`/`b"` term).
        const tokens = query.toLowerCase().split(/[^a-z0-9]+/i).filter(Boolean);

        if (fields.length === 1 && tokens.length > 0) {
          // Single field (the #739 title-default common case): require EVERY
          // token in that field. `+field:tok` = presence-required + field-
          // scoped → AND. Fixes #740: a multi-word query like
          // "Public Education" no longer matches a page that merely has the
          // words scattered across other fields (the Boise-ID example), and
          // each term is genuinely title-scoped (Lunr's `field:` prefix only
          // binds the next term, so the old `title:Public Education` left
          // "Education" unscoped + OR'd).
          searchQuery = tokens.map(t => `+${fields[0]}:${t}`).join(' ');
          logger.debug(`[MiniSearchProvider] Field-scoped AND search: "${searchQuery}"`);
        } else if (fields.length > 0) {
          // Multi-field: keep the prior best-effort field:query form (not the
          // reported #740 case; avoid over-engineering the multi-field query).
          searchQuery = fields.map(f => `${f}:${query}`).join(' ');
          logger.debug(`[MiniSearchProvider] Field-specific search: "${searchQuery}" (searchIn: [${searchInList.join(', ')}])`);
        }
      }

      // Start with text search. #731/#716: pass wikiContext so search()'s
      // private-page filter uses the real caller (previously dropped here,
      // which both over-hid private pages from authorized users and, on the
      // no-text branch below, leaked them).
      results = await this.search(searchQuery, {
        maxResults: maxResults * 2,
        ...(options.kind ? { kind: options.kind } : {}),
        wikiContext: options.wikiContext as SearchOptions['wikiContext']
      });
    } else {
      // No text query, get all documents — ACL-filtered (#731/#716): the
      // raw documents map has no private filter; apply the same visibility
      // rule search() uses so browse-all / category-only / keyword-only
      // page searches never expose private pages.
      const wc = options.wikiContext as SearchOptions['wikiContext'];
      results = Object.keys(this.documents)
        .filter(name => this.isDocVisible(this.documents[name], wc))
        .filter(name => !options.kind || (this.documents[name].kind === 'file') === (options.kind === 'file'))
        .map(name => ({
          name,
          title: this.documents[name].title || name,
          score: 1.0,
          snippet: this.documents[name].content.substring(0, this.config?.snippetLength ?? 200),
          metadata: {
            systemCategory: this.documents[name].systemCategory,
            knowledgeRole: this.documents[name].knowledgeRole,
            userKeywords: this.documents[name].userKeywords,
            systemKeywords: this.documents[name].systemKeywords,
            status: this.documents[name].status,
            tags: this.documents[name].tags,
            lastModified: this.documents[name].lastModified,
            created: this.documents[name].created,
            author: this.documents[name].author,
            editor: this.documents[name].editor
          },
          ...(this.documents[name].kind ? { kind: this.documents[name].kind } : {})
        }));
    }

    // Filter by categories if specified (case-insensitive)
    if (categoryList.length > 0) {
      const beforeCount = results.length;
      results = results.filter(result => {
        const docCategory = result.metadata.systemCategory;
        if (!docCategory || typeof docCategory !== 'string') {
          logger.debug(`[MiniSearchProvider] No category for: ${result.name}`);
          return false;
        }

        // Case-insensitive comparison
        const docCategoryStr = docCategory;
        const docCategoryLower = docCategoryStr.toLowerCase();
        const matches = categoryList.some(cat => cat.toLowerCase() === docCategoryLower);

        if (!matches) {
          logger.debug(`[MiniSearchProvider] Filtered out ${result.name}: category "${docCategoryStr}" not in [${categoryList.join(', ')}]`);
        }

        return matches;
      });
      logger.info(`[MiniSearchProvider] Category filter: ${beforeCount} -> ${results.length} results (filter: [${categoryList.join(', ')}])`);
    }

    // #706: Filter by knowledge-role if specified (case-insensitive). Pages
    // without a role are excluded when this filter is active — that's the
    // whole point of opting in.
    if (roleList.length > 0) {
      const beforeCount = results.length;
      const roleListLower = roleList.map(r => r.toLowerCase());
      results = results.filter(result => {
        const docRole = result.metadata.knowledgeRole;
        if (!docRole || typeof docRole !== 'string') return false;
        return roleListLower.includes(docRole.toLowerCase());
      });
      logger.info(`[MiniSearchProvider] Knowledge-role filter: ${beforeCount} -> ${results.length} results (filter: [${roleList.join(', ')}])`);
    }

    // Filter by user keywords if specified (exact word matching)
    if (keywordList.length > 0) {
      results = results.filter(result => {
        const rawKeywords = result.metadata.userKeywords;
        const docKeywords = typeof rawKeywords === 'string' ? rawKeywords : '';
        const docKeywordList = docKeywords.toLowerCase().split(',').map(k => k.trim()).filter(k => k);
        return keywordList.some(keyword =>
          docKeywordList.includes(keyword.toLowerCase().trim())
        );
      });
    }

    // #893: filter by system keywords (machine bucket) — mirrors the
    // user-keyword filter's comma-join/exact-match shape.
    if (systemKeywordList.length > 0) {
      results = results.filter(result => {
        const raw = result.metadata.systemKeywords;
        const docKeywords = typeof raw === 'string' ? raw : '';
        const docKeywordList = docKeywords.toLowerCase().split(',').map(k => k.trim()).filter(k => k);
        return systemKeywordList.some(keyword =>
          docKeywordList.includes(keyword.toLowerCase().trim())
        );
      });
    }

    // #893: filter by editorial lifecycle status. A doc without a status
    // counts as the catalog's default state (config `ngdpbase.status`
    // default:true entry; falls back to 'published' without config).
    if (statusList.length > 0) {
      const statusCatalog = this.engine.getManager<ConfigurationManager>('ConfigurationManager')
        ?.getProperty('ngdpbase.status', null) as Record<string, { label?: string; default?: boolean }> | null;
      const defaultEntry = statusCatalog && typeof statusCatalog === 'object'
        ? Object.entries(statusCatalog).find(([, cfg]) => cfg.default === true)
        : undefined;
      const defaultStatus = defaultEntry ? (defaultEntry[1].label ?? defaultEntry[0]).toLowerCase() : 'published';
      const statusListLower = statusList.map(s => s.toLowerCase().trim()).filter(Boolean);
      results = results.filter(result => {
        const raw = result.metadata.status;
        const docStatus = (typeof raw === 'string' && raw !== '' ? raw : defaultStatus).toLowerCase();
        return statusListLower.includes(docStatus);
      });
    }

    // Filter by author if specified (case-insensitive exact match against
    // metadata.author; a list matches any of its values, #2097)
    const wanted = (value: string | string[]): Set<string> =>
      new Set((Array.isArray(value) ? value : [value]).filter(Boolean).map((v) => v.toLowerCase()));
    if (author && author.length > 0) {
      const authors = wanted(author);
      results = results.filter(result => {
        const docAuthor = typeof result.metadata.author === 'string' ? result.metadata.author : '';
        return authors.has(docAuthor.toLowerCase());
      });
    }

    // Filter by editor if specified (as for author)
    if (editor && editor.length > 0) {
      const editors = wanted(editor);
      results = results.filter(result => {
        const docEditor = typeof result.metadata.editor === 'string' ? result.metadata.editor : '';
        return editors.has(docEditor.toLowerCase());
      });
    }

    // #643 / #774: filter by date range (inclusive, whole-day). `dateField`
    // selects the source field — `'modified'` (default) reads
    // `metadata.lastModified`; `'created'` reads `metadata.created` (per-page
    // creation timestamp added in #754, v3.33.0). Honours the existing
    // SearchCriteria.dateRange contract (ES already does the same).
    // Bounds are YYYY-MM-DD day edges (UTC). Missing-`created` rows are
    // treated as non-matches under `dateField=created` (every production
    // page carries `created` post-#754 backfill — the no-match path only
    // hits synthetic test data).
    const dateRange = options.dateRange;
    if (dateRange && (dateRange.from || dateRange.to)) {
      const fromTs = dateRange.from ? Date.parse(`${dateRange.from}T00:00:00.000Z`) : -Infinity;
      const toTs = dateRange.to ? Date.parse(`${dateRange.to}T23:59:59.999Z`) : Infinity;
      const dateField = options.dateField === 'created' ? 'created' : 'lastModified';
      results = results.filter(result => {
        const raw = result.metadata[dateField];
        if (typeof raw !== 'string' || !raw) return false;
        const ts = Date.parse(raw);
        return !Number.isNaN(ts) && ts >= fromTs && ts <= toTs;
      });
    }

    // Limit results
    return results.slice(0, maxResults);
  }

  /**
   * Generate a snippet with highlighted search terms
   * @param {string} content - Full content
   * @param {string} query - Search query
   * @returns {string} Content snippet
   */
  private generateSnippet(content: string, query: string): string {
    const maxLength = this.config?.snippetLength ?? 200;
    // #740: `query` may be a Lunr query string (e.g. `+title:public`), not a
    // bare phrase. Strip Lunr operators (presence +/-, `field:` prefix,
    // trailing wildcard/fuzzy/boost) and regex-escape each term before it is
    // used to build a highlight RegExp — otherwise `new RegExp('+title:...')`
    // throws "Nothing to repeat" and the whole search returns no results.
    const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const searchTerms = query
      .toLowerCase()
      .split(/\s+/)
      .map(t => t
        .replace(/^[+-]/, '')
        .replace(/^[a-z]+:/i, '')
        .replace(/[*~^].*$/, ''))
      .filter(Boolean);

    // Find best position for snippet
    let bestPosition = 0;
    let bestScore = 0;

    const words = content.split(/\s+/);
    for (let i = 0; i < words.length - 20; i++) {
      const window = words.slice(i, i + 20).join(' ').toLowerCase();
      let score = 0;

      searchTerms.forEach(term => {
        const matches = (window.match(new RegExp(escapeRe(term), 'gi')) || []).length;
        score += matches;
      });

      if (score > bestScore) {
        bestScore = score;
        bestPosition = i;
      }
    }

    // Extract snippet
    const snippetWords = words.slice(bestPosition, bestPosition + 30);
    let snippet = snippetWords.join(' ');

    if (snippet.length > maxLength) {
      snippet = snippet.substring(0, maxLength) + '...';
    }

    // Highlight search terms
    searchTerms.forEach(term => {
      const regex = new RegExp(`(${escapeRe(term)})`, 'gi');
      snippet = snippet.replace(regex, '<mark>$1</mark>');
    });

    return snippet;
  }

  /**
   * Get search suggestions for autocomplete
   * @param {string} partial - Partial search term
   * @returns {Promise<string[]>} Suggested completions
   */
  getSuggestions(partial: string): Promise<string[]> {
    if (!partial || partial.length < 2) {
      return Promise.resolve([] as string[]);
    }

    const suggestions = new Set<string>();
    const partialLower = partial.toLowerCase();
    // #3275: no reader is asked here, so a file's name and text (a PDF's, read from the file) are left out.
    const offered = Object.entries(this.documents).filter(([name]) => fileUuidOfSearchKey(name) === null);

    // Get page name suggestions
    offered.forEach(([pageName]) => {
      if (pageName.toLowerCase().includes(partialLower)) {
        suggestions.add(pageName);
      }
    });

    // Get content-based suggestions (extract common words)
    offered.forEach(([, doc]) => {
      const words = doc.content.toLowerCase().match(/\b\w{3,}\b/g) || [];
      words.forEach(word => {
        if (word.startsWith(partialLower) && suggestions.size < 10) {
          suggestions.add(word);
        }
      });
    });

    return Promise.resolve(Array.from(suggestions).slice(0, 10));
  }

  /**
   * Suggest similar pages based on content
   * @param {string} pageName - Source page name
   * @param {number} limit - Maximum suggestions
   * @returns {Promise<SearchResult[]>} Suggested pages
   */
  async suggestSimilarPages(pageName: string, limit: number = 5): Promise<SearchResult[]> {
    if (!this.searchIndex || !this.documents[pageName]) {
      return [];
    }

    try {
      const sourceDoc = this.documents[pageName];

      // Extract key terms from source page
      const words = sourceDoc.content.toLowerCase()
        .replace(/[^\w\s]/g, ' ')
        .split(/\s+/)
        .filter(word => word.length > 3);

      // Get most frequent words as search terms
      const wordCounts: Record<string, number> = {};
      words.forEach(word => {
        wordCounts[word] = (wordCounts[word] || 0) + 1;
      });

      const keyTerms = Object.entries(wordCounts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(entry => entry[0]);

      // Search for similar pages
      const query = keyTerms.join(' ');
      const results = await this.search(query, { maxResults: limit + 1 });

      // Filter out the source page
      return results.filter(result => result.name !== pageName).slice(0, limit);
    } catch (err) {
      logger.error('[MiniSearchProvider] Similar page suggestion failed:', err);
      return [];
    }
  }

  /**
   * Add or update a page in the search index incrementally
   * @param {string} pageName - Page name
   * @param {Record<string, unknown>} pageData - Page data
   * @returns {Promise<void>}
   */
  async updatePageInIndex(pageName: string, pageData: Record<string, unknown>): Promise<void> {
    const document = this.buildDocumentFromPageData(pageName, pageData);
    // #1458: the shared index takes public pages only. The page door already
    // keeps a private page out (#1462); this refuses one that reaches here by
    // any other road, rather than writing its text to `documents.json`.
    if (MiniSearchProvider.isPrivateDocument(pageName, document)) {
      logger.debug('[MiniSearchProvider] A private page is not put in the shared index (#1458)');
      return;
    }
    this.documents[pageName] = document;
    // #1736: one document in, one out — no rebuild.
    if (this.searchIndex) {
      if (this.searchIndex.has(document.id)) this.searchIndex.replace(document);
      else this.searchIndex.add(document);
    } else {
      this.rebuildSearchIndexFromDocuments();
    }
    this.schedulePersist();
    logger.debug(`[MiniSearchProvider] Incrementally updated index for page: ${pageName}`);
  }

  /**
   * Remove a page from the search index
   * @param {string} pageName - Page name to remove
   * @returns {Promise<void>}
   */
  async removePageFromIndex(pageName: string): Promise<void> {
    if (!this.documents[pageName]) {
      return;
    }

    const id = this.documents[pageName].id;
    delete this.documents[pageName];
    if (this.searchIndex?.has(id)) this.searchIndex.discard(id);
    this.schedulePersist();
  }

  /**
   * True rebuild from disk — mirrors MediaManager.rebuildIndex().
   *
   * #724: buildIndex() has a fast path that, when this.documents is
   * non-empty (always, in steady state), rebuilds Lunr from the persisted
   * map WITHOUT re-reading pages from disk. That makes a deleted page's
   * index entry ("ghost") unkillable — a normal reindex can never drop it.
   * rebuild() is the missing "Rebuild" half (vs the "Reindex"/rescan that
   * buildIndex provides): it clears the in-memory map AND deletes the
   * persisted documents.json, then forces the cold disk-scan path. Pages
   * that no longer exist on disk are dropped by construction.
   *
   * documents.json is a derived cache (regenerated here from PageManager),
   * never source data — deleting it is safe and not the data/-tree rule.
   */
  async rebuild(trigger = 'Rebuild'): Promise<void> {
    logger.info('[MiniSearchProvider] rebuild() — clearing index + persisted documents, rescanning all pages from disk');
    this.documents = {};
    try {
      if (this.documentsPath && await fs.pathExists(this.documentsPath)) {
        await fs.remove(this.documentsPath);
        logger.debug(`[MiniSearchProvider] Deleted persisted documents: ${this.documentsPath}`);
      }
    } catch (err) {
      logger.warn(`[MiniSearchProvider] Could not delete persisted documents: ${err instanceof Error ? err.message : String(err)}`);
    }
    // this.documents is now empty → buildIndex() takes the cold path:
    // re-scan every page from PageManager and re-persist. Ghosts gone.
    await this.buildIndex(trigger);
  }

  /**
   * Get all unique categories from indexed documents
   * @returns {Promise<string[]>} List of categories
   */
  getAllCategories(): Promise<string[]> {
    const categories = new Set<string>();
    Object.values(this.documents).forEach(doc => {
      if (doc.systemCategory && doc.systemCategory.trim()) {
        categories.add(doc.systemCategory.trim());
      }
    });
    return Promise.resolve(Array.from(categories).sort());
  }

  /**
   * Split a document's `userKeywords` string back into keywords.
   *
   * #862: `buildDocumentFromPageData` joins user-keywords with commas (the
   * only safe separator — keywords may contain spaces, e.g. "grow system").
   * Every consumer must split on commas too; the previous whitespace splits
   * meant a page with more than one keyword NEVER matched
   * `searchByUserKeywords`, and multi-word keywords shattered into words.
   */
  private splitUserKeywords(joined: string): string[] {
    return joined.split(',').map(k => k.trim()).filter(Boolean);
  }

  /**
   * Get all unique user keywords from indexed documents
   * @returns {Promise<string[]>} List of user keywords
   */
  getAllUserKeywords(): Promise<string[]> {
    const keywords = new Set<string>();
    Object.values(this.documents).forEach(doc => {
      if (doc.userKeywords && doc.userKeywords.trim()) {
        this.splitUserKeywords(doc.userKeywords).forEach(keyword => keywords.add(keyword));
      }
    });
    return Promise.resolve(Array.from(keywords).sort());
  }

  /**
   * #893: all unique system keywords (machine bucket) from indexed documents.
   * Mirrors getAllUserKeywords — same comma-join contract (#862). Previously
   * ES-only; needed on Lunr so the asset-picker system-keywords facet includes
   * index-derived terms like 'capture'.
   */
  getAllSystemKeywords(): Promise<string[]> {
    const keywords = new Set<string>();
    Object.values(this.documents).forEach(doc => {
      if (doc.systemKeywords && doc.systemKeywords.trim()) {
        this.splitUserKeywords(doc.systemKeywords).forEach(keyword => keywords.add(keyword));
      }
    });
    return Promise.resolve(Array.from(keywords).sort());
  }

  /**
   * Search by category only
   * @param {string} category - Category to search for
   * @returns {Promise<SearchResult[]>} Pages in category
   */
  getAllDocuments(): Promise<SearchResult[]> {
    const results = Object.values(this.documents).map(doc => ({
      name: doc.id,
      title: doc.title,
      score: 1,
      snippet: '',
      metadata: {
        wordCount: doc.content.split(/\s+/).length,
        systemCategory: doc.systemCategory,
        userKeywords: this.splitUserKeywords(doc.userKeywords),
        tags: doc.tags.split(' ').filter((t: string) => t.trim()),
        lastModified: doc.lastModified
      }
    }));
    return Promise.resolve(results);
  }

  searchByCategory(category: string): Promise<SearchResult[]> {
    if (!category) return Promise.resolve([] as SearchResult[]);

    const results = Object.values(this.documents)
      .filter(doc => doc.systemCategory &&
        doc.systemCategory.toLowerCase().includes(category.toLowerCase()))
      .map(doc => ({
        name: doc.id,
        title: doc.title,
        score: 1,
        snippet: this.generateSnippet(doc.content, category),
        metadata: {
          wordCount: doc.content.split(/\s+/).length,
          systemCategory: doc.systemCategory,
          userKeywords: this.splitUserKeywords(doc.userKeywords),
          tags: doc.tags.split(' ').filter(t => t.trim()),
          lastModified: doc.lastModified
        }
      }));
    return Promise.resolve(results);
  }

  /**
   * Search by user keywords only
   * @param {string} keyword - Keyword to search for
   * @returns {Promise<SearchResult[]>} Pages with keyword
   */
  searchByUserKeywords(keyword: string): Promise<SearchResult[]> {
    if (!keyword) return Promise.resolve([] as SearchResult[]);

    const keywordLower = keyword.toLowerCase();
    const results = Object.values(this.documents)
      .filter(doc => {
        // #862: comma split — whitespace split turned 'a,b' into one token
        // and made multi-keyword pages unmatchable.
        const docKeywordList = this.splitUserKeywords(doc.userKeywords.toLowerCase());
        return docKeywordList.includes(keywordLower);
      })
      .map(doc => ({
        name: doc.id,
        title: doc.title,
        score: 1,
        snippet: this.generateSnippet(doc.content, keyword),
        metadata: {
          wordCount: doc.content.split(/\s+/).length,
          systemCategory: doc.systemCategory,
          userKeywords: this.splitUserKeywords(doc.userKeywords),
          tags: doc.tags.split(' ').filter(t => t.trim()),
          lastModified: doc.lastModified
        }
      }));
    return Promise.resolve(results);
  }

  /**
   * Get search statistics
   * @returns {Promise<SearchStatistics>} Search statistics
   */
  async getStatistics(): Promise<SearchStatistics> {
    const categories = await this.getAllCategories();
    const userKeywords = await this.getAllUserKeywords();
    return {
      totalDocuments: Object.keys(this.documents).length,
      indexSize: this.searchIndex ? JSON.stringify(this.searchIndex).length : 0,
      averageDocumentLength: Object.values(this.documents).reduce((sum, doc) =>
        sum + doc.content.length, 0) / Object.keys(this.documents).length || 0,
      totalCategories: categories.length,
      totalUserKeywords: userKeywords.length,
      providerName: 'MiniSearchProvider',
      providerVersion: this.getProviderInfo().version,
      documentCount: Object.keys(this.documents).length
    };
  }

  /**
   * Get the total number of indexed documents
   * @returns {Promise<number>} Number of documents
   */
  getDocumentCount(): Promise<number> {
    return Promise.resolve(Object.keys(this.documents).length);
  }

  /**
   * Check if the search provider is healthy/functional
   * @returns {Promise<boolean>} True if healthy
   */
  isHealthy(): Promise<boolean> {
    try {
      // Initialised with a built index (#1168). An empty index is healthy —
      // a new site has no pages yet — so the document count is not asked.
      const healthy = this.initialized && this.searchIndex !== null;
      return Promise.resolve(healthy);
    } catch (error) {
      logger.error('[MiniSearchProvider] Health check failed:', error);
      return Promise.resolve(false);
    }
  }

  /**
   * Close/cleanup the search provider, flushing documents to disk
   * @returns {Promise<void>}
   */
  async close(): Promise<void> {
    try {
      if (this.flushInterval) {
        clearInterval(this.flushInterval);
        this.flushInterval = null;
      }
      if (this.persistTimer) {
        clearTimeout(this.persistTimer);
        this.persistTimer = null;
      }
      await this.persistDocuments();
      this.searchIndex = null;
      this.documents = {};
      this.initialized = false;
      logger.info('[MiniSearchProvider] Closed and documents flushed to disk');
    } catch (error) {
      logger.error('[MiniSearchProvider] Close error:', error);
    }
  }

  /**
   * Backup search index and configuration
   * @returns {Promise<BackupData>} Backup data
   */
  async backup(): Promise<BackupData> {
    const baseBackup = await super.backup();
    // #1458: a backup is an on-disk copy of the index that leaves this host.
    // It carries the shared documents only — private page text is in its own
    // store's search index, sealed when the store is, and never here.
    const documents = this.sharedDocuments();
    return {
      ...baseBackup,
      config: { ...this.config },
      documentCount: Object.keys(documents).length,
      documents,
      statistics: await this.getStatistics()
    };
  }

  /**
   * Restore search index from backup
   * @param {BackupData} backupData - Backup data
   * @returns {Promise<void>}
   */
  async restore(backupData: BackupData): Promise<void> {
    if (backupData.documents) {
      // #1458: a backup taken before private text left the shared index may
      // carry it. Restoring one must not put it back.
      this.documents = backupData.documents as Record<string, IndexedDocument>;
      this.documents = this.sharedDocuments();
      await this.buildIndex();
      await this.persistDocuments();
      logger.info(`[MiniSearchProvider] Restored ${Object.keys(this.documents).length} documents from backup`);
    }
  }
}

export default MiniSearchProvider;

