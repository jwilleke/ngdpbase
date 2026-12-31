/**
 * #3276, #1855, #2536: POST /files/replace puts new bytes in the file a place
 * holds under that name, as a new version of the same uuid, through
 * FileManager. A real FileManager over a real PageManager on a temp directory
 * with `ngdpbase.files.storage=records`; the old pool is a stand-in that fails
 * if it is asked. With the flag `legacy` the route replaces nothing.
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
import { recordSite, type RecordSite } from '../../__tests__/__fixtures__/recordSite';
import { coreVetting } from '../../test-support/filesDoor';
import { privateUserKeysPath, storeMetaPath } from '../../utils/privateStorePath';
import { TEST_PRIVATE_STORE_KDF, createEncryptedStore, createUserKeys, isSealedBytes, unwrapDek } from '../../utils/privateStoreCrypto';
import { clearUnlockedPrivateStores, setUnlockedDek, unlockPrivateStores } from '../../utils/privateStoreUnlock';
import type { ActorContext } from '../../context/ActorContext';
import type { FilePlace } from '../../types/File';
import type { Request } from 'express';
import { markSubject } from '../../context/coreMint';

const user = (username: string, roles: string[]): ActorContext =>
  (markSubject({ username, roles, isAuthenticated: true, privateStoreHandle: `sid-${username}` })) as never;
const MOLLY = user('molly', ['rd', 'wr', 'up', 'vault-owner']);
const EVE = user('eve', ['rd', 'up', 'vault-owner']);
/** May upload and read, but not change a file. */
const UPLOADER = user('una', ['rd', 'up']);
/** May upload, but read nothing. */
const BLIND = user('bea', ['up']);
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
const infoLines = () => (logger.info as unknown as { mock: { calls: unknown[][] } }).mock.calls.map(c => JSON.stringify(c));

describe('POST /files/replace on a file record (#3276)', () => {
  let site: RecordSite;
  let files: FileManager;
  let storeInPlace: ReturnType<typeof vi.fn>;

  const call = async (userContext: ActorContext, place: string, name: string, bytes: Buffer, mimetype = 'image/png') => {
    const routes = new WikiRoutes(site.engine as never) as unknown as {
      replaceFile: (req: Request, res: unknown) => Promise<unknown>;
      createWikiContext: unknown;
    };
    const wikiContext = { userContext, request: { ip: '10.0.0.1' }, hasPermission: vi.fn().mockResolvedValue(false) };
    routes.createWikiContext = vi.fn(() => wikiContext);
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
    await routes.replaceFile({
      body: { place },
      file: { buffer: bytes, originalname: name, mimetype, size: bytes.length },
      userContext, method: 'POST', originalUrl: '/files/replace'
    } as unknown as Request, res);
    return { status: (res.status.mock.calls.at(-1)?.[0] as number | undefined) ?? 200, body: res.json.mock.calls.at(-1)?.[0] as Record<string, unknown> };
  };
  const put = async (ctx: ActorContext, place: FilePlace, name: string) => {
    const bytes = png();
    return (await files.put(ctx, place, { bytes, info: { originalName: name, mimeType: 'image/png', size: bytes.length } }, { description: name })).identifier as string;
  };
  const bytesOf = async (id: string, ctx: ActorContext = MOLLY, place?: { owner: string; store: string }) => (await site.pm.getFileRecord(id, ctx, place))?.bytes;

  beforeEach(async () => {
    (logger.info as unknown as { mockClear: () => void }).mockClear();
    site = await recordSite(POLICIES);
    storeInPlace = vi.fn(async () => { throw new Error('the old pool was asked'); });
    Object.assign(site.managers, {
      AuditManager: { logAuditEvent: vi.fn().mockResolvedValue('evt'), flushAuditQueue: () => Promise.resolve() },
      AttachmentManager: {
        syncPageMentions: async () => {},
        mayInVault: async (ctx: ActorContext, _action: string, owner: string) => ctx.username === owner,
        storeInPlace,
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
    await site.close();
  });

  test('replaces the file by name: the same id, the new bytes, one more entry in its history, the old pool not asked', async () => {
    const id = await put(MOLLY, PUBLIC, 'Harbour.png');
    const first = png();
    const second = png();
    const one = await call(MOLLY, 'public', 'Harbour.png', first);
    const two = await call(MOLLY, 'public', 'Harbour.png', second);
    expect(one.status).toBe(200);
    expect(two.status).toBe(200);
    expect(two.body).toMatchObject({ success: true, attachmentId: id, name: 'Harbour.png' });
    expect(Buffer.compare((await bytesOf(id)) as Buffer, second)).toBe(0);
    expect((await files.history(id, MOLLY)).map(h => h.kind)).toEqual(['upload', 'replace', 'replace']);
    expect((await files.list(MOLLY)).filter(f => f.filename === 'Harbour.png')).toHaveLength(1);
    expect(storeInPlace).not.toHaveBeenCalled();
    expect(infoLines().some(l => l.includes('file.replace.requested') && l.includes('store=records'))).toBe(true);
  });

  test('a place that holds no file of that name is 404 and nothing is added', async () => {
    await put(MOLLY, PUBLIC, 'Harbour.png');
    const out = await call(MOLLY, 'public', 'Quay.png', png());
    expect(out.status).toBe(404);
    expect(out.body).toMatchObject({ success: false });
    expect((await files.list(MOLLY)).map(f => f.filename)).toEqual(['Harbour.png']);
    expect(infoLines().some(l => l.includes('file.replace.refused') && l.includes('status=404'))).toBe(true);
  });

  test('a person who may upload and read but not change the file gets 403, and the bytes stay', async () => {
    const id = await put(MOLLY, PUBLIC, 'Harbour.png');
    const before = (await bytesOf(id)) as Buffer;
    const out = await call(UPLOADER, 'public', 'Harbour.png', png());
    expect(out.status).toBe(403);
    expect(Buffer.compare((await bytesOf(id)) as Buffer, before)).toBe(0);
    expect((await files.history(id, MOLLY)).map(h => h.kind)).toEqual(['upload']);
    expect(infoLines().some(l => l.includes('file.replace.refused') && l.includes('status=403'))).toBe(true);
  });

  test('a person who may not read the file gets the answer an unknown name gets', async () => {
    const id = await put(MOLLY, PUBLIC, 'Harbour.png');
    const before = (await bytesOf(id)) as Buffer;
    const hidden = await call(BLIND, 'public', 'Harbour.png', png());
    const unknown = await call(BLIND, 'public', 'No Such File.png', png());
    expect(hidden.status).toBe(404);
    expect(hidden).toEqual(unknown);
    expect(Buffer.compare((await bytesOf(id)) as Buffer, before)).toBe(0);
  });

  test('a signed-out request is 401 and nothing changes', async () => {
    const id = await put(MOLLY, PUBLIC, 'Harbour.png');
    const out = await call(ANON, 'public', 'Harbour.png', png());
    expect(out.status).toBe(401);
    expect((await files.history(id, MOLLY)).map(h => h.kind)).toEqual(['upload']);
  });

  test('with the flag legacy it answers 409 and replaces nothing', async () => {
    const id = await put(MOLLY, PUBLIC, 'Harbour.png');
    const before = (await bytesOf(id)) as Buffer;
    const config = site.managers.ConfigurationManager as { getProperty: (k: string, d: unknown) => unknown };
    const records = config.getProperty;
    config.getProperty = (k: string, d: unknown) => (k === 'ngdpbase.files.storage' ? 'legacy' : records(k, d));
    const out = await call(MOLLY, 'public', 'Harbour.png', png());
    config.getProperty = records;
    expect(out.status).toBe(409);
    expect(String(out.body.error)).toMatch(/file records/i);
    expect(Buffer.compare((await bytesOf(id)) as Buffer, before)).toBe(0);
    expect((await files.history(id, MOLLY)).map(h => h.kind)).toEqual(['upload']);
    expect(storeInPlace).not.toHaveBeenCalled();
  });

  test('a file that cannot be vetted is 422 and the bytes stay', async () => {
    const id = await put(MOLLY, PUBLIC, 'Harbour.png');
    const before = (await bytesOf(id)) as Buffer;
    const { IceVetRefused } = await import('../../ice/vet');
    site.managers.ImportManager = { ...coreVetting, vetFile: async () => { throw new IceVetRefused('Harbour.png', 'its format could not be cleaned'); } };
    const out = await call(MOLLY, 'public', 'Harbour.png', png());
    expect(out.status).toBe(422);
    expect(Buffer.compare((await bytesOf(id)) as Buffer, before)).toBe(0);
  });

  describe('a vault file', () => {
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

    test('its owner replaces it as a new version, and it stays sealed on disk', async () => {
      const id = await put(MOLLY, MOLLYS, 'Secret.png');
      const next = png();
      const out = await call(MOLLY, `vault:${STORE}`, 'Secret.png', next);
      expect(out.status).toBe(200);
      expect(out.body).toMatchObject({ success: true, attachmentId: id });
      expect(Buffer.compare((await bytesOf(id, MOLLY, { owner: 'molly', store: STORE })) as Buffer, next)).toBe(0);
      expect((await files.history(id, MOLLY, MOLLYS)).map(h => h.kind)).toEqual(['upload', 'replace']);
      const dir = path.dirname(storeMetaPath(site.pagesDir, 'molly', STORE));
      const bin = (await fs.readdir(dir)).find(f => f.endsWith('.bin'));
      expect(bin && isSealedBytes(await fs.readFile(path.join(dir, bin)))).toBe(true);
    });

    test("another person naming the owner's vault gets the answer an unknown vault gets, and the file is untouched", async () => {
      const id = await put(MOLLY, MOLLYS, 'Secret.png');
      const before = (await bytesOf(id, MOLLY, { owner: 'molly', store: STORE })) as Buffer;
      const refused = await call(EVE, `vault:${STORE}`, 'Secret.png', png());
      const unknown = await call(EVE, 'vault:no-such-vault', 'Secret.png', png());
      expect(refused.status).toBe(403);
      expect(refused).toEqual(unknown);
      expect(Buffer.compare((await bytesOf(id, MOLLY, { owner: 'molly', store: STORE })) as Buffer, before)).toBe(0);
    });

    test('while the vault is locked it is refused, naming nothing, and the sealed file on disk is unchanged', async () => {
      await put(MOLLY, MOLLYS, 'Secret.png');
      const dir = path.dirname(storeMetaPath(site.pagesDir, 'molly', STORE));
      const bin = (await fs.readdir(dir)).find(f => f.endsWith('.bin')) ?? '';
      const sealed = await fs.readFile(path.join(dir, bin));
      clearUnlockedPrivateStores();
      // The stub reports no locked vaults; the real AttachmentManager reports a sealed vault whose key is not held (#3376).
      (site.managers.AttachmentManager as { lockedVaultIds: () => Promise<string[]> }).lockedVaultIds = async () => [STORE];
      const out = await call(MOLLY, `vault:${STORE}`, 'Secret.png', png());
      expect(out.status).toBe(403);
      expect(JSON.stringify(out.body)).not.toContain('Secret');
      expect(Buffer.compare(await fs.readFile(path.join(dir, bin)), sealed)).toBe(0);
    });
  });
});
