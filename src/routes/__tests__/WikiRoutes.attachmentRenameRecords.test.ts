/**
 * #3276, #3217: POST /attachments/api/:attachmentId/rename on a file kept as a
 * record. A real FileManager over a real PageManager on a temp directory with
 * `ngdpbase.files.storage=records`; the old pool is a stand-in that fails if it
 * is asked. With the flag `legacy` the route asks the old pool as before.
 */
vi.unmock('../../managers/PageManager');
vi.unmock('../../providers/VersioningFileProvider');
vi.unmock('../../providers/FileSystemProvider');
vi.unmock('../../managers/VersioningFileProvider');
vi.unmock('../../managers/FileSystemProvider');
vi.mock('../../utils/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { randomBytes } from 'crypto';
import WikiRoutes from '../WikiRoutes';
import FileManager from '../../managers/FileManager';
import logger from '../../utils/logger';
import { recordSite, type RecordSite } from '../../__tests__/__fixtures__/recordSite';
import { coreVetting } from '../../test-support/filesDoor';
import { AttachmentRenameError } from '../../utils/attachmentRename';
import type { ActorContext } from '../../context/ActorContext';
import type { Request } from 'express';
import { markSubject } from '../../context/coreMint';

const user = (username: string, roles: string[]): ActorContext => (markSubject({ username, roles, isAuthenticated: true })) as never;
const MOLLY = user('molly', ['rd', 'wr', 'up']);
const READER = user('rita', ['rd']);
const NO_READ = user('nina', ['up']);
const ANON = markSubject({ username: 'Anonymous', roles: ['anonymous'], isAuthenticated: false }) as never;

const pair = (id: string, role: string, verbs: string[]) => ({
  id, name: id, priority: 50, effect: 'allow',
  subjects: [{ type: 'role', value: role }],
  resources: [{ type: 'page', pattern: '*' }],
  actions: verbs.flatMap(v => [`page-${v}`, `asset-${v}`])
});
const POLICIES = [
  pair('r', 'rd', ['read']),
  pair('w', 'wr', ['read', 'edit']),
  { ...pair('u', 'up', ['read']), actions: ['asset-upload'] },
  { ...pair('c', 'wr', []), actions: ['page-create'] }
];
const png = (): Buffer => Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082', 'hex'),
  randomBytes(16)
]);
const infoLines = () => (logger.info as unknown as { mock: { calls: unknown[][] } }).mock.calls.map(c => JSON.stringify(c));

describe('POST /attachments/api/:id/rename on a file record (#3276)', () => {
  let site: RecordSite;
  let files: FileManager;
  let oldPool: { reviewRename: ReturnType<typeof vi.fn>; renameAttachment: ReturnType<typeof vi.fn> };

  const call = async (userContext: ActorContext, id: string, body: Record<string, unknown>) => {
    const routes = new WikiRoutes(site.engine as never) as unknown as {
      attachmentApiRename: (req: Request, res: unknown) => Promise<unknown>;
      createWikiContext: unknown;
    };
    const wikiContext = { userContext, request: { ip: '10.0.0.1' }, hasPermission: vi.fn().mockResolvedValue(false) };
    routes.createWikiContext = vi.fn(() => wikiContext);
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
    await routes.attachmentApiRename({ params: { attachmentId: id }, body, userContext, method: 'POST', originalUrl: `/attachments/api/${id}/rename` } as unknown as Request, res);
    return { status: (res.status.mock.calls.at(-1)?.[0] as number | undefined) ?? 200, body: res.json.mock.calls.at(-1)?.[0] as Record<string, unknown> };
  };
  const put = async (name: string) => {
    const bytes = png();
    return (await files.put(MOLLY, { kind: 'public' }, { bytes, info: { originalName: name, mimeType: 'image/png', size: bytes.length } }, { description: name })).identifier as string;
  };

  beforeEach(async () => {
    (logger.info as unknown as { mockClear: () => void }).mockClear();
    site = await recordSite(POLICIES);
    oldPool = {
      reviewRename: vi.fn(async () => { throw new Error('the old pool was asked to review'); }),
      renameAttachment: vi.fn(async () => { throw new Error('the old pool was asked to rename'); })
    };
    Object.assign(site.managers, {
      AuditManager: { logAuditEvent: vi.fn().mockResolvedValue('evt'), flushAuditQueue: () => Promise.resolve() },
      AttachmentManager: {
        ...oldPool,
        syncPageMentions: async () => {},
        mayInVault: async () => false,
        storeInPlace: async () => { throw new Error('the old pool was asked'); },
        sharedPoolAssetRecords: async () => [],
        readableVaultAssetRecords: async () => [],
        readableFolderAssetRecords: async () => [],
        lockedVaultIds: async () => [],
        heldFilesIn: async () => [],
        fileVersionsIn: async () => []
      },
      ImportManager: coreVetting,
      SharedFolderManager: { mayInFolder: async () => true, folderNames: () => [], foldersReadableBy: async () => [] },
      IdentityManager: { usernameOf: async (_c: unknown, n: string) => n, storedReferenceOf: async (_c: unknown, n: string) => n, identityIdOf: async (_c: unknown, n: string) => `id-${n}` }
    });
    files = new FileManager(site.engine as never);
    site.managers.FileManager = files;
  });

  afterEach(async () => {
    await site.close();
  });

  test('renames the record in one step: the same id, the new name, a page link rewritten, the old pool not asked', async () => {
    const id = await put('Harbour.png');
    await site.pm.savePage('Trip', 'See [Harbour.png] for the view.', { title: 'Trip', 'system-category': 'general' }, MOLLY);
    const out = await call(MOLLY, id, { name: 'Quay.png', apply: true });
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ success: true, applied: true, id, from: 'Harbour.png', to: 'Quay.png' });
    expect(oldPool.reviewRename).not.toHaveBeenCalled();
    expect(oldPool.renameAttachment).not.toHaveBeenCalled();
    expect((await files.get(id, MOLLY))?.filename).toBe('Quay.png');
    expect((await site.pm.getPage('Trip', MOLLY))?.content).toContain('[Quay.png]');
    expect(infoLines().some(l => l.includes('attachment.rename.requested') && l.includes(`id=${id}`) && l.includes('store=records'))).toBe(true);
  });

  test('a review asks for apply true and changes nothing', async () => {
    const id = await put('Harbour.png');
    const out = await call(MOLLY, id, { name: 'Quay.png' });
    expect(out.status).toBe(400);
    expect(out.body).toMatchObject({ success: false });
    expect(String(out.body.error)).toMatch(/apply/i);
    expect((await files.get(id, MOLLY))?.filename).toBe('Harbour.png');
  });

  test('a reader who may not change the file gets 403 and the name stays', async () => {
    const id = await put('Harbour.png');
    const out = await call(READER, id, { name: 'Quay.png', apply: true });
    expect(out.status).toBe(403);
    expect(out.body).toMatchObject({ success: false, code: 'FORBIDDEN' });
    expect((await files.get(id, MOLLY))?.filename).toBe('Harbour.png');
  });

  test("a record the caller cannot open gets the old path's 404, and the existence is not told", async () => {
    const id = await put('Harbour.png');
    oldPool.reviewRename.mockRejectedValue(new AttachmentRenameError('NOT_FOUND', 'That file was not found.'));
    const out = await call(NO_READ, id, { name: 'Quay.png' });
    expect(out.status).toBe(404);
    expect(out.body).toMatchObject({ success: false, code: 'NOT_FOUND' });
    expect(oldPool.reviewRename).toHaveBeenCalledWith(id, 'Quay.png', NO_READ);
    expect(infoLines().some(l => l.includes('attachment.rename.requested') && l.includes(`id=${id}`) && l.includes('store=legacy'))).toBe(true);
    expect((await files.get(id, MOLLY))?.filename).toBe('Harbour.png');
  });

  test('a name already taken in the place is 409', async () => {
    const id = await put('Harbour.png');
    await put('Quay.png');
    const out = await call(MOLLY, id, { name: 'Quay.png', apply: true });
    expect(out.status).toBe(409);
    expect(out.body).toMatchObject({ code: 'NAME_TAKEN' });
  });

  test('a signed-out request is 401', async () => {
    const id = await put('Harbour.png');
    const out = await call(ANON, id, { name: 'Quay.png', apply: true });
    expect(out.status).toBe(401);
  });

  test('an id that is not a record goes to the old pool', async () => {
    oldPool.reviewRename.mockResolvedValue({ id: 'abc', from: 'a.txt', to: 'b.txt', token: 'tok', pages: [], notChangeable: [], hidden: 0 });
    const out = await call(MOLLY, 'abc', { name: 'b.txt' });
    expect(oldPool.reviewRename).toHaveBeenCalledWith('abc', 'b.txt', MOLLY);
    expect(out.body).toMatchObject({ success: true, applied: false, token: 'tok' });
    expect(infoLines().some(l => l.includes('attachment.rename.requested') && l.includes('store=legacy'))).toBe(true);
  });

  test('with the flag legacy, a record id is not renamed through the door: the old pool is asked', async () => {
    const id = await put('Harbour.png');
    (site.managers.ConfigurationManager as { getProperty: unknown }).getProperty = (k: string, d: unknown) => (k === 'ngdpbase.files.storage' ? 'legacy' : d);
    oldPool.reviewRename.mockResolvedValue({ id, from: 'Harbour.png', to: 'Quay.png', token: 'tok', pages: [], notChangeable: [], hidden: 0 });
    const out = await call(MOLLY, id, { name: 'Quay.png' });
    expect(oldPool.reviewRename).toHaveBeenCalled();
    expect(out.body).toMatchObject({ applied: false, token: 'tok' });
  });
});
