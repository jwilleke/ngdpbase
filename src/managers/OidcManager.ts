/**
 * OidcManager — the embedded OpenID Connect provider at `<base-url>/oidc` (#1570).
 *
 * Wraps [oidc-auth-server](https://github.com/jwilleke/oidc-auth-server), a
 * hardened node-oidc-provider. Off unless `oidc-auth-server.enabled` is true,
 * and with it off the package is never imported: not configured means not
 * loaded. The state is always reported, so "off" is visible (#1155).
 *
 * What ngdpbase decides rather than the operator (#1574): the issuer is the
 * explicit base-url plus `/oidc`; whether to believe X-Forwarded-* is the
 * value Express already resolved for `trust proxy`; the `acr` values are the
 * ones ngdpbase's sign-in produces. Setting any of those keys by hand is
 * refused, because two settings that are only correct together are one
 * decision. Every other `oidc-auth-server.*` key is the operator's, read from
 * ConfigurationManager and validated by the package's own loader.
 *
 * Two-step start: `initialize()` validates, prepares the store and the keys;
 * `start()` builds the server once app.ts has resolved `trust proxy`, which
 * depends on whether this process terminates TLS.
 *
 * Storage is FileOidcAdapter under `<FAST_STORAGE>/oidc` (#1571). The
 * sign-in bridge (#1572), audit (#1575), bearer acceptance (#1576) and
 * device step-up (#1577) build on this.
 */
import { generateKeyPairSync, randomBytes } from 'crypto';
import path from 'path';
import type { IncomingMessage, ServerResponse } from 'http';
import BaseManager, { type BackupData } from './BaseManager.js';
import type ConfigurationManager from './ConfigurationManager.js';
import type UserManager from './UserManager.js';
import type IdentityManager from './IdentityManager.js';
import { systemContext } from '../context/bootActions.js';
import FileOidcAdapterStore from '../providers/FileOidcAdapter.js';
import { ensureInstanceEnvSecret, nodeInstanceEnvFs } from '../utils/instanceEnvSecret.js';
import logger from '../utils/logger.js';
import { recordAuditEvent, type AuditEventSink } from '../utils/auditEvents.js';
import { AUDIT_EVENT, type AuditEventName } from '../utils/auditEventNames.js';
import type { AuditEvent as OidcAuditEvent, SignInContext } from '@jwilleke/oidc-auth-server';
import { passwordChangedAtSeconds } from '../utils/passwordChange.js';
import { lackingScopes, refusedDelegatedScope } from '../utils/delegation.js';
import { proxyAttribution } from '../utils/proxyClaim.js';
import { actorOf } from '../context/ActorContext.js';
import type { PermissionSubject } from './UserManager.js';
import type { WikiEngine } from '../types/WikiEngine.js';
import { grantablePermissionNames } from '../utils/permissionCatalog.js';
import { protectedResources, resourceUriFor, type ProtectedResource } from '../security/protectedResources.js';
import { normalizePath } from '../security/tokenRouteMap.js';

export const OIDC_PREFIX = 'oidc-auth-server.';
export const OIDC_ENABLED_KEY = 'oidc-auth-server.enabled';
/** Where the provider is mounted, below the base-url. */
export const OIDC_MOUNT = '/oidc';
/** ngdpbase's own sign-in and consent route for a pending interaction (#1572). */
export const OIDC_INTERACTION_PREFIX = '/interaction/';

/** The package reads these from the environment only; they are generated here when unset. */
export const OIDC_JWKS_ENV = 'OIDC_AUTH_SERVER_JWKS';
export const OIDC_COOKIE_KEYS_ENV = 'OIDC_AUTH_SERVER_COOKIE_KEYS';

/**
 * Keys ngdpbase sets itself. `enabled` is ngdpbase's switch, not a package
 * setting; the others are derived and refused when set by hand.
 */
const NGDPBASE_OWNED = new Set([OIDC_ENABLED_KEY]);
const DERIVED = ['issuer', 'trust-proxy', 'development', 'acr-values'].map((k) => `${OIDC_PREFIX}${k}`);

/** The `acr` values ngdpbase's sign-in record can carry (SessionSignIn.acr). */
export const NGDPBASE_ACR_VALUES = ['aal1', 'aal2', 'aal3', 'phr', 'phrh'];

/**
 * The claim that says the account is a test account (#1805): always a boolean,
 * so a client can tell "real" (`false`) from "not asked" (absent). Released
 * with the `profile` scope — the provider drops any claim no scope names.
 */
export const TEST_ACCOUNT_CLAIM = 'test_account';

/** The package's scope-to-claims map with `test_account` added to `profile`. */
export function withTestAccountClaim(scopeClaims: Record<string, string[]> | undefined): Record<string, string[]> {
  const profile = scopeClaims?.profile ?? [];
  return { ...scopeClaims, profile: profile.includes(TEST_ACCOUNT_CLAIM) ? profile : [...profile, TEST_ACCOUNT_CLAIM] };
}

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;
type OidcPackage = typeof import('@jwilleke/oidc-auth-server');
type AuthServer = ReturnType<OidcPackage['createAuthServer']>;
type AuthServerOptions = Parameters<OidcPackage['createAuthServer']>[0];

/** ngdpbase's own API as a resource server: tokens for it name this audience (#1576). */
export function apiResourceFor(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/api`;
}

/**
 * The AAL a token's `acr` stands for (#1576). `acr` names the strongest
 * phishing resistance when there is one, hiding the level behind it, so
 * `phr` and `phrh` read conservatively as 2: `phrh` reaches AAL3 only with
 * more than a token says, and no shipped role needs AAL3. Unknown reads as 1.
 */
export function aalOfAcr(acr: unknown): 1 | 2 | 3 {
  if (acr === 'aal3') return 3;
  if (acr === 'aal2' || acr === 'phr' || acr === 'phrh') return 2;
  return 1;
}

/** The permissions an app may be delegated: every defined one a delegation may carry. */
export function delegablePermissions(definitions: unknown): string[] {
  // #1638: a record (grantable: false) is not an action, so never a scope.
  return grantablePermissionNames(definitions).filter((n) => refusedDelegatedScope(n) === null).sort();
}

/** How long an access token for an add-on endpoint lives unless the operator says otherwise (#2841): agents get short access. */
export const ADDON_TOKEN_TTL_SECONDS = 900;

/** RFC 9728 protected resource metadata, as served at `/.well-known/oauth-protected-resource/<path>`. */
export interface ProtectedResourceMetadata {
  resource: string;
  authorization_servers: string[];
  scopes_supported: string[];
  bearer_methods_supported: ['header'];
}

/** What a verified access token for ngdpbase's API stands for. */
export interface VerifiedAccessToken {
  username: string;
  clientId: string;
  grantId: string;
  /** The resource the token was verified for (#2841): the API's, or an add-on endpoint's. */
  audience: string;
  scopes: string[];
  aal: 1 | 2 | 3;
}

/** The issuer for a base-url: no trailing slash, the mount appended. */
export function issuerFor(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}${OIDC_MOUNT}`;
}

/** Plain HTTP is allowed only on this machine, where there is no wire to protect. */
export function isLoopbackHttp(issuer: string): boolean {
  const url = new URL(issuer);
  return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

/** The operator's `oidc-auth-server.*` keys, minus ngdpbase's own; a derived key set by hand is a problem. */
export function operatorOidcConfig(custom: Record<string, unknown>): { config: Record<string, unknown>; problems: string[] } {
  const config: Record<string, unknown> = {};
  const problems: string[] = [];
  for (const [key, value] of Object.entries(custom)) {
    if (!key.startsWith(OIDC_PREFIX) || NGDPBASE_OWNED.has(key)) continue;
    if (DERIVED.includes(key)) {
      problems.push(`${key} is set by ngdpbase (from ngdpbase.application.base-url, ngdpbase.server.trust-proxy and its sign-in); remove it from app-custom-config.json`);
      continue;
    }
    config[key] = value;
  }
  return { config, problems };
}

/**
 * How each provider event is recorded (#1575): its ngdpbase name, whether it
 * is a success or a failure, and how much it matters. Referenced through
 * AUDIT_EVENT so lint:audit sees every emitter.
 */
const OIDC_AUDIT: Record<OidcAuditEvent['event'], { name: AuditEventName; result: 'success' | 'failure'; severity: 'low' | 'medium' | 'high' }> = {
  'oidcauthorize-allow': { name: AUDIT_EVENT.OIDCAUTHORIZE_ALLOW, result: 'success', severity: 'low' },
  'oidcauthorize-deny': { name: AUDIT_EVENT.OIDCAUTHORIZE_DENY, result: 'failure', severity: 'medium' },
  'oidctoken-issue': { name: AUDIT_EVENT.OIDCTOKEN_ISSUE, result: 'success', severity: 'low' },
  'oidctoken-error': { name: AUDIT_EVENT.OIDCTOKEN_ERROR, result: 'failure', severity: 'low' },
  // A used code or refresh token presented again is the replay signature.
  'oidctoken-reuse': { name: AUDIT_EVENT.OIDCTOKEN_REUSE, result: 'failure', severity: 'high' },
  'oidctoken-revoke': { name: AUDIT_EVENT.OIDCTOKEN_REVOKE, result: 'success', severity: 'low' },
  'oidcgrant-revoke': { name: AUDIT_EVENT.OIDCGRANT_REVOKE, result: 'success', severity: 'medium' },
  'oidcuserinfo-error': { name: AUDIT_EVENT.OIDCUSERINFO_ERROR, result: 'failure', severity: 'low' },
  'oidcserver-error': { name: AUDIT_EVENT.OIDCSERVER_ERROR, result: 'failure', severity: 'high' }
};

/** One app or device a person approved, as their profile lists it (#1601). */
export interface ApprovedApp {
  grantId: string;
  clientId: string;
  name: string;
  /** Approved through the device flow (RFC 8628): the client may use the device grant. */
  device: boolean;
  /** Everything the grant allows: OIDC scopes and API scopes, de-duplicated. */
  scopes: string[];
  /** ISO 8601. */
  approvedAt: string | null;
  expiresAt: string | null;
  /**
   * The app holds a refresh key, so its access is renewed automatically with
   * a new key each time (#1764). False: it has only what it was given, which
   * ends with the grant.
   */
  refreshable: boolean;
  /** ISO 8601: when its key was last renewed; null when it has not been yet (#1764). */
  renewedAt: string | null;
  /** #1762 slice 6: who approved it while acting for this person; null when they approved it themselves. */
  approvedBy: string | null;
  /** The proxy grant it was approved under; null when the person approved it. */
  proxyGrantId: string | null;
}

/**
 * An app or device approved by someone acting for its owner (#1762 slice 6),
 * kept beside the provider's grant under its own model: the provider rewrites
 * a grant from its own fields, so a field added to it would be lost.
 */
const PROXY_APPROVAL_MODEL = 'ProxyApproval';
interface ProxyApproval {
  grantId: string;
  accountId: string;
  approvedBy: string;
  proxyGrantId: string;
}

const DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';
/** Every model that carries a grantId: revoking a grant removes its rows from all of them. */
const GRANT_BOUND_MODELS = ['AccessToken', 'RefreshToken', 'AuthorizationCode', 'DeviceCode', 'BackchannelAuthenticationRequest'];

/** One RSA signing key as a JWKS, the shape OIDC_AUTH_SERVER_JWKS holds. */
export function generateJwks(): string {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = privateKey.export({ format: 'jwk' });
  return JSON.stringify({ keys: [{ ...jwk, kid: randomBytes(8).toString('hex'), use: 'sig', alg: 'RS256' }] });
}

export class OidcManager extends BaseManager {
  private store: FileOidcAdapterStore | null = null;
  private options: AuthServerOptions | null = null;
  private pkg: OidcPackage | null = null;
  private auth: AuthServer | null = null;
  private issuer = '';
  private apiResource = '';
  private baseUrl = '';
  /** The add-on endpoints registered as resource servers at start() (#2841), by normalised path. */
  private addonResources = new Map<string, ProtectedResource>();
  /** The permissions an app may ask for on ngdpbase's API (`delegablePermissions`). */
  private apiScopes: string[] = [];

  constructor(engine: WikiEngine) {
    super(engine);
  }

  async initialize(config: Record<string, unknown> = {}): Promise<void> {
    await super.initialize(config);
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    if (!configManager) throw new Error('OidcManager requires ConfigurationManager');

    if (configManager.getProperty(OIDC_ENABLED_KEY, false) !== true) {
      this.markDisabled(`${OIDC_ENABLED_KEY} is not true`);
      logger.info('[OidcManager] off: the OpenID Connect provider at /oidc is not loaded');
      return;
    }

    if (!configManager.isBaseUrlExplicit()) {
      this.refuse('the issuer is ngdpbase.application.base-url + /oidc, and that key is not set explicitly (#642)', "the site's web address has not been set. This is set in the server's settings, outside this page.");
      return;
    }
    this.baseUrl = configManager.getBaseURL();
    this.issuer = issuerFor(configManager.getBaseURL());
    this.apiResource = apiResourceFor(configManager.getBaseURL());

    const { config: operatorConfig, problems } = operatorOidcConfig(configManager.getCustomProperties());
    if (problems.length > 0) {
      this.refuse(problems.join('; '), "one of its settings is not valid. Correct it in the server's settings, outside this page.");
      return;
    }

    const dataFolder = configManager.getInstanceDataFolder();
    try {
      this.ensureKeys(dataFolder);
    } catch (err) {
      this.refuse((err as Error).message, "its signing keys could not be saved. The server's data folder must be writable; this is fixed on the server, outside this page.");
      return;
    }

    this.store = new FileOidcAdapterStore(path.join(dataFolder, 'oidc'));
    const modeWarning = this.store.prepare();
    if (modeWarning) logger.warn(`[OidcManager] ${modeWarning}`);

    try {
      this.pkg = await import('@jwilleke/oidc-auth-server');
      const loaded = this.pkg.loadConfig({ customConfig: operatorConfig, env: process.env });
      const apiScopes = delegablePermissions(configManager.getProperty('ngdpbase.permissions.definitions', {}));
      this.apiScopes = apiScopes;
      const base = this.pkg.optionsFromConfig(loaded, {
        interactionUrl: (uid: string) => `${OIDC_MOUNT}${OIDC_INTERACTION_PREFIX}${uid}`,
        findAccount: (accountId: string, signIn?: SignInContext) => this.findAccount(accountId, signIn),
        audit: (event: OidcAuditEvent) => this.recordEvent(event),
        adapter: this.store.adapterFactory()
      });
      this.options = {
        ...base,
        issuer: this.issuer,
        acrValues: NGDPBASE_ACR_VALUES,
        // #1576: ngdpbase's API is always a resource server, derived like the
        // issuer; its scopes are the permissions a delegation may carry.
        // With nothing delegable there is no API to offer, and the provider still serves sign-in.
        resourceServers: {
          ...base.resourceServers,
          ...(apiScopes.length > 0 ? { [this.apiResource]: { scope: apiScopes.join(' '), accessTokenFormat: 'opaque' as const } } : {})
        },
        development: isLoopbackHttp(this.issuer),
        scopeClaims: withTestAccountClaim(base.scopeClaims)
      };
      // Throws on unsafe options now, at boot, rather than at the first request.
      this.pkg.assertSafeOptions(this.options);
    } catch (err) {
      this.refuse((err as Error).message, "its settings were refused as unsafe. Review them in the server's settings, outside this page.");
      return;
    }
    logger.info(`[OidcManager] configured: issuer ${this.issuer}; starts once trust proxy is resolved`);
  }

  /**
   * Build the server with the `trust proxy` decision app.ts made for Express.
   * Returns null when the manager is off or refused; the caller mounts nothing.
   */
  start(settings: { trustProxy: boolean }): Handler | null {
    if (!this.pkg || !this.options) return null;
    if (this.auth) return this.auth.handler;
    try {
      this.options = this.withAddonResources(this.options, this.pkg);
      this.auth = this.pkg.createAuthServer({ ...this.options, trustProxy: settings.trustProxy });
    } catch (err) {
      this.refuse((err as Error).message, 'it could not be set up. Ask whoever runs the server to look into it.');
      return null;
    }
    this.markReady();
    logger.info(`[OidcManager] serving ${this.issuer}/.well-known/openid-configuration (trust proxy: ${settings.trustProxy})`);
    return this.auth.handler;
  }

  /**
   * #2841: register each add-on endpoint declared in `protectedResources.ts` as a
   * resource server beside the API, so a token can be issued for it. Its scopes are
   * the ones the add-on named; its token lives 15 minutes unless the operator's own
   * `resource-servers` entry for that URL says otherwise, because an agent's access
   * is meant to be short. Runs at start(), after the add-ons have loaded and the
   * list is sealed, and the options are checked again.
   */
  private withAddonResources(options: AuthServerOptions, pkg: OidcPackage): AuthServerOptions {
    const resourceServers = { ...options.resourceServers };
    this.addonResources = new Map();
    for (const declared of protectedResources()) {
      const uri = resourceUriFor(this.baseUrl, declared.path);
      const operator = resourceServers[uri];
      resourceServers[uri] = {
        ...operator,
        scope: declared.scopes.join(' '),
        accessTokenFormat: 'opaque' as const,
        accessTokenTtl: operator?.accessTokenTtl ?? ADDON_TOKEN_TTL_SECONDS
      };
      const key = normalizePath(declared.path);
      if (key) this.addonResources.set(key, declared);
    }
    const merged = { ...options, resourceServers };
    pkg.assertSafeOptions(merged);
    return merged;
  }

  /**
   * The RFC 9728 document for an add-on endpoint, or null when the provider is not
   * serving or the path is not exactly a declared endpoint. Built from the
   * base-url, never from the request, so a forged Host changes nothing.
   */
  protectedResourceMetadata(requestPath: string): ProtectedResourceMetadata | null {
    if (!this.auth) return null;
    const key = normalizePath(requestPath);
    const declared = key ? this.addonResources.get(key) : undefined;
    if (!declared) return null;
    return {
      resource: resourceUriFor(this.baseUrl, declared.path),
      authorization_servers: [this.issuer],
      scopes_supported: [...declared.scopes],
      bearer_methods_supported: ['header']
    };
  }

  /** The base-url the resources are named from; empty when off. */
  getBaseUrl(): string {
    return this.options ? this.baseUrl : '';
  }

  /** The package's interaction helpers for the sign-in bridge (#1572); null when not serving. */
  interactions(): AuthServer['interactions'] | null {
    return this.auth?.interactions ?? null;
  }

  /**
   * The pending request's own parameters (`prompt`, `max_age`, …), which the
   * package's `details()` does not carry, and when it began (epoch seconds).
   * The bridge reads them to refuse a request for a fresh sign-in it cannot
   * give yet (#1525), and to accept one made after the request began.
   */
  async pendingRequest(req: IncomingMessage, res: ServerResponse): Promise<{ params: Record<string, unknown>; startedAt: number }> {
    if (!this.auth) return { params: {}, startedAt: 0 };
    const details = await this.auth.provider.interactionDetails(req, res);
    return { params: details.params, startedAt: details.iat ?? 0 };
  }

  /** The audience a token for ngdpbase's API names; empty when off. */
  getApiResource(): string {
    return this.options ? this.apiResource : '';
  }

  /**
   * Verify an access token presented to ngdpbase's API (#1576), in process, or
   * to an add-on endpoint (#2841) when `audience` names it:
   * it must exist, be unexpired, name that resource as its audience, not be bound
   * to a key we do not check, and belong to an account that still passes
   * findAccount (active; no password change since the sign-in, #1592).
   * Null otherwise — never a reason, since the caller is unauthenticated.
   */
  async verifyAccessToken(token: string, audience: string = this.apiResource): Promise<VerifiedAccessToken | null> {
    if (!this.auth || !token) return null;
    const found = await this.auth.provider.AccessToken.find(token);
    if (!found || found.isExpired || found.isSenderConstrained()) return null;
    const audiences = Array.isArray(found.aud) ? found.aud : found.aud ? [found.aud] : [];
    if (!audience || !audiences.includes(audience)) return null;
    // #2841: the package (0.4.0) ignores a resource server's own access-token-ttl and gives every
    // token the global hour, so an add-on token's shorter life is held here, at the point of use.
    const lifetime = audience === this.apiResource ? undefined : this.options?.resourceServers?.[audience]?.accessTokenTtl;
    if (lifetime !== undefined && (typeof found.iat !== 'number' || Math.floor(Date.now() / 1000) - found.iat > lifetime)) return null;
    const extra = (found.extra ?? {}) as { acr?: string; amr?: string[]; auth_time?: number };
    const account = await this.findAccount(found.accountId, { acr: extra.acr, amr: extra.amr, authTime: extra.auth_time });
    if (!account) return null;
    if (!(await this.approvalInForce(found.grantId))) return null;
    return {
      username: found.accountId,
      clientId: found.clientId ?? '',
      grantId: found.grantId,
      audience,
      scopes: (found.scope ?? '').split(' ').filter((s) => s && refusedDelegatedScope(s) === null),
      aal: aalOfAcr(extra.acr)
    };
  }

  /**
   * Why `subject` may not approve an app asking for `scope`, in plain words,
   * or null when they may (#1762 slice 6). Only someone acting for the person
   * under a proxy grant is asked: each permission the app asks for on
   * ngdpbase's API must be one the decision point permits that subject, which
   * under a proxy is the grant, the represented person and the person acting
   * all at once. The person themselves is not asked, as before: what an app
   * of theirs can do is bounded by what they hold, at every use.
   */
  async proxyApprovalRefusal(subject: PermissionSubject, scope: string): Promise<string | null> {
    const claim = subject.viaProxy;
    if (!claim) return null;
    const asked = scope.split(' ').filter((s) => this.apiScopes.includes(s));
    const pdp = this.engine.getManager<{ permits(subject: PermissionSubject, action: string): Promise<boolean> }>('PolicyDecisionPoint');
    if (!pdp) return 'Permissions cannot be verified right now';
    const lacking = await lackingScopes(asked, (s) => pdp.permits(subject, s));
    if (lacking.length === 0) return null;
    return `${claim.actor} cannot give this device ${lacking.join(', ')} for ${subject.username}: access given while acting for someone can only include what the access you were given allows, and what you both hold.`;
  }

  /**
   * Finish the consent step (#1572) for `subject`. Acting for someone (#1762
   * slice 6), the approval is also recorded beside the grant: who approved it
   * and under which proxy grant, so the profile can say so, ending the proxy
   * grant revokes it, and it works only while that grant is in force. Recorded
   * in the audit log as an approval naming both people.
   */
  async finishConsent(req: IncomingMessage, res: ServerResponse, subject: PermissionSubject): Promise<void> {
    const helpers = this.interactions();
    if (!helpers || !this.auth || !this.store) throw new Error('The OpenID Connect provider is not serving');
    const { uid, clientId, scope } = await helpers.details(req, res);
    await helpers.finishConsent(req, res);
    const claim = subject.viaProxy;
    if (!claim) return;
    const interaction = await this.auth.provider.Interaction.find(uid);
    const grantId = (interaction?.result as { consent?: { grantId?: string } } | undefined)?.consent?.grantId;
    if (!grantId) throw new Error(`interaction ${uid} finished without a grant`);
    const grant = (await this.store.listLive('Grant')).find((g) => g.jti === grantId);
    const expiresIn = typeof grant?.exp === 'number' ? Math.max(1, grant.exp - Math.floor(Date.now() / 1000)) : undefined;
    const approval: ProxyApproval = { grantId, accountId: subject.username, approvedBy: claim.actor, proxyGrantId: claim.grantId };
    await this.store.adapter(PROXY_APPROVAL_MODEL).upsert(grantId, { ...approval }, expiresIn);
    const who = actorOf(subject);
    await recordAuditEvent(this.engine.getManager<AuditEventSink>('AuditManager'), {
      eventType: AUDIT_EVENT.OIDCAUTHORIZE_ALLOW,
      ...who,
      action: 'oidcauthorize-allow',
      result: 'success',
      severity: 'medium',
      resource: clientId,
      resourceType: 'oidc-client',
      reason: 'approved-by-proxy',
      metadata: { ...who.metadata, grantId, scope, approvedBy: claim.actor }
    });
  }

  /** The proxy approvals of live grants, by grant id (#1762 slice 6). */
  private async proxyApprovals(): Promise<Map<string, ProxyApproval>> {
    const rows = this.store ? await this.store.listLive(PROXY_APPROVAL_MODEL) : [];
    return new Map(rows.map((r) => [String(r.grantId), r as unknown as ProxyApproval]));
  }

  /**
   * An app approved under a proxy grant works only while that grant is in
   * force (#1762 slice 6), asked of AuthManager, which owns the grants; no
   * answer is a refusal. One the person approved is not affected.
   */
  private async approvalInForce(grantId: string): Promise<boolean> {
    const approval = (await this.proxyApprovals()).get(grantId);
    if (!approval) return true;
    const auth = this.engine.getManager<{ liveProxyGrant(grantId: string): unknown }>('AuthManager');
    return Boolean(auth?.liveProxyGrant(approval.proxyGrantId));
  }

  /**
   * The apps and devices `username` approved (#1601): one per live grant,
   * newest first. Empty when the provider is off.
   */
  async listGrants(username: string): Promise<ApprovedApp[]> {
    if (!this.store || !this.auth || !username) return [];
    const grants = (await this.store.listLive('Grant')).filter((g) => g.accountId === username);
    const refreshKeys = await this.store.listLive('RefreshToken');
    const approvals = await this.proxyApprovals();
    const out: ApprovedApp[] = [];
    for (const g of grants) {
      const clientId = typeof g.clientId === 'string' ? g.clientId : '';
      const client = clientId ? await this.auth.provider.Client.find(clientId) : undefined;
      const meta = client?.metadata();
      const openid = (g.openid ?? {}) as { scope?: string };
      const resources = (g.resources ?? {}) as Record<string, string>;
      const scopes = [...new Set([openid.scope ?? '', ...Object.values(resources)].join(' ').split(' ').filter(Boolean))];
      // #1764: a refresh key under the grant means it renews itself; a rotated
      // one (rotations > 0) was issued by a renewal, the newest saying when.
      const keys = refreshKeys.filter((r) => r.grantId === g.jti);
      const renewed = keys.filter((r) => typeof r.rotations === 'number' && r.rotations > 0 && typeof r.iat === 'number').map((r) => r.iat as number);
      out.push({
        grantId: String(g.jti ?? ''),
        clientId,
        name: typeof meta?.client_name === 'string' && meta.client_name.trim() ? meta.client_name : clientId,
        device: Array.isArray(meta?.grant_types) && meta.grant_types.includes(DEVICE_GRANT_TYPE),
        scopes,
        approvedAt: typeof g.iat === 'number' ? new Date(g.iat * 1000).toISOString() : null,
        expiresAt: typeof g.exp === 'number' ? new Date(g.exp * 1000).toISOString() : null,
        refreshable: keys.length > 0,
        renewedAt: renewed.length > 0 ? new Date(Math.max(...renewed) * 1000).toISOString() : null,
        approvedBy: approvals.get(String(g.jti))?.approvedBy ?? null,
        proxyGrantId: approvals.get(String(g.jti))?.proxyGrantId ?? null
      });
    }
    return out.filter((a) => a.grantId).sort((a, b) => (b.approvedAt ?? '').localeCompare(a.approvedAt ?? ''));
  }

  /**
   * End one of `username`'s grants and every code and token under it (#1601).
   * False when no such grant is theirs — never revokes another person's.
   * Recorded as oidcgrant-revoke by whoever revoked it (`by`, the owner when
   * not given), naming the owner, as an agent token's revoke is (#1764);
   * under a proxy grant, naming the person acting too (#1762 slice 6).
   */
  async revokeGrant(username: string, grantId: string, by: PermissionSubject): Promise<boolean> {
    if (!this.store || !username || !grantId) return false;
    const grant = (await this.store.listLive('Grant')).find((g) => g.jti === grantId && g.accountId === username);
    if (!grant) return false;
    for (const model of GRANT_BOUND_MODELS) await this.store.destroyWhere(model, (p) => p.grantId === grantId);
    await this.store.destroyWhere('Grant', (p) => p.jti === grantId);
    await this.store.destroyWhere(PROXY_APPROVAL_MODEL, (p) => p.grantId === grantId);
    await this.writeEvent({
      event: 'oidcgrant-revoke',
      at: new Date().toISOString(),
      accountId: username,
      clientId: typeof grant.clientId === 'string' ? grant.clientId : undefined,
      grantId
    }, by);
    logger.info(`[OidcManager] revoked grant ${grantId} of ${username} by ${by.viaProxy?.actor ?? by.username}`);
    return true;
  }

  /** What to call a client on the consent page: its registered name, else its id. */
  async clientName(clientId: string): Promise<string> {
    const client = await this.auth?.provider.Client.find(clientId);
    const name = client?.metadata().client_name;
    return typeof name === 'string' && name.trim() ? name : clientId;
  }

  /**
   * End every provider session of an account (#1572), so signing out of
   * ngdpbase also signs out of /oidc: the provider's own session cookie would
   * otherwise keep finishing sign-ins for someone who left. Grants stay —
   * consent is remembered — and tokens already issued run to their expiry.
   */
  async endSessionsFor(username: string): Promise<number> {
    if (!this.store || !username) return 0;
    const ended = await this.store.destroyWhere('Session', (s) => s.accountId === username);
    if (ended > 0) logger.info(`[OidcManager] ended ${ended} provider session(s) for ${username}`);
    return ended;
  }

  /** The issuer once configured; empty when off. */
  getIssuer(): string {
    return this.options ? this.issuer : '';
  }

  /**
   * The person's claims for the package, or undefined — which fails the
   * request closed — when the account is gone or disabled, or when this
   * sign-in is older than the account's last password change (#1592): an app
   * keeps nothing past a password change, as no web session does (#1482).
   * Never roles: a session can hold fewer roles than the account (#1569).
   * `test_account` is always a boolean (#1805), released with `profile`.
   */
  async findAccount(accountId: string, signIn?: SignInContext): Promise<Record<string, unknown> | undefined> {
    const userManager = this.engine.getManager<UserManager>('UserManager');
    const user = await userManager?.getUser(accountId);
    if (!user || !user.isActive) return undefined;
    const changedAt = passwordChangedAtSeconds(user);
    // A request that carries a sign-in must prove it came after the change;
    // one that carries none (no token yet) is the sign-in itself.
    if (changedAt !== null && signIn && (signIn.authTime === undefined || signIn.authTime < changedAt)) return undefined;
    const claims: Record<string, unknown> = {
      preferred_username: user.username,
      name: user.displayName || user.username,
      [TEST_ACCOUNT_CLAIM]: user.isTest === true
    };
    if (user.email) claims.email = user.email;
    return claims;
  }

  /**
   * Record one provider event in ngdpbase's audit log (#1575). The package
   * never passes a token, code or secret; the person is the account, the
   * resource is the app. Returns the promise so the package can count a
   * report the sink failed to take.
   */
  async recordEvent(event: OidcAuditEvent): Promise<void> {
    return this.writeEvent(event, null);
  }

  /**
   * One provider event into the audit log. `revoker` is ngdpbase's own
   * revoke (#1764): the record is by the person who revoked, naming the
   * owner; under a proxy grant `user` is the represented person and `actor`
   * the person acting (#1762 slice 6). Null for the provider's own events.
   */
  private async writeEvent(event: OidcAuditEvent, revoker: PermissionSubject | null): Promise<void> {
    const how = OIDC_AUDIT[event.event];
    if (!how) return;
    const metadata: Record<string, unknown> = {};
    for (const key of ['grantId', 'grantType', 'scope', 'tokenKind', 'error', 'errorDescription', 'errorDetail', 'userAgent', 'at'] as const) {
      if (event[key] !== undefined) metadata[key] = event[key];
    }
    const { metadata: proxyMeta, ...proxy } = proxyAttribution(revoker?.viaProxy);
    if (revoker) {
      // #2041: the grant's owner is named by identity @id; a name with no account as given.
      const owner = event.accountId
        ? (await this.engine.getManager<IdentityManager>('IdentityManager')?.identityIdOf(systemContext(this.engine, 'record an app grant revoke: the owner identity @id (#2041)'), event.accountId)) ?? event.accountId
        : event.accountId;
      Object.assign(metadata, { owner, ...(event.accountId ? { ownerUser: event.accountId } : {}), revokedBy: revoker.viaProxy?.actor ?? revoker.username }, proxyMeta);
    }
    await recordAuditEvent(this.engine.getManager<AuditEventSink>('AuditManager'), {
      eventType: how.name,
      user: revoker?.username ?? event.accountId ?? 'anonymous',
      ...proxy,
      ipAddress: event.ip ?? revoker?.ipAddress,
      action: event.event,
      result: how.result,
      severity: how.severity,
      resource: event.clientId,
      resourceType: 'oidc-client',
      metadata
    });
  }

  async shutdown(): Promise<void> {
    await this.store?.flush();
    await super.shutdown();
  }

  /**
   * Who had granted which client access, for incident response — not a
   * restorable copy. The store's rows are short-lived or hold presentable
   * session ids; a restored one would revive access somebody may have ended.
   */
  async backup(): Promise<BackupData> {
    const grants = this.store ? await this.store.listLive('Grant') : [];
    return {
      managerName: 'OidcManager',
      timestamp: new Date().toISOString(),
      data: {
        restorable: false,
        grants: grants.map((g) => ({ accountId: g.accountId, clientId: g.clientId, iat: g.iat, exp: g.exp }))
      }
    };
  }

  /** Refuse: there is nothing to restore from; people sign in again and clients re-consent. */
  async restore(_backupData: BackupData): Promise<void> {
    throw new Error('OidcManager: OIDC grants and sessions are not restored — people sign in again and clients re-consent');
  }

  /** Generate the signing keys and cookie keys into the instance .env when nothing supplies them. */
  private ensureKeys(dataFolder: string): void {
    const refusal = (name: string) => (envPath: string, cause: Error): Error =>
      new Error(`${name} is not set and could not be written to ${envPath} (${cause.message})`, { cause });
    const specs = [
      {
        name: OIDC_JWKS_ENV,
        comment: 'Generated by ngdpbase (#1574). The OpenID Connect provider\'s signing keys (JWKS). Replacing it invalidates every ID token and JWT access token issued.',
        random: generateJwks
      },
      {
        name: OIDC_COOKIE_KEYS_ENV,
        comment: 'Generated by ngdpbase (#1574). Signs the OpenID Connect provider\'s cookies; comma-separated, newest first.',
        random: () => randomBytes(32).toString('base64url')
      }
    ];
    for (const spec of specs) {
      const { secret } = ensureInstanceEnvSecret(
        { name: spec.name, comment: spec.comment, refusal: refusal(spec.name) },
        process.env,
        dataFolder,
        { ...nodeInstanceEnvFs, randomSecret: spec.random }
      );
      process.env[spec.name] = secret;
    }
  }

  /** Enabled but unusable: say why, loudly, and mount nothing. */
  private refuse(reason: string, plain: string): void {
    this.options = null;
    // #2354: the dashboard shows the plain words; the log keeps the developer reason.
    this.markDegraded(`Single sign-on is turned on but has not started: ${plain}`);
    logger.error(`[OidcManager] ${OIDC_ENABLED_KEY} is true but the provider is not started: ${reason}`);
  }
}

export default OidcManager;
