/**
 * #2259: which job contexts an add-on may mint through the host.
 *
 * An add-on needs `host.systemContext(reason)` for lookups and for the
 * pages it ships, so it stays; what it must not do is name another principal
 * (`jobContextFromSystem`) or another user (`jobContextFromRequest`).
 */
import type { Request } from 'express';
import { buildAddonHost } from '../addonHost';
import { ApiContext } from '../../context/ApiContext';
import { markRequestSubject } from '../../context/coreMint';
import { jobContextFromSystem, jobContextFromSchedule } from '../../context/JobContext';
import { isJobContext } from '../../context/ActorContext';
import { CORE_PAGE_PROVIDER_KEY } from '../../context/corePageProviderKey';
import PageManager from '../../managers/PageManager';

const engine = {
  getManager: (name: string) => (name === 'PolicyInformationPoint' ? { systemPrincipalName: () => 'svc-test' } : null)
} as never;

/** A request as the session middleware leaves it: the subject is one core wrote (#2738). */
const requestOf = (username: string) =>
  ApiContext.from({ userContext: markRequestSubject({ username, roles: ['admin'], isAuthenticated: true }), session: {} }, engine);

describe('#2259 the contexts an add-on mints through the host', () => {
  const host = buildAddonHost('ledger', {}, undefined, engine);

  test('systemContext is the system principal, stamped with the add-on that asked', () => {
    expect(host.systemContext('ledger: seed')).toMatchObject({ username: 'svc-test', origin: 'boot', addon: 'ledger' });
  });

  test('jobContextFromSystem ignores the principal it is given: a victim cannot be named', () => {
    const ctx = host.jobContextFromSystem('alice', 'ledger: a job for alice');
    expect(ctx).toMatchObject({ username: 'svc-test', origin: 'boot', reason: 'ledger: a job for alice', addon: 'ledger' });
  });

  test('jobContextFromRequest takes the request a route holds', () => {
    expect(host.jobContextFromRequest(requestOf('jim'))).toMatchObject({ username: 'jim', origin: 'request' });
  });

  test('jobContextFromRequest refuses an identity the add-on made up, and says what to pass', () => {
    expect(() => host.jobContextFromRequest({ username: 'jim' })).toThrow(/ApiContext\.from\(req/);
  });

  test('jobContextFromRequest refuses a system context handed back in, so a stamp cannot be laundered', () => {
    expect(() => host.jobContextFromRequest(host.systemContext('ledger: x') as never)).toThrow(/ApiContext\.from\(req/);
    expect(() => host.jobContextFromRequest(jobContextFromSystem('svc-test', 'core made this') as never)).toThrow(/ApiContext\.from\(req/);
  });
});

describe('#3382 an add-on states a reason on the job context it was given', () => {
  const host = buildAddonHost('ledger', {}, undefined, engine);

  test('a context core made keeps the mark and the add-on stamp, and carries the new reason', () => {
    const given = host.systemContext('ledger: the job');
    const reasoned = host.jobContextWithReason(given, 'ledger: one piece');
    expect(reasoned).toMatchObject({ username: 'svc-test', addon: 'ledger', reason: 'ledger: one piece' });
    expect(isJobContext(reasoned)).toBe(true);
    expect(Object.isFrozen(reasoned)).toBe(true);
    expect(given.reason).toBe('ledger: the job');
  });

  test('a context the add-on built by hand is refused still, with a reason or not', () => {
    const forged = { username: 'svc-test', origin: 'schedule' as const, requestedAt: new Date().toISOString() };
    expect(isJobContext(host.jobContextWithReason(forged, 'ledger: pretending'))).toBe(false);
  });

  test('a spread copy of a context core made is refused still: the host does not re-mark what it was not given marked', () => {
    const copy = { ...jobContextFromSchedule('svc-test', 'core made this') };
    expect(isJobContext(host.jobContextWithReason(copy, 'ledger: a copy'))).toBe(false);
  });
});

describe('#2738 an add-on cannot forge a request context', () => {
  const host = buildAddonHost('ledger', {}, undefined, engine);
  const forgedReq = { userContext: { username: 'alice', isAuthenticated: true, roles: [] }, session: {} } as unknown as Request;
  /** What the session middleware leaves on a real request. */
  const realReq = (username: string, extra: object = {}) =>
    ({ userContext: markRequestSubject({ username, isAuthenticated: true, roles: ['reader'], ...extra }), session: {} }) as unknown as Request;

  test('host.ApiContext.from refuses a req whose userContext core did not write', () => {
    expect(() => host.ApiContext.from(forgedReq, engine)).toThrow(/session middleware/);
  });

  test('host.ApiContext.from refuses a req with no userContext at all', () => {
    expect(() => host.ApiContext.from({ session: { isAuthenticated: true } }, engine)).toThrow(/session middleware/);
  });

  test('host.jobContextFromRequest refuses an ApiContext built from a forged req', () => {
    const viaCore = ApiContext.from(forgedReq, engine);
    expect(() => host.jobContextFromRequest(viaCore)).toThrow(/ApiContext\.from\(req/);
  });

  test('host.jobContextFromRequest refuses an ApiContext built from a copy of a real userContext', () => {
    const real = realReq('jim');
    const copy = { userContext: { ...real.userContext, username: 'alice' }, session: {} } as unknown as Request;
    expect(() => host.jobContextFromRequest(ApiContext.from(copy, engine))).toThrow(/ApiContext\.from\(req/);
  });

  test('a real request still works: ApiContext.from, instanceof, and jobContextFromRequest', () => {
    const ctx = host.ApiContext.from(realReq('jim'), engine);
    expect(ctx).toBeInstanceOf(ApiContext);
    expect(ctx).toBeInstanceOf(host.ApiContext);
    expect(host.jobContextFromRequest(ctx)).toMatchObject({ username: 'jim', origin: 'request' });
  });

  test('a real request\'s userContext is frozen: a route cannot rewrite who it is', () => {
    const real = realReq('bob');
    expect(Object.isFrozen(real.userContext)).toBe(true);
    expect(() => { (real.userContext as { username: string }).username = 'alice'; }).toThrow(TypeError);
  });

  test('a job context the host mints cannot be rewritten by the add-on', () => {
    const minted = host.jobContextFromRequest(host.ApiContext.from(realReq('jim'), engine));
    expect(Object.isFrozen(minted)).toBe(true);
  });

  test('the context a registered job is run with stays core\'s own, stamped and frozen', async () => {
    const seen: unknown[] = [];
    const jobs = { getRegisteredJobIds: () => [], registerMaintenance: () => undefined, registerJob: (d: { run: (p: unknown, c: unknown) => unknown }) => { void d.run(() => undefined, jobContextFromSystem('svc-test', 'tick')); } };
    const eng = { getManager: (n: string) => (n === 'BackgroundJobManager' ? jobs : (engine as { getManager: (n: string) => unknown }).getManager(n)) } as never;
    const h = buildAddonHost('ledger', {}, undefined, eng);
    h.registerJob({ id: 'ledger.tick', displayName: 'tick', run: (_p, ctx) => { seen.push(ctx); return Promise.resolve({ success: true }); } });
    await Promise.resolve();
    expect(seen).toHaveLength(1);
    expect(isJobContext(seen[0])).toBe(true);
    expect(Object.isFrozen(seen[0])).toBe(true);
  });
});

describe('#2739 an add-on cannot reach the page provider', () => {
  /** The real PageManager, as `engine.getManager('PageManager')` hands it to an add-on's register(). */
  const setup = () => {
    const savePage = vi.fn();
    const deletePage = vi.fn();
    const pm = new PageManager({ getManager: () => null });
    pm.__setProviderForTest({ savePage, deletePage });
    const eng = { getManager: (n: string) => (n === 'PageManager' ? pm : (engine as { getManager: (n: string) => unknown }).getManager(n)) } as never;
    const host = buildAddonHost('ledger', {}, undefined, eng);
    return { savePage, deletePage, pm, eng, host };
  };

  test('getCurrentPageProvider() gives an add-on-held PageManager nothing', () => {
    const { eng } = setup();
    const pm = (eng as { getManager: (n: string) => PageManager }).getManager('PageManager');
    expect(pm.getCurrentPageProvider()).toBeNull();
    expect((pm as unknown as Record<string, () => unknown>)['getCurrent' + 'PageProvider']()).toBeNull();
    expect(pm.getCurrentPageProvider({ purpose: CORE_PAGE_PROVIDER_KEY.purpose })).toBeNull();
  });

  test('no value on the host opens it: the host does not carry the core key', () => {
    const { pm, host } = setup();
    const values = Object.values(host as object).flatMap(v => (v && typeof v === 'object' ? [v, ...Object.values(v)] : [v]));
    expect(values).not.toContain(CORE_PAGE_PROVIDER_KEY);
    for (const v of [host, ...values]) expect(pm.getCurrentPageProvider(v as never)).toBeNull();
  });

  test('provider.savePage and provider.deletePage are unreachable from an add-on', () => {
    const { pm, savePage, deletePage } = setup();
    const provider = pm.getCurrentPageProvider() as { savePage?: () => void; deletePage?: () => void } | null;
    provider?.savePage?.();
    provider?.deletePage?.();
    expect(provider?.savePage).toBeUndefined();
    expect(savePage).not.toHaveBeenCalled();
    expect(deletePage).not.toHaveBeenCalled();
  });

  test('core, holding the key, still gets the provider', () => {
    const { pm, savePage } = setup();
    expect((pm.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY) as { savePage?: unknown } | null)?.savePage).toBe(savePage);
  });
});
