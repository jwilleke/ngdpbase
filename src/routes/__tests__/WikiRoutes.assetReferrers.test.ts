/**
 * #3318: GET /api/assets/referrers?type=page|file&id=...
 *
 * What the delete warning asks before it opens. A read: it deletes nothing and
 * does not decide who may delete (the delete routes still do). It must not
 * tell someone who may not touch the asset that it exists, and it must report
 * a failed lookup as a failure, never as "nothing links here".
 */

import WikiRoutes from '../WikiRoutes';
import { createMockWikiContext } from './__fixtures__/createMockWikiContext';
import type { Request } from 'express';

interface Opts {
  mayDelete?: boolean;
  canViewPage?: boolean;
  result?: unknown;
  fail?: Error;
}

function setup(opts: Opts = {}) {
  const assetReferrers = vi.fn(async () => {
    if (opts.fail) throw opts.fail;
    return opts.result ?? { count: 2, referrers: [{ title: 'Home', url: '/view/Home' }], hidden: 1 };
  });
  const mayDeleteAttachment = vi.fn(async () => opts.mayDelete ?? true);
  const filterPagesFor = vi.fn(async (_c: unknown, names: string[]) => (opts.canViewPage === false ? [] : names));
  const deleteAttachment = vi.fn();
  const deletePage = vi.fn();
  const managers: Record<string, unknown> = {
    AssetManager: { assetReferrers },
    AttachmentManager: { mayDeleteAttachment, deleteAttachment },
    PageManager: { filterPagesFor, deletePage }
  };
  const engine = { getManager: vi.fn((n: string) => managers[n] ?? null) };
  const routes = new WikiRoutes(engine as never);
  routes.createWikiContext = vi.fn((req: Request) => {
    const userContext = (req as { userContext?: never }).userContext;
    return createMockWikiContext({ userContext }, { engine: engine as never, mockPolicyDecisionPoint: { permits: () => true } });
  });
  const run = async (query: Record<string, string>, userContext: Record<string, unknown> | null = { username: 'jim', isAuthenticated: true, roles: ['editor'] }) => {
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
    await (routes as unknown as { assetReferrers(q: unknown, r: unknown): Promise<void> }).assetReferrers({ userContext, query } as unknown as Request, res);
    const status = res.status.mock.calls[0]?.[0] ?? 200;
    return { status: status as number, body: res.json.mock.calls[0][0] as Record<string, unknown> };
  };
  return { run, assetReferrers, mayDeleteAttachment, filterPagesFor, deleteAttachment, deletePage };
}

describe('GET /api/assets/referrers (#3318)', () => {
  it('a file the person may delete returns the lookup, asked with their own context', async () => {
    const { run, assetReferrers } = setup();
    const { status, body } = await run({ type: 'file', id: 'att-1' });
    expect(status).toBe(200);
    expect(body).toEqual({ success: true, count: 2, referrers: [{ title: 'Home', url: '/view/Home' }], hidden: 1 });
    expect(assetReferrers).toHaveBeenCalledWith({ type: 'file', id: 'att-1' }, expect.objectContaining({ username: 'jim' }));
  });

  it('a page the person may open returns the lookup', async () => {
    const { run, assetReferrers, filterPagesFor } = setup();
    const { status, body } = await run({ type: 'page', id: 'Garden' });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(filterPagesFor).toHaveBeenCalledWith(expect.objectContaining({ username: 'jim' }), ['Garden'], 'view');
    expect(assetReferrers).toHaveBeenCalledWith({ type: 'page', id: 'Garden' }, expect.anything());
  });

  it('a file the person may not delete is refused and no lookup runs', async () => {
    const { run, assetReferrers } = setup({ mayDelete: false });
    const { status, body } = await run({ type: 'file', id: 'att-1' });
    expect(status).toBe(403);
    expect(body.success).toBe(false);
    expect(assetReferrers).not.toHaveBeenCalled();
  });

  it('a page the person may not open is refused the same way a missing page is, and no lookup runs', async () => {
    const { run, assetReferrers } = setup({ canViewPage: false });
    const { status } = await run({ type: 'page', id: 'Secret Plans' });
    expect(status).toBe(403);
    expect(assetReferrers).not.toHaveBeenCalled();
  });

  it('someone signed out is refused before any check', async () => {
    const { run, assetReferrers, mayDeleteAttachment } = setup();
    const { status } = await run({ type: 'file', id: 'att-1' }, { username: 'anonymous', isAuthenticated: false, roles: ['anonymous'] });
    expect(status).toBe(403);
    expect(mayDeleteAttachment).not.toHaveBeenCalled();
    expect(assetReferrers).not.toHaveBeenCalled();
  });

  it.each([
    [{ type: 'folder', id: 'x' }],
    [{ type: 'file' }],
    [{ id: 'x' }],
    [{ type: 'page', id: '' }]
  ])('a request with a bad type or id %j is a 400', async (query) => {
    const { run } = setup();
    const { status, body } = await run(query as Record<string, string>);
    expect(status).toBe(400);
    expect(body.success).toBe(false);
  });

  it('a lookup that fails is a 500 that says the check failed, with no count', async () => {
    const { run } = setup({ fail: new Error('index down at /srv/secret/path') });
    const { status, body } = await run({ type: 'file', id: 'att-1' });
    expect(status).toBe(500);
    expect(body.success).toBe(false);
    expect(body.count).toBeUndefined();
    expect(String(body.error)).toMatch(/check/i);
    expect(JSON.stringify(body)).not.toContain('/srv/secret');
  });

  it('never deletes anything', async () => {
    const { run, deleteAttachment, deletePage } = setup();
    await run({ type: 'file', id: 'att-1' });
    await run({ type: 'page', id: 'Garden' });
    expect(deleteAttachment).not.toHaveBeenCalled();
    expect(deletePage).not.toHaveBeenCalled();
  });
});
