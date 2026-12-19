/**
 * NAS search (#1502): who may search which share, and what a share matches.
 *
 * Access is by whole share, one permission per share, `nas-search-<share>`.
 * The shares are the deployment's own (`ngdpbase.addons.elasticsearch.nas-search-shares`,
 * shipped empty), and so are the permissions and policies that delegate them.
 * Nothing here decides: `heldShares` only asks `hasPermission`. No shares
 * configured, or none held, means nobody searches.
 */

import type { estypes } from '@elastic/elasticsearch';

type QueryDslQueryContainer = estypes.QueryDslQueryContainer;

/** A share name forms a permission name, so it is limited to what one may hold. */
const SHARE_NAME = /^[A-Za-z0-9._-]+$/;

/** The permission that opens one share: `nas-search-<share>`. */
export function nasPermission(share: string): string {
  return `nas-search-${share}`;
}

/**
 * The configured share names. Anything that is not text, is empty, or holds a
 * character outside letters, digits, `.`, `_` and `-` is dropped, so a typo
 * cannot widen what a permission name means. Duplicates collapse.
 */
export function parseShares(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const shares: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && SHARE_NAME.test(item) && !shares.includes(item)) shares.push(item);
  }
  return shares;
}

/**
 * The share a sist2 `path` sits in: its first segment. sist2's `path` is the
 * folder without the filename, so a file at a share's top level has the
 * share's own name as its path.
 */
export function shareOfPath(path: string): string {
  const slash = path.indexOf('/');
  return slash === -1 ? path : path.slice(0, slash);
}

/**
 * The Elasticsearch filter for a set of shares. A share matches its own folder
 * (`path: "shared"`, the files at its top level) and everything under it
 * (`shared/...`), and not a sibling that only starts alike (`sharedx`).
 * No shares matches nothing.
 */
export function shareFilter(shares: string[]): QueryDslQueryContainer {
  if (shares.length === 0) return { match_none: {} };
  return {
    bool: {
      should: shares.flatMap((share) => [{ term: { path: share } }, { prefix: { path: `${share}/` } }]),
      minimum_should_match: 1
    }
  };
}

/** The part of a context this needs: the policy door, and nothing else. */
export interface PermissionAsker {
  hasPermission(action: string): Promise<boolean>;
}

/**
 * The configured shares whose permission the caller holds. A failed check is
 * thrown, never read as "no": the caller sees an error, not a narrower search.
 */
export async function heldShares(ctx: PermissionAsker, shares: string[]): Promise<string[]> {
  const answers = await Promise.all(shares.map((share) => ctx.hasPermission(nasPermission(share))));
  return shares.filter((_, i) => answers[i]);
}
