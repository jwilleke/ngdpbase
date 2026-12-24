/**
 * The sign-in bridge (#1572): ngdpbase's own route for the OpenID Connect
 * provider's pending requests, at /oidc/interaction/:uid.
 *
 * The provider never signs anyone in. For each authorization request it sends
 * the browser here, and this route answers with ngdpbase's sign-in:
 *
 * - signed out → /login, then back here;
 * - signed in → `finishLogin` with who, and how: `amr` and `acr` from the
 *   session's sign-in record (#1523), never more than the session established;
 * - consent → a page in ngdpbase's markup, under the session and CSRF (the
 *   app.ts mount passes this path on for exactly that); Allow records the
 *   grant, Deny ends the request. Everyone sees consent once per app; the
 *   grant is remembered (operator, 2026-10-04).
 *
 * Approving a device (RFC 8628) grants long-lived access, so it asks
 * account-security through ngdpbase's own permission check — policy, then
 * step-up (#1525) — at every step of the approval (#1577). A stale session
 * goes to /auth/reauth and comes back to the same pending request.
 *
 * Acting for someone (#1762 slice 6): a person acting for someone under a
 * proxy grant may approve a device for them, never an app sign-in. The
 * device's access is the represented person's. Approving it asks
 * account-security of the proxy subject, so the grant must carry it, and
 * every permission the device asks for must be within the grant and held by
 * both people (`OidcManager.proxyApprovalRefusal`). The step-up is the
 * person acting's own. The approval records who approved it.
 *
 * A fresh sign-in on demand from an app (`prompt=login`, an expired `max_age`)
 * for a session older than the request goes to /auth/reauth and comes back to
 * the same pending request (#1605); cancelling answers `login_required`.
 */
import type { Express, NextFunction, Request, Response } from 'express';
import { OIDC_INTERACTION_PREFIX, OIDC_MOUNT, type OidcManager } from '../managers/OidcManager.js';
import logger from '../utils/logger.js';
import { describeScopes, type ScopeDescription } from '../utils/permissionCatalog.js';

const ROUTE = `${OIDC_MOUNT}${OIDC_INTERACTION_PREFIX}:uid`;
/** Where RFC 9728 metadata for an add-on endpoint is served, below the endpoint's own path. */
export const PROTECTED_RESOURCE_METADATA_PREFIX = '/.well-known/oauth-protected-resource';



export interface OidcRoutesDeps {
  oidc: OidcManager;
  /** The data every ngdpbase view gets (header, CSRF token, …). */
  templateData: (req: Request) => Promise<Record<string, unknown>>;
  /**
   * ngdpbase's route door (WikiRoutes.permitRequest): policy, then step-up.
   * Answers the refusal or the re-authentication redirect itself; true to proceed.
   */
  permit: (req: Request, res: Response, permission: 'account-security', mode: 'page') => Promise<boolean>;
  /**
   * Scope names in plain words (#1764): AuthManager.describeScopes, which reads
   * the permission catalog. Omitted, only the sign-in scopes are described.
   */
  describeScopes?: (names: readonly string[]) => ScopeDescription[];
}

/** What approving a device asks: the permission step-up guards (decided 2026-10-02, renamed 2026-10-04). */
export const DEVICE_APPROVAL_PERMISSION = 'account-security';

/** #1605: on the bridge's return address after a step-up detour, so a still-stale session is refused and not sent again. */
const STEP_UP_MARKER = '1';

/**
 * Why the pending request needs a sign-in fresher than this session's, or null.
 * A sign-in made after the request began is fresh by definition: that is the
 * person who was just sent to /login and came back.
 */
export function freshSignInNeeded(params: Record<string, unknown>, authTime: number, startedAt: number, now: number): string | null {
  if (authTime >= startedAt) return null;
  const prompt = typeof params.prompt === 'string' ? params.prompt.split(' ') : [];
  if (prompt.includes('login')) return 'The app asked for a fresh sign-in; sign in again';
  const maxAge = Number(params.max_age);
  if (params.max_age !== undefined && Number.isFinite(maxAge) && now - authTime > maxAge) {
    return 'The app needs a more recent sign-in than this session; sign in again';
  }
  return null;
}

/**
 * The scopes as consent lines, in request order, without repeats. `describe`
 * is the one lookup (#1764); a scope it does not know is shown by name.
 */
export function consentLines(scope: string, describe: (names: readonly string[]) => ScopeDescription[] = (names) => describeScopes(names, {})): Array<{ scope: string; text: string }> {
  return describe(scope.split(' ').filter(Boolean)).map(({ name, description }) => ({ scope: name, text: description }));
}

export function registerOidcRoutes(app: Express, deps: OidcRoutesDeps): void {
  const { oidc } = deps;

  /** The account the provider signs in: the session's person, or the person they act for (#1762 slice 6). */
  const signedInAs = (req: Request): string | null => {
    if (!req.userContext?.isAuthenticated || typeof req.session?.username !== 'string') return null;
    return req.userContext.viaProxy ? req.userContext.username : req.session.username;
  };

  /**
   * Why this pending request cannot go on while the session acts for someone,
   * or null (#1762 slice 6). Only a device may be approved for them, and only
   * with permissions within the grant that both people hold.
   */
  const proxyRefusal = async (req: Request, pending: { deviceFlow: boolean; scope: string }): Promise<string | null> => {
    const subject = req.userContext;
    if (!subject?.viaProxy) return null;
    if (!pending.deviceFlow) return `You are acting for ${subject.username}. Switch back to yourself to sign in to an app.`;
    return oidc.proxyApprovalRefusal(subject, pending.scope);
  };

  const toLogin = (req: Request, res: Response): void => {
    res.redirect(`/login?redirect=${encodeURIComponent(`${OIDC_MOUNT}${OIDC_INTERACTION_PREFIX}${req.params.uid}`)}`);
  };

  const expired = async (req: Request, res: Response): Promise<void> => {
    res.status(400).render('error', {
      ...(await deps.templateData(req)),
      title: 'Sign-in request expired',
      message: 'This sign-in request has expired or was already used. Go back to the app and start again.',
      error: { status: 400 },
      originalUrl: req.originalUrl || '/'
    });
  };

  // #2841 (RFC 9728): what an add-on endpoint that needs its own token tells a client, so it can find this
  // authorization server. Public by design and read-only; a path nobody declared is a 404.
  app.get(`${PROTECTED_RESOURCE_METADATA_PREFIX}/*path`, (req: Request, res: Response, next: NextFunction) => {
    const metadata = oidc.protectedResourceMetadata(req.path.slice(PROTECTED_RESOURCE_METADATA_PREFIX.length));
    if (!metadata) { next(); return; }
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json(metadata);
  });

  app.get(ROUTE, async (req: Request, res: Response, next: NextFunction) => {
    const helpers = oidc.interactions();
    if (!helpers) { next(); return; }
    let pending;
    try {
      pending = await helpers.details(req, res);
    } catch {
      await expired(req, res);
      return;
    }

    try {
      const username = signedInAs(req);
      if (!username) { toLogin(req, res); return; }

      // #1577: a device gets long-lived access; approving it needs a fresh
      // factor. The door answers a stale session with /auth/reauth, which
      // returns here to the same pending request.
      if (pending.deviceFlow && !(await deps.permit(req, res, DEVICE_APPROVAL_PERMISSION, 'page'))) return;
      const refusedForProxy = await proxyRefusal(req, pending);
      if (refusedForProxy) {
        await helpers.fail(req, res, 'access_denied', refusedForProxy);
        return;
      }

      if (pending.prompt === 'login') {
        const signIn = req.session.signIn;
        if (!signIn) {
          await helpers.fail(req, res, 'login_required', 'This session has no sign-in record; sign in again');
          return;
        }
        const authTime = Math.floor(Date.parse(signIn.at) / 1000);
        const { params, startedAt } = await oidc.pendingRequest(req, res);
        const stale = freshSignInNeeded(params, authTime, startedAt, Math.floor(Date.now() / 1000));
        if (stale) {
          // #1605: step-up gives the fresh factor, and its confirmation returns to this request. The marker says
          // the person was already sent once: a sign-in still old on the way back (Cancel, or a confirmation that
          // did not move it) is refused, never sent round again.
          if (req.query.stepup === STEP_UP_MARKER) {
            await helpers.fail(req, res, 'login_required', stale);
            return;
          }
          const back = `${OIDC_MOUNT}${OIDC_INTERACTION_PREFIX}${req.params.uid}?stepup=${STEP_UP_MARKER}`;
          res.redirect(`/auth/reauth?next=${encodeURIComponent(back)}`);
          return;
        }
        await helpers.finishLogin(req, res, { accountId: username, amr: signIn.amr, acr: signIn.acr, authTime });
        return;
      }

      // Consent belongs to the person the provider signed in, and only them.
      if (pending.accountId !== username) {
        await helpers.fail(req, res, 'login_required', 'You are signed in as someone else than this request was started for');
        return;
      }
      res.render('oidc-consent', {
        ...(await deps.templateData(req)),
        title: 'Allow access',
        uid: req.params.uid,
        clientName: await oidc.clientName(pending.clientId),
        lines: consentLines(pending.scope, deps.describeScopes),
        deviceFlow: pending.deviceFlow
      });
    } catch (err) {
      logger.error(`[OidcRoutes] interaction ${req.params.uid} failed: ${(err as Error).message}`);
      await expired(req, res);
    }
  });

  const decide = (allow: boolean) => async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const helpers = oidc.interactions();
    if (!helpers) { next(); return; }
    let pending;
    try {
      pending = await helpers.details(req, res);
    } catch {
      await expired(req, res);
      return;
    }
    const username = signedInAs(req);
    if (!username) { toLogin(req, res); return; }
    if (pending.prompt !== 'consent' || pending.accountId !== username) {
      await expired(req, res);
      return;
    }
    // The approval itself is the moment that matters for a device: asked again here.
    if (pending.deviceFlow && !(await deps.permit(req, res, DEVICE_APPROVAL_PERMISSION, 'page'))) return;
    try {
      const refusedForProxy = allow ? await proxyRefusal(req, pending) : null;
      if (refusedForProxy) await helpers.fail(req, res, 'access_denied', refusedForProxy);
      else if (allow) await oidc.finishConsent(req, res, req.userContext);
      else await helpers.fail(req, res, 'access_denied', 'The person declined');
    } catch (err) {
      logger.error(`[OidcRoutes] consent for ${req.params.uid} failed: ${(err as Error).message}`);
      await expired(req, res);
    }
  };

  app.post(`${ROUTE}/allow`, decide(true));
  app.post(`${ROUTE}/deny`, decide(false));
}
