/**
 * /attachments/:id and /attachments/thumb/:id answer to one read rule,
 * AttachmentManager.mayReadAttachment (#3334). Real manager, mocked provider.
 */
vi.mock('../../utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));
vi.mock('../../utils/imageTransform', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/imageTransform')>()),
  transformImage: vi.fn(async () => Buffer.from('vault-thumb'))
}));

import type { Request } from 'express';
import WikiRoutes from '../WikiRoutes';
import AttachmentManager from '../../managers/AttachmentManager';
import { ANONYMOUS_SUBJECT } from '../../managers/UserManager';
import { mayActInPrivateContainer } from '../../utils/privateStoreAccess';
import { SHARED_FOLDER_OWNER } from '../../utils/privateStorePath';
import type { ActorContext } from '../../context/ActorContext';
import type { WikiEngine } from '../../types/WikiEngine';

const user = (username: string, roles = ['user']) => ({ username, roles, isAuthenticated: true }) as ActorContext;
const alice = user('alice');
const bob = user('bob');
const admin = user('admin', ['admin']);
const delegate = user('delegate');
const nobody = user('nobody');
const anonymous = ANONYMOUS_SUBJECT as ActorContext;

describe('attachment reads and thumbnails use one rule (#3334)', () => {
  let routes: WikiRoutes;
  let manager: AttachmentManager;
  let provider: Record<string, ReturnType<typeof vi.fn>>;
  let managers: Record<string, unknown>;

  const files = new Map<string, Record<string, unknown>>([
    ['public', { name: 'public.png', encodingFormat: 'image/png', contentSize: 5, creator: 'alice' }],
    ['private', { name: 'private.png', encodingFormat: 'image/png', contentSize: 5, creator: 'alice', isPrivate: true }],
    ['ownerless', { name: 'ownerless.png', encodingFormat: 'image/png', contentSize: 5, isPrivate: true }],
    ['shared-owner', { name: 'shared.png', encodingFormat: 'image/png', contentSize: 5, creator: SHARED_FOLDER_OWNER, isPrivate: true }]
  ]);

  beforeEach(() => {
    const stores = [
      { location: { owner: 'alice', store: 'default' }, id: 'vault' },
      { location: { owner: SHARED_FOLDER_OWNER, store: 'team' }, id: 'shared' }
    ];
    provider = {
      listFilesInStore: vi.fn(async (location: { owner: string; store: string }) =>
        stores.filter((s) => s.location.owner === location.owner && s.location.store === location.store)
          .map((s) => ({ id: s.id, name: s.id + '.png', encodingFormat: 'image/png', contentSize: 5, mentions: [] }))),
      getFileInStore: vi.fn(async () => ({ bytes: Buffer.from('vault-bytes') })),
      getAttachmentMetadata: vi.fn(async (id: string) => files.get(id) ?? null),
      getAttachment: vi.fn(async (id: string) => {
        const meta = files.get(id);
        if (id === 'orphan') return { buffer: Buffer.from('bytes'), metadata: { name: 'orphan.png', encodingFormat: 'image/png', contentSize: 5 } };
        return meta ? { buffer: Buffer.from('bytes'), metadata: meta } : null;
      }),
      getThumbnail: vi.fn(async (id: string) => files.has(id) ? Buffer.from('thumb') : null)
    };
    managers = {
      PolicyDecisionPoint: {
        permits: vi.fn(async (ctx: ActorContext, permission: string) => permission === 'asset-read' && ctx.username !== 'nobody'),
        decide: vi.fn(async () => ({ permit: true }))
      },
      PolicyInformationPoint: {
        canAccessPrivateContainer: vi.fn((ctx: ActorContext, owner: string) =>
          mayActInPrivateContainer(ctx, owner) || (owner === 'alice' && ctx?.username === 'delegate'))
      },
      SharedFolderManager: { recordRead: vi.fn(async () => undefined) }
    };
    const engine = { getManager: (name: string) => managers[name] ?? null } as unknown as WikiEngine;
    manager = Object.assign(Object.create(AttachmentManager.prototype) as AttachmentManager, {
      engine,
      attachmentProvider: provider,
      readableStores: async (ctx: ActorContext) => {
        if (ctx.username === 'alice') return [stores[0].location, stores[1].location];
        if (ctx.username === 'bob') return [stores[1].location];
        return [];
      }
    });
    managers.AttachmentManager = manager;
    routes = new WikiRoutes(engine as never);
  });

  async function request(kind: 'file' | 'thumb', id: string, ctx: ActorContext) {
    const headers = new Map<string, string>();
    let status = 200;
    let body: unknown;
    const set = (name: string, value: unknown) => { headers.set(name.toLowerCase(), String(value)); return res; };
    const res = {
      status: (code: number) => { status = code; return res; },
      set,
      setHeader: set,
      send: (value: unknown) => { body = value; return res; },
      render: (_view: string, value: unknown) => { body = value; return res; }
    };
    const req = { params: { attachmentId: id }, query: {}, headers: {}, session: {}, path: '/test', userContext: ctx } as unknown as Request;
    if (kind === 'file') await routes.serveAttachment(req, res);
    else await routes.attachmentThumb(req, res);
    return { status, body, cache: headers.get('cache-control') ?? '' };
  }

  test.each([
    ['anonymous', anonymous, 'private'],
    ['another user', bob, 'private'],
    ['an administrator', admin, 'private'],
    ['the owner of other files, ownerless file', alice, 'ownerless'],
    ['a user, legacy private file naming the shared-folder owner', bob, 'shared-owner']
  ])('denies %s the thumbnail and the file before reading bytes', async (_label, ctx, id) => {
    for (const kind of ['file', 'thumb'] as const) {
      const result = await request(kind, id, ctx);
      expect(result.status).toBe(403);
      expect(result.cache).not.toMatch(/public/);
    }
    expect(provider.getThumbnail).not.toHaveBeenCalled();
    expect(provider.getAttachment).not.toHaveBeenCalled();
  });

  test.each([
    ['owner', alice, 'private'],
    ['delegate', delegate, 'private'],
    ['vault owner', alice, 'vault'],
    ['shared folder reader', bob, 'shared']
  ])('serves the %s a restricted thumbnail without public caching', async (_label, ctx, id) => {
    const file = await request('file', id, ctx);
    const thumb = await request('thumb', id, ctx);
    expect(file.status).toBe(200);
    expect(thumb.status).toBe(200);
    expect(thumb.body).toEqual(Buffer.from(id === 'vault' || id === 'shared' ? 'vault-thumb' : 'thumb'));
    expect(thumb.cache).toBe('private, no-store');
  });

  test.each([
    ['anonymous', anonymous, 'vault'],
    ['another user', bob, 'vault'],
    ['anonymous', anonymous, 'shared']
  ])('does not serve %s a stored file they cannot open', async (_label, ctx, id) => {
    for (const kind of ['file', 'thumb'] as const) {
      const result = await request(kind, id, ctx);
      expect(result.status).toBe(404);
      expect(result.cache).not.toMatch(/public/);
    }
    expect(provider.getFileInStore).not.toHaveBeenCalled();
  });

  test('a public thumbnail is still publicly cacheable', async () => {
    const thumb = await request('thumb', 'public', anonymous);
    expect(thumb.status).toBe(200);
    expect(thumb.body).toEqual(Buffer.from('thumb'));
    expect(thumb.cache).toBe('public, max-age=86400');
  });

  test('both routes enforce the same decision, and ask the manager', async () => {
    const gate = vi.spyOn(manager, 'mayReadAttachment');
    for (const ctx of [anonymous, alice, bob, admin, delegate, nobody]) {
      for (const id of ['public', 'private', 'ownerless', 'vault', 'shared']) {
        const allowed = await manager.mayReadAttachment(id, ctx);
        gate.mockClear();
        const file = await request('file', id, ctx);
        expect(gate.mock.calls.length).toBeGreaterThan(0);
        gate.mockClear();
        const thumb = await request('thumb', id, ctx);
        expect(gate.mock.calls.length).toBeGreaterThan(0);
        expect(file.status === 200, 'file ' + id + ' for ' + ctx.username).toBe(allowed);
        expect(thumb.status === 200, 'thumb ' + id + ' for ' + ctx.username).toBe(allowed);
      }
    }
  });

  test('both routes refuse when the manager refuses, even a public file', async () => {
    vi.spyOn(manager, 'mayReadAttachment').mockResolvedValue(false);
    expect((await request('file', 'public', alice)).status).toBe(403);
    expect((await request('thumb', 'public', alice)).status).toBe(403);
    expect(provider.getAttachment).not.toHaveBeenCalled();
    expect(provider.getThumbnail).not.toHaveBeenCalled();
  });

  test('a missing file is 404, and an orphaned file is still served to a reader with asset-read', async () => {
    expect((await request('file', 'missing', anonymous)).status).toBe(404);
    expect((await request('thumb', 'missing', anonymous)).status).toBe(404);
    expect((await request('file', 'missing', nobody)).status).toBe(403);
    expect((await request('thumb', 'missing', nobody)).status).toBe(403);
    expect((await request('file', 'orphan', anonymous)).status).toBe(200);
    expect((await request('file', 'orphan', nobody)).status).toBe(403);
  });

  test('refuses a private thumbnail when the policy information point is unavailable', async () => {
    delete managers.PolicyInformationPoint;
    expect((await request('file', 'private', alice)).status).toBe(403);
    expect((await request('thumb', 'private', alice)).status).toBe(403);
  });
});
