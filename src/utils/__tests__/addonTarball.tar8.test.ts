/**
 * #2632 — an add-on's tarball read and unpacked with tar 8, against `addon.tgz`,
 * which tar 7 wrote from `fixtureTree()` under npm's `package/` folder. A file
 * of zero blocks and an empty file sit in it so a read that stops at the first
 * null block comes back short.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { folderMatches, readTarball, unpackTarball } from '../addonTarball';
import { fixtureTree } from './__fixtures__/tarFixtureTree';

const tgzPath = path.join(__dirname, '__fixtures__', 'addon.tgz');
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-addon-tarball-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('readTarball (#2632)', () => {
  test('a tar 7 tarball gives every file, byte for byte', async () => {
    const files = await readTarball(fs.readFileSync(tgzPath), 10 * 1024 * 1024);
    const expected = fixtureTree();
    expect([...files.keys()].sort()).toEqual(Object.keys(expected).sort());
    for (const [rel, bytes] of Object.entries(expected)) expect(files.get(rel)?.equals(bytes)).toBe(true);
  });

  test('a tarball that unpacks past the cap is refused', async () => {
    await expect(readTarball(fs.readFileSync(tgzPath), 1000)).rejects.toThrow(/unpacks to more than 1000 bytes/);
  });

  test('bytes that are not a tarball are refused', async () => {
    await expect(readTarball(Buffer.from('not a tarball at all'), 1024)).rejects.toThrow(/tarball refused/);
  });
});

describe('unpackTarball (#2632)', () => {
  test('a tar 7 tarball unpacks to exactly the files it read', async () => {
    const target = path.join(dir, 'addon');
    await unpackTarball(tgzPath, target);
    const files = await readTarball(fs.readFileSync(tgzPath), 10 * 1024 * 1024);
    expect(await folderMatches(target, files)).toBe(true);
  });
});
