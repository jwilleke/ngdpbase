/**
 * #3276, #3308: the routes that serve a file's bytes on a file kept as a
 * record. A real FileManager over a real PageManager on a temp directory with
 * `ngdpbase.files.storage=records`; the old pool answers "missing" for every id
 * and fails the test if it is asked for a record's bytes. With the flag
 * `legacy` the route asks the old pool as before.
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
import type { ActorContext } from '../../context/ActorContext';
import type { FilePlace } from '../../types/File';
import type { Request } from 'express';
import { markSubject } from '../../context/coreMint';

const user = (username: string, roles: string[]): ActorContext =>
  (markSubject({ username, roles, isAuthenticated: true, privateStoreHandle: `sid-${username}` })) as never;
const MOLLY = user('molly', ['rd', 'wr', 'up', 'vault-owner']);
const EVE = user('eve', ['rd', 'vault-owner']);
const NO_READ = user('nina', ['up']);
const ANON = markSubject({ username: 'Anonymous', roles: ['anonymous'], isAuthenticated: false }) as never;
const MOLLYS: FilePlace = { kind: 'vault', owner: 'molly', vault: 'photos' };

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
  {
    id: 'vo', name: 'vo', priority: 50, effect: 'allow',
    subjects: [{ type: 'role', value: 'vault-owner' }],
    resources: [{ type: 'vault', pattern: '*' }],
    actions: ['page-read', 'asset-read', 'asset-edit', 'asset-delete', 'asset-upload']
  }
];
const png = (): Buffer => Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082', 'hex'),
  randomBytes(16)
]);
const infoLines = () => (logger.info as unknown as { mock: { calls: unknown[][] } }).mock.calls.map(c => JSON.stringify(c));

interface Sent { status: number; body: unknown; headers: Record<string, string> }

describe('serving the bytes of a file record (#3276)', () => {
  let site: RecordSite;
  let files: FileManager;
  let oldPool: { mayReadAttachment: ReturnType<typeof vi.fn>; getAttachment: ReturnType<typeof vi.fn>; getPrivateStoreAttachment: ReturnType<typeof vi.fn> };

  const call = async (method: 'serveAttachment' | 'serveFileByName' | 'serveFileById', userContext: ActorContext, params: Record<string, string>): Promise<Sent> => {
    const routes = new WikiRoutes(site.engine as never) as unknown as Record<string, (req: Request, res: unknown) => Promise<unknown>> & { createWikiContext: unknown };
    routes.createWikiContext = vi.fn(() => ({ userContext, request: { ip: '10.0.0.1' }, hasPermission: vi.fn().mockResolvedValue(false) }));
    const sent: Sent = { status: 200, body: undefined, headers: {} };
    const res = {
      status: (s: number) => { sent.status = s; return res; },
      // Node's own rule: a header value may hold only tab, printable ASCII and Latin-1 (ERR_INVALID_CHAR).
      setHeader: (k: string, v: string) => {
        if (/[^\t\x20-\x7e\x80-\xff]/.test(v)) throw Object.assign(new TypeError(`Invalid character in header content ["${k}"]`), { code: 'ERR_INVALID_CHAR' });
        sent.headers[k.toLowerCase()] = v;
      },
      set: (k: string, v: string) => { sent.headers[k.toLowerCase()] = v; },
      send: (b: unknown) => { sent.body = b; return res; },
      render: (_view: string, locals: unknown) => { sent.body = locals; return res; },
      json: (b: unknown) => { sent.body = b; return res; }
    };
    await routes[method]({ params, headers: {}, query: {}, userContext, method: 'GET', originalUrl: '/x' } as unknown as Request, res);
    return sent;
  };
  const put = async (place: FilePlace, name: string, bytes = png()) =>
    (await files.put(MOLLY, place, { bytes, info: { originalName: name, mimeType: 'image/png', size: bytes.length } }, { description: name })).identifier as string;

  beforeEach(async () => {
    (logger.info as unknown as { mockClear: () => void }).mockClear();
    site = await recordSite(POLICIES);
    oldPool = {
      mayReadAttachment: vi.fn(async () => 'missing'),
      getAttachment: vi.fn(async () => null),
      getPrivateStoreAttachment: vi.fn(async () => null)
    };
    site.managers.AttachmentManager = {
      ...oldPool,
      syncPageMentions: async () => {},
      mayInVault: async (ctx: ActorContext, _action: string, owner: string) => ctx.username === owner,
      storeInPlace: async () => { throw new Error('the old pool was asked'); },
      sharedPoolAssetRecords: async () => [],
      readableVaultAssetRecords: async () => [],
      readableFolderAssetRecords: async () => [],
      lockedVaultIds: async () => [],
      heldFilesIn: async () => []
    };
    site.managers.ImportManager = coreVetting;
    site.managers.SharedFolderManager = { mayInFolder: async () => true, folderNames: () => [], foldersReadableBy: async () => [] };
    site.managers.IdentityManager = { usernameOf: async (_c: unknown, n: string) => n, storedReferenceOf: async (_c: unknown, n: string) => n, identityIdOf: async (_c: unknown, n: string) => `id-${n}` };
    files = new FileManager(site.engine as never);
    site.managers.FileManager = files;
  });

  afterEach(async () => {
    await site.close();
  });

  const unknown = async (): Promise<Sent> => call('serveAttachment', EVE, { attachmentId: 'no-such-id' });

  test('/attachments/:id sends a public record\'s own bytes and type, and the old pool is not asked', async () => {
    const bytes = png();
    const id = await put({ kind: 'public' }, 'Harbour.png', bytes);
    const out = await call('serveAttachment', EVE, { attachmentId: id });
    expect(out.status).toBe(200);
    expect(Buffer.isBuffer(out.body) && (out.body).equals(bytes)).toBe(true);
    expect(out.headers['content-type']).toBe('image/png');
    expect(oldPool.getAttachment).not.toHaveBeenCalled();
    expect(infoLines().some(l => l.includes('file.read.served') && l.includes(`id=${id}`) && l.includes('store=records'))).toBe(true);
  });

  test('/files/public/:name finds the record by name and sends its bytes', async () => {
    const bytes = png();
    await put({ kind: 'public' }, 'Harbour.png', bytes);
    const out = await call('serveFileByName', EVE, { name: 'Harbour.png' });
    expect(out.status).toBe(200);
    expect(Buffer.isBuffer(out.body) && (out.body).equals(bytes)).toBe(true);
  });

  test('/view/files/:id, the target of a public file\'s search hit, sends the bytes', async () => {
    const bytes = png();
    const id = await put({ kind: 'public' }, 'Harbour.png', bytes);
    const out = await call('serveFileById', EVE, { id });
    expect(out.status).toBe(200);
    expect(Buffer.isBuffer(out.body) && (out.body).equals(bytes)).toBe(true);
  });

  test('a vault file opens for its owner and is never cached by a shared proxy', async () => {
    const bytes = png();
    const id = await put(MOLLYS, 'Diary.png', bytes);
    const out = await call('serveFileById', MOLLY, { id });
    expect(out.status).toBe(200);
    expect(Buffer.isBuffer(out.body) && (out.body).equals(bytes)).toBe(true);
    expect(out.headers['cache-control']).toBe('private, no-store');
  });

  test('a vault file is the same 404 as an unknown id for another reader, on both routes', async () => {
    const id = await put(MOLLYS, 'Diary.png');
    const missing = await unknown();
    for (const route of ['serveAttachment', 'serveFileById'] as const) {
      const out = await call(route, EVE, route === 'serveAttachment' ? { attachmentId: id } : { id });
      expect(out.status).toBe(404);
      expect(Buffer.isBuffer(out.body)).toBe(false);
    }
    expect(missing.status).toBe(404);
    expect((await call('serveAttachment', EVE, { attachmentId: id })).body).toBe(missing.body);
    expect((await call('serveFileById', EVE, { id: 'no-such-id' })).body).toBe(missing.body);
  });

  test('a reader the walk refuses a public file gets the 404 of a missing id, and a signed-out caller too', async () => {
    const id = await put({ kind: 'public' }, 'Harbour.png');
    const missing = await call('serveFileById', NO_READ, { id: 'no-such-id' });
    for (const who of [NO_READ, ANON]) {
      const out = await call('serveFileById', who, { id });
      expect(out.status).toBe(404);
      expect(out.body).toBe(missing.body);
      expect(Buffer.isBuffer(out.body)).toBe(false);
    }
    expect(infoLines().some(l => l.includes('file.read.refused') && l.includes(`id=${id}`) && l.includes('store=records'))).toBe(true);
  });

  test('/view/files/:id does not open a file of the old pool', async () => {
    oldPool.mayReadAttachment.mockResolvedValue('public');
    oldPool.getAttachment.mockResolvedValue({ buffer: Buffer.from('old'), metadata: { name: 'old.txt', encodingFormat: 'text/plain' } });
    const out = await call('serveFileById', EVE, { id: 'legacy-id' });
    expect(out.status).toBe(404);
    expect(oldPool.getAttachment).not.toHaveBeenCalled();
  });

  test('an id that is not a record goes to the old pool', async () => {
    oldPool.mayReadAttachment.mockResolvedValue('public');
    oldPool.getAttachment.mockResolvedValue({ buffer: Buffer.from('old'), metadata: { name: 'old.txt', encodingFormat: 'text/plain', contentSize: 3 } });
    const out = await call('serveAttachment', EVE, { attachmentId: 'legacy-id' });
    expect(out.status).toBe(200);
    expect(oldPool.getAttachment).toHaveBeenCalledWith('legacy-id');
    expect(infoLines().some(l => l.includes('file.read.served') && l.includes('store=legacy'))).toBe(true);
  });

  test('with the flag legacy, a record id is not read through the door: the old pool is asked', async () => {
    const id = await put({ kind: 'public' }, 'Harbour.png');
    (site.managers.ConfigurationManager as { getProperty: unknown }).getProperty = (k: string, d: unknown) => (k === 'ngdpbase.files.storage' ? 'legacy' : d);
    const out = await call('serveAttachment', EVE, { attachmentId: id });
    expect(out.status).toBe(404);
    expect(oldPool.mayReadAttachment).toHaveBeenCalled();
    expect(out.body).toBe('Attachment not found');
  });

  test('a record named outside Latin-1 is served: an ASCII filename and the UTF-8 form of the name', async () => {
    const bytes = png();
    const id = await put({ kind: 'public' }, 'Hafen 港.png', bytes);
    for (const [route, params] of [['serveAttachment', { attachmentId: id }], ['serveFileById', { id }]] as const) {
      const out = await call(route, EVE, params);
      expect(out.status).toBe(200);
      expect(Buffer.isBuffer(out.body) && (out.body).equals(bytes)).toBe(true);
      expect(out.headers['content-disposition']).toBe('inline; filename="Hafen _.png"; filename*=UTF-8\'\'Hafen%20%E6%B8%AF.png');
    }
  });
});
