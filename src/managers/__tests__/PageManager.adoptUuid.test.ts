/**
 * #1464 — PageManager.adoptUuid is the door that re-identifies a page: the
 * required-pages sync's adopt-UUID step goes through it instead of writing
 * page files itself. Real versioning provider, temp folders.
 */
vi.unmock('../PageManager');
vi.unmock('../../providers/VersioningFileProvider');
vi.unmock('../../providers/FileSystemProvider');

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import PageManager from '../PageManager';
import VersioningFileProvider from '../../providers/VersioningFileProvider';
import { withWriteDoorAllowing } from '../../__tests__/__fixtures__/pageWriteDoor';

const ADMIN = { username: 'admin', isAuthenticated: true, roles: ['admin'] } as never;
const LIVE = '043c26b8-2161-4d7a-bac6-7b60edb6afc2';
const SOURCE = '51d6f3a1-ca69-4284-972a-8dd2b2fd0bb2';

describe('PageManager.adoptUuid (#1464)', () => {
  let testDir: string;
  let pagesDir: string;
  let requiredDir: string;
  let pm: PageManager;
  let provider: VersioningFileProvider;
  let audit: ReturnType<typeof vi.fn>;
  let searchUpdate: ReturnType<typeof vi.fn>;

  const page = (uuid: string, title = 'InterWikiLinks') =>
    '---\ntitle: ' + title + '\nuuid: ' + uuid + '\nslug: interwikilinks\n---\nbody of ' + title + '\n';

  async function writeTree(uuid: string, pageName: string) {
    const dir = path.join(pagesDir, 'versions', uuid);
    await fs.ensureDir(path.join(dir, 'v1'));
    await fs.writeFile(path.join(dir, 'v1', 'content.md'), '# ' + pageName + ' v1\n');
    await fs.ensureDir(path.join(dir, 'v2'));
    await fs.writeFile(path.join(dir, 'v2', 'content.diff'), 'diff-body');
    await fs.writeJson(path.join(dir, 'manifest.json'), { pageId: uuid, pageName, currentVersion: 2, versions: [] });
  }

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adopt-uuid-'));
    pagesDir = path.join(testDir, 'pages');
    requiredDir = path.join(testDir, 'required-pages');
    await fs.ensureDir(pagesDir);
    await fs.ensureDir(requiredDir);
    const props: Record<string, unknown> = {
      'ngdpbase.page.enabled': true,
      'ngdpbase.page.provider.filesystem.storagedir': pagesDir,
      'ngdpbase.page.provider.filesystem.requiredpagesdir': requiredDir,
      'ngdpbase.page.provider.filesystem.encoding': 'utf-8',
      'ngdpbase.page.provider.versioning.indexfile': path.join(testDir, 'data', 'page-index.json'),
      'ngdpbase.page.provider.versioning.maxversions': 50,
      'ngdpbase.page.provider.versioning.checkpointinterval': 10
    };
    const config = {
      getProperty: (k: string, d: unknown) => (props[k] !== undefined ? props[k] : d),
      getResolvedDataPath: (k: string, d: unknown) => (props[k] !== undefined ? props[k] : d),
      getInstanceDataFolder: () => testDir
    };
    audit = vi.fn().mockResolvedValue('id');
    searchUpdate = vi.fn().mockResolvedValue(undefined);
    const managers: Record<string, unknown> = {
      ConfigurationManager: config,
      IdentityManager: { usernameOf: async () => 'someone' },
      RenderingManager: { getReferringPages: () => [], removePageFromLinkGraph: () => {}, addPageToCache: () => {}, updatePageInLinkGraph: () => {} },
      SearchManager: { updatePageInIndex: searchUpdate, removePageFromIndex: async () => {} },
      AttachmentManager: { syncPageMentions: async () => {} },
      AssetManager: { syncPageAssets: async () => {} },
      CacheManager: { isInitialized: () => true, bump: async () => 'v2' },
      ValidationManager: { getCategoryStored: () => null, checkConflicts: async () => ({ hasConflict: false }), sanitizeMetadata: (m: unknown) => m },
      AuditManager: { logAuditEvent: audit }
    };
    const engine = { getManager: withWriteDoorAllowing((name: string) => managers[name] ?? null) };
    provider = new VersioningFileProvider(engine);
    await provider.initialize();
    pm = new PageManager(engine);
    pm.__setProviderForTest(provider as never);
  });

  afterEach(async () => {
    await fs.remove(testDir);
  });

  test('keeps title, slug, content and full version history under the new uuid', async () => {
    await fs.writeFile(path.join(pagesDir, LIVE + '.md'), page(LIVE));
    await writeTree(LIVE, 'InterWikiLinks');

    expect(await pm.adoptUuid(LIVE, SOURCE, ADMIN)).toEqual({ status: 'adopted' });

    const adopted = await fs.readFile(path.join(pagesDir, SOURCE + '.md'), 'utf8');
    expect(adopted).toContain('uuid: ' + SOURCE);
    expect(adopted).toContain('title: InterWikiLinks');
    expect(adopted).toContain('slug: interwikilinks');
    expect(adopted).toContain('body of InterWikiLinks');
    const moved = path.join(pagesDir, 'versions', SOURCE);
    expect(await fs.pathExists(path.join(moved, 'v1', 'content.md'))).toBe(true);
    expect(await fs.pathExists(path.join(moved, 'v2', 'content.diff'))).toBe(true);
    expect((await fs.readJson(path.join(moved, 'manifest.json'))).pageId).toBe(SOURCE);
    expect(await fs.pathExists(path.join(pagesDir, 'versions', LIVE))).toBe(false);
  });

  test('the old page file, its index entry and a stale required-pages copy are gone', async () => {
    await fs.writeFile(path.join(pagesDir, LIVE + '.md'), page(LIVE));
    await fs.writeFile(path.join(requiredDir, LIVE + '.md'), page(LIVE));
    await provider.refreshPageList();

    expect((await pm.adoptUuid(LIVE, SOURCE, ADMIN)).status).toBe('adopted');

    expect(await fs.pathExists(path.join(pagesDir, LIVE + '.md'))).toBe(false);
    expect(await fs.pathExists(path.join(requiredDir, LIVE + '.md'))).toBe(false);
    const index = (provider as unknown as { pageIndex: { pages: Record<string, unknown> } | null }).pageIndex;
    expect(index?.pages[LIVE]).toBeUndefined();
  });

  test('a stale required-pages copy alone is adopted into the page store', async () => {
    await fs.writeFile(path.join(requiredDir, LIVE + '.md'), page(LIVE));

    expect((await pm.adoptUuid(LIVE, SOURCE, ADMIN)).status).toBe('adopted');

    expect(await fs.readFile(path.join(pagesDir, SOURCE + '.md'), 'utf8')).toContain('uuid: ' + SOURCE);
    expect(await fs.pathExists(path.join(requiredDir, LIVE + '.md'))).toBe(false);
  });

  test('missing when neither a live page nor a stale copy exists', async () => {
    expect((await pm.adoptUuid(LIVE, SOURCE, ADMIN)).status).toBe('missing');
    expect(await fs.pathExists(path.join(pagesDir, SOURCE + '.md'))).toBe(false);
  });

  test('refused, with nothing changed, when a live page already exists at the target uuid', async () => {
    await fs.writeFile(path.join(pagesDir, LIVE + '.md'), page(LIVE));
    await fs.writeFile(path.join(pagesDir, SOURCE + '.md'), page(SOURCE, 'Other Page'));

    const outcome = await pm.adoptUuid(LIVE, SOURCE, ADMIN);

    expect(outcome.status).toBe('refused');
    expect(await fs.readFile(path.join(pagesDir, SOURCE + '.md'), 'utf8')).toContain('title: Other Page');
    expect(await fs.pathExists(path.join(pagesDir, LIVE + '.md'))).toBe(true);
    expect(audit).not.toHaveBeenCalled();
  });

  test('refused, with nothing changed, when a history tree already exists at the target uuid', async () => {
    await fs.writeFile(path.join(pagesDir, LIVE + '.md'), page(LIVE));
    await writeTree(LIVE, 'Live Page');
    await writeTree(SOURCE, 'Source Page');

    const outcome = await pm.adoptUuid(LIVE, SOURCE, ADMIN);

    expect(outcome.status).toBe('refused');
    expect(await fs.pathExists(path.join(pagesDir, LIVE + '.md'))).toBe(true);
    expect(await fs.pathExists(path.join(pagesDir, SOURCE + '.md'))).toBe(false);
    expect((await fs.readJson(path.join(pagesDir, 'versions', SOURCE, 'manifest.json'))).pageName).toBe('Source Page');
    expect((await fs.readJson(path.join(pagesDir, 'versions', LIVE, 'manifest.json'))).pageName).toBe('Live Page');
    expect(audit).not.toHaveBeenCalled();
  });

  test('a retry after the target file was written finishes the adoption', async () => {
    await fs.writeFile(path.join(pagesDir, LIVE + '.md'), page(LIVE));
    await fs.writeFile(path.join(pagesDir, SOURCE + '.md'), page(SOURCE));
    await writeTree(LIVE, 'Live Page');

    const outcome = await pm.adoptUuid(LIVE, SOURCE, ADMIN);

    expect(outcome.status).toBe('adopted');
    expect(await fs.pathExists(path.join(pagesDir, LIVE + '.md'))).toBe(false);
    expect(await fs.readFile(path.join(pagesDir, SOURCE + '.md'), 'utf8')).toContain('uuid: ' + SOURCE);
    expect(await fs.pathExists(path.join(pagesDir, 'versions', LIVE))).toBe(false);
    expect((await fs.readJson(path.join(pagesDir, 'versions', SOURCE, 'manifest.json'))).pageId).toBe(SOURCE);
  });

  test('a retry after the history was already moved removes the old page file', async () => {
    await fs.writeFile(path.join(pagesDir, LIVE + '.md'), page(LIVE));
    await fs.writeFile(path.join(pagesDir, SOURCE + '.md'), page(SOURCE));
    await writeTree(SOURCE, 'Live Page');

    const outcome = await pm.adoptUuid(LIVE, SOURCE, ADMIN);

    expect(outcome.status).toBe('adopted');
    expect(await fs.pathExists(path.join(pagesDir, LIVE + '.md'))).toBe(false);
    expect((await fs.readJson(path.join(pagesDir, 'versions', SOURCE, 'manifest.json'))).pageName).toBe('Live Page');
    expect(await fs.pathExists(path.join(pagesDir, 'versions', LIVE))).toBe(false);
  });

  test('the shared search index names the page under its new uuid, and the audit record says who adopted it', async () => {
    await fs.writeFile(path.join(pagesDir, LIVE + '.md'), page(LIVE));

    await pm.adoptUuid(LIVE, SOURCE, ADMIN);

    const indexed = searchUpdate.mock.calls.find((c) => c[0] === 'InterWikiLinks');
    expect(indexed).toBeDefined();
    expect((indexed?.[1] as { metadata: { uuid: string } }).metadata.uuid).toBe(SOURCE);

    const events = audit.mock.calls.map((c) => c[0] as { user?: string; metadata?: Record<string, unknown> });
    const adopted = events.find((e) => e.metadata?.adoptedTo === SOURCE);
    expect(adopted).toBeDefined();
    expect(adopted?.metadata?.adoptedFrom).toBe(LIVE);
    expect(adopted?.user).toBe('admin');
  });
});
