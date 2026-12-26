/**
 * Sealing an existing plaintext vault in place, from its door (#3089, epic #3064).
 *
 * A vault whose files were written in the clear (a plain kind, a sealed kind
 * whose door was never opened, or a `store.json` that is not sealed) is sealed
 * where it stands: every file is copied, sealed with a new DEK, into a sibling
 * staging folder, `store.json` is written last, and the two folders are swapped
 * with renames. Nothing is lost if any step fails.
 */

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import {
  TEST_PRIVATE_STORE_KDF,
  createUserKeys,
  isSealedBytes,
  openBytes,
  sealBytes,
  unwrapDek
} from '../privateStoreCrypto';
import { commitStoreCopy, listVaultStatuses, sealStoreInPlace, vaultCanBeSealed } from '../privateStoreDoor';
import { readVaultSealState } from '../privateStoreMeta';
import {
  privateStoreRoot,
  privateUserDir,
  privateUserKeysPath,
  resolvePrivateStoreLayout,
  storeMetaPath
} from '../privateStorePath';
import { listStoreIds } from '../privateStoreTakeout';

const layout = resolvePrivateStoreLayout({ sealedVaults: ['vault'] });

/** A vault's files, by path relative to its root, as they are on disk. */
async function filesOf(root: string): Promise<Record<string, Buffer>> {
  const out: Record<string, Buffer> = {};
  for (const ent of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
    if (!ent.isFile()) continue;
    const full = path.join(ent.parentPath, ent.name);
    out[path.relative(root, full)] = await fs.readFile(full);
  }
  return out;
}

/** Pages, history, an attachment and indexes, in the clear, as an old vault holds them. */
const PLAIN_FILES: Record<string, string> = {
  'u1.md': '---\ntitle: MollySecretDiary\nuuid: u1\n---\nsecret body\n',
  'u2.md': '---\ntitle: Secret-Test-File\nuuid: u2\n---\nanother secret\n',
  'pages-index.json': '{"u1":{"title":"MollySecretDiary"},"u2":{"title":"Secret-Test-File"}}',
  'versions/u1/v1.md': 'first draft of the secret',
  'attachments/a1.bin': 'binary-ish attachment bytes',
  'comments/u1/c1.json': '{"text":"a private comment"}'
};

async function plainVault(pagesDir: string, owner: string, store: string, storeJson?: Record<string, unknown>): Promise<string> {
  const root = privateStoreRoot(pagesDir, owner, store, layout);
  for (const [rel, text] of Object.entries(PLAIN_FILES)) {
    await fs.ensureDir(path.dirname(path.join(root, rel)));
    await fs.writeFile(path.join(root, rel), text);
  }
  if (storeJson) await fs.writeJson(storeMetaPath(pagesDir, owner, store, layout), storeJson);
  return root;
}

describe('sealStoreInPlace (#3089)', () => {
  let pagesDir: string;
  beforeEach(async () => {
    pagesDir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'seal-in-place-')), 'pages');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.remove(path.dirname(pagesDir));
  });

  const keys = () => createUserKeys('pw', { kdf: TEST_PRIVATE_STORE_KDF });

  test('seals a plain vault with files and sub-folders: store.json is sealed with a dekWrap, and every file opens with its DEK', async () => {
    const root = await plainVault(pagesDir, 'molly', 'default', { kind: 'default', encrypt: false, created: '2026-01-02T00:00:00.000Z' });
    const k = await keys();

    const { dek } = await sealStoreInPlace({ pagesDirectory: pagesDir, username: 'molly', store: 'default', kek: k.kek, layout });

    const meta = await fs.readJson(storeMetaPath(pagesDir, 'molly', 'default', layout));
    expect(meta).toMatchObject({ kind: 'default', encrypt: true, created: '2026-01-02T00:00:00.000Z' });
    expect(unwrapDek(k.kek, meta).equals(dek)).toBe(true);
    expect((await readVaultSealState(pagesDir, 'molly', 'default', layout)).state).toBe('sealed');

    const onDisk = await filesOf(root);
    expect(Object.keys(onDisk).sort()).toEqual([...Object.keys(PLAIN_FILES), 'store.json'].sort());
    for (const [rel, text] of Object.entries(PLAIN_FILES)) {
      expect(isSealedBytes(onDisk[rel])).toBe(true);
      expect(onDisk[rel].includes(Buffer.from('secret'))).toBe(false);
      expect(openBytes(dek, onDisk[rel]).toString('utf8')).toBe(text);
    }
    // Neither the staging folder nor the pre-seal copy is left beside the vault.
    expect((await fs.readdir(privateUserDir(pagesDir, 'molly', layout))).sort()).toEqual(['default']);
  });

  test('a sealed kind whose door was never opened: the new key is written, then the vault is sealed', async () => {
    const root = await plainVault(pagesDir, 'molly', 'vault');
    expect((await readVaultSealState(pagesDir, 'molly', 'vault', layout)).state).toBe('unopened');
    const k = await keys();

    const { dek } = await sealStoreInPlace({ pagesDirectory: pagesDir, username: 'molly', store: 'vault', kek: k.kek, newEnvelope: k.envelope, layout });

    expect(await fs.readJson(privateUserKeysPath(pagesDir, 'molly', layout))).toEqual(k.envelope);
    expect((await readVaultSealState(pagesDir, 'molly', 'vault', layout)).state).toBe('sealed');
    expect(openBytes(dek, await fs.readFile(path.join(root, 'u1.md'))).toString('utf8')).toBe(PLAIN_FILES['u1.md']);
  });

  test('a sealed kind whose store.json is not sealed (mismatch) is sealed, and its store.json replaced', async () => {
    await plainVault(pagesDir, 'molly', 'vault', { kind: 'vault', encrypt: false, created: '2026-01-02T00:00:00.000Z' });
    expect((await readVaultSealState(pagesDir, 'molly', 'vault', layout)).state).toBe('mismatch');
    const k = await keys();

    await sealStoreInPlace({ pagesDirectory: pagesDir, username: 'molly', store: 'vault', kek: k.kek, layout });

    expect((await readVaultSealState(pagesDir, 'molly', 'vault', layout)).state).toBe('sealed');
  });

  test('a failure while copying leaves the original vault whole, no staging folder, and no key made for it', async () => {
    const root = await plainVault(pagesDir, 'molly', 'vault');
    const before = await filesOf(root);
    const k = await keys();
    const realReadFile = fs.readFile;
    vi.spyOn(fs, 'readFile').mockImplementation(((file: string, ...rest: unknown[]) => {
      if (String(file).endsWith(`attachments${path.sep}a1.bin`)) return Promise.reject(new Error('disk read failed'));
      return (realReadFile as (...a: unknown[]) => unknown)(file, ...rest);
    }));

    await expect(sealStoreInPlace({ pagesDirectory: pagesDir, username: 'molly', store: 'vault', kek: k.kek, newEnvelope: k.envelope, layout }))
      .rejects.toThrow('disk read failed');
    vi.restoreAllMocks();

    expect(await filesOf(root)).toEqual(before);
    expect((await readVaultSealState(pagesDir, 'molly', 'vault', layout)).state).toBe('unopened');
    expect(await fs.pathExists(privateUserKeysPath(pagesDir, 'molly', layout))).toBe(false);
    expect((await fs.readdir(privateUserDir(pagesDir, 'molly', layout))).sort()).toEqual(['vault']);
  });

  test('when the sealed copy cannot be moved into place, the original is put back whole', async () => {
    const root = await plainVault(pagesDir, 'molly', 'default', { kind: 'default', encrypt: false });
    const before = await filesOf(root);
    const k = await keys();
    const realRename = fs.rename;
    vi.spyOn(fs, 'rename').mockImplementation(((from: string, to: string) => {
      if (String(from).includes('.sealing-')) return Promise.reject(new Error('rename failed'));
      return (realRename as (a: string, b: string) => Promise<void>)(from, to);
    }));

    await expect(sealStoreInPlace({ pagesDirectory: pagesDir, username: 'molly', store: 'default', kek: k.kek, layout }))
      .rejects.toThrow('rename failed');
    vi.restoreAllMocks();

    expect(await filesOf(root)).toEqual(before);
    expect((await readVaultSealState(pagesDir, 'molly', 'default', layout)).state).toBe('plain');
    expect((await fs.readdir(privateUserDir(pagesDir, 'molly', layout))).sort()).toEqual(['default']);
  });

  test('a vault that is already sealed is refused and left exactly as it was', async () => {
    const k = await keys();
    await commitStoreCopy({ pagesDirectory: pagesDir, username: 'molly', kind: { id: 'vault', owner: 'admin', encrypt: true }, kek: k.kek, newEnvelope: k.envelope, layout });
    const root = privateStoreRoot(pagesDir, 'molly', 'vault', layout);
    const before = await filesOf(root);

    await expect(sealStoreInPlace({ pagesDirectory: pagesDir, username: 'molly', store: 'vault', kek: k.kek, layout }))
      .rejects.toThrow(/already encrypted/);
    expect(await filesOf(root)).toEqual(before);
    expect(await vaultCanBeSealed(pagesDir, 'molly', 'vault', layout)).toBe(false);
  });

  test('two seals of one vault at once: one seals it, the other is refused, and every file is sealed once with the winner\'s DEK', async () => {
    const root = await plainVault(pagesDir, 'molly', 'default', { kind: 'default', encrypt: false });
    const k = await keys();
    const call = () => sealStoreInPlace({ pagesDirectory: pagesDir, username: 'molly', store: 'default', kek: k.kek, layout });

    const results = await Promise.allSettled([call(), call()]);
    const won = results.filter((r): r is PromiseFulfilledResult<{ dek: Buffer; files: number }> => r.status === 'fulfilled');
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(String(lost[0].reason)).toMatch(/already being encrypted/);

    const dek = won[0].value.dek;
    for (const [rel, text] of Object.entries(PLAIN_FILES)) {
      const bytes = await fs.readFile(path.join(root, rel));
      expect(isSealedBytes(bytes)).toBe(true);
      expect(openBytes(dek, bytes).toString('utf8')).toBe(text);
    }
    expect((await fs.readdir(privateUserDir(pagesDir, 'molly', layout))).sort()).toEqual(['default']);
  });

  test('once a seal ends, refused or not, the vault can be sealed again', async () => {
    await plainVault(pagesDir, 'molly', 'default', { kind: 'default', encrypt: false });
    const k = await keys();
    const realRename = fs.rename;
    vi.spyOn(fs, 'rename').mockImplementationOnce((() => Promise.reject(new Error('rename failed'))) as never);
    await expect(sealStoreInPlace({ pagesDirectory: pagesDir, username: 'molly', store: 'default', kek: k.kek, layout }))
      .rejects.toThrow('rename failed');
    vi.mocked(fs.rename).mockImplementation(realRename as never);

    await expect(sealStoreInPlace({ pagesDirectory: pagesDir, username: 'molly', store: 'default', kek: k.kek, layout }))
      .resolves.toMatchObject({ files: Object.keys(PLAIN_FILES).length });
  });

  test('the staging and pre-seal folder names carry a random part, so two seals in the same millisecond never share one', async () => {
    await plainVault(pagesDir, 'molly', 'default', { kind: 'default', encrypt: false });
    const k = await keys();
    const realRename = fs.rename;
    const moved: string[] = [];
    vi.spyOn(fs, 'rename').mockImplementation(((from: string, to: string) => {
      moved.push(path.basename(String(from)), path.basename(String(to)));
      return (realRename as (a: string, b: string) => Promise<void>)(from, to);
    }));
    await sealStoreInPlace({ pagesDirectory: pagesDir, username: 'molly', store: 'default', kek: k.kek, layout });

    expect(moved.find((n) => n.includes('.sealing-'))).toMatch(/^default\.sealing-\d+-\d+-[0-9a-f]{8}$/);
    expect(moved.find((n) => n.includes('.pre-seal-'))).toMatch(/^default\.pre-seal-\d+-\d+-[0-9a-f]{8}$/);
  });

  test('a vault with a file that is already sealed is refused and left exactly as it was, so nothing is sealed twice', async () => {
    const root = await plainVault(pagesDir, 'molly', 'default');
    const k = await keys();
    const other = unwrapDek(k.kek, (await import('../privateStoreCrypto')).createEncryptedStore(k.kek));
    await fs.writeFile(path.join(root, 'u3.md'), sealBytes(other, Buffer.from('sealed under another key')));
    const before = await filesOf(root);

    await expect(sealStoreInPlace({ pagesDirectory: pagesDir, username: 'molly', store: 'default', kek: k.kek, layout }))
      .rejects.toThrow(/u3\.md is already encrypted/);
    expect(await filesOf(root)).toEqual(before);
    expect((await fs.readdir(privateUserDir(pagesDir, 'molly', layout))).sort()).toEqual(['default']);
  });

  test('a vault with nothing in it cannot be sealed in place; one with files can', async () => {
    expect(await vaultCanBeSealed(pagesDir, 'molly', 'vault', layout)).toBe(false);
    await plainVault(pagesDir, 'molly', 'vault');
    expect(await vaultCanBeSealed(pagesDir, 'molly', 'vault', layout)).toBe(true);
  });
});

describe('vault scans skip a seal in progress (#3089)', () => {
  let pagesDir: string;
  beforeEach(async () => {
    pagesDir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'seal-scan-')), 'pages');
    await plainVault(pagesDir, 'molly', 'default', { kind: 'default', encrypt: false });
    await plainVault(pagesDir, 'molly', 'vault');
    await plainVault(pagesDir, 'bob', 'default', { kind: 'default', encrypt: false });
    // What a seal leaves beside a vault while it runs, or after a crash.
    await fs.ensureDir(`${privateStoreRoot(pagesDir, 'molly', 'default', layout)}.sealing-123-456`);
    await fs.ensureDir(`${privateStoreRoot(pagesDir, 'molly', 'default', layout)}.pre-seal-123-456`);
  });
  afterEach(async () => { await fs.remove(path.dirname(pagesDir)); });

  test('a user\'s vault list never names a .sealing- or .pre-seal- folder', async () => {
    expect((await listStoreIds(pagesDir, 'molly', layout)).sort()).toEqual(['default', 'vault']);
  });

  test('every user\'s vaults, with their seal state, for the admin list', async () => {
    expect(await listVaultStatuses(pagesDir, layout)).toEqual([
      { owner: 'bob', vault: 'default', state: 'plain' },
      { owner: 'molly', vault: 'default', state: 'plain' },
      { owner: 'molly', vault: 'vault', state: 'unopened' }
    ]);
  });
});
