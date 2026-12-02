/**
 * #2632 — the tree archive written and read with tar 8, against `site.tar`,
 * which tar 7 wrote from `fixtureTree()`. The encrypted cases go through the
 * `into(sink)` path: the archive is decrypted as a stream into the extract or
 * the listing. The fixture is over 64 KiB, so an encrypted copy of it streams;
 * the tree built here is small enough to be decrypted whole.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { randomBytes } from 'node:crypto';
import { encryptStream } from '../backupCrypto';
import { extractTreeArchive, listTreeArchive, writeTreeArchive } from '../treeArchive';
import { fixtureTree } from './__fixtures__/tarFixtureTree';

const fixtureTar = path.join(__dirname, '__fixtures__', 'site.tar');
let dir: string;
let key: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-tree-tar8-'));
  key = randomBytes(32).toString('hex');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeTree(root: string): void {
  for (const [rel, bytes] of Object.entries(fixtureTree())) {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, bytes);
  }
}

function readTree(root: string): Record<string, Buffer> {
  const out: Record<string, Buffer> = {};
  const walk = (rel: string): void => {
    for (const d of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const p = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) walk(p);
      else out[p] = fs.readFileSync(path.join(root, p));
    }
  };
  walk('');
  return out;
}

async function listed(archive: string, backupKey?: string): Promise<string[]> {
  const seen: string[] = [];
  await listTreeArchive(archive, (e) => seen.push(`${e.type} ${e.path.replace(/\/$/, '')}`), { backupKey });
  return seen.sort();
}

async function encryptedCopy(plain: string, to: string): Promise<void> {
  await pipeline(fs.createReadStream(plain), encryptStream(key), fs.createWriteStream(to));
}

function expectTree(dest: string): void {
  const expected = fixtureTree();
  const got = readTree(dest);
  expect(Object.keys(got).sort()).toEqual(Object.keys(expected).sort());
  for (const [rel, bytes] of Object.entries(expected)) expect(got[rel].equals(bytes)).toBe(true);
}

describe('a tar 7 archive read with tar 8 (#2632)', () => {
  test('plain: every file comes back, past the zero blocks, byte for byte', async () => {
    const dest = path.join(dir, 'dest');
    const outcome = await extractTreeArchive(fixtureTar, dest);
    expect(outcome.files).toBe(Object.keys(fixtureTree()).length);
    expectTree(dest);
  });

  test('encrypted, streamed through into(sink): the same files come back', async () => {
    const enc = path.join(dir, 'site.tar.enc');
    await encryptedCopy(fixtureTar, enc);
    expect(fs.statSync(enc).size).toBeGreaterThan(64 * 1024);
    const dest = path.join(dir, 'dest');
    await extractTreeArchive(enc, dest, { backupKey: key });
    expectTree(dest);
    expect(await listed(enc, key)).toEqual(await listed(fixtureTar));
  });
});

describe('an archive written with tar 8 (#2632)', () => {
  test('plain: lists the entries tar 7 wrote, and restores them', async () => {
    const src = path.join(dir, 'src');
    writeTree(src);
    const archive = path.join(dir, 'out.tar');
    expect(await writeTreeArchive(archive, src)).toMatchObject({ files: Object.keys(fixtureTree()).length, skipped: [], vanished: [] });
    expect(await listed(archive)).toEqual(await listed(fixtureTar));
    const dest = path.join(dir, 'dest');
    await extractTreeArchive(archive, dest);
    expectTree(dest);
  });

  test('encrypted (streamed, over 64 KiB): written and restored, and lists as tar 7 did', async () => {
    const src = path.join(dir, 'src');
    writeTree(src);
    const archive = path.join(dir, 'out.tar.enc');
    await writeTreeArchive(archive, src, { backupKey: key });
    expect(fs.statSync(archive).size).toBeGreaterThan(64 * 1024);
    expect(await listed(archive, key)).toEqual(await listed(fixtureTar));
    const dest = path.join(dir, 'dest');
    await extractTreeArchive(archive, dest, { backupKey: key });
    expectTree(dest);
  });

  test('encrypted (small, decrypted whole): written and restored', async () => {
    const src = path.join(dir, 'src');
    fs.mkdirSync(path.join(src, 'a'), { recursive: true });
    fs.writeFileSync(path.join(src, 'a', 'x.bin'), Buffer.from([0, 1, 2, 255]));
    fs.writeFileSync(path.join(src, 'zeros.bin'), Buffer.alloc(1536));
    fs.writeFileSync(path.join(src, 'z.txt'), 'after zeros');
    const archive = path.join(dir, 'small.tar.enc');
    await writeTreeArchive(archive, src, { backupKey: key });
    expect(fs.statSync(archive).size).toBeLessThanOrEqual(64 * 1024);
    const dest = path.join(dir, 'dest');
    expect(await extractTreeArchive(archive, dest, { backupKey: key })).toEqual({ files: 3, bytes: 4 + 1536 + 11 });
    expect(fs.readFileSync(path.join(dest, 'z.txt'), 'utf8')).toBe('after zeros');
  });

  test('a file replaced between lstat and open fails the archive, not an archive without it', async () => {
    const src = path.join(dir, 'src');
    fs.mkdirSync(src);
    fs.writeFileSync(path.join(src, 'a.txt'), 'old');
    fs.writeFileSync(path.join(src, 'b.txt'), 'b');
    let replaced = false;
    let seen = 0;
    // The listing calls `exclude` on `a.txt` first; tar calls it again after the lstat and before it opens the file, the window a rename-over (writeFileAtomic) lands in.
    const exclude = (rel: string): boolean => {
      if (rel === 'a.txt' && ++seen === 2) {
        fs.writeFileSync(path.join(dir, 'a.new'), 'new');
        fs.renameSync(path.join(dir, 'a.new'), path.join(src, 'a.txt'));
        replaced = true;
      }
      return false;
    };
    const archive = path.join(dir, 'out.tar');
    await expect(writeTreeArchive(archive, src, { exclude })).rejects.toThrow(/changed between lstat and open/);
    expect(replaced).toBe(true);
    expect(fs.existsSync(archive)).toBe(false);
  });

  test('a file replaced between lstat and open fails an encrypted archive too', async () => {
    const src = path.join(dir, 'src');
    fs.mkdirSync(src);
    fs.writeFileSync(path.join(src, 'a.txt'), 'old');
    let replaced = false;
    let seen = 0;
    const exclude = (rel: string): boolean => {
      if (rel === 'a.txt' && ++seen === 2) {
        fs.writeFileSync(path.join(dir, 'a.new'), 'new');
        fs.renameSync(path.join(dir, 'a.new'), path.join(src, 'a.txt'));
        replaced = true;
      }
      return false;
    };
    const archive = path.join(dir, 'out.tar.enc');
    await expect(writeTreeArchive(archive, src, { exclude, backupKey: key })).rejects.toThrow(/changed between lstat and open/);
    expect(fs.existsSync(archive)).toBe(false);
  });
});
