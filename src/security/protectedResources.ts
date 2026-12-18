/**
 * #2841: the protected-resource list. An add-on declares an endpoint that needs an
 * OAuth 2.1 access token bound to its own audience, and core does the rest for
 * exactly the paths declared here:
 *
 * - `src/middleware/bearerAuth.ts` answers a request with no valid token for that
 *   endpoint with 401 and an RFC 9728 `WWW-Authenticate` challenge, before the
 *   route runs, and with 403 when the token lacks every scope the endpoint named.
 * - `OidcManager` registers the endpoint as an RFC 8707 resource server on `/oidc`,
 *   so a token can be issued for it, and serves its RFC 9728 metadata.
 *
 * An add-on lists its endpoints through the add-on host,
 * `host.declareProtectedResource(...)`, which accepts only a literal path under
 * the add-on's own `/api/<slug>/` or `/addons/<slug>/`, and refuses a slug that
 * names one of core's own prefixes. The list is sealed once the add-ons have
 * loaded, before the auth server is built; outside tests the seal cannot be
 * undone. It follows `signedOutWrites.ts`, which names routes open to callers
 * who are not signed in; this one names routes that need a token of their own.
 *
 * The token is never passed on: the endpoint receives the verified `client_id`
 * and the request's actor, and calls anything upstream with its own credentials.
 */
import { refusedDelegatedScope } from '../utils/delegation.js';
import { RESERVED_ADDON_SLUGS } from './signedOutWrites.js';
import { normalizePath } from './tokenRouteMap.js';

export interface ProtectedResourceRoute {
  /** A literal path under `/api/<slug>/` or `/addons/<slug>/`: no `:name` parameters. The endpoint and everything below it. */
  path: string;
  /** The scopes the endpoint accepts. A token holding none of them is refused with 403. */
  scopes: string[];
}

export interface ProtectedResource extends ProtectedResourceRoute {
  /** The slug of the add-on that declared it. */
  slug: string;
}

/** A literal segment: no parameter, no dot segment, no encoded separator. */
const SEGMENT = /^[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/;

interface Entry extends ProtectedResource {
  /** The path as the matcher sees it: normalised, lowercase, no trailing slash. */
  key: string;
}

let entries: Entry[] = [];
let sealed = false;

/**
 * An add-on's declaration of an endpoint that needs its own token. Called through
 * `AddonHost.declareProtectedResource`, bound to the add-on's slug. Throws on
 * anything outside the add-on's own paths, so one add-on can never claim another's
 * endpoint, or core's.
 */
export function declareAddonProtectedResource(slug: string, route: ProtectedResourceRoute): void {
  const refuse = (why: string): never => {
    throw new Error(`Add-on '${slug}' cannot protect ${String(route?.path)}: ${why}`);
  };
  if (sealed) refuse('the list is sealed once add-ons have loaded; declare it in register()');
  if (RESERVED_ADDON_SLUGS.has(slug.toLowerCase())) refuse(`'${slug}' is one of core's own route prefixes`);
  if (!route || typeof route.path !== 'string') return refuse('the path must be a string');
  const own = [`/api/${slug}/`, `/addons/${slug}/`];
  if (!own.some((prefix) => route.path.toLowerCase().startsWith(prefix.toLowerCase()))) refuse(`the path must be under ${own.join(' or ')}`);
  const segments = route.path.split('/').slice(1);
  // A trailing slash is the endpoint's own; an empty segment anywhere else is not a literal path.
  const literal = segments.slice(0, segments[segments.length - 1] === '' ? -1 : undefined);
  if (literal.some((s) => !SEGMENT.test(s))) refuse('the path may hold only literal segments, with no :name parameter, dot segment or encoded separator');
  if (literal.length < 3) refuse('name an endpoint under the add-on\'s prefix, not the prefix itself');
  if (!Array.isArray(route.scopes) || route.scopes.length === 0) refuse('name the scopes the endpoint accepts');
  for (const scope of route.scopes) {
    if (typeof scope !== 'string' || scope.trim() === '' || /\s/.test(scope)) refuse('each scope is one name with no spaces');
    const refused = refusedDelegatedScope(scope);
    if (refused !== null) refuse(`'${scope}' is never delegated to an app: ${refused}`);
  }
  const key = normalizePath(route.path);
  if (key === null) return refuse('the path is not a plain path');
  if (entries.some((e) => e.key === key)) refuse('that path is already declared');
  entries.push({ slug, path: route.path, scopes: [...route.scopes], key });
}

/** Close the list to add-ons. Called once, after they have loaded and before the auth server is built. */
export function sealProtectedResources(): void {
  sealed = true;
}

/** Test support: forget declarations and reopen the list. Refuses outside `NODE_ENV=test`, so a sealed list stays sealed. */
export function resetProtectedResources(): void {
  if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) throw new Error('resetProtectedResources is for tests only (NODE_ENV=test)');
  entries = [];
  sealed = false;
}

/** Every declared endpoint. */
export function protectedResources(): ProtectedResource[] {
  return entries.map(({ slug, path, scopes }) => ({ slug, path, scopes: [...scopes] }));
}

/**
 * The declared endpoint a request path falls under, or null. The match is on the
 * normalised path (case, slashes, trailing slash as Express treats them) at a
 * segment boundary: the endpoint itself and anything below it. A path that does
 * not normalise (an encoded separator, a dot segment, bad encoding) is judged by
 * its raw lower-cased form instead, because Express still routes it to a `:param`
 * route below the endpoint; it fails closed (#2845).
 */
export function protectedResourceAt(path: string): ProtectedResource | null {
  if (entries.length === 0) return null;
  // A path the normaliser refuses (a dot segment, an encoded separator, a control character)
  // is still routed by Express to a parameterised route below the endpoint. Judge it by its
  // raw, lower-cased, slash-collapsed form so it is gated, never waved through (#2845).
  const normal = normalizePath(path) ?? path.toLowerCase().replace(/\/{2,}/g, '/');
  const hit = entries.find((e) => normal === e.key || normal.startsWith(`${e.key}/`));
  return hit ? { slug: hit.slug, path: hit.path, scopes: [...hit.scopes] } : null;
}

const withoutTrailingSlash = (base: string): string => base.replace(/\/+$/, '');

/** The resource identifier (RFC 8707) of an endpoint: the base-url plus its path, as declared. */
export function resourceUriFor(base: string, path: string): string {
  return `${withoutTrailingSlash(base)}${path.replace(/\/+$/, '')}`;
}

/** Where its RFC 9728 metadata is served: the path form, under `/.well-known/oauth-protected-resource`. */
export function metadataUrlFor(base: string, path: string): string {
  return `${withoutTrailingSlash(base)}/.well-known/oauth-protected-resource${path.replace(/\/+$/, '')}`;
}

/**
 * The `WWW-Authenticate` value (RFC 9728 section 5.1, RFC 6750 section 3). With no
 * code the caller sent no credentials; `invalid_token` says the one sent is no good
 * here; `insufficient_scope` names the scopes the endpoint accepts.
 */
export function bearerChallenge(metadataUrl: string, error?: { code: 'invalid_token' | 'insufficient_scope'; scope?: string[] }): string {
  const parts: string[] = [];
  if (error) {
    parts.push(`error="${error.code}"`);
    if (error.scope && error.scope.length > 0) parts.push(`scope="${error.scope.join(' ')}"`);
  }
  parts.push(`resource_metadata="${metadataUrl}"`);
  return `Bearer ${parts.join(', ')}`;
}
