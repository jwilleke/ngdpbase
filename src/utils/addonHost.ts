/**
 * What core hands an add-on: the third argument to `register` (#1813).
 *
 * An add-on used to reach core values by importing them from `../../dist/…`.
 * That ties it to core's file layout and gives every add-on the same shared
 * module objects. The host is instead built per add-on, from the running
 * core's own values (imported here, never re-implemented), and frozen:
 *
 * - `logger` is a child tagged with the add-on's slug (`{ addon: slug }`);
 * - `recordAuditEvent` and `addonAuditEventName` accept only the audit events
 *   this add-on declares in its own `config/default-config.json`, so one
 *   add-on cannot write records that look like another's or like core's;
 * - `systemContext(reason)` is bound to the running engine, so the system
 *   principal's name comes from core (`NGDPBASE_SYSTEM_USER`), never from
 *   the add-on (#1973);
 * - what it mints is stamped with its slug (#2259): `systemContext` and
 *   `jobContextFromSystem` give core's system principal, never another name,
 *   and `jobContextFromRequest` takes only a request's `ApiContext`, so it can
 *   neither act for a user nor be the system job at the page door;
 * - `setEnabledForPerson` sets this add-on's own per-person switch (#1963),
 *   bound to its slug, so it can never set another add-on's;
 * - `registerDataSource` (#2074) registers rows core's `[{Data}]` plugin shows, under this add-on's slug,
 *   and only the names its manifest's `dataSources` declares;
 * - `registerShim`, `registerReceiver` and `registerExportSource` (#1979, #2174,
 *   ICE) register into the import and export engine under this add-on's slug,
 *   and only the names its manifest declares;
 * - the egress tools (`resolveEgressPolicy`, `validateUrl`,
 *   `createGuardedElasticsearchClient`, `refusedNodeMessage`), `isAtLeast`
 *   and `zonedParts` (#1998) are core's own pure functions, handed on
 *   unchanged, so an add-on never imports them from `dist/` (#1813);
 * - `keyedSerial()` returns a new `KeyedSerial`, core's own per-key queue, so
 *   an add-on's manager changes each of its records one at a time (#2065);
 * - `registerJob` and `registerMaintenance` (#2737) register on
 *   BackgroundJobManager only a new id starting `<slug>.`, from a slug that is
 *   not one of core's prefixes, so an add-on never takes a core job and the
 *   context of whoever starts it; a run the server starts (origin `schedule`
 *   or `boot`) gets its context stamped with the slug, as `systemContext` is;
 *   a run a person starts keeps that person's context. What the host stamps
 *   is frozen, so the stamp cannot be deleted;
 * - `reviews` is RequestManager's door (#2072), with `fileRequest` held to this
 *   add-on's own `<slug>.` kinds and handlers, and `registerReviewHandler`
 *   registers only `<slug>.<name>` handlers, so one add-on can never file for,
 *   or carry out, another's requests;
 * - the object is `Object.freeze`d, so no add-on can replace a value.
 *
 * Additive only: nothing here is removed or renamed without a major release.
 * Anything an add-on needs that the host does not offer is added here by PR.
 */

import type { Logger } from 'winston';
import { ApiContext, ApiError, sendApiError } from '../context/ApiContext.js';
import { isCoreMinted, markJobContext } from '../context/coreMint.js';
import { actorOf, type ActorContext } from '../context/ActorContext.js';
import { jobContextFromRequest, jobContextFromSystem, withReason, type JobContext } from '../context/JobContext.js';
import { systemContext, systemPrincipalOf } from '../context/bootActions.js';
import { guardedFetch } from '../http/guardedFetch.js';
import { resolveEgressPolicy } from '../http/egressPolicy.js';
import { validateUrl } from '../http/ssrf.js';
import { createGuardedElasticsearchClient, refusedNodeMessage } from '../http/guardedElasticsearch.js';
import { isAtLeast } from './version.js';
import { zonedParts } from './availability.js';
import { KeyedSerial } from './keyedSerial.js';
import { recordAuditEvent } from './auditEvents.js';
import { addonAuditEventName } from './auditEventNames.js';
import { auditDeclarationsFrom } from './auditRegistry.js';
import logger from './logger.js';
import { plainRouteError } from './plainRouteError.js';
import type { IceExportSource, IceReceiver, IceShim } from '../ice/types.js';
import type { AddonDataSource, DataSourceRegistry } from './dataSources.js';
import type { AddonReviews, RequestRouteHandler, RequestStatusChangeCallback, ReviewHandler } from '../types/Request.js';
import type BackgroundJobManager from '../managers/BackgroundJobManager.js';
import type { JobDefinition, JobRunContext } from '../managers/BackgroundJobManager.js';
import { declareAddonSignedOutWrite, RESERVED_ADDON_SLUGS, type SignedOutWriteRoute } from '../security/signedOutWrites.js';
import { declareAddonProtectedResource, type ProtectedResourceRoute } from '../security/protectedResources.js';
import type { AddonManifest } from '../managers/AddonsManager.js';
import type { Decision } from '../types/Policy.js';
import type { OwnedListAsk, OwnedListDecision, OwnedRecordAsk } from '../security/ownedRecords.js';

/** The values core offers an add-on, under the names they were imported as. */
export interface AddonHost {
  readonly ApiContext: typeof ApiContext;
  readonly ApiError: typeof ApiError;
  readonly sendApiError: typeof sendApiError;
  /** #2494: log a route's failure in full and return the plain sentence to send instead of the error's own text. */
  readonly plainRouteError: typeof plainRouteError;
  readonly recordAuditEvent: typeof recordAuditEvent;
  readonly addonAuditEventName: typeof addonAuditEventName;
  readonly actorOf: typeof actorOf;
  /**
   * #2259: a job context for the person whose request `ctx` is. Takes only an
   * `ApiContext` (`ApiContext.from(req, engine)`), so an add-on cannot name
   * another user; anything else throws.
   */
  readonly jobContextFromRequest: (ctx: ApiContext, now?: Date) => JobContext;
  /**
   * #2259: as `systemContext`, kept for the signature it had. The `principal`
   * it is given is ignored: it is always core's system principal, stamped as
   * this add-on's.
   */
  readonly jobContextFromSystem: (principal: string, reason: string, now?: Date) => JobContext;
  /**
   * #3382: the context a job run gave you, with `reason` replaced, to say why
   * this one piece of its work runs. Core's own mark and the add-on stamp go
   * with the copy; a context core did not make comes back as one core still did
   * not make, so this cannot turn a hand-built object into a job context.
   */
  readonly jobContextWithReason: (ctx: JobContext, reason: string) => JobContext;
  /**
   * The context the add-on's own boot work runs under (#1973): core's system
   * principal, with `reason` saying what and why, for the record. Pass it
   * where a manager door asks for a context at start, such as
   * `FormsDataManager.registerShippedForm`. It is stamped as this add-on's
   * (#2259): good for lookups and for changing a page the add-on authors,
   * and nothing else at the page door; it creates no page and acts for no user.
   */
  readonly systemContext: (reason: string) => JobContext;
  readonly logger: Logger;
  readonly guardedFetch: typeof guardedFetch;
  /**
   * #1963: turn this per-person add-on on (`true`) or off (`false`) for the
   * person `ctx` acts as: their preference `<slug>.enabled`. Pass the context
   * you were given (a profile hook's `ctx`). Refused when the add-on's manifest
   * does not say `perPerson: true`, or the person may not manage their profile.
   */
  readonly setEnabledForPerson: PersonSwitchSetter;
  /**
   * The site's egress policy, read through `read` (a `ConfigurationManager.getProperty`
   * reader) each time it is called, so an operator tightening it applies at once.
   * Hand its `policy` to `guardedFetch` or `validateUrl`.
   */
  readonly resolveEgressPolicy: typeof resolveEgressPolicy;
  /** Whether a URL may be fetched under an egress policy, before any socket: http(s) and an allowed literal address. */
  readonly validateUrl: typeof validateUrl;
  /** An Elasticsearch client whose every connection is judged by the egress policy; the only way to build one. */
  readonly createGuardedElasticsearchClient: typeof createGuardedElasticsearchClient;
  /** The one boot-time line for an Elasticsearch node the egress policy refuses. */
  readonly refusedNodeMessage: typeof refusedNodeMessage;
  /** Whether an `x.y.z` version is at least another; throws on a version that is not `x.y.z`. */
  readonly isAtLeast: typeof isAtLeast;
  /**
   * #1998: an instant in a named time zone, as its local parts: `year`,
   * `month` (1–12), `date` (`YYYY-MM-DD`), `day` (weekday name) and `minutes`
   * since midnight. A scheduled job passes its `ctx.slot` and
   * `BackgroundJobManager.scheduleTimeZone()` to learn which local month or
   * day the slot falls in. An unknown zone answers in UTC.
   */
  readonly zonedParts: typeof zonedParts;
  /**
   * #2065: a new `KeyedSerial` (core's own) at each call; take one per manager.
   * Run each read-modify-write of one of your records inside `run(recordId, fn)`,
   * the read included. Not re-entrant: `fn` must not `run` the same key again.
   */
  readonly keyedSerial: () => KeyedSerial;
  /**
   * #2072: core's one way to review requests. `fileRequest(ctx, { kind,
   * subject, summary, details, decidePermission, handlerId })` files one for
   * the holders of `decidePermission` to decide; `kind` and `handlerId` must
   * start with this add-on's slug. `listOpen`, `get` and `decide` are the
   * reviewer's calls, each asked of the PDP with the caller's context.
   */
  readonly reviews: AddonReviews;
  /**
   * #2072: register the handler that carries out an approved request, as
   * `<slug>.<name>`; any other prefix throws. It is called with the decider's
   * context; throw to leave the request open with your message as the reason.
   * `onStatusChange` (#3031), when given, hears every saved status change of
   * the requests filed for this handler, with ids and statuses only.
   */
  readonly registerReviewHandler: (handlerId: string, handler: ReviewHandler, onStatusChange?: RequestStatusChangeCallback) => void;
  /**
   * #3029: register code that takes requests routed to it, as `<slug>.<name>`
   * (named in routing configuration as `{ "code": "<slug>.<name>" }`, or
   * forwarded to); any other prefix throws. Called with the request and the
   * context of whoever routed it.
   */
  readonly registerRouteHandler: (handlerId: string, handler: RequestRouteHandler) => void;
  /**
   * #2298: every request but GET, HEAD and OPTIONS from someone who is not
   * signed in is refused before your route runs. A route that signed-out people must
   * reach (a public form) is declared here, in `register()`, with the reason:
   * `host.allowSignedOutWrite({ method: 'POST', path: '/api/<slug>/submit/:id', reason })`.
   * The path must be under `/api/<slug>/` or `/addons/<slug>/` (literal
   * segments and `:name` only), and the slug must not be one of core's own
   * prefixes (`RESERVED_ADDON_SLUGS`), or this throws. It only lets the request reach your route: the route still asks its
   * own permission through `ApiContext.requirePermission`.
   */
  readonly allowSignedOutWrite: (route: SignedOutWriteRoute) => void;
  /**
   * #2841: make an endpoint of yours accept only an OAuth 2.1 access token issued for it,
   * as an MCP server or any other add-on API an outside agent calls. Declared in
   * `register()`: `host.declareProtectedResource({ path: '/api/<slug>/mcp', scopes: ['page-read'] })`.
   * Core then answers a request with no valid token 401 with the RFC 9728 `WWW-Authenticate`
   * challenge pointing at `/oidc`, and one whose token holds none of `scopes` 403, before
   * your route runs. The path covers the endpoint and everything under it, and must be
   * literal and under `/api/<slug>/` or `/addons/<slug>/`; scopes are permission names,
   * never `admin-*` or `token-mint`. Your route reads the verified `client_id` from
   * `ctx.userContext.viaToken.clientId` (the actor's metadata carries it as
   * `oauthClientId`), and never forwards the token: call anything upstream with your own
   * credentials. Throws on a path outside your own or a slug that is one of core's prefixes.
   */
  readonly declareProtectedResource: (route: ProtectedResourceRoute) => void;
  /**
   * #1823: decisions for this add-on's own records. `decide` is one stored
   * row; `list` is the filter for a list. The resource type must start with
   * this add-on's slug. The manager reads `owner` from the row it stored and
   * passes that, then hands a deny to `ApiContext.enforceDeny` with the
   * resource so the refusal is audited. This records nothing itself.
   */
  readonly access: {
    decide(subject: ActorContext, request: OwnedRecordAsk): Promise<Decision>;
    list(subject: ActorContext, request: OwnedListAsk): Promise<OwnedListDecision>;
  };
  /**
   * #1979 (ICE, D6): register an import shim, as `<slug>.<shim.name>`. Call it
   * in `register`. Refused when the manifest's `shims` does not name it.
   * Returns the shim's id; site configuration switches it on and off.
   */
  readonly registerShim: (shim: IceShim) => string;
  /**
   * #1979 (ICE, D4): register a receiver — your manager's own door for what
   * shims produce — as `<slug>.<receiver.name>`. Refused when the manifest's
   * `receivers` does not name it. Returns the receiver's id.
   */
  readonly registerReceiver: (receiver: IceReceiver) => string;
  /**
   * #2174 (ICE): register an export source — your list's door for the Export
   * action — as `<slug>.<source.name>`. Refused when the manifest's
   * `exportSources` does not name it. Returns the source's id. Its `mayExport`
   * and `read` are yours: apply your own read permission with the context
   * given, and answer null from `read` for what that user may not read. Core
   * adds no permission of its own. Send people to
   * `/export/source/<id>?ref=<ref>&back=<path>` to export it.
   */
  readonly registerExportSource: (source: IceExportSource) => string;
  /**
   * #2074: register a data source — rows core's `[{Data source='<slug>.<name>'}]`
   * plugin shows as a table, list or count, so you write no display code. Id
   * `<slug>.<source.name>`; refused when the manifest's `dataSources` does not
   * name it. You return columns and rows, never HTML: core escapes every
   * value. `read(viewer, params)` is yours: return only what that viewer may
   * see, because the page cache key is not an access check. Name the manager
   * topics it reads in `dependsOn`; a source that names none keeps its pages
   * out of the cache. Returns the source's id.
   */
  readonly registerDataSource: (source: AddonDataSource) => string;
  /**
   * #2737: `BackgroundJobManager.registerJob`, for this add-on. A run the
   * server starts (a scheduled slot, origin `schedule` or `boot`) gets `ctx`
   * stamped as this add-on's, as `systemContext` is: it still acts as its job
   * and as the system principal for lookups, but at the page door it changes
   * only a page this add-on authors. A run a person starts (`enqueue`, Run
   * now) keeps that person's context. Register an add-on's jobs only here.
   * The id must start `<slug>.` and not be registered yet, and a slug that is
   * one of core's prefixes (`RESERVED_ADDON_SLUGS`) registers none; else this
   * throws.
   */
  readonly registerJob: (def: JobDefinition) => void;
  /** #2737: `BackgroundJobManager.registerMaintenance`, for this add-on, stamped as `registerJob` is. */
  readonly registerMaintenance: (spec: MaintenanceSpec) => void;
}

/** What `BackgroundJobManager.registerMaintenance` takes (#1721). */
export type MaintenanceSpec = Parameters<BackgroundJobManager['registerMaintenance']>[0];

/** BackgroundJobManager, as the host reaches it (#2737). */
type JobRegistry = Pick<BackgroundJobManager, 'registerJob' | 'registerMaintenance' | 'getRegisteredJobIds'>;

/** What the host may register for an add-on: the shim, receiver, export source and data source names its manifest declares (#1979, #2174, #2074). */
export type AddonIceDeclaration = Pick<AddonManifest, 'shims' | 'receivers' | 'exportSources' | 'dataSources'>;

/** RequestManager, as the host reaches it (#2072). */
interface ReviewDoor extends AddonReviews {
  registerHandler(owner: string, handlerId: string, handler: ReviewHandler, onStatusChange?: RequestStatusChangeCallback): void;
  registerRouteHandler(owner: string, handlerId: string, handler: RequestRouteHandler): void;
}

/** The engine's registry, as the host reaches it. */
interface IceRegistry {
  registerShim(owner: string, shim: IceShim): string;
  registerReceiver(owner: string, receiver: IceReceiver): string;
  registerExportSource(owner: string, source: IceExportSource): string;
}

/** Sets one add-on's per-person switch; core binds the slug when it builds the host (#1963). */
export type PersonSwitchSetter = (ctx: ActorContext, on: boolean) => Promise<void>;

/** A host built outside a site (the test kit, with no setter given) has no account store. */
const noPersonSwitch: PersonSwitchSetter = () =>
  Promise.reject(new Error('setEnabledForPerson is not available: this host was built without a site'));

/**
 * The audit event names one add-on declares: the permission entries carrying
 * an `audit` block, and the `ngdpbase.audit.events` entries, in that add-on's
 * own `config/default-config.json` — read by the one declarations reader.
 */
export function addonDeclaredAuditEvents(addonDefaults: Record<string, unknown>): ReadonlySet<string> {
  return new Set(Object.keys(auditDeclarationsFrom((key, fallback) => addonDefaults[key] ?? fallback)));
}

function refuseUndeclared(slug: string, name: string, declared: ReadonlySet<string>): void {
  if (declared.has(name)) return;
  const message =
    `Add-on '${slug}' may record only the audit events it declares in its config/default-config.json; ` +
    `'${name}' is not one of them (declared: ${declared.size > 0 ? [...declared].sort().join(', ') : 'none'}).`;
  logger.error(`[addons] ${message}`);
  throw new Error(message);
}

/**
 * Build the frozen host for one add-on.
 *
 * @param slug - The add-on's canonical slug
 * @param addonDefaults - That add-on's own default-config.json, as folded into
 *   the configuration merge (`ConfigurationManager.getAddonDeclaredDefaults`)
 * @param setEnabledForPerson - This add-on's switch setter, slug already bound
 *   (`AddonsManager` supplies it); without one, the host's setter refuses
 * @param engine - The running engine, which names the system principal for
 *   `systemContext` and holds the import engine `registerShim` reaches;
 *   without one (a test) it is core's fallback principal, and no registry
 * @param manifest - The add-on's manifest (`ngdpbase` in its package.json):
 *   the shims and receivers it may register (#1979)
 */
export function buildAddonHost(
  slug: string,
  addonDefaults: Record<string, unknown>,
  setEnabledForPerson: PersonSwitchSetter = noPersonSwitch,
  engine?: Parameters<typeof systemContext>[0],
  manifest?: AddonIceDeclaration | null,
  dataSources?: DataSourceRegistry
): AddonHost {
  const declared = addonDeclaredAuditEvents(addonDefaults);

  const names = (list: unknown): ReadonlySet<string> =>
    new Set(Array.isArray(list) ? list.filter((n): n is string => typeof n === 'string') : []);
  const iceDeclared = {
    shim: names(manifest?.shims), receiver: names(manifest?.receivers), exportSource: names(manifest?.exportSources),
    dataSource: names(manifest?.dataSources)
  };
  /** One check for every door: the manifest names what this add-on may register. */
  const refuseUndeclaredName = (what: keyof typeof iceDeclared, name: unknown): void => {
    const allowed = iceDeclared[what];
    if (typeof name !== 'string' || !allowed.has(name)) {
      const message =
        `Add-on '${slug}' may register only the ${what}s its manifest declares ("ngdpbase": { "${what}s": [...] } in package.json); ` +
        `'${String(name)}' is not one of them (declared: ${allowed.size > 0 ? [...allowed].sort().join(', ') : 'none'}).`;
      logger.error(`[addons] ${message}`);
      throw new Error(message);
    }
  };
  const iceRegistry = (what: 'shim' | 'receiver' | 'exportSource', name: unknown): IceRegistry => {
    refuseUndeclaredName(what, name);
    const registry = engine?.getManager('ImportManager') as Partial<IceRegistry> | null | undefined;
    const method = what === 'shim' ? 'registerShim' : what === 'receiver' ? 'registerReceiver' : 'registerExportSource';
    if (typeof registry?.[method] !== 'function') {
      throw new Error(`${method} is not available: this host was built without a site's ImportManager`);
    }
    return registry as IceRegistry;
  };

  const reviewDoor = (): ReviewDoor => {
    const door = engine?.getManager('ReviewManager') as ReviewDoor | null | undefined;
    if (!door) throw new Error('reviews are not available: this host was built without a site\'s RequestManager');
    return door;
  };
  const ownPrefix = (what: string, value: unknown): void => {
    if (typeof value !== 'string' || !value.startsWith(`${slug}.`)) {
      const message = `Add-on '${slug}' may file only its own review requests: a ${what} starts '${slug}.'; '${String(value)}' does not`;
      logger.error(`[addons] ${message}`);
      throw new Error(message);
    }
  };
  const reviews: AddonReviews = {
    fileRequest: async (ctx, input) => {
      ownPrefix('kind', input?.kind);
      ownPrefix('handler', input?.handlerId);
      return reviewDoor().fileRequest(ctx, input);
    },
    listOpen: async (ctx) => reviewDoor().listOpen(ctx),
    get: async (ctx, id) => reviewDoor().get(ctx, id),
    getHistory: async (ctx, id) => reviewDoor().getHistory(ctx, id),
    decide: async (ctx, id, decision, note) => reviewDoor().decide(ctx, id, decision, note),
    transitionStatus: async (ctx, id, toStatus, options) => reviewDoor().transitionStatus(ctx, id, toStatus, options),
    addNote: async (ctx, id, note, actionType) => reviewDoor().addNote(ctx, id, note, actionType),
    escalate: async (ctx, id, note) => reviewDoor().escalate(ctx, id, note),
    withdraw: async (ctx, id, note) => reviewDoor().withdraw(ctx, id, note),
    listQueue: async (ctx) => reviewDoor().listQueue(ctx),
    assign: async (ctx, id, to) => reviewDoor().assign(ctx, id, to),
    forward: async (ctx, id, to, note) => reviewDoor().forward(ctx, id, to, note)
  };
  Object.freeze(reviews);

  const recordDoor = (): {
    decideOwnedRecord(subject: ActorContext, request: OwnedRecordAsk): Promise<Decision>;
    decideOwnedList(subject: ActorContext, request: OwnedListAsk): Promise<OwnedListDecision>;
  } => {
    const door = engine?.getManager('PolicyDecisionPoint') as {
      decideOwnedRecord?: (subject: ActorContext, request: OwnedRecordAsk) => Promise<Decision>;
      decideOwnedList?: (subject: ActorContext, request: OwnedListAsk) => Promise<OwnedListDecision>;
    } | null | undefined;
    if (typeof door?.decideOwnedRecord !== 'function' || typeof door.decideOwnedList !== 'function') {
      throw new Error('record access is not available: this host was built without a site\'s PolicyDecisionPoint');
    }
    return door as {
      decideOwnedRecord(subject: ActorContext, request: OwnedRecordAsk): Promise<Decision>;
      decideOwnedList(subject: ActorContext, request: OwnedListAsk): Promise<OwnedListDecision>;
    };
  };
  const ownType = (type: unknown): void => {
    if (typeof type !== 'string' || !type.startsWith(`${slug}-`)) {
      const message = `Add-on '${slug}' may decide only its own resource types: a type starts '${slug}-'; '${String(type)}' does not`;
      logger.error(`[addons] ${message}`);
      throw new Error(message);
    }
  };
  const access: AddonHost['access'] = {
    decide: async (subject, request) => {
      ownType(request?.resource?.type);
      return recordDoor().decideOwnedRecord(subject, request);
    },
    list: async (subject, request) => {
      ownType(request?.resource?.type);
      return recordDoor().decideOwnedList(subject, request);
    }
  };
  Object.freeze(access);

  const hostAddonAuditEventName: typeof addonAuditEventName = (name) => {
    const checked = addonAuditEventName(name);
    refuseUndeclared(slug, name, declared);
    return checked;
  };

  const hostRecordAuditEvent: typeof recordAuditEvent = async (sink, event, onError) => {
    refuseUndeclared(slug, event.eventType, declared);
    return recordAuditEvent(sink, event, onError);
  };

  // #2259: what an add-on mints is stamped with its slug, so core can tell it from core's own system job.
  // Frozen (#2737), so add-on code (strict mode) cannot delete the stamp.
  // #2738: the copy is re-marked, as the spread loses the mark.
  const asAddon = (job: JobContext): JobContext => Object.freeze(markJobContext({ ...job, addon: slug }));

  // #2737: a run the server starts for an add-on's job is the add-on's, as what it mints is.
  // #2738: a copy is re-marked only when what it was copied from is core's own, so a run is never laundered.
  const asAddonRun = (ctx: JobRunContext): JobRunContext => {
    const stamped = ctx.origin === 'schedule' || ctx.origin === 'boot' ? { ...ctx, addon: slug } : { ...ctx };
    return Object.freeze(isCoreMinted(ctx) ? markJobContext(stamped) : stamped);
  };

  // #2738: `host.ApiContext` is core's class with a `from` that takes only a request core's middleware wrote.
  // A proxy, not a subclass: the constructor is private and `instanceof` must keep answering for the real class.
  const hostApiContext = new Proxy(ApiContext, {
    get: (target, prop) => {
      if (prop !== 'from') return Reflect.get(target, prop, target) as unknown;
      return (req: Parameters<typeof ApiContext.from>[0], eng: Parameters<typeof ApiContext.from>[1]): ApiContext => {
        if (!isCoreMinted(req?.userContext)) {
          const message = `Add-on '${slug}' passed ApiContext.from a request that the session middleware did not write a userContext on. Pass the req your route was called with; an add-on cannot build a request for a user.`;
          logger.error(`[addons] ${message}`);
          throw new Error(message);
        }
        return ApiContext.from(req, eng);
      };
    }
  });
  // A job id taken from core or another add-on would run this add-on's code with the context of whoever starts it.
  const jobRegistry = (id: unknown): JobRegistry => {
    const refuse = (why: string): never => {
      const message = `Add-on '${slug}' may register only its own new jobs: ${why}`;
      logger.error(`[addons] ${message}`);
      throw new Error(message);
    };
    if (RESERVED_ADDON_SLUGS.has(slug.toLowerCase())) refuse(`'${slug}' is one of core's own prefixes`);
    if (typeof id !== 'string' || !id.startsWith(`${slug}.`)) refuse(`a job id starts '${slug}.'; '${String(id)}' does not`);
    const jobs = engine?.getManager('BackgroundJobManager') as Partial<JobRegistry> | null | undefined;
    if (typeof jobs?.registerJob !== 'function' || typeof jobs.registerMaintenance !== 'function' || typeof jobs.getRegisteredJobIds !== 'function') {
      throw new Error('jobs are not available: this host was built without a site\'s BackgroundJobManager');
    }
    if (jobs.getRegisteredJobIds().includes(id as string)) refuse(`'${String(id)}' is already registered`);
    return jobs as JobRegistry;
  };

  return Object.freeze({
    ApiContext: hostApiContext,
    ApiError,
    sendApiError,
    plainRouteError,
    recordAuditEvent: hostRecordAuditEvent,
    addonAuditEventName: hostAddonAuditEventName,
    actorOf,
    jobContextFromRequest: (ctx: ApiContext, now?: Date) => {
      if (!(ctx instanceof ApiContext) || !isCoreMinted(ctx.subject)) {
        const message = `Add-on '${slug}' passed something that is not a request to jobContextFromRequest. Build one with ApiContext.from(req, engine) in the route and pass that; an add-on cannot name a user or turn another context into one.`;
        logger.error(`[addons] ${message}`);
        throw new Error(message);
      }
      // Frozen, as asAddon's are: the add-on holds a context core made, and cannot rewrite who it is for.
      return Object.freeze(jobContextFromRequest(ctx, now));
    },
    jobContextFromSystem: (_principal: string, reason: string, now?: Date) => asAddon(jobContextFromSystem(systemPrincipalOf(engine), reason, now)),
    // Frozen, as every context the host hands out. withReason keeps core's mark only where the source had it.
    jobContextWithReason: (ctx: JobContext, reason: string) => Object.freeze(withReason(ctx, reason)),
    systemContext: (reason: string) => asAddon(systemContext(engine, reason)),
    logger: logger.child({ addon: slug }),
    guardedFetch,
    setEnabledForPerson,
    registerShim: (shim: IceShim) => iceRegistry('shim', shim?.name).registerShim(slug, shim),
    registerReceiver: (receiver: IceReceiver) => iceRegistry('receiver', receiver?.name).registerReceiver(slug, receiver),
    registerExportSource: (source: IceExportSource) => iceRegistry('exportSource', source?.name).registerExportSource(slug, source),
    registerDataSource: (source: AddonDataSource) => {
      refuseUndeclaredName('dataSource', source?.name);
      if (!dataSources) throw new Error('registerDataSource is not available: this host was built without a site\'s data source registry');
      return dataSources.register(slug, source);
    },
    registerJob: (def: JobDefinition) => jobRegistry(def?.id).registerJob({ ...def, run: (progress, ctx) => def.run(progress, asAddonRun(ctx)) }),
    registerMaintenance: (spec: MaintenanceSpec) => jobRegistry(spec?.id).registerMaintenance({ ...spec, run: (ctx) => spec.run(asAddonRun(ctx)) }),
    resolveEgressPolicy,
    validateUrl,
    createGuardedElasticsearchClient,
    refusedNodeMessage,
    isAtLeast,
    zonedParts,
    keyedSerial: () => new KeyedSerial(),
    reviews,
    registerReviewHandler: (handlerId: string, handler: ReviewHandler, onStatusChange?: RequestStatusChangeCallback) =>
      onStatusChange === undefined
        ? reviewDoor().registerHandler(slug, handlerId, handler)
        : reviewDoor().registerHandler(slug, handlerId, handler, onStatusChange),
    registerRouteHandler: (handlerId: string, handler: RequestRouteHandler) => reviewDoor().registerRouteHandler(slug, handlerId, handler),
    allowSignedOutWrite: (route: SignedOutWriteRoute) => declareAddonSignedOutWrite(slug, route),
    declareProtectedResource: (route: ProtectedResourceRoute) => declareAddonProtectedResource(slug, route),
    access
  });
}
