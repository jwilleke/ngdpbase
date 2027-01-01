/**
 * #3308: the link a search hit for a file carries opens the file. A real
 * FileManager, PageManager, SearchManager and MiniSearchProvider on a temp
 * directory with `ngdpbase.files.storage=records`, and the route table's own
 * order for `/view/files/:id` and `/view/:page` behind a real Express app.
 *
 * A reader the record walk refuses gets the response a missing file gets, for
 * a public file and for a file in a vault alike.
 */
vi.unmock('../../managers/PageManager');
vi.unmock('../../managers/SearchManager');
vi.unmock('../../providers/VersioningFileProvider');
vi.unmock('../../providers/FileSystemProvider');
vi.unmock('../../providers/MiniSearchProvider');
vi.unmock('../../managers/VersioningFileProvider');
vi.unmock('../../managers/FileSystemProvider');
vi.mock('../../utils/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import express from 'express';
import request from 'supertest';
import path from 'path';
import { randomBytes, randomUUID } from 'crypto';
import WikiRoutes from '../WikiRoutes';
import FileManager from '../../managers/FileManager';
import SearchManager from '../../managers/SearchManager';
import MiniSearchProvider from '../../providers/MiniSearchProvider';
import { recordSite, type RecordSite } from '../../__tests__/__fixtures__/recordSite';
import { coreVetting } from '../../test-support/filesDoor';
import { formatPrivatePageName } from '../../utils/privateStorePath';
import { hitUrl } from '../../utils/pageUrl';
import type { ActorContext } from '../../context/ActorContext';
import type { FilePlace } from '../../types/File';
import { markSubject } from '../../context/coreMint';

const user = (username: string, roles: string[]): ActorContext =>
  (markSubject({ username, roles, isAuthenticated: true, privateStoreHandle: `sid-${username}` })) as never;
const MOLLY = user('molly', ['rd', 'wr', 'up', 'vault-owner']);
const EVE = user('eve', ['rd', 'vault-owner']);
const USERS: Record<string, ActorContext> = { molly: MOLLY, eve: EVE };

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
    actions: ['page-create', 'page-read', 'asset-read', 'asset-edit', 'asset-delete', 'asset-upload']
  }
];
const png = (): Buffer => Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082', 'hex'),
  randomBytes(16)
]);
const word = (): string => `w${randomUUID().replace(/-/g, '').slice(0, 12)}`;

describe('the link from a search hit for a file opens the file (#3308)', () => {
  let site: RecordSite;
  let files: FileManager;
  let sm: SearchManager;
  let mini: MiniSearchProvider;
  let app: express.Express;

  /** The route table's own order, for the two routes a hit's link can reach. */
  const routeTable = (routes: WikiRoutes): express.Express => {
    const real = express();
    const chain: unknown = new Proxy(function noop() { /* a registration this test does not need */ }, {
      get: (_t, prop) => (prop === 'get'
        ? (route: string, ...handlers: never[]) => { if (route === '/view/files/:id' || route === '/view/:page') (real.get as (r: string, ...h: never[]) => unknown)(route, ...handlers); return chain; }
        : chain),
      apply: () => chain
    });
    routes.registerRoutes(chain);
    return real;
  };

  beforeEach(async () => {
    site = await recordSite(POLICIES, { 'ngdpbase.search.provider.minisearch.flushinterval': 3_600_000 });
    site.managers.ConfigurationManager = {
      ...(site.managers.ConfigurationManager as object),
      getResolvedDataPath: (k: string, d: unknown) => (k === 'ngdpbase.search.provider.minisearch.indexdir' ? path.join(site.dir, 'search-index') : d)
    };
    site.managers.AttachmentManager = {
      mayReadAttachment: vi.fn(async () => 'missing'),
      getAttachment: vi.fn(async () => null),
      getPrivateStoreAttachment: vi.fn(async () => null),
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
    site.managers.ValidationManager = { ...(site.managers.ValidationManager as object), generatePrivateSlug: () => 'vaults--molly-photos-contents' };
    files = new FileManager(site.engine as never);
    site.managers.FileManager = files;
    mini = new MiniSearchProvider(site.engine as never);
    await mini.initialize();
    await mini.buildIndex();
    sm = new SearchManager(site.engine as never);
    (sm as unknown as { provider: unknown }).provider = mini;
    site.managers.SearchManager = sm;

    const routes = new WikiRoutes(site.engine as never) as unknown as { createWikiContext: unknown; registerRoutes(app: unknown): void };
    routes.createWikiContext = vi.fn((req: { get(h: string): string | undefined }) => ({
      userContext: USERS[req.get('x-test-user') ?? ''],
      request: { ip: '10.0.0.1' },
      hasPermission: vi.fn().mockResolvedValue(false)
    }));
    app = routeTable(routes);
  });

  afterEach(async () => {
    await mini.close();
    await site.close();
  });

  const put = async (place: FilePlace, name: string, description: string, bytes: Buffer): Promise<string> =>
    (await files.put(MOLLY, place, { bytes, info: { originalName: name, mimeType: 'image/png', size: bytes.length } }, { description })).identifier as string;
  const firstHit = async (ctx: ActorContext, q: string) => (await sm.searchWithContext({ userContext: ctx }, q))[0];
  const open = (link: string, as: string) => request(app).get(link).set('x-test-user', as).buffer(true).parse((res, done) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => done(null, Buffer.concat(chunks)));
  });

  test('a public file: the hit\'s link returns its bytes to a reader who may read it', async () => {
    const inText = word();
    const bytes = png();
    const id = await put({ kind: 'public' }, 'Harbour.png', `Taken at ${inText}.`, bytes);
    const hit = await firstHit(EVE, inText);
    expect(hit.name).toBe(`files/${id}`);
    const link = hitUrl(hit as never);
    expect(link).toBe(`/view/files/${id}`);
    const res = await open(link, 'eve');
    expect(res.status).toBe(200);
    expect(Buffer.isBuffer(res.body) && (res.body).equals(bytes)).toBe(true);
    expect(res.headers['content-type']).toBe('image/png');
  });

  test('a vault file: the owner\'s hit opens it, and another reader gets the response a missing file gets', async () => {
    await site.pm.savePage(formatPrivatePageName('molly', 'photos', 'Contents'), 'what is in here', {}, MOLLY);
    const inText = word();
    const bytes = png();
    const id = await put({ kind: 'vault', owner: 'molly', vault: 'photos' }, 'Diary.png', `Page of ${inText}.`, bytes);
    const hit = await firstHit(MOLLY, inText);
    expect(hit).toMatchObject({ kind: 'file', uuid: id });
    const link = hitUrl(hit as never);
    expect(link).toBe(`/view/files/${id}`);

    const own = await open(link, 'molly');
    expect(own.status).toBe(200);
    expect(Buffer.isBuffer(own.body) && (own.body).equals(bytes)).toBe(true);

    const other = await open(link, 'eve');
    const missing = await open(`/view/files/${randomUUID()}`, 'eve');
    expect(other.status).toBe(missing.status);
    expect(other.status).toBe(404);
    expect(other.text).toBe(missing.text);
    expect(await sm.searchWithContext({ userContext: EVE }, inText)).toEqual([]);
  });
});
