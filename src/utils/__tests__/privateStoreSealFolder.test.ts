/**
 * Sealing a shared folder in place with the folder's own key (#3100, epic
 * #3064; approach approved by @guswillecke on #3100).
 *
 * A shared folder's key is made before its files, so the seal takes the key as
 * given and writes a `store.json` with no `dekWrap` (the key lives in the
 * shared-folders keys file). It reuses #3089's staging-and-swap: every file is
 * written into a sibling `.sealing-*` folder, `store.json` last, then the two
 * folders are swapped by rename. Beyond a vault's seal:
 *
 * - a file that already opens with the folder key is copied as it is, never
 *   sealed twice; one sealed with another key refuses the whole folder;
 * - the folder is scanned before the copy and again before the swap, and an
 *   added, changed or deleted file stops the seal with nothing changed;
 * - a write through the store I/O while the seal runs is refused, so it is
 *   never lost;
 * - a folder with a key but a missing or `encrypt: false` `store.json` is
 *   sealed even with no plaintext files; one whose `store.json` cannot be
 *   read is refused;
 * - the start-up sweep never deletes the only copy: a `.pre-seal-*` folder is
 *   removed only when the folder it came from is there, and put back when not.
 *
 * Real files under a per-test mkdtemp folder, removed afterwards.
 */

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { randomBytes } from 'crypto';
import { isSealedBytes, openBytes, sealBytes } from '../privateStoreCrypto';
import {
  plaintextFilesIn,
  sealFolderInPlace,
  sweepSealLeftovers
} from '../privateStoreDoor';
import { storeFileIO } from '../privateStoreFiles';
import {
  SHARED_FOLDER_OWNER,
  privateStoreRoot,
  privateUserDir,
  resolvePrivateStoreLayout,
  storeMetaPath
} from '../privateStorePath';

const layout = resolvePrivateStoreLayout({});
const FOLDER = 'finance';

const PLAIN_FILES: Record<string, string> = {
  'u1.md': '---\ntitle: Budget\nuuid: u1\n---\nthe budget\n',
  'u2.md': '---\ntitle: Salaries\nuuid: u2\n---\nthe salaries\n',
  'pages-index.json': '{"u1":{"title":"Budget"},"u2":{"title":"Salaries"}}',
  'versions/u1/v1.md': 'first draft of the budget',
  'attachments/a1.bin': 'attachment bytes'
};

async function filesOf(root: string): Promise<Record<string, Buffer>> {
  const out: Record<string, Buffer> = {};
  for (const ent of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
    if (!ent.isFile()) continue;
    const full = path.join(ent.parentPath, ent.name);
    out[path.relative(root, full)] = await fs.readFile(full);
  }
  return out;
}

describe('sealFolderInPlace (#3100)', () => {
  let pagesDir: string;
  let root: string;
  let folderKey: Buffer;
  beforeEach(async () => {
    pagesDir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'seal-folder-')), 'pages');
    root = privateStoreRoot(pagesDir, SHARED_FOLDER_OWNER, FOLDER, layout);
    folderKey = randomBytes(32);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.remove(path.dirname(pagesDir));
  });

  const writePlain = async (files: Record<string, string> = PLAIN_FILES): Promise<void> => {
    for (const [rel, text] of Object.entries(files)) {
      await fs.ensureDir(path.dirname(path.join(root, rel)));
      await fs.writeFile(path.join(root, rel), text);
    }
  };
  const meta = (record?: unknown): Promise<void> => (record === undefined
    ? Promise.resolve()
    : fs.writeFile(storeMetaPath(pagesDir, SHARED_FOLDER_OWNER, FOLDER, layout), typeof record === 'string' ? record : JSON.stringify(record)));
  const seal = () => sealFolderInPlace({ pagesDirectory: pagesDir, owner: SHARED_FOLDER_OWNER, store: FOLDER, dek: folderKey, layout });
  const beside = async (): Promise<string[]> => (await fs.readdir(privateUserDir(pagesDir, SHARED_FOLDER_OWNER, layout))).sort();

  test('a part-sealed folder ends fully sealed: plaintext files sealed, a file already sealed with the folder key copied byte for byte', async () => {
    await writePlain();
    const already = sealBytes(folderKey, Buffer.from('already sealed under the folder key'));
    await fs.writeFile(path.join(root, 'u3.md'), already);
    await meta({ kind: 'shared-folder', encrypt: false, created: '2026-01-02T00:00:00.000Z' });

    const { files, kept } = await seal();

    expect(files).toBe(Object.keys(PLAIN_FILES).length);
    expect(kept).toBe(1);
    const onDisk = await filesOf(root);
    expect(Object.keys(onDisk).sort()).toEqual([...Object.keys(PLAIN_FILES), 'u3.md', 'store.json'].sort());
    for (const [rel, text] of Object.entries(PLAIN_FILES)) {
      expect(isSealedBytes(onDisk[rel])).toBe(true);
      expect(onDisk[rel].includes(Buffer.from('budget'))).toBe(false);
      expect(openBytes(folderKey, onDisk[rel]).toString('utf8')).toBe(text);
    }
    // Not omitted, not sealed twice: the same ciphertext bytes.
    expect(onDisk['u3.md'].equals(already)).toBe(true);
    expect(await beside()).toEqual([FOLDER]);
  });

  test('store.json says shared-folder and encrypt: true, keeps the old created date, and carries no dekWrap', async () => {
    await writePlain();
    await meta({ kind: 'shared-folder', encrypt: false, created: '2026-01-02T00:00:00.000Z' });
    await seal();
    expect(await fs.readJson(storeMetaPath(pagesDir, SHARED_FOLDER_OWNER, FOLDER, layout)))
      .toEqual({ kind: 'shared-folder', encrypt: true, created: '2026-01-02T00:00:00.000Z' });
  });

  test('a folder with no store.json and no files is sealed: store.json is written with a new created date', async () => {
    await fs.ensureDir(root);
    const now = new Date('2026-12-26T12:00:00.000Z');
    await sealFolderInPlace({ pagesDirectory: pagesDir, owner: SHARED_FOLDER_OWNER, store: FOLDER, dek: folderKey, layout, now });
    expect(await fs.readJson(storeMetaPath(pagesDir, SHARED_FOLDER_OWNER, FOLDER, layout)))
      .toEqual({ kind: 'shared-folder', encrypt: true, created: now.toISOString() });
  });

  test('a store.json that cannot be read is refused with a plain message, and the folder is left exactly as it was', async () => {
    await writePlain();
    await meta('{ not json');
    const before = await filesOf(root);
    await expect(seal()).rejects.toThrow(/cannot be read/);
    expect(await filesOf(root)).toEqual(before);
    expect(await beside()).toEqual([FOLDER]);
  });

  test('a file sealed with another key refuses the whole folder, naming the file, and nothing changes', async () => {
    await writePlain();
    await fs.writeFile(path.join(root, 'u3.md'), sealBytes(randomBytes(32), Buffer.from('someone else\'s key')));
    const before = await filesOf(root);
    await expect(seal()).rejects.toThrow(/u3\.md.*nothing was changed/);
    expect(await filesOf(root)).toEqual(before);
    expect(await beside()).toEqual([FOLDER]);
  });

  test('a failure at the swap puts the original folder back whole', async () => {
    await writePlain();
    await meta({ kind: 'shared-folder', encrypt: false });
    const before = await filesOf(root);
    const realRename = fs.rename;
    vi.spyOn(fs, 'rename').mockImplementation(((from: string, to: string) => {
      if (String(from).includes('.sealing-')) return Promise.reject(new Error('rename failed'));
      return (realRename as (a: string, b: string) => Promise<void>)(from, to);
    }));
    await expect(seal()).rejects.toThrow('rename failed');
    vi.restoreAllMocks();
    expect(await filesOf(root)).toEqual(before);
    expect(await beside()).toEqual([FOLDER]);
  });

  test('two seals of one folder at once: one wins, the other is refused', async () => {
    await writePlain();
    const results = await Promise.allSettled([seal(), seal()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(lost).toHaveLength(1);
    expect(String(lost[0].reason)).toMatch(/already being encrypted/);
    expect(await beside()).toEqual([FOLDER]);
  });

  describe('the scan before the swap sees every kind of change', () => {
    /** Run `change` once the copy has read its first file, so it lands between the copy and the swap. */
    const changeDuringCopy = (change: () => Promise<void>): void => {
      const realReadFile = fs.readFile;
      let done = false;
      vi.spyOn(fs, 'readFile').mockImplementation((async (file: string, ...rest: unknown[]) => {
        const out = await (realReadFile as (...a: unknown[]) => Promise<unknown>)(file, ...rest);
        if (!done && String(file).endsWith('u2.md')) {
          done = true;
          await change();
        }
        return out;
      }) as never);
    };

    test.each([
      ['a file added', async () => { await fs.writeFile(path.join(root, 'late.md'), 'written during the seal'); }],
      ['a file changed in size', async () => { await fs.writeFile(path.join(root, 'versions/u1/v1.md'), 'a much longer draft than the first one'); }],
      ['a file changed with the same size, only its time', async () => { await fs.utimes(path.join(root, 'attachments/a1.bin'), new Date(), new Date(Date.now() + 5000)); }],
      ['a file deleted', async () => { await fs.remove(path.join(root, 'attachments/a1.bin')); }]
    ])('%s stops the seal with nothing changed', async (_what, change) => {
      await writePlain();
      await meta({ kind: 'shared-folder', encrypt: false });
      changeDuringCopy(change);
      await expect(seal()).rejects.toThrow(/changed while it was being encrypted/);
      vi.restoreAllMocks();
      const left = await filesOf(root);
      expect(Object.values(left).some((b) => isSealedBytes(b))).toBe(false);
      expect(await beside()).toEqual([FOLDER]);
    });
  });

  test('a write through the store I/O while the seal runs is refused, so it is never lost; reads still work', async () => {
    await writePlain();
    await meta({ kind: 'shared-folder', encrypt: false });
    const realReadFile = fs.readFile;
    let refused: unknown;
    let read: string | undefined;
    vi.spyOn(fs, 'readFile').mockImplementation((async (file: string, ...rest: unknown[]) => {
      const out = await (realReadFile as (...a: unknown[]) => Promise<unknown>)(file, ...rest);
      if (String(file).endsWith('u2.md') && refused === undefined) {
        refused = null;
        const io = await storeFileIO(undefined, { pagesDirectory: pagesDir, owner: SHARED_FOLDER_OWNER, store: FOLDER, layout });
        read = await io.readText(path.join(root, 'u1.md'));
        refused = await io.writeText(path.join(root, 'u9.md'), 'late').catch((e: unknown) => e);
      }
      return out;
    }) as never);
    await seal();
    vi.restoreAllMocks();
    expect(String(refused)).toMatch(/being encrypted, try again in a minute/);
    expect(read).toBe(PLAIN_FILES['u1.md']);
    expect(await fs.pathExists(path.join(root, 'u9.md'))).toBe(false);
  });

  test('when a seal is refused, writes are allowed again: the folder is not left locked', async () => {
    await writePlain();
    await meta({ kind: 'shared-folder', encrypt: false });
    await fs.writeFile(path.join(root, 'u3.md'), sealBytes(randomBytes(32), Buffer.from('another key')));
    await expect(seal()).rejects.toThrow(/u3\.md/);
    const io = await storeFileIO(undefined, { pagesDirectory: pagesDir, owner: SHARED_FOLDER_OWNER, store: FOLDER, layout });
    await expect(io.writeText(path.join(root, 'u9.md'), 'now allowed')).resolves.toBeUndefined();
  });
});

describe('plaintextFilesIn (#3100)', () => {
  let dir: string;
  beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'plaintext-in-')); });
  afterEach(async () => { await fs.remove(dir); });

  test('counts the files that are not sealed bytes, and where they are; store.json and empty files are not counted', async () => {
    const dek = randomBytes(32);
    await fs.outputFile(path.join(dir, 'store.json'), '{}');
    await fs.outputFile(path.join(dir, 'sealed.md'), sealBytes(dek, Buffer.from('x')));
    await fs.outputFile(path.join(dir, 'plain.md'), 'in the clear');
    await fs.outputFile(path.join(dir, 'versions/u1/v1.md'), 'in the clear');
    await fs.outputFile(path.join(dir, 'empty.md'), '');
    expect(await plaintextFilesIn(dir, layout)).toEqual({ files: 2, areas: ['.', 'versions'] });
  });

  test('a folder that is not there holds none', async () => {
    expect(await plaintextFilesIn(path.join(dir, 'missing'), layout)).toEqual({ files: 0, areas: [] });
  });
});

describe('sweepSealLeftovers (#3100): a crash never costs the only copy', () => {
  let pagesDir: string;
  let owners: string;
  beforeEach(async () => {
    pagesDir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'seal-sweep-')), 'pages');
    owners = privateUserDir(pagesDir, SHARED_FOLDER_OWNER, layout);
    await fs.ensureDir(owners);
  });
  afterEach(async () => { await fs.remove(path.dirname(pagesDir)); });

  const put = (name: string, text: string) => fs.outputFile(path.join(owners, name, 'u1.md'), text);

  test('a stale .pre-seal-* is deleted when the folder it came from is there', async () => {
    await put(FOLDER, 'sealed copy now in place');
    await put(`${FOLDER}.pre-seal-1-2-aabbccdd`, 'old plaintext');
    const out = await sweepSealLeftovers(pagesDir, layout);
    expect(await beside(owners)).toEqual([FOLDER]);
    expect(await fs.readFile(path.join(owners, FOLDER, 'u1.md'), 'utf8')).toBe('sealed copy now in place');
    expect(out.removed).toHaveLength(1);
  });

  test('a .pre-seal-* is put back when the folder is missing (a crash between the two renames): the only copy survives', async () => {
    await put(`${FOLDER}.pre-seal-1-2-aabbccdd`, 'the only copy');
    await put(`${FOLDER}.sealing-1-2-aabbccdd`, 'half-written staging');
    const out = await sweepSealLeftovers(pagesDir, layout);
    expect(await beside(owners)).toEqual([FOLDER]);
    expect(await fs.readFile(path.join(owners, FOLDER, 'u1.md'), 'utf8')).toBe('the only copy');
    expect(out.restored).toEqual([FOLDER]);
  });

  test('a stale .sealing-* is removed whether or not the folder is there', async () => {
    await put(FOLDER, 'live');
    await put(`${FOLDER}.sealing-1-2-aabbccdd`, 'staging');
    await put(`other.sealing-1-2-aabbccdd`, 'staging of a folder that is gone');
    await sweepSealLeftovers(pagesDir, layout);
    expect(await beside(owners)).toEqual([FOLDER]);
  });

  test('with two leftovers and no folder, the newest is put back and the older one is then deleted', async () => {
    await put(`${FOLDER}.pre-seal-1-1000-aabbccdd`, 'older');
    await put(`${FOLDER}.pre-seal-1-2000-aabbccdd`, 'newer');
    await sweepSealLeftovers(pagesDir, layout);
    expect(await beside(owners)).toEqual([FOLDER]);
    expect(await fs.readFile(path.join(owners, FOLDER, 'u1.md'), 'utf8')).toBe('newer');
  });

  test('folders that are not seal leftovers are never touched', async () => {
    await put(FOLDER, 'live');
    await put('plain-folder', 'live too');
    await sweepSealLeftovers(pagesDir, layout);
    expect(await beside(owners)).toEqual([FOLDER, 'plain-folder']);
  });

  test('a site with no private folder sweeps nothing and does not throw', async () => {
    await fs.remove(owners);
    await expect(sweepSealLeftovers(pagesDir, layout)).resolves.toEqual({ removed: [], restored: [] });
  });
});

async function beside(dir: string): Promise<string[]> {
  return (await fs.readdir(dir)).sort();
}
