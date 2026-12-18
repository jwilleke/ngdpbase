/**
 * The bearer middleware, moved out of app.ts so it can be tested against a real Express app.
 */
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { bearerProviderIds } from '../utils/bearerProviders.js';
import { isDawarichApiKeyPath } from '../routes/DawarichCompatRoutes.js';
import { tokenGateRefusal } from '../security/tokenRouteMap.js';
import logger from '../utils/logger.js';

type EngineLike = { getManager: (name: string) => unknown };
type SubjectSource = { subjectFor(username: string): Promise<NonNullable<Request['userContext']> | null> };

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
    try {
      const header = req.headers['authorization'];
      const bearer = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
      // #1759: Dawarich (an Immich client) presents its agent token in x-api-key,
      // accepted on its two routes only; everywhere else a token is a Bearer.
      const apiKey = req.headers['x-api-key'];
      const keyToken = !bearer && typeof apiKey === 'string' && isDawarichApiKeyPath(req.method, req.path) ? apiKey.trim() : '';
      if (!bearer && !keyToken) { next(); return; }
      const authManager = engine.getManager('AuthManager') as {
        authenticate?: (id: string, creds: { token?: string }) => Promise<{
          success: boolean;
          username?: string;
          viaToken?: { id: string; name: string; scopes: string[] };
          aal?: number;
        }>;
        getProviders?: () => Array<{ id: string; acceptsBearer?: boolean }>;
        rolesAtSignIn?: (roles: readonly string[], signInAal: number, cap?: number) => { kept: string[]; steppedDown: string[] };
        aalCapFor?: (username: string) => Promise<1 | 2 | 3 | 0>;
      } | null;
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

      let result: { success: boolean; username?: string; viaToken?: { id: string; name: string; scopes: string[] }; aal?: number } = { success: false };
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
          // #1576: a credential that carries its sign-in level holds only the
          // roles that level reaches, as a web session does (#1569).
          const aalCap = await authManager.aalCapFor?.(result.username);
          const roles = result.aal !== undefined && authManager.rolesAtSignIn
            ? authManager.rolesAtSignIn(subject.roles, result.aal, aalCap).kept
            : subject.roles;
          req.userContext = {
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
