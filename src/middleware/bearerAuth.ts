/**
 * The bearer middleware, moved out of app.ts so it can be tested against a real Express app.
 */
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { bearerProviderIds } from '../utils/bearerProviders.js';
import { isDawarichApiKeyPath } from '../routes/DawarichCompatRoutes.js';
import { tokenGateRefusal } from '../security/tokenRouteMap.js';
import { bearerChallenge, metadataUrlFor, protectedResourceAt, resourceUriFor, type ProtectedResource } from '../security/protectedResources.js';
import logger from '../utils/logger.js';
import { markRequestSubject } from '../context/coreMint.js';

type EngineLike = { getManager: (name: string) => unknown };
type RoleLevelsLike = { roleRequiredAal?: () => Record<string, number> };
type SubjectSource = { subjectFor(username: string): Promise<NonNullable<Request['userContext']> | null> };
type ViaTokenLike = { id: string; name: string; scopes: string[]; aal?: 1 | 2 | 3; clientId?: string; audience?: string };
type AuthResultLike = { success: boolean; username?: string; viaToken?: ViaTokenLike; aal?: number };
type AuthManagerLike = {
  authenticate?: (id: string, creds: { token?: string; audience?: string }) => Promise<AuthResultLike>;
  getProviders?: () => Array<{ id: string; acceptsBearer?: boolean }>;
  rolesAtSignIn?: (roles: readonly string[], signInAal: number, cap?: number) => { kept: string[]; steppedDown: string[] };
  aalCapFor?: (username: string) => Promise<1 | 2 | 3 | 0>;
};

/** The provider that verifies this instance's own OAuth access tokens. */
const OAUTH_PROVIDER_ID = 'oidc-bearer';

/**
 * The request's identity once a credential is verified: the account's live
 * roles, stepped down to the sign-in level the credential carries (#1569,
 * #1576), with the credential's scopes riding along (#946).
 */
/**
 * The sign-in level a verified credential carries (#3035): its own `aal`
 * (this site's OIDC access tokens), else the level stored with an agent token
 * when it was made, else none. An Authentik bearer JWT records none.
 */
function credentialAal(result: AuthResultLike): number | undefined {
  if (result.aal !== undefined) return result.aal;
  const stored = result.viaToken?.aal;
  return typeof stored === 'number' ? stored : undefined;
}

/**
 * The roles a credential with no sign-in level may act with (#3035): those a
 * sign-in at AAL 1 reaches, read WITHOUT the account's cap and WITHOUT the
 * lowering of a shipped level no factor reaches — a missing level is not a
 * weak sign-in, it is no sign-in, so every role whose own `required-aal` is
 * above 1 (`admin`, `user-admin`) steps down. Roles at 1 are kept, so a
 * non-admin ingest account still drafts.
 */
function rolesWithoutLevel(engine: EngineLike, roles: readonly string[], authManager: AuthManagerLike): string[] {
  const atAal1 = authManager.rolesAtSignIn ? authManager.rolesAtSignIn(roles, 1).kept : [...roles];
  const declared = (engine.getManager('RoleManager') as RoleLevelsLike | null)?.roleRequiredAal?.();
  // Without the role catalogue, fail closed: only roles no level is declared for stay.
  return atAal1.filter((role) => (declared ? (declared[role] ?? 1) : 2) <= 1);
}

async function contextFor(
  req: Request, engine: EngineLike, authManager: AuthManagerLike, result: AuthResultLike, subject: NonNullable<Request['userContext']>
): Promise<NonNullable<Request['userContext']>> {
  // #1576: a credential that carries its sign-in level holds only the
  // roles that level reaches, as a web session does (#1569).
  // #3035: a credential that carries none is stepped down too (missing fails
  // closed), instead of keeping every role of the account, `admin` included.
  const aalCap = await authManager.aalCapFor?.(result.username as string);
  const level = credentialAal(result);
  // #3035: a bearer credential is never a live sign-in, whatever level it was
  // minted at, so it never holds a role whose own required-aal is above 1
  // (admin, user-admin). Only a browser session reaches those roles.
  const roles = level === undefined || result.viaToken
    ? rolesWithoutLevel(engine, subject.roles, authManager)
    : authManager.rolesAtSignIn
      ? authManager.rolesAtSignIn(subject.roles, level, aalCap).kept
      : subject.roles;
  return {
    ...subject,
    roles,
    ...(aalCap !== undefined ? { aalCap } : {}),
    // #2287: a verified JWT that carries no level (not an agent token, no `aal`) has no `subject:aal`.
    ...(!result.viaToken && result.aal === undefined ? { bearerWithoutLevel: true as const } : {}),
    ipAddress: req.ip,
    // #946: scopes ride on userContext so they reach both the ACL
    // scope gate and the save path (for via-token provenance) through
    // the WikiContext the route handler already builds. Roles above are
    // resolved live per request — a token never carries a snapshot.
    ...(result.viaToken ? { viaToken: result.viaToken } : {})
  };
}

/**
 * #2841: a request to an add-on endpoint that declared itself a protected resource
 * (src/security/protectedResources.ts). It needs an OAuth access token bound to that
 * endpoint's own audience, and nothing else counts: not a session, not an agent token,
 * not x-api-key, not a token for /api. Every refusal answers here, before the route
 * runs, with the RFC 9728 challenge; and anything that goes wrong refuses (500) rather
 * than passing the request on, which the general path below does on purpose.
 */
async function protectedResource(
  engine: EngineLike, pip: SubjectSource, resource: ProtectedResource, req: Request, res: Response, next: NextFunction
): Promise<void> {
  const refuse = (status: 401 | 403, metadataUrl: string, error: string, message: string, code?: 'invalid_token' | 'insufficient_scope', scope?: string[]): void => {
    res.setHeader('WWW-Authenticate', bearerChallenge(metadataUrl, code ? { code, scope } : undefined));
    res.setHeader('Cache-Control', 'no-store');
    res.status(status).json({ success: false, error, message });
  };
  try {
    const base = (engine.getManager('ConfigurationManager') as { getBaseURL?: () => string } | null)?.getBaseURL?.();
    if (!base) throw new Error('the base-url is not known');
    const metadataUrl = metadataUrlFor(base, resource.path);
    const header = req.headers['authorization'];
    const token = typeof header === 'string' && /^Bearer /i.test(header) ? header.slice('Bearer '.length).trim() : '';
    if (!token) {
      refuse(401, metadataUrl, 'Authentication required', 'This endpoint needs an OAuth access token issued for it. Get one from the authorization server named in the WWW-Authenticate header, then send it as a Bearer token.');
      return;
    }
    const authManager = engine.getManager('AuthManager') as AuthManagerLike | null;
    const known = (authManager?.getProviders?.() ?? []).some((p) => p.id === OAUTH_PROVIDER_ID && p.acceptsBearer);
    const invalid = (): void => refuse(401, metadataUrl, 'Invalid token', 'This access token was not issued for this endpoint, has expired, or its account can no longer sign in. Get a new one from the authorization server named in the WWW-Authenticate header.', 'invalid_token');
    if (!known || !authManager?.authenticate) { invalid(); return; }
    const result = await authManager.authenticate(OAUTH_PROVIDER_ID, { token, audience: resourceUriFor(base, resource.path) });
    const subject = result.success && result.username ? await pip.subjectFor(result.username) : null;
    if (!subject || !result.username) { invalid(); return; }
    // Only what the endpoint named: a token cannot exercise a scope the add-on never asked for.
    const held = (result.viaToken?.scopes ?? []).filter((s) => resource.scopes.includes(s));
    if (!result.viaToken || held.length === 0) {
      logger.warn(`[bearer:resource] ${resource.path}: token for ${result.username} holds none of ${resource.scopes.join(' ')}`);
      refuse(403, metadataUrl, 'Insufficient scope', `This endpoint needs one of: ${resource.scopes.join(', ')}. Ask the authorization server for a token with one of them.`, 'insufficient_scope', resource.scopes);
      return;
    }
    req.userContext = markRequestSubject(await contextFor(req, engine, authManager, { ...result, viaToken: { ...result.viaToken, scopes: held } }, subject));
    (req as Request & { bearerAuth?: boolean }).bearerAuth = true;
    logger.info(`[bearer:${OAUTH_PROVIDER_ID}] Authenticated request to ${resource.path} as: ${result.username}`);
    next();
  } catch (err) {
    logger.error(`[bearer:resource] ${resource.path} refused, verification failed: ${(err as Error).message}`);
    res.status(500).json({ success: false, error: 'Verification failed', message: 'The access token could not be checked right now, so the request was refused. Try again in a moment.' });
  }
}

/**
 * #818 / #946 — bearer trust for API clients. Runs AFTER the
 * session/userContext middleware so it can override the default Anonymous
 * context with the token's identity. Stateless: no session is created for
 * API calls (agents present a token per request). Marks `req.bearerAuth` so
 * the CSRF middleware skips bearer-authenticated requests (bearer auth is not
 * cookie-based and therefore not CSRF-susceptible). No-ops when the header is
 * absent or no bearer provider is enabled.
 *
 * #946: this previously hardcoded 'authentik-bearer', so a second bearer
 * provider would never be consulted. It tries each registered provider that
 * declares `acceptsBearer`, in registration order, and takes the first
 * success (#1576: selected by the flag, not a hardcoded list, so the OIDC
 * provider's tokens join without editing this).
 */
export function bearerAuth(engine: EngineLike, pip: SubjectSource): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const resource = protectedResourceAt(req.path);
    if (resource) { await protectedResource(engine, pip, resource, req, res, next); return; }
    try {
      const header = req.headers['authorization'];
      const bearer = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
      // #1759: Dawarich (an Immich client) presents its agent token in x-api-key,
      // accepted on its two routes only; everywhere else a token is a Bearer.
      const apiKey = req.headers['x-api-key'];
      const keyToken = !bearer && typeof apiKey === 'string' && isDawarichApiKeyPath(req.method, req.path) ? apiKey.trim() : '';
      if (!bearer && !keyToken) { next(); return; }
      const authManager = engine.getManager('AuthManager') as AuthManagerLike | null;
      const candidates = bearerProviderIds(authManager?.getProviders?.() ?? []);
      const token = bearer || keyToken;

      // #981: an ngdp_at_ token is unambiguously an agent token. If it cannot
      // be authenticated — feature disabled, provider unregistered, token
      // revoked or expired — say THAT, rather than falling through to the CSRF
      // guard and answering `Forbidden — invalid CSRF token`. The old
      // behaviour sent operators debugging CSRF configuration over a token
      // problem, which is about as misleading as an error can be.
      const looksLikeAgentToken = token.startsWith('ngdp_at_');
      const rejectAgentToken = (reason: string): void => {
        logger.warn(`[bearer] rejected agent token — ${reason}`);
        res.status(401).json({
          success: false,
          error: 'Invalid or unusable agent token',
          message: reason
        });
      };

      if (!authManager?.authenticate || candidates.length === 0) {
        if (looksLikeAgentToken) {
          rejectAgentToken(
            'agent tokens are not enabled on this instance (ngdpbase.auth.agent-token.enabled)'
          );
          return;
        }
        next();
        return;
      }
      if (!token) { next(); return; }

      let result: AuthResultLike = { success: false };
      let matchedProvider = '';
      for (const providerId of candidates) {
        const attempt = await authManager.authenticate(providerId, { token });
        if (attempt.success && attempt.username) {
          result = attempt;
          matchedProvider = providerId;
          break;
        }
      }
      if (result.success && result.username) {
        const subject = await pip.subjectFor(result.username);
        if (subject) {
          req.userContext = markRequestSubject(await contextFor(req, engine, authManager, result, subject));
          (req as Request & { bearerAuth?: boolean }).bearerAuth = true;
          logger.info(`[bearer:${matchedProvider}] Authenticated API request as: ${result.username}`);

          // #1173 Part A — the edge gate. Every token-bearing request passes
          // here, and this is the only place that knows the token before a
          // route handler runs, so the reach decision belongs here rather than
          // in a layer of its own.
          //
          // The scope ceiling in hasPermission answers "may this token DO
          // this", and only when a handler asks. This answers "may it reach
          // this at all", which is a different question: POST /api/tokens
          // checks isAuthenticated and never calls hasPermission, so the
          // ceiling has nothing to run inside of and a page-read token could
          // mint a page-delete one.
          //
          // Deliberately NOT applied to session requests — the guard is inside
          // the `result.viaToken` branch, so a browser is unaffected by
          // construction rather than by a check somebody has to maintain.
          // #3035: an Authentik bearer JWT carries no `viaToken` and no scopes.
          // It is held to the same map all the same: a route the map does not
          // name is refused, and a named route is left to the handler's own
          // permission check on the account (there is no scope to test).
          if (!result.viaToken) {
            const refusal = tokenGateRefusal(req.method, req.path, []);
            if (refusal && refusal.reason !== 'out-of-scope') {
              logger.warn(
                `[bearer:gate] Authentik bearer JWT for ${result.username} refused — ` +
                `${refusal.reason}: ${refusal.message}`
              );
              res.status(403).json(refusal);
              return;
            }
          }
          if (result.viaToken) {
            const refusal = tokenGateRefusal(req.method, req.path, result.viaToken.scopes);
            if (refusal) {
              logger.warn(
                `[bearer:gate] token ${result.viaToken.id} ("${result.viaToken.name}") refused — ` +
                `${refusal.reason}: ${refusal.message}`
              );
              res.status(403).json(refusal);
              return;
            }
          }
        }
      }

      // #981: same reasoning as above, for a token that reached a registered
      // provider and was still refused.
      if (!(req as Request & { bearerAuth?: boolean }).bearerAuth && looksLikeAgentToken) {
        rejectAgentToken('token is invalid, revoked, expired, or its owner is inactive');
        return;
      }
    } catch (err) {
      logger.warn('[bearer middleware] failed:', err);
    }
    next();
  };
}
