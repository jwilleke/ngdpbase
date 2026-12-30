/**
 * Text restore keeps `pages[].relativePath` and `requiredPages[].relativePath`
 * inside their folders (#3294). A backup file is the operator's own, but a
 * path inside it is still data: an entry that climbs out is skipped and
 * logged, and the valid entries beside it still restore.
 */

vi.unmock('../FileSystemProvider');

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import FileSystemProvider from '../FileSystemProvider';
import logger from '../../utils/logger';

let tmp: string;
let pagesDir: string;
let requiredDir: string;

function makeProvider(dir: string, required: string): FileSystemProvider {
  const engine = {
    getManager: (name: string) =>
      name === 'ConfigurationManager'
        ? {
          getProperty: (_k: string, d: unknown) => d,
          getResolvedDataPath: (_key: string, d: unknown) => d
        }
        : null
  };
  const provider = new FileSystemProvider(engine);
  (provider as unknown as { pagesDirectory: string }).pagesDirectory = dir;
  (provider as unknown as { requiredPagesDirectory: string }).requiredPagesDirectory = required;
  (provider as unknown as { encoding: string }).encoding = 'utf8';
  return provider;
}

const UNSAFE = ['../escaped.md', 'sub/../../escaped.md'];

async function expectNothingEscaped(): Promise<void> {
  for (const root of [tmp, path.join(tmp, 'outer')]) {
    expect(await fs.pathExists(path.join(root, 'escaped.md'))).toBe(false);
  }
}

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fsp-restore-containment-'));
  pagesDir = path.join(tmp, 'outer', 'pages');
  requiredDir = path.join(tmp, 'outer', 'required-pages');
  await fs.ensureDir(pagesDir);
  await fs.ensureDir(requiredDir);
  vi.mocked(logger.error).mockClear();
});

afterEach(async () => {
  await fs.remove(tmp);
});

describe('FileSystemProvider.restore path containment (#3294)', () => {
  test.each([
    ['pages', 'page'],
    ['requiredPages', 'required page']
  ])('%s entries that climb out of the folder are skipped and logged', async (key) => {
    const backup = {
      providerName: 'FileSystemProvider',
      pages: [] as Array<{ relativePath: string; content: string }>,
      requiredPages: [] as Array<{ relativePath: string; content: string }>
    };
    const entries = [...UNSAFE, 'valid.md'].map((relativePath) => ({ relativePath, content: 'body' }));
    (backup as Record<string, unknown>)[key] = entries;

    await makeProvider(pagesDir, requiredDir).restore(backup as never);

    await expectNothingEscaped();
    const root = key === 'pages' ? pagesDir : requiredDir;
    expect(await fs.readFile(path.join(root, 'valid.md'), 'utf8')).toBe('body');

    const logged = vi.mocked(logger.error).mock.calls.map((c) => String(c[0]));
    for (const unsafe of UNSAFE) {
      expect(logged.some((m) => m.includes('Failed to restore') && m.includes(unsafe))).toBe(true);
    }
    expect(await fs.readdir(root)).toEqual(['valid.md']);
  });
});
