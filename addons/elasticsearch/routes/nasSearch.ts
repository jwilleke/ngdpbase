/**
 * NAS search route for the elasticsearch add-on (#1502).
 * Mounted at /addons/elasticsearch/api/nas-search in register().
 *
 *   GET /addons/elasticsearch/api/nas-search?q=&limit=&offset=
 *
 * Open only to a signed-in caller named in at least one active entry of the
 * `nas-mounts` list (by username in `users`, or by role in `roles`), and it
 * searches only those entries' mounts. No permission or policy is consulted,
 * and neither is the add-on's `path-access` map. A delegated credential (agent
 * token, share grant or proxy grant) is refused whatever the list names.
 * Deny by default: no entries, none active, none naming the caller, or a
 * delegated credential is a 401 (signed out) or 403 (signed in).
 */

import type { Router, Request, Response } from 'express';
import type { AddonHost } from '../../../dist/src/utils/addonHost.js';
import type { WikiEngine } from '../../../dist/src/types/WikiEngine.js';
import type { Sist2AssetProvider } from '../src/Sist2AssetProvider.js';
import { mountsFor } from '../src/nasSearch.js';
import type { NasMount } from '../src/nasSearch.js';

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
/** Elasticsearch refuses `from + size` above this by default. */
const MAX_WINDOW = 10000;
const MAX_QUERY = 200;

function qs(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export default function nasSearchRoutes(
  engine: WikiEngine,
  getProvider: () => Sist2AssetProvider | null,
  mounts: NasMount[],
  host: AddonHost
): Router {
  const { ApiContext, ApiError, sendApiError, logger } = host;
  const router = engine.createRouter();

  router.get('/', (req: Request, res: Response) => {
    void (async () => {
      try {
        const ctx = ApiContext.from(req, engine);
        // A signed-out caller is refused before the list is read, whatever it names.
        // So is a delegated credential (agent token, share grant, proxy grant): it carries
        // the owner's username and roles but no permission check runs here to apply its ceiling.
        const delegated = Boolean(ctx.viaToken || ctx.viaShare || ctx.viaProxy);
        const held = ctx.isAuthenticated && ctx.username && !delegated ? mountsFor(mounts, ctx.username, ctx.roles) : [];
        if (held.length === 0) {
          // The same refusal requirePermission gives: 401 signed out, 403 signed in.
          await ctx.enforceDeny('nas-search', { permit: false, applicable: true, reason: 'policy_deny', policyIds: [] });
        }

        const provider = getProvider();
        if (!provider) {
          res.status(503).json({ error: 'NAS search is not running. Check the Elasticsearch add-on page, then retry.' });
          return;
        }

        const parsedLimit = parseInt(qs(req.query['limit']) ?? '', 10);
        const limit = parsedLimit >= 1 ? Math.min(parsedLimit, MAX_LIMIT) : DEFAULT_LIMIT;
        const parsedOffset = parseInt(qs(req.query['offset']) ?? '', 10);
        const offset = parsedOffset >= 0 ? Math.min(parsedOffset, MAX_WINDOW - limit) : 0;
        const q = (qs(req.query['q']) ?? '').trim().slice(0, MAX_QUERY);

        try {
          const page = await provider.searchNas({ q, limit, offset }, held);
          res.json({ ...page, shares: held.map((m) => m.name) });
        } catch (err) {
          logger.error(`[elasticsearch addon] NAS search failed: ${err instanceof Error ? err.message : String(err)}`);
          res.status(502).json({
            error: 'NAS search could not reach the Elasticsearch index. Ask an administrator to check the Elasticsearch add-on page, then retry.'
          });
        }
      } catch (err) {
        if (err instanceof ApiError) { sendApiError(res, err); return; }
        logger.error(`[elasticsearch addon] NAS search route failed: ${err instanceof Error ? err.message : String(err)}`);
        res.status(500).json({ error: 'NAS search failed. Retry, and tell an administrator if it keeps failing.' });
      }
    })();
  });

  return router;
}
