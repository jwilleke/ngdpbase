/**
 * #3276, part 9: DELETE /attachments/:attachmentId on a file kept as a record. A real
 * FileManager over a real PageManager on a temp directory with `ngdpbase.files.storage=records`;
 * the old pool is a stand-in that fails if it is asked. With the flag `legacy`, a legacy id, or a
 * record the caller may not open, the route asks the old pool as before.
 */
vi.unmock('../../managers/PageManager');
vi.unmock('../../providers/VersioningFileProvider');
vi.unmock('../../providers/FileSystemProvider');
vi.unmock('../../managers/VersioningFileProvider');
vi.unmock('../../managers/FileSystemProvider');
vi.mock('../../utils/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import fs from 'fs-extra';
import path from 'path';
import { randomBytes } from 'crypto';
import WikiRoutes from '../WikiRoutes';
import FileManager from '../../managers/FileManager';
import logger from '../../utils/logger';
import { AUDIT_WRITE_FAILED } from '../../managers/AttachmentManager';
import { recordSite, type RecordSite } from '../../__tests__/__fixtures__/recordSite';
import { coreVetting } from '../../test-support/filesDoor';
import { privateUserKeysPath, storeMetaPath } from '../../utils/privateStorePath';
import { TEST_PRIVATE_STORE_KDF, createEncryptedStore, createUserKeys, unwrapDek } from '../../utils/privateStoreCrypto';
import { clearUnlockedPrivateStores, setUnlockedDek, unlockPrivateStores } from '../../utils/privateStoreUnlock';
import { markSubject } from '../../context/coreMint';
import type { ActorContext } from '../../context/ActorContext';
import type { FilePlace } from '../../types/File';
import type { Request } from 'express';

const user = (username: string, roles: string[]): ActorContext =>
  markSubject({ username, roles, isAuthenticated: true, privateStoreHandle: `sid-${username}` }) as never;
const MOLLY = user('molly', ['rd', 'wr', 'up', 'dl', 'vault-owner']);
const EVE = user('eve', ['rd', 'vault-owner']);
const READER = user('rita', ['rd']);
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
  {
    id: 'vo', name: 'vo', priority: 50, effect: 'allow',
    subjects: [{ type: 'role', value: 'vault-owner' }],
    resources: [{ type: 'vault', pattern: '*' }],
    actions: ['page-read', 'asset-read', 'asset-edit', 'asset-delete', 'asset-upload']
  }
];
const png = (): Buffer => Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082', 'hex'),
  randomBytes(16)
]);
const lines = (level: 'info' | 'warn' | 'error') => (logger[level] as unknown as { mock: { calls: unknown[][] } }).mock.calls.map(c => JSON.stringify(c));

describe('DELETE /attachments/:id on a file record (#3276 part 9)', () => {
  let site: RecordSite;
  let files: FileManager;
  let logAuditEvent: ReturnType<typeof vi.fn>;
  let oldPool: { deleteAttachment: ReturnType<typeof vi.fn> };

  const call = async (userContext: ActorContext, id: string) => {
    const routes = new WikiRoutes(site.engine as never) as unknown as {
      deleteAttachment: (req: Request, res: unknown) => Promise<unknown>;
      createWikiContext: unknown;
    };
    const wikiContext = { userContext, request: { ip: '10.0.0.1' }, hasPermission: vi.fn().mockResolvedValue(false) };
    routes.createWikiContext = vi.fn(() => wikiContext);
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
    await routes.deleteAttachment({ params: { attachmentId: id }, userContext, method: 'DELETE', originalUrl: `/attachments/${id}` } as unknown as Request, res);
    return { status: (res.status.mock.calls.at(-1)?.[0] as number | undefined) ?? 200, body: res.json.mock.calls.at(-1)?.[0] as Record<string, unknown> };
  };
  const put = async (ctx: ActorContext, place: FilePlace, name: string) => {
    const bytes = png();
    return (await files.put(ctx, place, { bytes, info: { originalName: name, mimeType: 'image/png', size: bytes.length } }, { description: name })).identifier as string;
  };
  const deletes = () => logAuditEvent.mock.calls.map(c => c[0] as { action: string; metadata: Record<string, unknown> }).filter(e => e.action === 'asset-delete');
  const onDisk = async (dir: string) => (await fs.readdir(dir)).filter(f => f.endsWith('.file') || f.endsWith('.bin'));
  const vaultDir = () => path.dirname(storeMetaPath(site.pagesDir, 'molly', STORE));

  beforeEach(async () => {
    for (const level of ['info', 'warn', 'error'] as const) (logger[level] as unknown as { mockClear: () => void }).mockClear();
    site = await recordSite(POLICIES);
    logAuditEvent = vi.fn().mockResolvedValue('evt');
    oldPool = { deleteAttachment: vi.fn(async () => { throw new Error('the old pool was asked to delete'); }) };
    Object.assign(site.managers, {
      AuditManager: { logAuditEvent, flushAuditQueue: () => Promise.resolve() },
      CacheManager: { isInitialized: () => true, bump: vi.fn().mockResolvedValue('v2') },
      AttachmentManager: {
        ...oldPool,
        syncPageMentions: async () => {},
        mayInVault: async (ctx: ActorContext, _a: string, owner: string) => ctx.username === owner,
        storeInPlace: async () => { throw new Error('the old pool was asked'); },
        sharedPoolAssetRecords: async () => [],
        readableVaultAssetRecords: async () => [],
        readableFolderAssetRecords: async () => [],
        lockedVaultIds: async () => [],
        heldFilesIn: async () => [],
        fileVersionsIn: async () => []
      },
      ImportManager: coreVetting,
      SharedFolderManager: { mayInFolder: async () => true, folderNames: () => [], foldersReadableBy: async () => [] },
      IdentityManager: { usernameOf: async (_c: unknown, n: string) => n, storedReferenceOf: async (_c: unknown, n: string) => n, identityIdOf: async (_c: unknown, n: string) => `id-${n}` }
    });
    files = new FileManager(site.engine as never);
    site.managers.FileManager = files;
  });

  afterEach(async () => {
    clearUnlockedPrivateStores();
    vi.restoreAllMocks();
    await site.close();
  });

  test('a person with delete access deletes a public record: 200, record and bytes gone, one audit record, old pool not asked', async () => {
    const id = await put(MOLLY, PUBLIC, 'Harbour.png');
    const out = await call(MOLLY, id);
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ success: true, message: 'Attachment deleted successfully' });
    expect(oldPool.deleteAttachment).not.toHaveBeenCalled();
    expect(await onDisk(site.pagesDir)).toEqual([]);
    expect(await files.get(id, MOLLY)).toBeNull();
    expect(deletes()).toHaveLength(1);
    expect(lines('info').some(l => l.includes('attachment.delete.requested') && l.includes(`id=${id}`) && l.includes('store=records'))).toBe(true);
  });

  test('an owner deletes a file in their own plain vault: 200', async () => {
    const id = await put(MOLLY, MOLLYS, 'Diary.png');
    const out = await call(MOLLY, id);
    expect(out.status).toBe(200);
    expect(await onDisk(vaultDir())).toEqual([]);
    expect(deletes()).toHaveLength(1);
  });

  test('an owner deletes a file in a sealed vault they have unlocked: 200, audited by id and store, no name anywhere', async () => {
    const created = await createUserKeys('pw', { kdf: TEST_PRIVATE_STORE_KDF });
    const record = createEncryptedStore(created.kek);
    await fs.ensureDir(path.dirname(privateUserKeysPath(site.pagesDir, 'molly')));
    await fs.writeJson(privateUserKeysPath(site.pagesDir, 'molly'), created.envelope);
    await fs.ensureDir(path.dirname(storeMetaPath(site.pagesDir, 'molly', STORE)));
    await fs.writeJson(storeMetaPath(site.pagesDir, 'molly', STORE), record);
    unlockPrivateStores('sid-molly', 'molly', created.kek);
    setUnlockedDek('sid-molly', STORE, unwrapDek(created.kek, record));
    const id = await put(MOLLY, MOLLYS, 'Secret Name.png');
    logAuditEvent.mockClear();
    const out = await call(MOLLY, id);
    expect(out.status).toBe(200);
    expect(deletes()).toHaveLength(1);
    expect(deletes()[0].metadata).toMatchObject({ attachmentId: id, store: STORE, sealed: true });
    expect(deletes()[0].metadata).not.toHaveProperty('filename');
    const routeLines = [...lines('info'), ...lines('warn'), ...lines('error')].filter(l => l.includes('[attachments]') || l.includes('[FileManager]'));
    expect(JSON.stringify([...logAuditEvent.mock.calls, ...routeLines])).not.toContain('Secret Name');
  });

  test('when the audit record cannot be written: 503, record and bytes still there', async () => {
    const id = await put(MOLLY, PUBLIC, 'Harbour.png');
    logAuditEvent.mockRejectedValue(new Error('audit down'));
    const out = await call(MOLLY, id);
    expect(out.status).toBe(503);
    expect(String(out.body.error)).toMatch(/audit record/);
    expect(await onDisk(site.pagesDir)).toHaveLength(2);
    expect(await files.get(id, MOLLY)).not.toBeNull();
    expect(AUDIT_WRITE_FAILED).toBeDefined();
  });

  test('a reader with read access only gets 403 and the file stays', async () => {
    const id = await put(MOLLY, PUBLIC, 'Harbour.png');
    const out = await call(READER, id);
    expect(out.status).toBe(403);
    expect(lines('info').some(l => l.includes('attachment.delete.refused status=403') && l.includes(`id=${id}`))).toBe(true);
    expect(await files.get(id, MOLLY)).not.toBeNull();
    expect(deletes()).toEqual([]);
  });

  test("another person's vault file and an id that never existed answer alike", async () => {
    const id = await put(MOLLY, MOLLYS, 'Diary.png');
    oldPool.deleteAttachment.mockResolvedValue(false);
    const theirs = await call(EVE, id);
    const never = await call(EVE, NOT_THERE);
    expect(theirs.status).toBe(never.status);
    expect(theirs.body).toEqual(never.body);
    expect(await onDisk(vaultDir())).toHaveLength(2);
  });

  test("a locked sealed vault's file answers as an id that never existed, and nothing is removed or recorded", async () => {
    const created = await createUserKeys('pw', { kdf: TEST_PRIVATE_STORE_KDF });
    const record = createEncryptedStore(created.kek);
    await fs.ensureDir(path.dirname(privateUserKeysPath(site.pagesDir, 'molly')));
    await fs.writeJson(privateUserKeysPath(site.pagesDir, 'molly'), created.envelope);
    await fs.ensureDir(path.dirname(storeMetaPath(site.pagesDir, 'molly', STORE)));
    await fs.writeJson(storeMetaPath(site.pagesDir, 'molly', STORE), record);
    unlockPrivateStores('sid-molly', 'molly', created.kek);
    setUnlockedDek('sid-molly', STORE, unwrapDek(created.kek, record));
    const id = await put(MOLLY, MOLLYS, 'Secret Name.png');
    clearUnlockedPrivateStores();
    logAuditEvent.mockClear();
    oldPool.deleteAttachment.mockResolvedValue(false);
    const locked = await call(MOLLY, id);
    const never = await call(MOLLY, NOT_THERE);
    expect(locked.status).toBe(never.status);
    expect(locked.body).toEqual(never.body);
    expect(await onDisk(vaultDir())).toHaveLength(2);
    expect(deletes()).toEqual([]);
  });

  test('a file removed between the check and the delete: 404, and no "audit overstates" error line', async () => {
    const id = await put(MOLLY, PUBLIC, 'Harbour.png');
    vi.spyOn(files, 'delete').mockResolvedValue(false);
    const out = await call(MOLLY, id);
    expect(out.status).toBe(404);
    expect(out.body).toMatchObject({ success: false, error: 'Attachment not found' });
    expect(lines('error').some(l => l.includes('overstates'))).toBe(false);
    expect(lines('info').some(l => l.includes('attachment.delete.refused status=404') && l.includes(`id=${id}`))).toBe(true);
  });

  test('with the flag legacy the old pool is asked and FileManager.delete is not', async () => {
    const id = await put(MOLLY, PUBLIC, 'Harbour.png');
    (site.managers.ConfigurationManager as { getProperty: unknown }).getProperty = (k: string, d: unknown) => (k === 'ngdpbase.files.storage' ? 'legacy' : d);
    const spy = vi.spyOn(files, 'delete');
    oldPool.deleteAttachment.mockResolvedValue(true);
    const out = await call(MOLLY, id);
    expect(out.status).toBe(200);
    expect(oldPool.deleteAttachment).toHaveBeenCalled();
    expect(spy).not.toHaveBeenCalled();
    expect(lines('info').some(l => l.includes('attachment.delete.requested') && l.includes('store=legacy'))).toBe(true);
  });

  test('a legacy id with records goes to the old pool', async () => {
    oldPool.deleteAttachment.mockResolvedValue(true);
    const spy = vi.spyOn(files, 'delete');
    const out = await call(MOLLY, 'abc123');
    expect(out.status).toBe(200);
    expect(oldPool.deleteAttachment).toHaveBeenCalled();
    expect(spy).not.toHaveBeenCalled();
  });
});
