
/**
 * Elasticsearch External Asset Add-on for ngdpbase
 *
 * Builds a read-only Sist2AssetProvider over an Elasticsearch-indexed source
 * (NAS via sist2, S3, or any compatible crawler) and serves it through NAS
 * search (#1502), gated by one list, nas-mounts (#2953). It is not registered
 * with the AssetManager, so it is not part of asset search or the asset picker
 * (#1449).
 *
 * Configuration keys (in app-custom-config.json):
 *   ngdpbase.addons.elasticsearch.enabled    — true/false (default: false)
 *   ngdpbase.addons.elasticsearch.es-url     — Elasticsearch base URL
 *                                              (default: "http://localhost:9200")
 *   ngdpbase.addons.elasticsearch.es-index   — Elasticsearch index name
 *                                              (default: "sist2")
 *   ngdpbase.addons.elasticsearch.sist2-url  — sist2 search UI base URL for
 *                                              file/thumbnail serving
 *                                              (default: "http://localhost:4090")
 *   ngdpbase.addons.elasticsearch.index-ids  — Array of sist2 scan index IDs to
 *                                              filter on. Empty array = all indices.
 *                                              (default: [])
 *   ngdpbase.addons.elasticsearch.hidden-paths — Array of path prefix patterns to
 *                                              exclude from results by default (backup dirs,
 *                                              snapshots, etc.). Users can opt-in via
 *                                              includeHidden query param.
 *                                              (default: [])
 *   ngdpbase.addons.elasticsearch.nas-mounts — Array of NAS folders NAS search covers and who may
 *                                              search each (#2953):
 *                                              { "name": "jims", "mount": "/mnt/tank/jims",
 *                                                "roles": ["admin"], "users": ["jim"], "active": true }
 *                                              name is unique; mount is the folder as sist2 holds it
 *                                              (leading and trailing slashes are ignored). A caller
 *                                              searches an entry only when it is active and the
 *                                              username is in users or a role is in roles (exact
 *                                              match; admin gets in only when listed). Empty, no
 *                                              active entry, or no entry naming the caller = NAS
 *                                              search is closed. A malformed or duplicate entry is
 *                                              ignored and logged at startup.
 *                                              (default: [])
 *
 * Provider capabilities: search, thumbnail (proxied through ngdpbase), used by NAS search.
 * Tags: sist2 `tag` field maps to AssetRecord.keywords (read-only).
 */

import path from 'path';
import type { WikiEngine } from '../../dist/src/types/WikiEngine.js';
import type AddonsManager from '../../dist/src/managers/AddonsManager.js';
import type { AddonStatusDetails } from '../../dist/src/managers/AddonsManager.js';
import { Sist2AssetProvider } from './src/Sist2AssetProvider.js';
import type { AddonHost } from '../../dist/src/utils/addonHost.js';
import adminRoutes from './routes/admin.js';
import nasSearchRoutes from './routes/nasSearch.js';
import { parseNasMounts } from './src/nasSearch.js';

import { fileURLToPath } from 'url';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let provider: Sist2AssetProvider | null = null;
let storedConfig: { esUrl: string; esIndex: string; sist2Url: string | null; indexIds: number[]; hiddenPaths: string[] | null } | null = null;

const elasticsearchAddon = {
  name: 'elasticsearch',
  version: '1.0.0',
  description: 'Elasticsearch external asset provider (sist2/S3/NAS)',
  author: 'Jim Willeke',
  dependencies: [] as string[],

  /**
   * Called at startup when the add-on is enabled.
   */
   
  async register(engine: WikiEngine, config: Record<string, unknown>, host: AddonHost): Promise<void> {
    const { validateUrl, resolveEgressPolicy, createGuardedElasticsearchClient, refusedNodeMessage, logger } = host;
    const esUrl    = typeof config['es-url']    === 'string' ? config['es-url']    : 'http://localhost:9200';
    const esIndex  = typeof config['es-index']  === 'string' ? config['es-index']  : 'sist2';
    // #1186: NO default. The one that shipped, http://localhost:4090, is
    // loopback — refused by the egress guard unconditionally, and not
    // something allowed-ranges can open — so it silently produced no
    // thumbnails on every install that left it alone. Unset means sist2
    // features are off and the health check says so.
    const rawSist2 = config['sist2-url'];
    const sist2Url = typeof rawSist2 === 'string' && rawSist2.trim() !== '' ? rawSist2.trim() : null;
    const rawIds   = Array.isArray(config['index-ids']) ? config['index-ids'] : [];
    const indexIds = rawIds.map(Number).filter((n) => !isNaN(n));

    // path-access: principal (role name or username) → string[] of allowed path prefixes.
    // An absent key or absent config means no filtering.
    // An empty array for a principal means unrestricted access.
    let pathAccess: Record<string, string[]> | null = null;
    const rawPathAccess = config['path-access'];
    if (rawPathAccess !== null && rawPathAccess !== undefined && typeof rawPathAccess === 'object' && !Array.isArray(rawPathAccess)) {
      const validated: Record<string, string[]> = {};
      for (const [role, paths] of Object.entries(rawPathAccess as Record<string, unknown>)) {
        if (Array.isArray(paths) && paths.every((p) => typeof p === 'string')) {
          validated[role] = paths;
        }
      }
      pathAccess = validated;
    }

    // #2953: the folders NAS search covers and who may search each. An empty or
    // missing list opens nothing; an ignored entry is reported once, here.
    const { mounts: nasMounts, problems: nasProblems } = parseNasMounts(config['nas-mounts']);
    for (const problem of nasProblems) logger.warn(`[elasticsearch addon] ${problem}`);

    const rawHiddenPaths = config['hidden-paths'];
    const hiddenPaths: string[] | null = Array.isArray(rawHiddenPaths) && rawHiddenPaths.every((p) => typeof p === 'string')
      ? rawHiddenPaths
      : null;

    // #1133 — the provider's only route to sist2, through the instance's
    // egress policy. Positional and required; there is no ungated path.
    const configManager = engine.getManager<{ getProperty?: (k: string, f?: unknown) => unknown }>(
      'ConfigurationManager'
    );
    const readConfig = (key: string, fallback?: unknown): unknown =>
      configManager?.getProperty?.(key, fallback) ?? fallback;
    // #1188 — and the same policy for Elasticsearch itself. The client used
    // to be `new Client({ node: esUrl })`, ungated, while the boundary check
    // did not know the SDK: a LAN or loopback es-url worked regardless of
    // what allowed-ranges said. Built inside src/http now; loopback is
    // refused like sist2's was (#1186).
    const esVerdict = validateUrl(esUrl, resolveEgressPolicy(readConfig).policy);
    if (!esVerdict.ok) logger.error(refusedNodeMessage('elasticsearch addon', esUrl, esVerdict.reason));
    const client = createGuardedElasticsearchClient(esUrl, readConfig);
    provider = new Sist2AssetProvider(host, client, esIndex, sist2Url, indexIds, readConfig, pathAccess, hiddenPaths);
    storedConfig = { esUrl, esIndex, sist2Url, indexIds, hiddenPaths };

    // #1186: say it once at boot, not only on the admin page. A refused
    // address is a configuration the guard will never permit; "unreachable"
    // at health time would send the operator to check the sist2 host.
    if (sist2Url === null) {
      logger.info('[elasticsearch addon] sist2-url not configured — search only; thumbnails and file serving are off');
    } else {
      const verdict = validateUrl(sist2Url, resolveEgressPolicy(readConfig).policy);
      if (!verdict.ok) {
        logger.error(
          `[elasticsearch addon] sist2-url ${sist2Url} is refused by the egress policy (${verdict.reason}). ` +
          'Loopback and link-local can never be opened; a LAN address needs its prefix in ' +
          'ngdpbase.security.egress.allowed-ranges. Thumbnails and file serving will not work. (#1186)'
        );
      }
    }

    // #1449: the provider is NOT registered with the AssetManager. sist2 is NAS
    // search, a different search from asset search, opened by the nas-mounts
    // list (#2953). Registered, every all-sources asset search
    // asked it for 9,999 documents (~2.5 s) and listed the library photos
    // MediaManager already lists. NAS search below is the only door to it.

    // ── Register addon-local views directory ──────────────────────────────────
    const existing = (engine.app?.get('views') as string | string[]) ?? [];
    engine.app?.set('views', [...[existing].flat(), path.join(__dirname, 'views')]);

    // ── Mount admin route ─────────────────────────────────────────────────────
    engine.app?.use('/addons/elasticsearch', adminRoutes(engine, () => provider, storedConfig, host));

    // ── Mount NAS search (#1502): gated by the nas-mounts list, not path-access ──
    engine.app?.use('/addons/elasticsearch/api/nas-search', nasSearchRoutes(engine, () => provider, nasMounts, host));

    const addonsManager = engine.getManager<AddonsManager>('AddonsManager');
    if (addonsManager) {
      addonsManager.registerDashboardCard({
        addonName: 'elasticsearch',
        title: 'Elasticsearch',
        icon: 'fas fa-search',
        adminUrl: '/addons/elasticsearch'
      });
    }

    engine.setCapability('sist2', true);
  },

  /** Health check — shown in /admin add-ons panel. */
  async status(): Promise<AddonStatusDetails> {
    if (!provider) {
      return { healthy: false, message: 'Provider not initialised' };
    }
    // #998: report WHICH dependency failed. The old message blamed
    // es-url/sist2-url for every failure, including a missing index — which was
    // the actual fault on jimstest and is not fixed by either of those keys.
    return provider.healthCheckDetailed();
  },

  /** Cleanup on graceful shutdown. */
   
  async shutdown(): Promise<void> {
    provider = null;
    storedConfig = null;
  }
};

export default elasticsearchAddon;
