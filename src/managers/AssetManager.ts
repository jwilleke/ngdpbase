/**
 * AssetManager — provider registry for the unified DAM framework.
 *
 * Holds a registry of AssetProviders (keyed by provider.id) and exposes a
 * single search/getById/getThumbnail API that fans out across all registered
 * providers.  The two built-in providers (BasicAttachmentProvider via
 * AttachmentManager, FileSystemMediaProvider via MediaManager) are registered
 * automatically in initialize().  Addons register additional providers via
 * registerProvider().
 *
 * AssetService delegates to this manager so its existing public API is
 * unchanged — callers that already use AssetService continue to work without
 * modification.
 */

import fs from 'fs-extra';
import path from 'path';
import BaseManager from './BaseManager.js';
import type { WikiEngine } from '../types/WikiEngine.js';
import type { AssetProvider, AssetRecord, AssetPage, AssetQuery, AssetAggregations, AssetFacet, ProviderHealthStatus, ProviderHealthReport } from '../types/Asset.js';
import type ConfigurationManager from './ConfigurationManager.js';
import type { ActorContext } from '../context/ActorContext.js';
import { subjectMayDo } from '../utils/subjectMayDo.js';
import { pageUrl } from '../utils/pageUrl.js';
import logger from '../utils/logger.js';

/** What a lookup of who links to an asset is asked about (#3318): a page by its name, a file by its id. */
export interface AssetRef {
  type: 'page' | 'file';
  id: string;
}

/**
 * The assets that link to one asset, as the asker may see them (#3318).
 * `count` is every distinct linking asset, `referrers` the ones the asker may open, and `hidden`
 * the rest, counted and never named.
 */
export interface AssetReferrers {
  count: number;
  referrers: Array<{ title: string; url: string }>;
  hidden: number;
}

class AssetManager extends BaseManager {
  readonly description = 'Provider registry for the unified Digital Asset Management framework';

  private registry: Map<string, AssetProvider> = new Map();
  /** Last known health status for each provider, keyed by provider.id */
  private healthMap: Map<string, { status: ProviderHealthStatus; checkedAt: string; error?: string }> = new Map();

  // ---------------------------------------------------------------------------
  // pageAssets reverse index — slug → Set<"providerId:assetId">
  // ---------------------------------------------------------------------------

  /** In-memory reverse index: page slug → set of composite asset keys */
  private pageAssetsMap: Map<string, Set<string>> = new Map();
  /** Absolute path to page-assets-index.json, set during initialize() */
  private pageAssetsIndexPath: string | null = null;
  /** Serialized write queue — prevents concurrent JSON saves from conflicting */
  private pageAssetsWriteQueue: Promise<void> = Promise.resolve();

  constructor(engine: WikiEngine) {
    super(engine);
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async initialize(config: Record<string, unknown> = {}): Promise<void> {
    await super.initialize(config);

    // Register BasicAttachmentProvider (always present)
    const attachmentManager = this.engine.getManager<{ provider?: AssetProvider }>('AttachmentManager');
    if (attachmentManager?.provider) {
      this.registerProvider(attachmentManager.provider);
    } else {
      logger.warn('[AssetManager] AttachmentManager has no provider — skipping registration');
    }

    // Register FileSystemMediaProvider (optional — only when media is enabled)
    const mediaManager = this.engine.getManager<{ provider?: AssetProvider }>('MediaManager');
    if (mediaManager?.provider) {
      this.registerProvider(mediaManager.provider);
    }

    logger.info(`[AssetManager] Initialized with ${this.registry.size} provider(s): ${[...this.registry.keys()].join(', ')}`);

    // Run an initial health check so degraded storage (e.g. unmounted NAS/SMB
    // volumes) is detected at startup rather than on the first user request.
    await this.checkProviderHealth();

    // Resolve page-assets index path and load persisted data.
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    if (configManager) {
      this.pageAssetsIndexPath = configManager.getResolvedDataPath(
        'ngdpbase.asset.page-assets-index',
        './data/page-assets-index.json'
      );
      await this._loadPageAssetsIndex();
    }
  }

  // ---------------------------------------------------------------------------
  // Registry
  // ---------------------------------------------------------------------------

  /**
   * Register an asset provider.  If a provider with the same id is already
   * registered it is replaced and a warning is logged.
   */
  registerProvider(provider: AssetProvider): void {
    if (this.registry.has(provider.id)) {
      logger.warn(`[AssetManager] Replacing existing provider "${provider.id}"`);
    }
    this.registry.set(provider.id, provider);
    logger.info(`[AssetManager] Registered provider "${provider.id}" (${provider.displayName})`);
  }

  /** Return a single provider by id, or null. */
  getProvider(id: string): AssetProvider | null {
    return this.registry.get(id) ?? null;
  }

  /** Return all registered providers in registration order. */
  getProviders(): AssetProvider[] {
    return [...this.registry.values()];
  }

  // ---------------------------------------------------------------------------
  // Health checking
  // ---------------------------------------------------------------------------

  /**
   * Run healthCheck() on every registered provider that implements it.
   *
   * Updates the internal health map.  Providers without a healthCheck() method
   * are marked 'healthy' (they are always assumed to be available).  Call this
   * at startup and from the admin health-check endpoint to refresh status.
   */
  async checkProviderHealth(): Promise<void> {
    for (const provider of this.registry.values()) {
      const checkedAt = new Date().toISOString();
      if (!provider.healthCheck) {
        this.healthMap.set(provider.id, { status: 'healthy', checkedAt });
        continue;
      }
      try {
        const ok = await provider.healthCheck();
        if (ok) {
          this.healthMap.set(provider.id, { status: 'healthy', checkedAt });
        } else {
          this.healthMap.set(provider.id, { status: 'degraded', checkedAt, error: 'healthCheck returned false' });
          logger.warn(`[AssetManager] Provider "${provider.id}" is degraded — will be skipped in fan-out`);
        }
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        this.healthMap.set(provider.id, { status: 'degraded', checkedAt, error });
        logger.warn(`[AssetManager] Provider "${provider.id}" healthCheck threw — marking degraded: ${error}`);
      }
    }
  }

  /**
   * Return a health report for every registered provider.
   * Suitable for surfacing in an admin UI or REST endpoint.
   */
  getProviderHealth(): ProviderHealthReport[] {
    return [...this.registry.values()].map(provider => {
      const entry = this.healthMap.get(provider.id);
      return {
        providerId: provider.id,
        displayName: provider.displayName,
        status: entry?.status ?? 'unknown',
        checkedAt: entry?.checkedAt,
        error: entry?.error
      };
    });
  }

  // ---------------------------------------------------------------------------
  // pageAssets reverse index — public API
  // ---------------------------------------------------------------------------

  /**
   * Scan wiki markup content for asset references and update the reverse index
   * for the given page.  Call this fire-and-forget at page-save time.
   *
   * Handles two reference formats:
   *   [{Image src='filename.jpg'}]    → local attachment  → "local:<id>"
   *   [{ATTACH src='filename.pdf'}]   → local attachment  → "local:<id>"
   *   [{Image src='media://img.jpg'}] → media library     → "media-library:<id>"
   *
   * Runs all provider lookups concurrently; unresolvable filenames are silently
   * skipped so a missing asset never blocks the page save.
   */
  async syncPageAssets(pageName: string, content: string): Promise<void> {
    // #1419: the reverse index is persisted to page-assets-index.json, keyed by
    // page name — a page in an encrypted store never enters it.
    const pageManager = this.engine.getManager<{ isSharedIndexable(id: string): boolean }>('PageManager');
    if (pageManager && !pageManager.isSharedIndexable(pageName)) {
      if (this.pageAssetsMap.delete(pageName)) this._savePageAssetsIndex();
      return;
    }

    const srcPattern = /\[\{(?:Image|ATTACH)\s[^}]*?src='([^']+)'/gi;
    const composites = new Set<string>();
    let m: RegExpExecArray | null;

    // #1460: the shared pool's reader, deliberately. page-assets-index.json is
    // a shared index, so nothing private may be resolved into it.
    type AttachmentManagerLike = { getSharedPoolAttachmentByFilename(f: string): Promise<{ id?: string; identifier?: string } | null> };
    type MediaManagerLike = { findByFilename(f: string): Promise<{ id: string } | null> };

    const attachmentManager = this.engine.getManager<AttachmentManagerLike>('AttachmentManager');
    const mediaManager = this.engine.getManager<MediaManagerLike>('MediaManager');

    const tasks: Promise<void>[] = [];

    while ((m = srcPattern.exec(content)) !== null) {
      const src = m[1];
      if (src.startsWith('http://') || src.startsWith('https://') || src.startsWith('/')) continue;

      if (src.startsWith('media://')) {
        const filename = src.slice('media://'.length);
        tasks.push(
          (async () => {
            try {
              const item = await mediaManager?.findByFilename(filename);
              if (item?.id) composites.add(`media-library:${item.id}`);
            } catch { /* unresolvable — skip */ }
          })()
        );
      } else {
        tasks.push(
          (async () => {
            try {
              const att = await attachmentManager?.getSharedPoolAttachmentByFilename(src);
              const id = att?.id ?? att?.identifier;
              if (id) composites.add(`local:${id}`);
            } catch { /* unresolvable — skip */ }
          })()
        );
      }
    }

    await Promise.all(tasks);

    this.pageAssetsMap.set(pageName, composites);
    this._savePageAssetsIndex();
  }

  /**
   * Return all AssetRecords referenced by the given page slug.
   *
   * O(1) index lookup + one provider lookup per referenced asset.
   * Stale entries (asset deleted or provider removed) are silently filtered out.
   * Nothing for a caller who may not read assets (`asset-read`, #2018).
   */
  async getAssetsForPage(ctx: ActorContext, slug: string): Promise<AssetRecord[]> {
    const composites = this.pageAssetsMap.get(slug);
    if (!composites || composites.size === 0) return [];
    if (!(await subjectMayDo(this.engine, ctx, 'asset-read'))) return [];

    const results = await Promise.all(
      [...composites].map(async composite => {
        const colon = composite.indexOf(':');
        if (colon < 1) return null;
        const providerId = composite.slice(0, colon);
        const assetId = composite.slice(colon + 1);
        try {
          return await this.lookup(assetId, providerId);
        } catch {
          return null;
        }
      })
    );

    return results.filter((r): r is AssetRecord => r !== null);
  }

  /**
   * Remove a page's entry from the reverse index.
   * Call this when a page is deleted or renamed.
   */
  removePageAssets(slug: string): void {
    if (!this.pageAssetsMap.has(slug)) return;
    this.pageAssetsMap.delete(slug);
    this._savePageAssetsIndex();
  }

  // ---------------------------------------------------------------------------
  // pageAssets reverse index — persistence
  // ---------------------------------------------------------------------------

  private async _loadPageAssetsIndex(): Promise<void> {
    if (!this.pageAssetsIndexPath) return;
    try {
      if (!await fs.pathExists(this.pageAssetsIndexPath)) return;
      const raw = await fs.readJson(this.pageAssetsIndexPath) as Record<string, string[]>;
      // #1419: an entry written before sealed pages were kept out is dropped
      // here rather than reloaded on every boot. PageManager initialises
      // first, so its page list is already in memory.
      const pageManager = this.engine.getManager<{ isSharedIndexable(id: string): boolean }>('PageManager');
      let dropped = 0;
      for (const [slug, ids] of Object.entries(raw)) {
        if (pageManager && !pageManager.isSharedIndexable(slug)) { dropped++; continue; }
        this.pageAssetsMap.set(slug, new Set(ids));
      }
      if (dropped > 0) {
        logger.info(`[AssetManager] Dropped ${dropped} page-assets entr${dropped === 1 ? 'y' : 'ies'} that may not be in a shared index`);
        this._savePageAssetsIndex();
      }
      logger.info(`[AssetManager] Loaded page-assets index — ${this.pageAssetsMap.size} pages`);
    } catch (err) {
      logger.warn('[AssetManager] Could not load page-assets-index.json — starting empty:', err);
    }
  }

  /**
   * Queue an atomic write of the page-assets index.
   * Uses the same promise-chain pattern as VersioningFileProvider.savePageIndex()
   * to prevent race conditions from concurrent page saves.
   */
  private _savePageAssetsIndex(): void {
    if (!this.pageAssetsIndexPath) return;

    const indexPath = this.pageAssetsIndexPath;
    const data = JSON.stringify(
      Object.fromEntries([...this.pageAssetsMap].map(([k, v]) => [k, [...v]])),
      null, 2
    );

    this.pageAssetsWriteQueue = this.pageAssetsWriteQueue.then(async () => {
      const tmpPath = `${indexPath}.tmp.${process.pid}.${Date.now()}`;
      try {
        await fs.ensureDir(path.dirname(indexPath));
        await fs.writeFile(tmpPath, data, 'utf8');
        await fs.rename(tmpPath, indexPath);
      } catch (err) {
        try { await fs.unlink(tmpPath); } catch { /* ignore */ }
        logger.warn('[AssetManager] Failed to save page-assets-index.json:', err);
      }
    });
  }

  /** True when the provider is healthy or has no health check. */
  private isHealthy(provider: AssetProvider): boolean {
    const entry = this.healthMap.get(provider.id);
    // 'unknown' means checkProviderHealth hasn't run yet — allow through
    return !entry || entry.status !== 'degraded';
  }

  // ---------------------------------------------------------------------------
  // Unified API
  // ---------------------------------------------------------------------------

  /**
   * Search across all registered providers (or a specific one when
   * query.providerId is set), merge results, sort, and paginate.
   *
   * @param query - what to look for; `wikiContext` rides along for the media
   *   providers' own path ACL, as it always has
   * @param ctx - who is searching (#1179, #1460). Mandatory and positional:
   *   the private-store half of the results is the requester's own container,
   *   and a door that took it out of the query bag would be reading an
   *   identity someone could leave out (#1164).
   */
  async search(query: AssetQuery & { providerId?: string; wikiContext?: unknown }, ctx: ActorContext): Promise<AssetPage> {
    const { pageSize = 48, offset = 0, sort = 'date', order = 'asc', providerId, ...providerQuery } = query;

    const providers = providerId
      ? (this.registry.has(providerId) ? [this.registry.get(providerId)!] : [])
      : [...this.registry.values()];

    // #1449: the sources are independent, so they are asked at the same time
    // and the search costs the slowest one, not the sum of them all. Results
    // are put back in registration order (private stores last) so the sort
    // below sees the same list it always did.
    const fromProviders = Promise.all(providers.map(async (provider): Promise<AssetPage | null> => {
      if (!this.isHealthy(provider)) {
        logger.warn(`[AssetManager] Skipping degraded provider "${provider.id}" in search`);
        return null;
      }
      try {
        return await provider.search({ ...providerQuery, pageSize: 9999, offset: 0 });
      } catch (err) {
        logger.warn(`[AssetManager] Provider "${provider.id}" search failed:`, err);
        return null;
      }
    }));

    // #1460: the requester's own private-store files are in no shared index,
    // so no provider above can have seen them — a provider is handed a query,
    // not a context. They are merged here, from the requester's own stores
    // only, through the context this door was given. Another user's stores, and
    // an admin's view of anyone's, are not reachable from here.
    const fromPrivateStores = (async (): Promise<AssetRecord[]> => {
      if (providerId && providerId !== 'local') return [];
      const attachments = this.engine.getManager<{
        searchPrivateStoreAttachments(q: AssetQuery, who: ActorContext): Promise<AssetRecord[]>;
          }>('AttachmentManager');
      try {
        return attachments ? await attachments.searchPrivateStoreAttachments(providerQuery, ctx) : [];
      } catch (err) {
        logger.warn('[AssetManager] Private-store search failed:', err);
        return [];
      }
    })();

    const [pages, privateFiles] = await Promise.all([fromProviders, fromPrivateStores]);
    const all: AssetRecord[] = [];
    const allAggs: AssetAggregations[] = [];
    for (const page of pages) {
      if (!page) continue;
      all.push(...page.results);
      if (page.aggregations) allAggs.push(page.aggregations);
    }
    all.push(...privateFiles);

    this._sort(all, sort, order);

    const total = all.length;
    const results = all.slice(offset, offset + pageSize);
    const aggregations = this._mergeAggregations(allAggs);
    return { results, total, hasMore: offset + results.length < total, ...(aggregations ? { aggregations } : {}) };
  }

  /**
   * Retrieve a single asset by id.  If providerId is given only that provider
   * is checked; otherwise all providers are tried in registration order.
   * Null for a caller who may not read assets (`asset-read`, asked of the PDP
   * with `ctx`, as FileManager asks for the public place; #2018).
   */
  async getById(ctx: ActorContext, id: string, providerId?: string): Promise<AssetRecord | null> {
    if (!(await subjectMayDo(this.engine, ctx, 'asset-read'))) return null;
    return this.lookup(id, providerId);
  }

  private async lookup(id: string, providerId?: string): Promise<AssetRecord | null> {
    const providers = providerId
      ? (this.registry.has(providerId) ? [this.registry.get(providerId)!] : [])
      : [...this.registry.values()];

    for (const provider of providers) {
      if (!this.isHealthy(provider)) {
        logger.warn(`[AssetManager] Skipping degraded provider "${provider.id}" in getById`);
        continue;
      }
      try {
        const record = await provider.getById(id);
        if (record) return record;
      } catch (err) {
        logger.warn(`[AssetManager] Provider "${provider.id}" getById failed:`, err);
      }
    }
    return null;
  }

  /**
   * Generate or retrieve a cached thumbnail.
   * Requires the provider to declare the 'thumbnail' capability.
   */
  async getThumbnail(id: string, providerId: string, size = '150x150'): Promise<Buffer | null> {
    const provider = this.registry.get(providerId);
    if (!provider) {
      logger.warn(`[AssetManager] getThumbnail: unknown provider "${providerId}"`);
      return null;
    }
    if (!provider.capabilities.includes('thumbnail') || !provider.getThumbnail) {
      return null;
    }
    try {
      return await provider.getThumbnail(id, size);
    } catch (err) {
      logger.warn(`[AssetManager] Provider "${providerId}" getThumbnail failed:`, err);
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Who links to an asset (#3318)
  // ---------------------------------------------------------------------------

  /**
   * The assets that link to a page or a file (#3318), the one lookup behind the warning before a
   * delete and the orphan files list (#3319). A read: it asks no permission and changes nothing,
   * so a caller asks who may use the answer. Only what `ctx` may open is named; the rest is counted.
   * An asset that links many times counts once, and a page does not count itself.
   *
   * A page is asked of the link graph (`RenderingManager.getReferringPagesFor`, which adds the
   * asker's own private pages); a file of `AttachmentManager.referringPagesOf`.
   *
   * @throws Error for an unknown type, a manager that is not there, or a lookup that fails, so a failed
   *   check is never read as "nothing links here"
   */
  async assetReferrers(ref: AssetRef, ctx: ActorContext): Promise<AssetReferrers> {
    let readable: string[];
    let hidden: number;
    if (ref.type === 'page') {
      const rendering = this.engine.getManager<{ getReferringPagesFor?: (page: string, c: ActorContext) => Promise<string[]> }>('RenderingManager');
      const pages = this.engine.getManager<{ filterPagesFor?: (c: ActorContext, names: readonly string[], action: string) => Promise<string[]> }>('PageManager');
      if (typeof rendering?.getReferringPagesFor !== 'function' || typeof pages?.filterPagesFor !== 'function') {
        throw new Error('The page link graph is not available');
      }
      const linking = [...new Set(await rendering.getReferringPagesFor(ref.id, ctx))].filter((name) => name !== ref.id);
      readable = linking.length > 0 ? await pages.filterPagesFor(ctx, linking, 'view') : [];
      hidden = linking.length - readable.length;
    } else if (ref.type === 'file') {
      const attachments = this.engine.getManager<{ referringPagesOf?: (id: string, c: ActorContext) => Promise<{ pages: string[]; hidden: number }> }>('AttachmentManager');
      if (typeof attachments?.referringPagesOf !== 'function') throw new Error('The file link lookup is not available');
      ({ pages: readable, hidden } = await attachments.referringPagesOf(ref.id, ctx));
    } else {
      throw new Error(`Unknown asset type "${String((ref as { type?: unknown }).type)}": use page or file`);
    }
    return {
      count: readable.length + hidden,
      referrers: readable.map((title) => ({ title, url: pageUrl(title) })),
      hidden
    };
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  private _mergeAggregations(aggs: AssetAggregations[]): AssetAggregations | undefined {
    if (!aggs.length) return undefined;
    const merge = (key: keyof AssetAggregations): AssetFacet[] | undefined => {
      const map = new Map<string, number>();
      for (const agg of aggs) {
        for (const facet of agg[key] ?? []) {
          map.set(facet.key, (map.get(facet.key) ?? 0) + facet.count);
        }
      }
      return map.size ? [...map.entries()].map(([k, c]) => ({ key: k, count: c })).sort((a, b) => b.count - a.count) : undefined;
    };
    const result: AssetAggregations = {};
    const byMime = merge('byMime'); if (byMime) result.byMime = byMime;
    const byYear = merge('byYear'); if (byYear) result.byYear = byYear;
    const byFolder = merge('byFolder'); if (byFolder) result.byFolder = byFolder;
    const byExtension = merge('byExtension'); if (byExtension) result.byExtension = byExtension;
    return Object.keys(result).length ? result : undefined;
  }

  private _sort(items: AssetRecord[], sort: 'date' | 'caption', order: 'asc' | 'desc'): void {
    const asc = order === 'asc';
    items.sort((a, b) => {
      let cmp: number;
      if (sort === 'caption') {
        const cap = (r: AssetRecord): string => (r.description ?? r.filename ?? '').toLowerCase();
        cmp = cap(a).localeCompare(cap(b));
      } else {
        const ts = (r: AssetRecord): number => (r.dateCreated ? new Date(r.dateCreated).getTime() : 0);
        cmp = ts(a) - ts(b);
      }
      return asc ? cmp : -cmp;
    });
  }
}

export default AssetManager;

