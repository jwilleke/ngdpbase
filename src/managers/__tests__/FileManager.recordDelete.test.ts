/**
 * #3276, third part: with `ngdpbase.files.storage=records`, FileManager's `delete`
 * removes a file record through the page path. The same real FileManager over a real
 * PageManager, versioning provider and policy stack as FileManager.recordChanges.test.ts,
 * on a temp directory.
 *
 * The walk decides as for a page: a file that is not there (never was, or already
 * deleted) answers `false`, as `deletePage` does; one the walk refuses throws; the delete
 * is recorded before anything is removed; a sealed vault's files are removed without being
 * opened and are named in no audit record or log line. With the flag `legacy` none of this runs.
 */
vi.unmock('../PageManager');
vi.unmock('../../providers/VersioningFileProvider');
vi.unmock('../../providers/FileSystemProvider');
vi.unmock('../VersioningFileProvider');
vi.unmock('../FileSystemProvider');
vi.mock('../../utils/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import fs from 'fs-extra';
import path from 'path';
import { randomBytes } from 'crypto';
import { recordSite, type RecordSite } from '../../__tests__/__fixtures__/recordSite';
import FileManager from '../FileManager';
import { AUDIT_WRITE_FAILED } from '../AttachmentManager';
import logger from '../../utils/logger';
import { coreVetting } from '../../test-support/filesDoor';
import { privateUserKeysPath, storeMetaPath } from '../../utils/privateStorePath';
import { TEST_PRIVATE_STORE_KDF, createEncryptedStore, createUserKeys, unwrapDek } from '../../utils/privateStoreCrypto';
import { clearUnlockedPrivateStores, setUnlockedDek, unlockPrivateStores } from '../../utils/privateStoreUnlock';
import { FILE_DATA_TOPIC, ATTACHMENT_DATA_TOPIC } from '../../cache/CacheDependencies';
import type { ActorContext } from '../../context/ActorContext';
import type { FilePlace } from '../../types/File';
import { markSubject } from '../../context/coreMint';

const user = (username: string, roles: string[]): ActorContext =>
  (markSubject({ username, roles, isAuthenticated: true, privateStoreHandle: `sid-${username}` })) as never;
const MOLLY = user('molly', ['rd', 'wr', 'up', 'dl', 'vault-owner']);
const EVE = user('eve', ['rd', 'vault-owner']);
/** May change a file (asset-edit) but not delete one. */
const FILER = user('fay', ['rd', 'fe']);
const NOBODY = user('nora', []);
const ANON = markSubject({ username: 'Anonymous', roles: ['anonymous'], isAuthenticated: false }) as never;
const STORE = 'photos';
const PUBLIC: FilePlace = { kind: 'public' };
const MOLLYS: FilePlace = { kind: 'vault', owner: 'molly', vault: STORE };
const NOT_THERE = '11111111-1111-4111-8111-111111111111';

const pair = (id: string, role: string, verbs: string[]) => ({
  id, name: id, priority: 50, effect: 'allow',
  subjects: [{ type: 'role', value: role }],
  resources: [{ type: 'page', pattern: '*' }],
  actions: verbs.flatMap(v => [`page-${v}`, `asset-${v}`])
});
const POLICIES = [
  pair('r', 'rd', ['read']),
  pair('w', 'wr', ['read', 'edit']),
  pair('d', 'dl', ['delete']),
  { ...pair('u', 'up', ['read']), actions: ['asset-upload'] },
  { ...pair('c', 'wr', []), actions: ['page-create'] },
  { ...pair('f', 'fe', []), actions: ['asset-edit'] },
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
const lines = (level: 'info' | 'warn' | 'error' | 'debug') => (logger[level] as unknown as { mock: { calls: unknown[][] } }).mock.calls.map(c => JSON.stringify(c));

type Outcome = 'deleted' | 'absent' | 'refused';

describe('FileManager.delete on records (#3276)', () => {
  let site: RecordSite;
  let files: FileManager;
  let logAuditEvent: ReturnType<typeof vi.fn>;
  let bump: ReturnType<typeof vi.fn>;

  const put = (ctx: ActorContext, place: FilePlace, name: string, bytes = png(16)) =>
    files.put(ctx, place, { bytes, info: info(name, bytes) }, { description: `About ${name}` });
  const onDisk = async (ext: string, dir = site.pagesDir): Promise<string[]> => (await fs.readdir(dir)).filter(f => f.endsWith(ext));
  const vaultDir = () => path.dirname(storeMetaPath(site.pagesDir, 'molly', STORE));
  const deletes = () => logAuditEvent.mock.calls.map(c => c[0] as { action: string; metadata: Record<string, unknown> }).filter(e => e.action === 'asset-delete');
  const outcomeOf = (run: () => Promise<boolean>): Promise<Outcome> => run().then(ok => (ok ? 'deleted' : 'absent'), () => 'refused');

  beforeEach(async () => {
    for (const level of ['info', 'warn', 'error', 'debug'] as const) (logger[level] as unknown as { mockClear: () => void }).mockClear();
    site = await recordSite(POLICIES);
    logAuditEvent = vi.fn().mockResolvedValue('evt');
    bump = vi.fn().mockResolvedValue('v2');
    site.managers.AuditManager = { logAuditEvent, flushAuditQueue: () => Promise.resolve() };
    site.managers.CacheManager = { isInitialized: () => true, bump };
    site.managers.AttachmentManager = {
      syncPageMentions: async () => {},
      mayInVault: async (ctx: ActorContext, _action: string, owner: string) => ctx.username === owner,
      deleteAttachment: vi.fn(async () => { throw new Error('the old pool was asked'); }),
      storeInPlace: vi.fn(async () => { throw new Error('the old pool was asked'); }),
      sharedPoolAssetRecords: async () => [],
      readableVaultAssetRecords: async () => [],
      readableFolderAssetRecords: async () => [],
      lockedVaultIds: async () => [],
      heldFilesIn: async () => [],
      fileVersionsIn: async () => []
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

  test('removes the record and its bytes, and the file is gone to every read; its neighbours stay', async () => {
    const keep = await put(MOLLY, PUBLIC, 'Keep.png');
    const stored = await put(MOLLY, PUBLIC, 'Harbour.png');
    expect(await files.delete(stored.identifier, MOLLY)).toBe(true);
    expect((await onDisk('.file')).sort()).toEqual([`${keep.identifier}.file`]);
    expect((await onDisk('.bin')).sort()).toEqual([`${keep.identifier}.bin`]);
    expect(await files.get(stored.identifier, MOLLY)).toBeNull();
    expect(await files.findByName('Harbour.png', MOLLY)).toEqual([]);
    expect((await files.list(MOLLY)).map(f => f.id)).toEqual([keep.identifier]);
    expect(await site.pm.getFileRecord(stored.identifier, MOLLY)).toBeNull();
    await expect(files.history(stored.identifier, MOLLY)).rejects.toThrow(/Permission denied/);
    expect((await site.pm.getFileRecord(keep.identifier, MOLLY))?.bytes).toBeDefined();
  });

  test('a vault file is deleted by id alone, by its owner, from the vault it is in', async () => {
    const stored = await put(MOLLY, MOLLYS, 'Diary.png');
    expect(await onDisk('.file', vaultDir())).toEqual([`${stored.identifier}.file`]);
    expect(await files.delete(stored.identifier, MOLLY)).toBe(true);
    expect(await onDisk('.file', vaultDir())).toEqual([]);
    expect(await onDisk('.bin', vaultDir())).toEqual([]);
    expect(await files.list(MOLLY, { place: MOLLYS })).toEqual([]);
  });

  test('the name is free again once the file is deleted', async () => {
    const first = await put(MOLLY, PUBLIC, 'Harbour.png', png(8));
    await files.delete(first.identifier, MOLLY);
    const second = await put(MOLLY, PUBLIC, 'Harbour.png', png(64));
    expect(second.identifier).not.toBe(first.identifier);
    expect((await files.findByName('Harbour.png', MOLLY)).map(f => f.id)).toEqual([second.identifier]);
  });

  describe('a file that is not there answers as a page that is not there does', () => {
    test('an id that never existed, and a file already deleted, answer false and change nothing', async () => {
      const keep = await put(MOLLY, PUBLIC, 'Keep.png');
      const stored = await put(MOLLY, PUBLIC, 'Harbour.png');
      expect(await files.delete(NOT_THERE, MOLLY)).toBe(false);
      expect(await files.delete('not-an-id', MOLLY)).toBe(false);
      expect(await files.delete(stored.identifier, MOLLY)).toBe(true);
      logAuditEvent.mockClear();
      expect(await files.delete(stored.identifier, MOLLY)).toBe(false);
      expect(deletes()).toEqual([]);
      expect((await files.list(MOLLY)).map(f => f.id)).toEqual([keep.identifier]);
    });

    test('a page and a file answer alike for every caller, for a missing item and for one the walk refuses', async () => {
      let n = 0;
      const pair2 = async (audience?: string[]) => {
        n += 1;
        const meta = { 'system-category': 'general', ...(audience ? { audience } : {}) };
        const pageName = `Plan ${n}`;
        await site.pm.savePage(pageName, 'text', { title: pageName, ...meta }, MOLLY);
        const saved = await site.pm.saveFileRecord({ name: `plan-${n}.png`, bytes: png(8), encodingFormat: 'image/png', metadata: meta }, MOLLY);
        return { pageName, uuid: saved.uuid };
      };
      const table: Array<[string, ActorContext, Outcome]> = [
        ['molly', MOLLY, 'deleted'], ['eve', EVE, 'refused'], ['fay', FILER, 'refused'], ['nora', NOBODY, 'refused'], ['anon', ANON, 'refused']
      ];
      for (const audience of [undefined, ['molly']]) {
        for (const [who, ctx, expected] of table) {
          const made = await pair2(audience);
          const asPage = await outcomeOf(() => site.pm.deletePage(made.pageName, ctx));
          const asFile = await outcomeOf(() => files.delete(made.uuid, ctx));
          expect(asFile, `${who}, audience ${JSON.stringify(audience)}`).toBe(asPage);
          if (!audience && (who === 'molly' || who === 'eve')) expect(asFile, who).toBe(expected);
        }
      }
      expect(await outcomeOf(() => site.pm.deletePage('No such page', MOLLY))).toBe('absent');
      expect(await outcomeOf(() => files.delete(NOT_THERE, MOLLY))).toBe('absent');
    });
  });

  test('a person the walk refuses is refused with a way forward, and the file and its bytes stay', async () => {
    const bytes = png(24);
    const stored = await put(MOLLY, PUBLIC, 'Lease.png', bytes);
    for (const ctx of [EVE, FILER, NOBODY, ANON]) {
      await expect(files.delete(stored.identifier, ctx)).rejects.toThrow(/Permission denied.*(administrator|owner)/);
    }
    expect(await files.get(stored.identifier, MOLLY)).not.toBeNull();
    expect((await site.pm.getFileRecord(stored.identifier, MOLLY))?.bytes).toEqual(bytes);
    expect(deletes()).toEqual([]);
    expect(lines('info').some(l => l.includes('file.delete.refused'))).toBe(true);
  });

  test("another person's vault is never reached: its file answers as one that is not there, and stays", async () => {
    const stored = await put(MOLLY, MOLLYS, 'Diary.png');
    expect(await files.delete(stored.identifier, EVE)).toBe(false);
    expect(await files.delete(stored.identifier, ANON).catch(() => 'refused')).not.toBe(true);
    expect(await onDisk('.file', vaultDir())).toEqual([`${stored.identifier}.file`]);
    expect(await onDisk('.bin', vaultDir())).toEqual([`${stored.identifier}.bin`]);
  });

  test('is recorded as asset-delete before anything is removed, with the id, name and size', async () => {
    const bytes = png(40);
    const stored = await put(MOLLY, PUBLIC, 'Harbour.png', bytes);
    logAuditEvent.mockClear();
    const present: boolean[] = [];
    logAuditEvent.mockImplementation(async (e: { action: string }) => {
      if (e.action === 'asset-delete') present.push(await fs.pathExists(path.join(site.pagesDir, `${stored.identifier}.file`)) && await fs.pathExists(path.join(site.pagesDir, `${stored.identifier}.bin`)));
      return 'evt';
    });
    await files.delete(stored.identifier, MOLLY);
    expect(present).toEqual([true]);
    expect(deletes()).toHaveLength(1);
    expect(deletes()[0].metadata).toMatchObject({ attachmentId: stored.identifier, filename: 'Harbour.png', sizeBytes: bytes.length });
  });

  test('changes nothing when the audit record cannot be written, and says so', async () => {
    const stored = await put(MOLLY, PUBLIC, 'Harbour.png');
    logAuditEvent.mockRejectedValue(new Error('audit down'));
    const err = await files.delete(stored.identifier, MOLLY).then(() => null, (e: unknown) => e);
    expect((err as { code?: string } | null)?.code).toBe(AUDIT_WRITE_FAILED);
    expect(await onDisk('.file')).toEqual([`${stored.identifier}.file`]);
    expect(await onDisk('.bin')).toEqual([`${stored.identifier}.bin`]);
    expect(await files.get(stored.identifier, MOLLY)).not.toBeNull();
  });

  test('bumps the file and attachment topics, and logs one signal with the id and no name', async () => {
    const stored = await put(MOLLY, PUBLIC, 'Harbour.png');
    bump.mockClear();
    await files.delete(stored.identifier, MOLLY);
    expect(bump.mock.calls.map(c => c[0])).toEqual(expect.arrayContaining([FILE_DATA_TOPIC, ATTACHMENT_DATA_TOPIC]));
    const applied = lines('info').filter(l => l.includes('file.delete.applied'));
    expect(applied).toHaveLength(1);
    expect(applied[0]).toContain(stored.identifier);
    expect(applied[0]).not.toContain('Harbour.png');
  });

  test('two deletes of one file at the same moment: one deletes it, the other finds it gone, and one record is written', async () => {
    const stored = await put(MOLLY, PUBLIC, 'Harbour.png');
    logAuditEvent.mockClear();
    const results = await Promise.all([files.delete(stored.identifier, MOLLY), files.delete(stored.identifier, MOLLY)]);
    expect(results.sort()).toEqual([false, true]);
    expect(deletes()).toHaveLength(1);
  });

  test('a rename racing a delete of the same file ends with the file gone and no half-state', async () => {
    const stored = await put(MOLLY, PUBLIC, 'Harbour.png');
    await Promise.allSettled([files.rename(stored.identifier, 'Quay.png', MOLLY), files.delete(stored.identifier, MOLLY)]);
    expect(await onDisk('.file')).toEqual([]);
    expect(await onDisk('.bin')).toEqual([]);
    expect(await files.list(MOLLY)).toEqual([]);
  });

  test('with the flag legacy it is refused and no record is touched, nor the old pool', async () => {
    const legacy = await recordSite(POLICIES, { 'ngdpbase.files.storage': 'legacy' });
    try {
      const old = vi.fn(async () => true);
      legacy.managers.AttachmentManager = { syncPageMentions: async () => {}, heldFilesIn: async () => [], deleteAttachment: old };
      const door = new FileManager(legacy.engine as never);
      await expect(door.delete(NOT_THERE, MOLLY)).rejects.toThrow(/legacy|records/);
      expect(old).not.toHaveBeenCalled();
    } finally {
      await legacy.close();
    }
  });

  describe('a sealed vault stays sealed through the call', () => {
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

    test('while open it deletes both files, writes nothing new into the vault, and names nothing in an audit record or a door log line', async () => {
      const stored = await put(MOLLY, MOLLYS, 'Secret Name.png', png(40));
      const before = (await fs.readdir(vaultDir())).sort();
      logAuditEvent.mockClear();
      expect(await files.delete(stored.identifier, MOLLY)).toBe(true);
      const after = (await fs.readdir(vaultDir())).sort();
      expect(after).toEqual(before.filter(f => f !== `${stored.identifier}.file` && f !== `${stored.identifier}.bin`));
      expect(deletes()).toHaveLength(1);
      expect(deletes()[0].metadata).toMatchObject({ attachmentId: stored.identifier, store: STORE, sealed: true });
      expect(deletes()[0].metadata).not.toHaveProperty('filename');
      expect(deletes()[0].metadata).not.toHaveProperty('sizeBytes');
      // The shared page walk's own decision lines name a vault page as they do for a page (reported on an earlier PR); the door's lines and the audit records do not.
      const everything = JSON.stringify([...logAuditEvent.mock.calls, ...(['info', 'warn', 'error', 'debug'] as const).flatMap(lines).filter(l => l.includes('[FileManager]'))]);
      expect(everything).not.toContain('Secret Name');
    });

    test('while locked nothing is opened, removed or recorded: the file answers as one that is not there', async () => {
      const stored = await put(MOLLY, MOLLYS, 'Secret Name.png', png(40));
      const before = (await fs.readdir(vaultDir())).sort();
      const sealedFile = await fs.readFile(path.join(vaultDir(), `${stored.identifier}.bin`));
      clearUnlockedPrivateStores();
      logAuditEvent.mockClear();
      expect(await files.delete(stored.identifier, MOLLY)).toBe(false);
      expect((await fs.readdir(vaultDir())).sort()).toEqual(before);
      expect(await fs.readFile(path.join(vaultDir(), `${stored.identifier}.bin`))).toEqual(sealedFile);
      expect(deletes()).toEqual([]);
    });
  });
});
