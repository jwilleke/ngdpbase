/**
 * #2558: POST /attachments/api/:attachmentId/rename, the review and the apply
 * of a local file's rename. The manager decides; the route carries the person's
 * own context in, and turns each refusal into a plain status with a message
 * that says what to do next. A stale or mismatched review is a 409, never a 500.
 */
import WikiRoutes from '../WikiRoutes';
import { AUDIT_WRITE_FAILED, AttachmentRenameError } from '../../managers/AttachmentManager';
import logger from '../../utils/logger';
import type { Request } from 'express';

const jim = { username: 'jim', isAuthenticated: true, roles: ['editor'] };
const anonymous = { username: 'anonymous', isAuthenticated: false, roles: ['anonymous'] };

const review = { id: 'att-1', from: 'notes.txt', to: 'minutes.txt', token: 'tok', pages: ['A', 'B'], notChangeable: [], hidden: 0 };
const applied = { id: 'att-1', from: 'notes.txt', to: 'minutes.txt', pages: [{ name: 'A', result: 'updated' }], hidden: 0 };

function setup(manager: Record<string, unknown>, userContext: Record<string, unknown> = jim) {
  const engine = { getManager: vi.fn((name: string) => (name === 'AttachmentManager' ? manager : null)) };
  const routes = new WikiRoutes(engine as never) as unknown as {
    attachmentApiRename: (req: Request, res: unknown) => Promise<unknown>;
    createWikiContext: unknown;
  };
  const wikiContext = { userContext, request: { ip: '10.0.0.1' }, hasPermission: vi.fn().mockResolvedValue(false) };
  routes.createWikiContext = vi.fn(() => wikiContext);
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
  const call = async (body: Record<string, unknown> = { name: 'minutes.txt' }) => {
    await routes.attachmentApiRename({ params: { attachmentId: 'att-1' }, body, userContext, method: 'POST', originalUrl: '/attachments/api/att-1/rename' } as unknown as Request, res);
    return { status: (res.status.mock.calls.at(-1)?.[0] as number | undefined) ?? 200, body: res.json.mock.calls.at(-1)?.[0] as Record<string, unknown> };
  };
  return { call, wikiContext };
}

describe('#2558 POST /attachments/api/:attachmentId/rename', () => {
  test('a review asks the manager with the request\'s own context and returns the pages and the token, applying nothing', async () => {
    const manager = { reviewRename: vi.fn().mockResolvedValue(review), renameAttachment: vi.fn() };
    const { call } = setup(manager);
    const out = await call({ name: 'minutes.txt' });
    expect(manager.reviewRename).toHaveBeenCalledWith('att-1', 'minutes.txt', jim);
    expect(manager.renameAttachment).not.toHaveBeenCalled();
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ success: true, applied: false, token: 'tok', pages: ['A', 'B'] });
  });

  test('an apply passes the token and the context to the manager and returns the per-page results', async () => {
    const manager = { reviewRename: vi.fn(), renameAttachment: vi.fn().mockResolvedValue(applied) };
    const { call, wikiContext } = setup(manager);
    const out = await call({ name: 'minutes.txt', apply: true, token: 'tok' });
    expect(manager.renameAttachment).toHaveBeenCalledWith('att-1', 'minutes.txt', 'tok', jim, wikiContext);
    expect(manager.reviewRename).not.toHaveBeenCalled();
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ success: true, applied: true, pages: [{ name: 'A', result: 'updated' }] });
  });

  test('a person with neither right gets 403 and the answer says so', async () => {
    const manager = { reviewRename: vi.fn().mockRejectedValue(new AttachmentRenameError('FORBIDDEN', 'You may not change this file.')), renameAttachment: vi.fn() };
    const { call } = setup(manager);
    const out = await call();
    expect(out.status).toBe(403);
    expect(out.body).toMatchObject({ success: false, error: 'You may not change this file.' });
  });

  test('a signed-out request is told to sign in, not 403', async () => {
    const manager = { reviewRename: vi.fn().mockRejectedValue(new AttachmentRenameError('FORBIDDEN', 'You may not change this file.')), renameAttachment: vi.fn() };
    const { call } = setup(manager, anonymous);
    const out = await call();
    expect(out.status).toBe(401);
  });

  test.each([
    ['STALE', 409], ['NAME_TAKEN', 409], ['BAD_NAME', 400], ['EXTENSION', 400], ['UNCHANGED', 400], ['NOT_FOUND', 404]
  ] as const)('%s is %i with the manager\'s own message, which says what to do', async (code, status) => {
    const message = `Look again: ${code} says what to do next.`;
    const manager = { reviewRename: vi.fn(), renameAttachment: vi.fn().mockRejectedValue(new AttachmentRenameError(code, message)) };
    const { call } = setup(manager);
    const out = await call({ name: 'minutes.txt', apply: true, token: 'tok' });
    expect(out.status).toBe(status);
    expect(out.body).toMatchObject({ success: false, error: message, code });
  });

  test('an audit record that cannot be written is a 503 that says nothing was renamed', async () => {
    const err = Object.assign(new Error('audit disk full'), { code: AUDIT_WRITE_FAILED });
    const manager = { reviewRename: vi.fn(), renameAttachment: vi.fn().mockRejectedValue(err) };
    const { call } = setup(manager);
    const out = await call({ name: 'minutes.txt', apply: true, token: 'tok' });
    expect(out.status).toBe(503);
    expect(out.body.error).toMatch(/not renamed/i);
    expect(out.body.error).toMatch(/try again/i);
  });

  test('a swap that failed after the record is a 500 with a plain message, not the raw error', async () => {
    const manager = { reviewRename: vi.fn(), renameAttachment: vi.fn().mockRejectedValue(new AttachmentRenameError('NOT_RENAMED', 'The file was not renamed. Try again in a moment.')) };
    const { call } = setup(manager);
    const out = await call({ name: 'minutes.txt', apply: true, token: 'tok' });
    expect(out.status).toBe(500);
    expect(out.body.error).toBe('The file was not renamed. Try again in a moment.');
  });

  test('an unexpected error is a 500 with a plain message and none of the error text', async () => {
    const manager = { reviewRename: vi.fn().mockRejectedValue(new Error('ENOENT /data/secret/path')), renameAttachment: vi.fn() };
    const { call } = setup(manager);
    const out = await call();
    expect(out.status).toBe(500);
    expect(JSON.stringify(out.body)).not.toContain('ENOENT');
    expect(String(out.body.error)).toMatch(/try again/i);
  });

  test.each([[{}], [{ name: '' }], [{ name: 7 }]])('a body with no usable name is a 400 before the manager is asked: %j', async (body) => {
    const manager = { reviewRename: vi.fn(), renameAttachment: vi.fn() };
    const { call } = setup(manager);
    const out = await call(body);
    expect(out.status).toBe(400);
    expect(String(out.body.error)).toMatch(/new name/i);
    expect(manager.reviewRename).not.toHaveBeenCalled();
  });

  test('an apply without a token is a 400 that says to review first, before the manager is asked', async () => {
    const manager = { reviewRename: vi.fn(), renameAttachment: vi.fn() };
    const { call } = setup(manager);
    const out = await call({ name: 'minutes.txt', apply: true });
    expect(out.status).toBe(400);
    expect(String(out.body.error)).toMatch(/review/i);
    expect(manager.renameAttachment).not.toHaveBeenCalled();
  });

  test('the route leaves a log line for a refusal and for a success, without the file names', async () => {
    const manager = { reviewRename: vi.fn(), renameAttachment: vi.fn()
      .mockRejectedValueOnce(new AttachmentRenameError('STALE', 'This file changed while you were looking. Look again.'))
      .mockResolvedValueOnce(applied) };
    const { call } = setup(manager);
    (logger.info as unknown as { mockClear: () => void }).mockClear();
    await call({ name: 'minutes.txt', apply: true, token: 'tok' });
    await call({ name: 'minutes.txt', apply: true, token: 'tok' });
    const lines = (logger.info as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('refused') && l.includes('STALE'))).toBe(true);
    expect(lines.some((l) => l.includes('attachment.rename.requested') && l.includes('apply=true'))).toBe(true);
    expect(lines.join('\n')).not.toMatch(/notes\.txt|minutes\.txt/);
  });
});
