/**
 * #2822 — POST /api/admin/pages/copy: copy a page from another instance,
 * keeping its uuid and slug. Admin only; the write is PageManager's.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import WikiRoutes from '../WikiRoutes.js';
import { PageCopyRefusedError, PageContentValidationError, PageRuleRefusedError } from '../../managers/PageManager.js';
import { PageTitleConflictError } from '../../utils/pageTitleConflict.js';

describe('WikiRoutes.apiCopyPage (#2822)', () => {
  let routes: any;
  let pageManager: any;
  let allowed: boolean;

  const req = (body: Record<string, unknown> = { rawContent: '---\ntitle: T\n---\nx' }): any => ({
    params: {},
    body,
    ip: '10.0.0.1',
    userContext: { username: 'admin', isAuthenticated: true }
  });
  const res = (): any => {
    const r: any = {};
    r.status = vi.fn(() => r);
    r.json = vi.fn(() => r);
    return r;
  };

  beforeEach(() => {
    allowed = true;
    pageManager = {
      copyPage: vi.fn(async () => ({ name: 'T', uuid: 'uuid-t', previousName: null, previousReferrers: [], content: 'x' }))
    };
    const engine = { getManager: vi.fn((name: string) => (name === 'PageManager' ? pageManager : null)) };
    routes = new WikiRoutes(engine);
    vi.spyOn(routes, 'createWikiContext').mockImplementation((...args: unknown[]) => ({
      userContext: (args[0] as any).userContext,
      hasPermission: vi.fn(async (p: string) => allowed && p === 'admin-system')
    }));
  });

  it('refuses without admin-system and writes nothing', async () => {
    allowed = false;
    const r = res();
    await routes.apiCopyPage(req(), r);
    expect(r.status).toHaveBeenCalledWith(403);
    expect(pageManager.copyPage).not.toHaveBeenCalled();
  });

  it('copies through PageManager and answers 201 with the uuid', async () => {
    const r = res();
    await routes.apiCopyPage(req(), r);
    expect(pageManager.copyPage).toHaveBeenCalledWith('---\ntitle: T\n---\nx', expect.objectContaining({ username: 'admin' }));
    expect(r.status).toHaveBeenCalledWith(201);
    expect(r.json).toHaveBeenCalledWith({ success: true, name: 'T', uuid: 'uuid-t' });
  });

  it('answers 400 when there is no rawContent', async () => {
    const r = res();
    await routes.apiCopyPage(req({}), r);
    expect(r.status).toHaveBeenCalledWith(400);
    expect(pageManager.copyPage).not.toHaveBeenCalled();
  });

  it('answers 422 listing the missing users', async () => {
    pageManager.copyPage.mockRejectedValue(new PageCopyRefusedError('missing-users', 'x', ['urn:uuid:a', 'urn:uuid:b']));
    const r = res();
    await routes.apiCopyPage(req(), r);
    expect(r.status).toHaveBeenCalledWith(422);
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ missingUsers: ['urn:uuid:a', 'urn:uuid:b'] }));
  });

  it('answers 409 when the page is already here', async () => {
    pageManager.copyPage.mockRejectedValue(new PageCopyRefusedError('exists', 'already here'));
    const r = res();
    await routes.apiCopyPage(req(), r);
    expect(r.status).toHaveBeenCalledWith(409);
  });

  it('answers 400 when the page breaks a filter rule', async () => {
    pageManager.copyPage.mockRejectedValue(new PageContentValidationError('T', [{ message: 'no' } as any]));
    const r = res();
    await routes.apiCopyPage(req(), r);
    expect(r.status).toHaveBeenCalledWith(400);
  });

  it('answers 400 when a page rule refuses it', async () => {
    pageManager.copyPage.mockRejectedValue(new PageRuleRefusedError('not here'));
    const r = res();
    await routes.apiCopyPage(req(), r);
    expect(r.status).toHaveBeenCalledWith(400);
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ message: 'not here' }));
  });

  it('answers 409 when the title was taken after the pre-check', async () => {
    pageManager.copyPage.mockRejectedValue(new PageTitleConflictError('T', 'other-uuid'));
    const r = res();
    await routes.apiCopyPage(req(), r);
    expect(r.status).toHaveBeenCalledWith(409);
  });
});
