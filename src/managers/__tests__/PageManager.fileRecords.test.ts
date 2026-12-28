/**
 * #3273 — a file stored through the page door: PageManager hands the record
 * and its bytes to the real versioning provider in a temp directory, behind
 * `ngdpbase.files.storage`. The page lists it reports stay pages only.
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

const ADMIN = { username: 'admin', isAuthenticated: true } as never;
const BYTES = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0xfe, 0x80]);

describe('PageManager file records (#3273)', () => {
  let testDir: string;
  let props: Record<string, unknown>;
  let pm: PageManager;
  let provider: VersioningFileProvider;

  beforeEach(async () => {
    testDir = path.join(os.tmpdir(), `page-file-records-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await fs.ensureDir(testDir);
    const pagesDir = path.join(testDir, 'pages');
    const indexPath = path.join(testDir, 'data', 'page-index.json');
    props = {
      'ngdpbase.files.storage': 'records',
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
    provider = new VersioningFileProvider(engine);
    await provider.initialize();
    pm = new PageManager(engine);
    pm.__setProviderForTest(provider as never);
  });

  afterEach(async () => {
    await fs.remove(testDir);
  });

  test('saves a file and reads it back through the door; page lists stay pages only', async () => {
    const saved = await pm.saveFileRecord({ name: 'Lease.pdf', bytes: BYTES, encodingFormat: 'application/pdf' }, ADMIN);
    const back = await pm.getFileRecord(saved.uuid, ADMIN);
    expect(Buffer.compare(back!.bytes, BYTES)).toBe(0);
    expect(back!.metadata.encodingFormat).toBe('application/pdf');
    expect(await pm.getAllPages()).toEqual([]);
    expect((await pm.getAllRecords(ADMIN)).map(r => [r.title, r.kind])).toEqual([['Lease.pdf', 'file']]);
  });

  test('stores nothing while ngdpbase.files.storage is legacy', async () => {
    props['ngdpbase.files.storage'] = 'legacy';
    await expect(pm.saveFileRecord({ name: 'Lease.pdf', bytes: BYTES, encodingFormat: 'application/pdf' }, ADMIN)).rejects.toThrow(/ngdpbase\.files\.storage/);
    expect((await fs.readdir(path.join(testDir, 'pages'))).filter(f => f.endsWith('.bin'))).toEqual([]);
  });
});
