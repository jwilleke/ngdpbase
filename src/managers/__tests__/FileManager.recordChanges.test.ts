/**
 * #3276, second slice: with `ngdpbase.files.storage=records`, FileManager's
 * `history`, `rename` and `replace` act on a file record through the page
 * path. The same real FileManager over a real PageManager, versioning provider
 * and policy stack as FileManager.records.test.ts, on a temp directory.
 *
 * A rename keeps the uuid and rewrites the by-name links of the pages of the
 * same place; a replace is a new version of the same uuid with metadata history
 * only (no old bytes are kept). With the flag `legacy` none of this runs.
 */
vi.unmock('../PageManager');
vi.unmock('../../providers/VersioningFileProvider');
vi.unmock('../../providers/FileSystemProvider');
vi.unmock('../VersioningFileProvider');
vi.unmock('../FileSystemProvider');
vi.mock('../../utils/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import fs from 'fs-extra';
import matter from 'gray-matter';
import path from 'path';
import { randomBytes } from 'crypto';
import { recordSite, type RecordSite } from '../../__tests__/__fixtures__/recordSite';
import FileManager from '../FileManager';
import logger from '../../utils/logger';
import { coreVetting } from '../../test-support/filesDoor';
import { privateUserKeysPath, storeMetaPath } from '../../utils/privateStorePath';
import { TEST_PRIVATE_STORE_KDF, createEncryptedStore, createUserKeys, isSealedBytes, unwrapDek } from '../../utils/privateStoreCrypto';
import { clearUnlockedPrivateStores, setUnlockedDek, unlockPrivateStores } from '../../utils/privateStoreUnlock';
import { AttachmentRenameError } from '../../utils/attachmentRename';
import { FileNameTaken } from '../../utils/sameFileName';
import { FILE_DATA_TOPIC, ATTACHMENT_DATA_TOPIC } from '../../cache/CacheDependencies';
import type { ActorContext } from '../../context/ActorContext';
import type { FilePlace } from '../../types/File';
import { markSubject } from '../../context/coreMint';

const user = (username: string, roles: string[]): ActorContext =>
  (markSubject({ username, roles, isAuthenticated: true, privateStoreHandle: `sid-${username}` })) as never;
const MOLLY = user('molly', ['rd', 'wr', 'up', 'vault-owner']);
const EVE = user('eve', ['rd', 'vault-owner']);
/** May change a file (asset-edit) but no page. */
const FILER = user('fay', ['rd', 'fe']);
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

describe('FileManager history, rename and replace on records (#3276)', () => {
  let site: RecordSite;
  let files: FileManager;
  let logAuditEvent: ReturnType<typeof vi.fn>;
  let bump: ReturnType<typeof vi.fn>;
  let fileVersionsIn: ReturnType<typeof vi.fn>;

  const put = (ctx: ActorContext, place: FilePlace, name: string, bytes = png(16)) =>
    files.put(ctx, place, { bytes, info: info(name, bytes) }, { description: `About ${name}` });
  const replace = (ctx: ActorContext, place: FilePlace, name: string, bytes: Buffer) =>
    files.replace(ctx, place, { bytes, info: info(name, bytes) });
  const page = (name: string, content: string, ctx = MOLLY) => site.pm.savePage(name, content, { title: name, 'system-category': 'general' }, ctx);
  const text = async (name: string) => (await site.pm.getPage(name, MOLLY))?.content ?? '';
  const onDisk = async (ext: string): Promise<string[]> => (await fs.readdir(site.pagesDir)).filter(f => f.endsWith(ext));
  const bytesOf = async (id: string, ctx = MOLLY, place?: { owner: string; store: string }) => (await site.pm.getFileRecord(id, ctx, place))?.bytes;
  const rejectsWith = async (promise: Promise<unknown>, code: string) => {
    const err = await promise.then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(AttachmentRenameError);
    expect((err as AttachmentRenameError).code).toBe(code);
  };

  beforeEach(async () => {
    for (const level of ['info', 'warn', 'error', 'debug'] as const) (logger[level] as unknown as { mockClear: () => void }).mockClear();
    site = await recordSite(POLICIES);
    logAuditEvent = vi.fn().mockResolvedValue('evt');
    bump = vi.fn().mockResolvedValue('v2');
    fileVersionsIn = vi.fn(async () => []);
    site.managers.AuditManager = { logAuditEvent, flushAuditQueue: () => Promise.resolve() };
    site.managers.CacheManager = { isInitialized: () => true, bump };
    site.managers.AttachmentManager = {
      syncPageMentions: async () => {},
      mayInVault: async (ctx: ActorContext, _action: string, owner: string) => ctx.username === owner,
      storeInPlace: vi.fn(async () => { throw new Error('the old pool was asked'); }),
      sharedPoolAssetRecords: async () => [],
      readableVaultAssetRecords: async () => [],
      readableFolderAssetRecords: async () => [],
      lockedVaultIds: async () => [],
      heldFilesIn: async () => [],
      fileVersionsIn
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

  describe('history', () => {
    test('a put file has one upload version, by whom and when', async () => {
      const stored = await put(MOLLY, PUBLIC, 'Harbour.png');
      const history = await files.history(stored.identifier, EVE);
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({ version: 1, by: 'molly', kind: 'upload' });
      expect(history[0]).not.toHaveProperty('synthesized');
      expect(Number.isNaN(Date.parse(history[0].at))).toBe(false);
    });

    test('a record stored with no history shows a version 1 marked synthesized, never written back', async () => {
      const stored = await put(MOLLY, PUBLIC, 'Old.png');
      const recordPath = path.join(site.pagesDir, `${stored.identifier}.file`);
      const parsed = matter(await fs.readFile(recordPath, 'utf8'));
      delete parsed.data.history;
      await fs.writeFile(recordPath, matter.stringify('', parsed.data));
      const history = await files.history(stored.identifier, EVE);
      expect(history).toEqual([expect.objectContaining({ version: 1, by: 'molly', kind: 'upload', synthesized: true })]);
      expect(matter(await fs.readFile(recordPath, 'utf8')).data).not.toHaveProperty('history');
    });

    test('shows each change, oldest first: the upload, a rename, a replace', async () => {
      const stored = await put(MOLLY, PUBLIC, 'Harbour.png');
      await files.rename(stored.identifier, 'Quay.png', MOLLY);
      await replace(MOLLY, PUBLIC, 'Quay.png', png(64));
      const history = await files.history(stored.identifier, EVE);
      expect(history.map(h => [h.version, h.kind, h.by])).toEqual([[1, 'upload', 'molly'], [2, 'rename', 'molly'], [3, 'replace', 'molly']]);
      expect(history[1].fields).toEqual(['filename']);
      expect(history[2].fields).toEqual(['content']);
      expect(history.map(h => h.at)).toEqual([...history.map(h => h.at)].sort());
    });

    test('a reader the walk refuses, and an id that is not there, are refused alike', async () => {
      const stored = await put(MOLLY, PUBLIC, 'Lease.png');
      for (const ctx of [NOBODY, ANON]) {
        await expect(files.history(stored.identifier, ctx)).rejects.toThrow(/Permission denied/);
      }
      await expect(files.history('11111111-1111-4111-8111-111111111111', EVE)).rejects.toThrow(/Permission denied/);
    });

    test('a vault file shows its history to its owner, and nobody else', async () => {
      const stored = await put(MOLLY, MOLLYS, 'Diary.png');
      expect((await files.history(stored.identifier, MOLLY, MOLLYS)).map(h => h.kind)).toEqual(['upload']);
      expect((await files.history(stored.identifier, MOLLY)).map(h => h.kind)).toEqual(['upload']);
      await expect(files.history(stored.identifier, EVE, MOLLYS)).rejects.toThrow(/Permission denied/);
      await expect(files.history(stored.identifier, EVE)).rejects.toThrow(/Permission denied/);
    });

    test('with the flag legacy the old pool answers and no record is read', async () => {
      const legacy = await recordSite(POLICIES, { 'ngdpbase.files.storage': 'legacy' });
      try {
        const spy = vi.fn(async () => [{ version: 1, at: '2026-01-01T00:00:00.000Z', by: 'molly', kind: 'upload' }]);
        legacy.managers.AttachmentManager = {
          syncPageMentions: async () => {}, mayInVault: async () => true, heldFilesIn: async () => [], fileVersionsIn: spy,
          sharedPoolAssetRecords: async () => [{ id: 'abc', name: 'x.png', mimeType: 'image/png', author: 'molly', uploaded: '2026-01-01T00:00:00.000Z', contentSize: 1, mentions: [] }],
          readableVaultAssetRecords: async () => [], readableFolderAssetRecords: async () => []
        };
        const door = new FileManager(legacy.engine as never);
        await door.history('abc', MOLLY).catch(() => undefined);
        expect(spy).toHaveBeenCalled();
        expect((await fs.readdir(legacy.pagesDir)).filter(f => f.endsWith('.file'))).toEqual([]);
      } finally {
        await legacy.close();
      }
    });
  });

  describe('rename', () => {
    test('keeps the uuid and the bytes, takes the new name, and the old name finds nothing', async () => {
      const bytes = png(24);
      const stored = await put(MOLLY, PUBLIC, 'Harbour.png', bytes);
      const result = await files.rename(stored.identifier, 'Quay.png', MOLLY);
      expect(result).toMatchObject({ id: stored.identifier, from: 'Harbour.png', to: 'Quay.png' });
      expect(await onDisk('.file')).toEqual([`${stored.identifier}.file`]);
      expect(await onDisk('.bin')).toEqual([`${stored.identifier}.bin`]);
      expect((await files.get(stored.identifier, EVE))?.filename).toBe('Quay.png');
      expect((await files.findByName('Quay.png', EVE)).map(f => f.id)).toEqual([stored.identifier]);
      expect(await files.findByName('Harbour.png', EVE)).toEqual([]);
      expect(await bytesOf(stored.identifier)).toEqual(bytes);
      expect(matter(await fs.readFile(path.join(site.pagesDir, `${stored.identifier}.file`), 'utf8')).data.title).toBe('Quay.png');
    });

    test('rewrites the by-name links of public pages: bracket link, labelled link, Image and ATTACH, and nothing else', async () => {
      const stored = await put(MOLLY, PUBLIC, 'Harbour.png');
      await put(MOLLY, PUBLIC, 'Other.png');
      await page('Trip', [
        'See [Harbour.png] and [the harbour|Harbour.png] and [{Image src=\'Harbour.png\'}] and [{ATTACH src=\'Harbour.png\'}].',
        'Not this: [Other.png], an escaped [[Harbour.png]], plain text Harbour.png, and [{Image src="Harbour.png"}].',
        '```',
        '[Harbour.png]',
        '```'
      ].join('\n'));
      await page('Quiet', 'Nothing about files here.');
      const result = await files.rename(stored.identifier, 'Quay.png', MOLLY);
      expect(result.pages).toEqual([{ name: 'Trip', result: 'updated' }]);
      const after = await text('Trip');
      expect(after).toContain('See [Quay.png] and [the harbour|Quay.png] and [{Image src=\'Quay.png\'}] and [{ATTACH src=\'Quay.png\'}].');
      expect(after).toContain('Not this: [Other.png], an escaped [[Harbour.png]], plain text Harbour.png, and [{Image src="Harbour.png"}].');
      expect(after).toContain('```\n[Harbour.png]\n```');
      expect(await text('Quiet')).toBe('Nothing about files here.');
    });

    test('a page the person may open but not change is left alone and reported', async () => {
      const stored = await put(MOLLY, PUBLIC, 'Harbour.png');
      await page('Trip', 'See [Harbour.png].');
      const result = await files.rename(stored.identifier, 'Quay.png', FILER);
      expect(result.pages).toEqual([{ name: 'Trip', result: 'skipped', reason: expect.any(String) }]);
      expect(await text('Trip')).toBe('See [Harbour.png].');
      expect((await files.get(stored.identifier, EVE))?.filename).toBe('Quay.png');
    });

    test('a person who may not change the file is refused, and nothing changes; an id that is not there is refused alike', async () => {
      const stored = await put(MOLLY, PUBLIC, 'Harbour.png');
      await page('Trip', 'See [Harbour.png].');
      for (const ctx of [EVE, NOBODY, ANON]) await rejectsWith(files.rename(stored.identifier, 'Quay.png', ctx), 'FORBIDDEN');
      await rejectsWith(files.rename('11111111-1111-4111-8111-111111111111', 'Quay.png', EVE), 'FORBIDDEN');
      expect((await files.get(stored.identifier, EVE))?.filename).toBe('Harbour.png');
      expect(await text('Trip')).toBe('See [Harbour.png].');
      expect(logAuditEvent.mock.calls.filter(c => (c[0] as { action: string }).action === 'asset-rename').map(c => (c[0] as { result?: string }).result)).toEqual(expect.not.arrayContaining(['success']));
      expect(lines('info').some(l => l.includes('file.rename.refused') && l.includes('FORBIDDEN'))).toBe(true);
    });

    test('a taken name in any letter case, a bad name, a changed extension and the same name are each refused', async () => {
      const a = await put(MOLLY, PUBLIC, 'Harbour.png');
      await put(MOLLY, PUBLIC, 'Quay.png');
      await rejectsWith(files.rename(a.identifier, 'QUAY.PNG', MOLLY), 'NAME_TAKEN');
      await rejectsWith(files.rename(a.identifier, 'a/b.png', MOLLY), 'BAD_NAME');
      await rejectsWith(files.rename(a.identifier, 'Harbour.jpg', MOLLY), 'EXTENSION');
      await rejectsWith(files.rename(a.identifier, 'Harbour.png', MOLLY), 'UNCHANGED');
      expect((await files.get(a.identifier, EVE))?.filename).toBe('Harbour.png');
    });

    test('two renames to one new name at the same moment: one succeeds, the other is NAME_TAKEN, and the place holds the name once', async () => {
      const a = await put(MOLLY, PUBLIC, 'Harbour.png');
      const b = await put(MOLLY, PUBLIC, 'Quay.png');
      const outcomes = await Promise.allSettled([
        files.rename(a.identifier, 'Wharf.png', MOLLY),
        files.rename(b.identifier, 'WHARF.png', MOLLY)
      ]);
      expect(outcomes.filter(o => o.status === 'fulfilled')).toHaveLength(1);
      const refused = outcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected');
      expect(refused).toHaveLength(1);
      expect(refused[0].reason).toBeInstanceOf(AttachmentRenameError);
      expect((refused[0].reason as AttachmentRenameError).code).toBe('NAME_TAKEN');
      const names = (await files.list(MOLLY)).map(f => f.filename.toLowerCase());
      expect(names.filter(n => n === 'wharf.png')).toHaveLength(1);
    });

    test('two vault files renamed to one name at the same moment, one given its vault and one not, still leave one holder of the name', async () => {
      const a = await put(MOLLY, MOLLYS, 'Plan.png');
      const b = await put(MOLLY, MOLLYS, 'Map.png');
      const where = { owner: 'molly', store: STORE };
      const history = { by: 'molly', kind: 'rename' as const, fields: ['filename'] };
      const outcomes = await Promise.allSettled([
        site.pm.updateFileRecord(a.identifier, { name: 'Wharf.png', history }, MOLLY),
        site.pm.updateFileRecord(b.identifier, { name: 'WHARF.png', history }, MOLLY, where)
      ]);
      expect(outcomes.filter(o => o.status === 'fulfilled')).toHaveLength(1);
      const refused = outcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected');
      expect(refused[0]?.reason).toBeInstanceOf(FileNameTaken);
      const names = (await files.list(MOLLY, { place: MOLLYS })).map(f => f.filename.toLowerCase());
      expect(names.filter(n => n === 'wharf.png')).toHaveLength(1);
    });

    test("a vault file's name is unique in its vault only: the public place may hold the name", async () => {
      const inVault = await put(MOLLY, MOLLYS, 'Plan.png');
      await put(MOLLY, PUBLIC, 'Taken.png');
      await files.rename(inVault.identifier, 'Taken.png', MOLLY);
      expect((await files.findByName('Taken.png', MOLLY, MOLLYS)).map(f => f.id)).toEqual([inVault.identifier]);
      expect((await files.findByName('Taken.png', MOLLY, PUBLIC))).toHaveLength(1);
    });

    test('is recorded before the change and again with the outcome, and bumps the file and attachment topics', async () => {
      const stored = await put(MOLLY, PUBLIC, 'Harbour.png');
      bump.mockClear();
      await files.rename(stored.identifier, 'Quay.png', MOLLY);
      const renames = logAuditEvent.mock.calls.map(c => c[0] as { action: string; metadata: Record<string, unknown> }).filter(e => e.action === 'asset-rename');
      expect(renames).toHaveLength(2);
      expect(JSON.stringify(renames[0].metadata)).toContain('start');
      expect(JSON.stringify(renames[1].metadata)).toContain('done');
      expect(bump.mock.calls.map(c => c[0])).toEqual(expect.arrayContaining([FILE_DATA_TOPIC, ATTACHMENT_DATA_TOPIC]));
      expect(lines('info').some(l => l.includes('file.rename.applied') && l.includes(stored.identifier))).toBe(true);
    });

    test('changes nothing when the first audit record cannot be written', async () => {
      const stored = await put(MOLLY, PUBLIC, 'Harbour.png');
      await page('Trip', 'See [Harbour.png].');
      logAuditEvent.mockRejectedValue(new Error('audit down'));
      await expect(files.rename(stored.identifier, 'Quay.png', MOLLY)).rejects.toThrow();
      expect((await files.get(stored.identifier, EVE))?.filename).toBe('Harbour.png');
      expect(await text('Trip')).toBe('See [Harbour.png].');
    });

    test('keeps the file found in search under its new name, in a vault too', async () => {
      const updatePageInIndex = vi.fn(async () => {});
      site.managers.SearchManager = { updatePageInIndex, removePageFromIndex: async () => {} };
      const stored = await put(MOLLY, PUBLIC, 'Harbour.png');
      updatePageInIndex.mockClear();
      await files.rename(stored.identifier, 'Quay.png', MOLLY);
      expect(updatePageInIndex).toHaveBeenCalledWith(`files/${stored.identifier}`, expect.objectContaining({ metadata: expect.objectContaining({ title: 'Quay.png' }) }));
    });

    test('with the flag legacy it is refused and no record is touched', async () => {
      const legacy = await recordSite(POLICIES, { 'ngdpbase.files.storage': 'legacy' });
      try {
        legacy.managers.AttachmentManager = { syncPageMentions: async () => {}, heldFilesIn: async () => [] };
        const door = new FileManager(legacy.engine as never);
        await expect(door.rename('11111111-1111-4111-8111-111111111111', 'Quay.png', MOLLY)).rejects.toThrow(/legacy|records/);
      } finally {
        await legacy.close();
      }
    });
  });

  describe('replace', () => {
    test('is a new version of the same uuid: new bytes, size and hash, and no old copy kept', async () => {
      const first = png(16);
      const second = png(300);
      const stored = await put(MOLLY, PUBLIC, 'Harbour.png', first);
      const result = await replace(MOLLY, PUBLIC, 'harbour.PNG', second);
      expect(result.identifier).toBe(stored.identifier);
      expect(await onDisk('.file')).toEqual([`${stored.identifier}.file`]);
      expect(await onDisk('.bin')).toEqual([`${stored.identifier}.bin`]);
      expect(await bytesOf(stored.identifier)).toEqual(second);
      const listed = await files.get(stored.identifier, EVE);
      expect(listed).toMatchObject({ filename: 'Harbour.png', contentSize: second.length });
      const history = await files.history(stored.identifier, EVE);
      expect(history.map(h => [h.version, h.kind, h.by])).toEqual([[1, 'upload', 'molly'], [2, 'replace', 'molly']]);
      expect(matter(await fs.readFile(path.join(site.pagesDir, `${stored.identifier}.file`), 'utf8')).data.sha256).toBeDefined();
    });

    test('the same bytes make no new version', async () => {
      const bytes = png(16);
      const stored = await put(MOLLY, PUBLIC, 'Harbour.png', bytes);
      const again = await replace(MOLLY, PUBLIC, 'Harbour.png', bytes);
      expect(again.identifier).toBe(stored.identifier);
      expect(await files.history(stored.identifier, EVE)).toHaveLength(1);
    });

    test('bytes that vet to the held file answer with the held size, not the size of what was offered', async () => {
      const held = png(16);
      const stored = await put(MOLLY, PUBLIC, 'Harbour.png', held);
      site.managers.ImportManager = { vetFile: (upload: Parameters<typeof coreVetting.vetFile>[0], c?: { username?: string }, run?: string) => coreVetting.vetFile({ ...upload, bytes: held }, c, run) };
      const offered = png(900);
      const again = await replace(MOLLY, PUBLIC, 'Harbour.png', offered);
      expect(again.identifier).toBe(stored.identifier);
      expect(offered.length).not.toBe(held.length);
      expect(again.contentSize).toBe(held.length);
      expect(again.size).toBe(held.length);
      expect(await files.history(stored.identifier, EVE)).toHaveLength(1);
    });

    test('a name the place does not hold is refused, and nothing is stored', async () => {
      await expect(replace(MOLLY, PUBLIC, 'Nothing.png', png(8))).rejects.toThrow(/no file named|not found/i);
      expect(await onDisk('.file')).toEqual([]);
      expect(await onDisk('.bin')).toEqual([]);
    });

    test('a person who may not change the file is refused, and the bytes stay', async () => {
      const first = png(16);
      const stored = await put(MOLLY, PUBLIC, 'Harbour.png', first);
      for (const ctx of [EVE, ANON]) await expect(replace(ctx, PUBLIC, 'Harbour.png', png(99))).rejects.toThrow(/Permission denied/);
      // A person who may not even open the file is told what an unknown name is told.
      const hidden = await replace(NOBODY, PUBLIC, 'Harbour.png', png(99)).then(() => null, (e: Error) => e.message);
      const unknown = await replace(NOBODY, PUBLIC, 'No Such File.png', png(99)).then(() => null, (e: Error) => e.message);
      expect(hidden).toMatch(/^Not found/);
      expect(hidden).toBe(unknown);
      expect(await bytesOf(stored.identifier)).toEqual(first);
      expect(await files.history(stored.identifier, EVE)).toHaveLength(1);
    });

    test('the site upload limits hold for the new bytes, and the old ones stay', async () => {
      const limited = await recordSite(POLICIES, { 'ngdpbase.attachment.maxsize': 4096 });
      try {
        limited.managers.AttachmentManager = { syncPageMentions: async () => {}, heldFilesIn: async () => [] };
        limited.managers.ImportManager = coreVetting;
        limited.managers.IdentityManager = { usernameOf: async (_c: unknown, n: string) => n, storedReferenceOf: async (_c: unknown, n: string) => n };
        const door = new FileManager(limited.engine as never);
        const first = png(8);
        const stored = await door.put(MOLLY, PUBLIC, { bytes: first, info: info('Harbour.png', first) });
        const big = png(9000);
        await expect(door.replace(MOLLY, PUBLIC, { bytes: big, info: info('Harbour.png', big) })).rejects.toThrow(/too large|not allowed/);
        expect((await limited.pm.getFileRecord(stored.identifier, MOLLY))?.bytes).toEqual(first);
      } finally {
        await limited.close();
      }
    });

    test('is recorded as an upload of the same id, bumps the file topic, is searched again, and logs one signal', async () => {
      const updatePageInIndex = vi.fn(async () => {});
      site.managers.SearchManager = { updatePageInIndex, removePageFromIndex: async () => {} };
      const stored = await put(MOLLY, PUBLIC, 'Harbour.png');
      logAuditEvent.mockClear();
      bump.mockClear();
      updatePageInIndex.mockClear();
      await replace(MOLLY, PUBLIC, 'Harbour.png', png(77));
      const events = logAuditEvent.mock.calls.map(c => c[0] as { action: string; metadata: Record<string, unknown> });
      expect(events.filter(e => e.action === 'asset-upload')).toHaveLength(1);
      expect(JSON.stringify(events[0].metadata)).toContain(stored.identifier);
      expect(bump.mock.calls.map(c => c[0])).toContain(FILE_DATA_TOPIC);
      expect(updatePageInIndex).toHaveBeenCalledWith(`files/${stored.identifier}`, expect.anything());
      expect(lines('info').some(l => l.includes('file.replace.applied') && l.includes(stored.identifier) && l.includes('version'))).toBe(true);
    });

    test('a vault read that fails for another reason is not called locked: the error stands, and the debug line has its name and code only (#3376)', async () => {
      const failure = Object.assign(new Error('EIO: i/o error, read /vault/Secret Name.png'), { code: 'EIO' });
      vi.spyOn(site.pm, 'heldFileRecords').mockRejectedValue(failure);
      const err = await replace(MOLLY, MOLLYS, 'Secret Name.png', png(8)).then(() => null, (e: Error) => e);
      expect(err).toBe(failure);
      expect(err?.message).not.toMatch(/Permission denied/);
      const debug = lines('debug').filter(l => l.includes('file.replace.read-failed'));
      expect(debug).toHaveLength(1);
      expect(debug[0]).toContain('EIO');
      expect(debug[0]).toContain('Error');
      expect(debug[0]).not.toContain('Secret Name');
    });

    test('a vault that is locked is still refused as locked, with file.replace.refused (#3376)', async () => {
      (site.managers.AttachmentManager as { lockedVaultIds: () => Promise<string[]> }).lockedVaultIds = async () => [STORE];
      vi.spyOn(site.pm, 'heldFileRecords').mockRejectedValue(new Error('the vault is sealed'));
      await expect(replace(MOLLY, MOLLYS, 'Secret Name.png', png(8))).rejects.toThrow(/Permission denied: this vault is locked/);
      expect(lines('info').some(l => l.includes('file.replace.refused') && l.includes('FORBIDDEN'))).toBe(true);
    });

    test('a refusal logs file.replace.refused with a code and no name', async () => {
      await put(MOLLY, PUBLIC, 'Harbour.png');
      await replace(EVE, PUBLIC, 'Harbour.png', png(5)).catch(() => undefined);
      const refused = lines('info').concat(lines('warn')).filter(l => l.includes('file.replace.refused'));
      expect(refused).toHaveLength(1);
      expect(refused[0]).not.toContain('Harbour.png');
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

    test('rename, replace and history work while open, keep both files sealed, and name nothing in a log or an audit record', async () => {
      const stored = await put(MOLLY, MOLLYS, 'Secret Name.png', png(40));
      await files.rename(stored.identifier, 'Hidden Quay.png', MOLLY);
      await replace(MOLLY, MOLLYS, 'Hidden Quay.png', png(80));
      expect((await files.history(stored.identifier, MOLLY, MOLLYS)).map(h => h.kind)).toEqual(['upload', 'rename', 'replace']);
      const dir = path.dirname(storeMetaPath(site.pagesDir, 'molly', STORE));
      const entries = await fs.readdir(dir);
      const bin = entries.find(f => f.endsWith('.bin'));
      const record = entries.find(f => f.endsWith('.file'));
      expect(bin && isSealedBytes(await fs.readFile(path.join(dir, bin)))).toBe(true);
      const sealedRecord = record ? await fs.readFile(path.join(dir, record), 'utf8') : '';
      for (const secret of ['Secret Name', 'Hidden Quay', 'upload', 'replace']) expect(sealedRecord.includes(secret)).toBe(false);
      // The shared page walk's own decision lines name a vault page as they do for a page (reported on the PR); the door's lines and the audit records do not.
      const everything = JSON.stringify([...logAuditEvent.mock.calls, ...(['info', 'warn', 'error', 'debug'] as const).flatMap(lines).filter(l => l.includes('[FileManager]'))]);
      expect(everything).not.toContain('Secret Name');
      expect(everything).not.toContain('Hidden Quay');
    });

    test('while locked, history, rename and replace are refused and nothing changes', async () => {
      const stored = await put(MOLLY, MOLLYS, 'Secret Name.png', png(40));
      clearUnlockedPrivateStores();
      await expect(files.history(stored.identifier, MOLLY, MOLLYS)).rejects.toThrow(/Permission denied/);
      await expect(files.history(stored.identifier, MOLLY)).rejects.toThrow(/Permission denied/);
      await rejectsWith(files.rename(stored.identifier, 'Hidden Quay.png', MOLLY), 'FORBIDDEN');
      await expect(replace(MOLLY, MOLLYS, 'Secret Name.png', png(80))).rejects.toThrow();
      const dir = path.dirname(storeMetaPath(site.pagesDir, 'molly', STORE));
      expect((await fs.readdir(dir)).filter(f => f.endsWith('.file') || f.endsWith('.bin'))).toHaveLength(2);
    });
  });
});
