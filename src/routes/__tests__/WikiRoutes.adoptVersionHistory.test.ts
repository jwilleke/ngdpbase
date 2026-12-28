vi.unmock('../../managers/PageManager');
vi.unmock('../../providers/VersioningFileProvider');
vi.unmock('../../providers/FileSystemProvider');

/**
 * Adopt-UUID must carry a page's version history with it — issue #1107.
 *
 * `adminSyncRequiredPages`' adopt step re-points a live page onto its
 * required-pages source UUID: it rewrites `uuid:` in the frontmatter, writes
 * `{sourceUuid}.md`, removes `{liveUuid}.md`, and renames the page-index entry.
 * It never touched `versions/{liveUuid}/`.
 *
 * Version history is stored per-UUID, so the tree kept the old UUID while the
 * page answered to a new one — and `renamePageInIndex` copies the entry
 * wholesale, so `currentVersion` and `hasVersions` carried across describing a
 * tree that was not there. The index asserted history that could not be found,
 * with no tombstone and no log line for the destructive step.
 */

import os from 'os';
import path from 'path';
import { promises as fs } from 'fs';
import WikiRoutes from '../WikiRoutes';
import PageManager from '../../managers/PageManager';
import VersioningFileProvider from '../../providers/VersioningFileProvider';
import { withWriteDoorAllowing } from '../../__tests__/__fixtures__/pageWriteDoor';
import { keyedProvider } from './__fixtures__/keyedProvider';

const LIVE_UUID = '043c26b8-2161-4d7a-bac6-7b60edb6afc2';
const SOURCE_UUID = '51d6f3a1-ca69-4284-972a-8dd2b2fd0bb2';

const admin = { username: 'admin', isAuthenticated: true, roles: ['admin'] };

const createMockReq = (body: unknown) => ({
  params: {},
  query: {},
  body,
  session: { csrfToken: 'tok' },
  path: '/admin/required-pages/sync',
  originalUrl: '/admin/required-pages/sync',
  protocol: 'http',
  get: vi.fn().mockReturnValue('localhost:3000'),
  userContext: admin
});

const createMockRes = () => ({
  status: vi.fn().mockReturnThis(),
  json: vi.fn().mockReturnThis(),
  send: vi.fn().mockReturnThis(),
  redirect: vi.fn().mockReturnThis(),
  render: vi.fn().mockReturnThis(),
  setHeader: vi.fn().mockReturnThis(),
  set: vi.fn().mockReturnThis()
});

/** Real directories — stubbing fse would test the stub, not the move. */
async function makeDirs() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ngdpbase-adopt-'));
  const requiredDir = path.join(root, 'required-pages');
  const pagesDir = path.join(root, 'pages');
  await fs.mkdir(requiredDir);
  await fs.mkdir(pagesDir);
  return { root, requiredDir, pagesDir };
}

async function writeVersionTree(pagesDir: string, uuid: string, pageName: string, count = 2) {
  const dir = path.join(pagesDir, 'versions', uuid);
  await fs.mkdir(path.join(dir, 'v1'), { recursive: true });
  await fs.writeFile(path.join(dir, 'v1', 'content.md'), `# ${pageName} v1\n`, 'utf8');
  if (count > 1) {
    await fs.mkdir(path.join(dir, 'v2'), { recursive: true });
    await fs.writeFile(path.join(dir, 'v2', 'content.diff'), 'diff-body', 'utf8');
  }
  await fs.writeFile(
    path.join(dir, 'manifest.json'),
    JSON.stringify({ pageId: uuid, pageName, currentVersion: count, versions: [] }),
    'utf8'
  );
  return dir;
}

/**
 * #1464: the route adopts through the page door, so the mock's PageManager is
 * the real one on the real versioning provider, over the same temp folders.
 */
async function makeRoutes(dirs: { root?: string; requiredDir: string; pagesDir: string }) {
  const renamePageInIndex = vi.fn().mockResolvedValue(undefined);
  const root = path.dirname(dirs.pagesDir);
  const props: Record<string, unknown> = {
    'ngdpbase.page.enabled': true,
    'ngdpbase.page.provider.filesystem.storagedir': dirs.pagesDir,
    'ngdpbase.page.provider.filesystem.requiredpagesdir': dirs.requiredDir,
    'ngdpbase.page.provider.filesystem.encoding': 'utf-8',
    'ngdpbase.page.provider.versioning.indexfile': path.join(root, 'data', 'page-index.json'),
    'ngdpbase.page.provider.versioning.maxversions': 50,
    'ngdpbase.page.provider.versioning.checkpointinterval': 10
  };
  const config = {
    getProperty: vi.fn((k: string, d: unknown) => (props[k] !== undefined ? props[k] : d)),
    getResolvedDataPath: vi.fn((k: string, d: unknown) => (props[k] !== undefined ? props[k] : d)),
    getInstanceDataFolder: () => root
  };
  const providerEngine = {
    getManager: withWriteDoorAllowing((name: string) => (name === 'ConfigurationManager' ? config : name === 'IdentityManager' ? { usernameOf: async () => 'someone' } : null))
  };
  const provider = new VersioningFileProvider(providerEngine);
  await provider.initialize();
  const realRename = provider.renamePageInIndex.bind(provider);
  provider.renamePageInIndex = async (o: string, n: string) => {
    await renamePageInIndex(o, n);
    await realRename(o, n);
  };
  const managers: Record<string, unknown> = {
    ConfigurationManager: config,
    IdentityManager: { usernameOf: async () => 'someone' },
    RenderingManager: { getReferringPages: () => [], removePageFromLinkGraph: () => {}, addPageToCache: () => {}, updatePageInLinkGraph: () => {} },
    SearchManager: { rebuildIndex: vi.fn().mockResolvedValue(undefined), updatePageInIndex: async () => {}, removePageFromIndex: async () => {} },
    AttachmentManager: { syncPageMentions: async () => {} },
    AssetManager: { syncPageAssets: async () => {} },
    CacheManager: { isInitialized: () => true, bump: async () => 'v2' },
    ValidationManager: { getCategoryStored: () => null, checkConflicts: async () => ({ hasConflict: false }), sanitizeMetadata: (m: unknown) => m },
    AuditManager: { logAuditEvent: async () => 'id' },
    PolicyDecisionPoint: { permits: vi.fn().mockResolvedValue(true) }
  };
  const pmEngine = { getManager: withWriteDoorAllowing((name: string) => managers[name] ?? null) };
  const pageManager = new PageManager(pmEngine);
  pageManager.__setProviderForTest(provider);
  const engine = {
    getManager: vi.fn((name: string) => {
      if (name === 'PolicyDecisionPoint') return managers.PolicyDecisionPoint;
      if (name === 'ConfigurationManager') return config;
      if (name === 'PageManager') {
        return {
          refreshPageList: vi.fn().mockResolvedValue(undefined),
          invalidatePageCache: vi.fn(),
          requiredPagesSource: () => ({ id: 'required-pages', label: 'required-pages', dir: dirs.requiredDir, stampKey: 'required-source-hash' }),
          syncShippedPages: vi.fn().mockResolvedValue({ synced: [], protected: [], missing: [], failed: [] }),
          getCurrentPageProvider: keyedProvider({ renamePageInIndex }),
          adoptUuid: pageManager.adoptUuid.bind(pageManager)
        };
      }
      if (name === 'SearchManager') return managers.SearchManager;
      return null;
    })
  };
  const routes = new WikiRoutes(engine) as unknown as {
    adminSyncRequiredPages(req: unknown, res: unknown): Promise<void>;
  };
  return { routes, renamePageInIndex };
}

const exists = async (p: string) => !!(await fs.stat(p).catch(() => null));

describe('#1107 adopt-UUID carries version history', () => {
  let dirs: Awaited<ReturnType<typeof makeDirs>>;

  beforeEach(async () => {
    vi.clearAllMocks();
    dirs = await makeDirs();
    await fs.writeFile(
      path.join(dirs.pagesDir, `${LIVE_UUID}.md`),
      `---\ntitle: InterWikiLinks\nuuid: ${LIVE_UUID}\nslug: interwikilinks\n---\nbody\n`,
      'utf8'
    );
  });

  afterEach(async () => {
    // Scoped to the mkdtemp directory created above — never a project path.
    await fs.rm(dirs.root, { recursive: true, force: true });
  });

  const adopt = async () => {
    const { routes, renamePageInIndex } = await makeRoutes(dirs);
    const res = createMockRes();
    await routes.adminSyncRequiredPages(
      createMockReq({ adoptUuid: [{ sourceUuid: SOURCE_UUID, liveUuid: LIVE_UUID }] }),
      res
    );
    return { res, renamePageInIndex };
  };

  test('the version tree moves to the adopted UUID', async () => {
    await writeVersionTree(dirs.pagesDir, LIVE_UUID, 'InterWikiLinks');
    await adopt();

    const moved = path.join(dirs.pagesDir, 'versions', SOURCE_UUID);
    expect(await exists(path.join(moved, 'v1', 'content.md'))).toBe(true);
    expect(await exists(path.join(moved, 'v2', 'content.diff'))).toBe(true);
    expect(await exists(path.join(dirs.pagesDir, 'versions', LIVE_UUID))).toBe(false);
  });

  test('the manifest pageId is rewritten to the adopted UUID', async () => {
    await writeVersionTree(dirs.pagesDir, LIVE_UUID, 'InterWikiLinks');
    await adopt();

    const manifest = JSON.parse(
      await fs.readFile(path.join(dirs.pagesDir, 'versions', SOURCE_UUID, 'manifest.json'), 'utf8')
    );
    expect(manifest.pageId).toBe(SOURCE_UUID);
    expect(manifest.currentVersion).toBe(2);
  });

  test('a page with no version history still adopts cleanly', async () => {
    const { res } = await adopt();
    expect(await exists(path.join(dirs.pagesDir, `${SOURCE_UUID}.md`))).toBe(true);
    expect(res.json).toHaveBeenCalled();
  });

  test('an existing tree at the destination is never overwritten', async () => {
    // Two histories cannot be interleaved without inventing an order, so the
    // adopt must leave both alone rather than merge or clobber.
    await writeVersionTree(dirs.pagesDir, LIVE_UUID, 'Live Page');
    await writeVersionTree(dirs.pagesDir, SOURCE_UUID, 'Source Page');
    await adopt();

    const destManifest = JSON.parse(
      await fs.readFile(path.join(dirs.pagesDir, 'versions', SOURCE_UUID, 'manifest.json'), 'utf8')
    );
    expect(destManifest.pageName).toBe('Source Page');
    expect(await exists(path.join(dirs.pagesDir, 'versions', LIVE_UUID, 'manifest.json'))).toBe(true);
  });

  test('the index entry is still re-pointed', async () => {
    await writeVersionTree(dirs.pagesDir, LIVE_UUID, 'InterWikiLinks');
    const { renamePageInIndex } = await adopt();
    expect(renamePageInIndex).toHaveBeenCalledWith(LIVE_UUID, SOURCE_UUID);
  });
});

describe('#1836 a sync id that is not one path segment is refused before anything is written', () => {
  let dirs: Awaited<ReturnType<typeof makeDirs>>;

  beforeEach(async () => {
    vi.clearAllMocks();
    dirs = await makeDirs();
    await fs.writeFile(
      path.join(dirs.pagesDir, `${LIVE_UUID}.md`),
      `---\ntitle: InterWikiLinks\nuuid: ${LIVE_UUID}\n---\npublic body\n`,
      'utf8'
    );
  });

  afterEach(async () => {
    // Scoped to the mkdtemp directory created above — never a project path.
    await fs.rm(dirs.root, { recursive: true, force: true });
  });

  test.each([
    ['adoptUuid into a vault', { adoptUuid: [{ sourceUuid: 'vaults/molly/phr/x', liveUuid: LIVE_UUID }] }],
    ['adoptUuid with a traversing live id', { adoptUuid: [{ sourceUuid: SOURCE_UUID, liveUuid: '../x' }] }],
    ['pushToSource traversing', { pushToSource: ['../pages/vaults/molly/phr/x'] }],
    ['reconcile traversing', { reconcile: [{ sourceUuid: '..', liveUuid: LIVE_UUID }] }]
  ])('%s: 400, and no vault file appears', async (_label, body) => {
    const { routes } = await makeRoutes(dirs);
    const res = createMockRes();
    await routes.adminSyncRequiredPages(createMockReq(body), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(await exists(path.join(dirs.pagesDir, 'vaults'))).toBe(false);
    expect(await exists(path.join(dirs.pagesDir, `${LIVE_UUID}.md`))).toBe(true);
  });
});
