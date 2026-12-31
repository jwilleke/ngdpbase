/**
 * #3276, first slice: with `ngdpbase.files.storage=records`, FileManager's
 * `put`, `list`, `get` and `findByName` go through the page path, with the
 * same permission walk as a page (#3274) and `asset-*` action names. A real
 * FileManager over a real PageManager and versioning provider on a temp
 * directory, and the real policy stack.
 *
 * With the flag `legacy` (the default) the old pool answers as before.
 */
vi.unmock('../PageManager');
vi.unmock('../../providers/VersioningFileProvider');
vi.unmock('../../providers/FileSystemProvider');
vi.unmock('../VersioningFileProvider');
vi.unmock('../FileSystemProvider');

import fs from 'fs-extra';
import path from 'path';
import { randomBytes } from 'crypto';
import { recordSite, type RecordSite } from '../../__tests__/__fixtures__/recordSite';
import FileManager from '../FileManager';
import { coreVetting } from '../../test-support/filesDoor';
import { privateUserKeysPath, storeMetaPath } from '../../utils/privateStorePath';
import { TEST_PRIVATE_STORE_KDF, createEncryptedStore, createUserKeys, isSealedBytes, unwrapDek } from '../../utils/privateStoreCrypto';
import { clearUnlockedPrivateStores, setUnlockedDek, unlockPrivateStores } from '../../utils/privateStoreUnlock';
import { FileNameTaken } from '../../utils/sameFileName';
import type { ActorContext } from '../../context/ActorContext';
import type { FilePlace } from '../../types/File';
import { markSubject } from '../../context/coreMint';

const user = (username: string, roles: string[]): ActorContext =>
  (markSubject({ username, roles, isAuthenticated: true, privateStoreHandle: `sid-${username}` })) as never;
const MOLLY = user('molly', ['rd', 'wr', 'up', 'vault-owner']);
const EVE = user('eve', ['rd', 'vault-owner']);
const EVE_NO_UPLOAD = user('eve', ['rd']);
const NOBODY = user('nora', []);
const ANON = markSubject({ username: 'Anonymous', roles: ['anonymous'], isAuthenticated: false }) as never;
const STORE = 'photos';
const PUBLIC: FilePlace = { kind: 'public' };
const MOLLYS: FilePlace = { kind: 'vault', owner: 'molly', vault: STORE };

const pair = (id: string, role: string, verbs: string[]) => ({
  id, name: id, priority: 50, effect: 'allow',
  subjects: [{ type: 'role', value: role }],
  resources: [{ type: 'page', pattern: '*' }],
  actions: verbs.flatMap(v => [`page-${v}`, `asset-${v}`])
});
const POLICIES = [
  pair('r', 'rd', ['read']),
  pair('w', 'wr', ['read', 'edit']),
  { ...pair('u', 'up', ['read']), actions: ['asset-upload'] },
  {
    id: 'vo', name: 'vo', priority: 50, effect: 'allow',
    subjects: [{ type: 'role', value: 'vault-owner' }],
    resources: [{ type: 'vault', pattern: '*' }],
    actions: ['page-read', 'asset-read', 'asset-edit', 'asset-delete', 'asset-upload']
  }
];

const png = (extra = 0): Buffer => Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082', 'hex'),
  randomBytes(extra)
]);
const info = (name: string, bytes: Buffer) => ({ originalName: name, mimeType: 'image/png', size: bytes.length });

describe('FileManager on records (#3276)', () => {
  let site: RecordSite;
  let files: FileManager;
  let storeInPlace: ReturnType<typeof vi.fn>;

  const put = (ctx: ActorContext, place: FilePlace, name: string, bytes = png(16)) =>
    files.put(ctx, place, { bytes, info: info(name, bytes) }, { description: `About ${name}` });

  beforeEach(async () => {
    site = await recordSite(POLICIES);
    storeInPlace = vi.fn(async () => { throw new Error('the old pool was asked'); });
    site.managers.AttachmentManager = {
      syncPageMentions: async () => {},
      mayInVault: async (ctx: ActorContext, _action: string, owner: string) => ctx.username === owner,
      storeInPlace,
      sharedPoolAssetRecords: async () => [],
      readableVaultAssetRecords: async () => [],
      readableFolderAssetRecords: async () => [],
      lockedVaultIds: async () => [],
      heldFilesIn: async () => []
    };
    site.managers.ImportManager = coreVetting;
    site.managers.SharedFolderManager = { mayInFolder: async () => true, folderNames: () => ['finance'], foldersReadableBy: async () => [] };
    site.managers.IdentityManager = { usernameOf: async (_c: unknown, n: string) => n, storedReferenceOf: async (_c: unknown, n: string) => n, identityIdOf: async (_c: unknown, n: string) => `id-${n}` };
    files = new FileManager(site.engine as never);
    site.managers.FileManager = files;
  });

  afterEach(async () => {
    clearUnlockedPrivateStores();
    await site.close();
  });

  const onDisk = async (ext: string): Promise<string[]> => (await fs.readdir(site.pagesDir)).filter(f => f.endsWith(ext));

  describe('put, list, get and findByName in the public place', () => {
    test('a put file is a record plus bytes on the page path, never in the old pool, and no page list shows it', async () => {
      const bytes = png(32);
      const stored = await put(MOLLY, PUBLIC, 'Harbour.png', bytes);
      expect(storeInPlace).not.toHaveBeenCalled();
      expect(await onDisk('.file')).toHaveLength(1);
      expect(await onDisk('.bin')).toHaveLength(1);
      expect(await site.pm.getAllPages()).toEqual([]);
      expect(stored.identifier).toMatch(/^[0-9a-f-]{36}$/);
      const listed = await files.list(EVE);
      expect(listed.map(f => [f.id, f.filename, f.encodingFormat, f.place.kind])).toEqual([[stored.identifier, 'Harbour.png', 'image/png', 'public']]);
      expect(listed[0].contentSize).toBe(bytes.length);
      expect(listed[0].description).toBe('About Harbour.png');
      expect(listed[0].author).toBe('molly');
    });

    test('get and findByName answer a reader the walk allows, by id and by name in NFC', async () => {
      const name = 'Café menu.png';
      const stored = await put(MOLLY, PUBLIC, name);
      expect((await files.get(stored.identifier, EVE))?.filename).toBe(name);
      expect((await files.findByName(name.normalize('NFD'), EVE)).map(f => f.id)).toEqual([stored.identifier]);
      expect(await files.findByName('Other.png', EVE)).toEqual([]);
    });

    test('a reader the walk refuses gets nothing from list, get or findByName, as for a file that is not there', async () => {
      const stored = await put(MOLLY, PUBLIC, 'Lease.png');
      for (const ctx of [NOBODY, ANON]) {
        expect(await files.list(ctx)).toEqual([]);
        expect(await files.get(stored.identifier, ctx)).toBeNull();
        expect(await files.findByName('Lease.png', ctx)).toEqual([]);
      }
      expect(await files.get('11111111-1111-4111-8111-111111111111', EVE)).toBeNull();
    });

    test('put is refused for a caller without asset-upload, and stores nothing', async () => {
      await expect(put(EVE_NO_UPLOAD, PUBLIC, 'x.png')).rejects.toThrow(/Permission denied/);
      expect(await onDisk('.file')).toEqual([]);
      expect(await onDisk('.bin')).toEqual([]);
    });

    test('a second file of a taken name is refused; the same bytes under the same name is the file already held', async () => {
      const bytes = png(8);
      const first = await put(MOLLY, PUBLIC, 'Plan.png', bytes);
      await expect(put(MOLLY, PUBLIC, 'Plan.png', png(9))).rejects.toBeInstanceOf(FileNameTaken);
      const again = await put(MOLLY, PUBLIC, 'Plan.png', bytes);
      expect(again.identifier).toBe(first.identifier);
      expect(await onDisk('.file')).toHaveLength(1);
    });

    test('the same bytes under two names are two records, never deduplicated', async () => {
      const bytes = png(8);
      const a = await put(MOLLY, PUBLIC, 'One.png', bytes);
      const b = await put(MOLLY, PUBLIC, 'Two.png', bytes);
      expect(a.identifier).not.toBe(b.identifier);
      expect(await files.list(EVE)).toHaveLength(2);
    });
  });

  describe('what vetting removed is reported as the old pool reports it (#2149)', () => {
    test('put returns cleaned, and the upload event carries it, when vetting removed metadata', async () => {
      const logAuditEvent = vi.fn().mockResolvedValue('evt');
      site.managers.AuditManager = { logAuditEvent, flushAuditQueue: () => Promise.resolve() };
      site.managers.ImportManager = {
        vetFile: async (...args: Parameters<typeof coreVetting.vetFile>) => ({
          ...(await coreVetting.vetFile(...args)),
          removed: [{ detail: 'EXIF location removed' }, { detail: 'author name removed' }]
        })
      };
      const result = await put(MOLLY, PUBLIC, 'Scrubbed.png');
      expect(result.cleaned).toEqual(['EXIF location removed', 'author name removed']);
      const event = logAuditEvent.mock.calls.map(c => c[0] as { action: string; metadata: Record<string, unknown> }).find(e => e.action === 'asset-upload');
      expect(event?.metadata.cleaned).toEqual(['EXIF location removed', 'author name removed']);
    });

    test('put returns no cleaned when vetting removed nothing', async () => {
      const result = await put(MOLLY, PUBLIC, 'Clean.png');
      expect(result).not.toHaveProperty('cleaned');
    });
  });

  describe("the site's upload limits hold for a record as for the old pool", () => {
    test('an empty file, an oversize file and a type not allowed are each refused, and nothing is stored', async () => {
      const limited = await recordSite(POLICIES, { 'ngdpbase.attachment.maxsize': 4096, 'ngdpbase.attachment.allowedtypes': 'application/pdf' });
      try {
        limited.managers.AttachmentManager = { syncPageMentions: async () => {}, heldFilesIn: async () => [] };
        limited.managers.ImportManager = coreVetting;
        const door = new FileManager(limited.engine as never);
        const big = png(8000);
        await expect(door.put(MOLLY, PUBLIC, { bytes: big, info: info('big.png', big) })).rejects.toThrow(/too large|not allowed/);
        const small = png(0);
        await expect(door.put(MOLLY, PUBLIC, { bytes: small, info: info('small.png', small) })).rejects.toThrow(/not allowed/);
        await expect(door.put(MOLLY, PUBLIC, { bytes: Buffer.alloc(0), info: { originalName: 'empty.png', mimeType: 'image/png', size: 0 } })).rejects.toThrow();
        expect((await fs.readdir(limited.pagesDir)).filter(f => f.endsWith('.file') || f.endsWith('.bin'))).toEqual([]);
      } finally {
        await limited.close();
      }
    });
  });

  describe("a vault's files", () => {
    test("are found by name and listed by place for the owner, and are no one else's to list", async () => {
      const stored = await put(MOLLY, MOLLYS, 'Diary.png');
      expect((await files.findByName('Diary.png', MOLLY, MOLLYS)).map(f => f.id)).toEqual([stored.identifier]);
      expect((await files.list(MOLLY, { place: MOLLYS })).map(f => f.id)).toEqual([stored.identifier]);
      expect(await files.list(MOLLY, { place: PUBLIC })).toEqual([]);
      expect((await files.get(stored.identifier, MOLLY))?.place).toEqual(MOLLYS);
      expect(await files.findByName('Diary.png', EVE, MOLLYS)).toEqual([]);
      expect(await files.get(stored.identifier, EVE)).toBeNull();
    });

    test("a vault's name is its own: the same name in the public place is another file", async () => {
      const inVault = await put(MOLLY, MOLLYS, 'Plan.png');
      const inPublic = await put(MOLLY, PUBLIC, 'Plan.png');
      expect(inVault.identifier).not.toBe(inPublic.identifier);
      expect((await files.findByName('Plan.png', MOLLY)).map(f => f.id).sort()).toEqual([inVault.identifier, inPublic.identifier].sort());
    });

    test("a put into another person's vault, or a shared folder, is refused and stores nothing", async () => {
      await expect(put(MOLLY, { kind: 'vault', owner: 'eve', vault: STORE }, 'x.png')).rejects.toThrow(/Permission denied/);
      await expect(put(MOLLY, { kind: 'shared-folder', folder: 'finance' }, 'x.png')).rejects.toThrow(/shared folder/i);
      expect(storeInPlace).not.toHaveBeenCalled();
    });
  });

  describe('a sealed vault stays sealed through every call', () => {
    beforeEach(async () => {
      const created = await createUserKeys('pw', { kdf: TEST_PRIVATE_STORE_KDF });
      const record = createEncryptedStore(created.kek);
      await fs.ensureDir(path.dirname(privateUserKeysPath(site.pagesDir, 'molly')));
      await fs.writeJson(privateUserKeysPath(site.pagesDir, 'molly'), created.envelope);
      await fs.ensureDir(path.dirname(storeMetaPath(site.pagesDir, 'molly', STORE)));
      await fs.writeJson(storeMetaPath(site.pagesDir, 'molly', STORE), record);
      unlockPrivateStores('sid-molly', 'molly', created.kek);
      setUnlockedDek('sid-molly', STORE, unwrapDek(created.kek, record));
    });

    test('record and bytes are sealed on disk, read back for the owner while open, and left out, not thrown, while locked', async () => {
      const bytes = png(40);
      const stored = await put(MOLLY, MOLLYS, 'Secret Name.png', bytes);
      const dir = path.dirname(storeMetaPath(site.pagesDir, 'molly', STORE));
      const entries = await fs.readdir(dir);
      const bin = entries.find(f => f.endsWith('.bin'));
      const record = entries.find(f => f.endsWith('.file'));
      expect(bin && isSealedBytes(await fs.readFile(path.join(dir, bin)))).toBe(true);
      expect(record && (await fs.readFile(path.join(dir, record), 'utf8')).includes('Secret Name')).toBe(false);
      expect((await files.findByName('Secret Name.png', MOLLY, MOLLYS)).map(f => f.id)).toEqual([stored.identifier]);

      clearUnlockedPrivateStores();
      expect(await files.list(MOLLY)).toEqual([]);
      expect(await files.findByName('Secret Name.png', MOLLY, MOLLYS)).toEqual([]);
      expect(await files.get(stored.identifier, MOLLY)).toBeNull();
      await expect(put(MOLLY, MOLLYS, 'Another.png')).rejects.toThrow();
    });
  });

  describe('with the flag legacy', () => {
    test('put goes to the old pool and no record is written', async () => {
      const legacy = await recordSite(POLICIES, { 'ngdpbase.files.storage': 'legacy' });
      try {
        const spy = vi.fn(async () => ({ metadata: { identifier: 'abc' }, record: { attachmentId: 'abc', filename: 'x.png', pageName: null, sizeBytes: 1 } }));
        legacy.managers.AttachmentManager = { syncPageMentions: async () => {}, mayInVault: async () => true, storeInPlace: spy, heldFilesIn: async () => [], sharedPoolAssetRecords: async () => [], readableVaultAssetRecords: async () => [] };
        legacy.managers.ImportManager = coreVetting;
        const door = new FileManager(legacy.engine as never);
        const bytes = png(4);
        await door.put(MOLLY, PUBLIC, { bytes, info: info('x.png', bytes) });
        expect(spy).toHaveBeenCalledTimes(1);
        expect((await fs.readdir(legacy.pagesDir)).filter(f => f.endsWith('.file') || f.endsWith('.bin'))).toEqual([]);
        expect(await door.list(EVE)).toEqual([]);
      } finally {
        await legacy.close();
      }
    });
  });
});
