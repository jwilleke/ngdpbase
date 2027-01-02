/**
 * The /metrics route (#3558): a browser without admin rights is sent to the
 * wiki "metrics" page when the site has one, and gets 403 when it has none.
 * Pins the answer a site gives once the shipped Metrics page is removed.
 */
import type { Request, Response } from 'express';
import { createMetricsHandler } from '../metricsRoute';

function makeEngine(opts: { admin: boolean; metricsPage?: { title: string } | null; pageLookupThrows?: boolean }) {
  const pageManager = {
    getPageBySlug: vi.fn(async () => {
      if (opts.pageLookupThrows) throw new Error('lookup failed');
      return opts.metricsPage ?? null;
    })
  };
  const pdp = { permits: vi.fn(async () => opts.admin) };
  const engine = {
    getManager: vi.fn((name: string) => (name === 'PageManager' ? pageManager : name === 'PolicyDecisionPoint' ? pdp : null))
  };
  return { engine, pageManager };
}

function makeReq(opts: { ip?: string; html?: boolean }) {
  return {
    ip: opts.ip ?? '203.0.113.9',
    userContext: { username: 'reader' },
    accepts: vi.fn(() => (opts.html ?? true) ? 'html' : false)
  } as unknown as Request;
}

function makeRes() {
  const res = {
    status: vi.fn().mockReturnThis(),
    send: vi.fn().mockReturnThis(),
    redirect: vi.fn()
  };
  return res as unknown as Response & typeof res;
}

const metricsManager = (enabled = true) => ({
  isEnabled: () => enabled,
  getMetricsHandler: () => (_req: Request, res: Response) => { res.send('# prometheus'); }
});

describe('/metrics route (#3558)', () => {
  test('a browser without admin rights gets 403 when the site has no metrics page', async () => {
    const { engine } = makeEngine({ admin: false, metricsPage: null });
    const res = makeRes();
    await createMetricsHandler(engine as never, metricsManager())(makeReq({}), res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.send).toHaveBeenCalledWith('Admin access required');
    expect(res.redirect).not.toHaveBeenCalled();
  });

  test('a failed page lookup still answers 403', async () => {
    const { engine } = makeEngine({ admin: false, pageLookupThrows: true });
    const res = makeRes();
    await createMetricsHandler(engine as never, metricsManager())(makeReq({}), res);
    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('a browser without admin rights is redirected to the metrics page when the site has one', async () => {
    const { engine } = makeEngine({ admin: false, metricsPage: { title: 'Site Metrics' } });
    const res = makeRes();
    await createMetricsHandler(engine as never, metricsManager())(makeReq({}), res);
    expect(res.redirect).toHaveBeenCalledWith('/view/Site%20Metrics');
  });

  test('an admin gets the raw Prometheus text', async () => {
    const { engine } = makeEngine({ admin: true });
    const res = makeRes();
    await createMetricsHandler(engine as never, metricsManager())(makeReq({}), res);
    expect(res.send).toHaveBeenCalledWith('# prometheus');
  });

  test('a non-browser client gets 503 when metrics are not enabled', async () => {
    const { engine } = makeEngine({ admin: false });
    const res = makeRes();
    await createMetricsHandler(engine as never, metricsManager(false))(makeReq({ html: false }), res);
    expect(res.status).toHaveBeenCalledWith(503);
  });
});
