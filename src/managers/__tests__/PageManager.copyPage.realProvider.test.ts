/**
 * #2822 — copyPage on the real versioning provider, in a temp directory: the
 * given uuid and slug are what the file keeps, no second file is written, and
 * the copy has a version entry.
 */
vi.unmock('../PageManager');
vi.unmock('../../providers/VersioningFileProvider');
vi.unmock('../../providers/FileSystemProvider');
vi.unmock('../VersioningFileProvider');
vi.unmock('../FileSystemProvider');

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import PageManager from '../PageManager';
import VersioningFileProvider from '../../providers/VersioningFileProvider';
import { withWriteDoorAllowing } from '../../__tests__/__fixtures__/pageWriteDoor';
import { TEST_ACTOR } from '../../test-support/actors';

const ADMIN = { username: 'admin', isAuthenticated: true } as never;
const UUID = '11111111-2222-4333-8444-555555555555';
const AUTHOR = 'urn:uuid:a0e812e5-5112-48f8-92df-9138d61261aa';
const RAW = ['---', 'title: Reference Page', `uuid: ${UUID}`, 'slug: reference-page', `author: ${AUTHOR}`, `editor: ${AUTHOR}`, '---', '', 'the body'].join('\n');

describe('PageManager.copyPage() on the real provider (#2822)', () => {
  let testDir: string;
  let pm: PageManager;
  let provider: VersioningFileProvider;

  beforeEach(async () => {
    testDir = path.join(os.tmpdir(), `page-copy-real-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await fs.ensureDir(testDir);
    const pagesDir = path.join(testDir, 'pages');
    const indexPath = path.join(testDir, 'data', 'page-index.json');
    const props: Record<string, unknown> = {
      'ngdpbase.page.enabled': true,
      'ngdpbase.page.provider.filesystem.storagedir': pagesDir,
      'ngdpbase.page.provider.filesystem.requiredpagesdir': path.join(testDir, 'required-pages'),
      'ngdpbase.page.provider.filesystem.encoding': 'utf-8',
      'ngdpbase.page.provider.versioning.indexfile': indexPath,
      'ngdpbase.page.provider.versioning.maxversions': 50,
      'ngdpbase.page.provider.versioning.checkpointinterval': 10
    };
    const config = {
      getProperty: (k: string, d: unknown) => (props[k] !== undefined ? props[k] : d),
      getResolvedDataPath: (k: string, d: unknown) => (props[k] !== undefined ? props[k] : d),
      getInstanceDataFolder: () => testDir
    };
    const managers: Record<string, unknown> = {
      ConfigurationManager: config,
      IdentityManager: { usernameOf: async () => 'someone' },
      RenderingManager: { getReferringPages: () => [], removePageFromLinkGraph: () => {}, addPageToCache: () => {}, updatePageInLinkGraph: () => {} },
      SearchManager: { updatePageInIndex: async () => {}, removePageFromIndex: async () => {} },
      AttachmentManager: { syncPageMentions: async () => {} },
      AssetManager: { syncPageAssets: async () => {} },
      CacheManager: { isInitialized: () => true, bump: async () => 'v2' },
      ValidationManager: { getCategoryStored: () => null, checkConflicts: async () => ({ hasConflict: false }), sanitizeMetadata: (m: unknown) => m },
      AuditManager: { logAuditEvent: async () => 'id' }
    };
    const engine = { getManager: withWriteDoorAllowing((name: string) => managers[name] ?? null) };
    provider = new VersioningFileProvider(engine as never);
    await provider.initialize();
    pm = new PageManager(engine as never);
    (pm as unknown as { provider: unknown }).provider = provider;
  });

  afterEach(async () => {
    // Only this test's own directory under os.tmpdir().
    await fs.remove(testDir);
  });

  test('keeps the given uuid and slug, writes one file, and records a version', async () => {
    const saved = await pm.copyPage(RAW, ADMIN);
    expect(saved.uuid).toBe(UUID);

    const files = (await fs.readdir(path.join(testDir, 'pages'))).filter(f => f.endsWith('.md'));
    expect(files).toEqual([`${UUID}.md`]);
    const onDisk = await fs.readFile(path.join(testDir, 'pages', `${UUID}.md`), 'utf-8');
    expect(onDisk).toMatch(/slug: reference-page/);
    expect(onDisk).toContain(`uuid: ${UUID}`);

    expect((await provider.getPage('reference-page', TEST_ACTOR))?.uuid).toBe(UUID);
    const history = await provider.getVersionHistory(UUID, TEST_ACTOR);
    expect(history.length).toBeGreaterThanOrEqual(1);
  });
});
