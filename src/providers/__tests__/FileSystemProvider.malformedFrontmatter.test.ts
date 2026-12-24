/**
 * A page whose front matter cannot be parsed is never loaded as a page with
 * empty metadata — #2423.
 *
 * gray-matter cached the failed text and returned empty `data` on the second
 * parse, so `private` and the ACL fields were lost without any error.
 */
import path from 'path';
import os from 'os';
import fs from 'fs-extra';
import FileSystemProvider from '../FileSystemProvider';

vi.unmock('../FileSystemProvider');

let TEST_DIR: string;
let PAGES: string;

const engine = () => ({
  getManager: (name: string) => name === 'ConfigurationManager'
    ? {
      getProperty: (key: string, def: unknown) => ({
        'ngdpbase.page.provider.filesystem.storagedir': PAGES,
        'ngdpbase.page.provider.filesystem.requiredpagesdir': path.join(TEST_DIR, 'required-pages'),
        'ngdpbase.page.provider.filesystem.encoding': 'utf-8'
      } as Record<string, unknown>)[key] ?? def,
      getResolvedDataPath: (key: string, def: unknown) => (key === 'ngdpbase.page.provider.filesystem.storagedir' ? PAGES : def),
      getInstanceDataFolder: () => TEST_DIR
    }
    : null
});

describe('FileSystemProvider: front matter that cannot be parsed (#2423)', () => {
  beforeEach(async () => {
    TEST_DIR = path.join(os.tmpdir(), `fsp-2423-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    PAGES = path.join(TEST_DIR, 'pages');
    await fs.ensureDir(PAGES);
    await fs.ensureDir(path.join(TEST_DIR, 'required-pages'));
    await fs.writeFile(path.join(TEST_DIR, '.install-complete'), '');
  });

  afterEach(async () => {
    await fs.remove(TEST_DIR); // this test's own temp dir only
  });

  test('a page edited into unreadable front matter is not served with empty metadata on the second read', async () => {
    const file = path.join(PAGES, 'u-2423.md');
    await fs.writeFile(file, '---\ntitle: Secret 2423\nuuid: u-2423\nprivate: true\n---\nBody\n');
    const provider = new FileSystemProvider(engine());
    await provider.initialize();

    // The file changes on disk after it was indexed, and the in-memory copy of its text is dropped.
    await fs.writeFile(file, '---\ntitle: Secret 2423\nuuid: u-2423\nprivate: true\n\nBody with no closing marker\n');
    (provider as unknown as { contentCache: Map<string, string> }).contentCache.clear();

    expect(await provider.getPage('Secret 2423')).toBeNull();
    expect(await provider.getPage('Secret 2423')).toBeNull();
  });
});
