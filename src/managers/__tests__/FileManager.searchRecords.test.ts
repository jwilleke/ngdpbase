/**
 * #3306 (epic #1851): with `ngdpbase.files.storage=records`, `FileManager.search`
 * reads the page path instead of scanning the attachment pool, and the page search
 * index supplies a PDF's text. A real FileManager over a real PageManager, a real
 * SearchManager over a real MiniSearchProvider, and the real policy stack, on a
 * temp directory.
 *
 * With the flag `legacy` the old scan answers as before.
 */
vi.unmock('../PageManager');
vi.unmock('../SearchManager');
vi.unmock('../../providers/VersioningFileProvider');
vi.unmock('../../providers/FileSystemProvider');
vi.unmock('../../providers/MiniSearchProvider');

import fs from 'fs-extra';
import path from 'path';
import { randomUUID } from 'crypto';
import { recordSite, type RecordSite } from '../../__tests__/__fixtures__/recordSite';
import FileManager from '../FileManager';
import SearchManager from '../SearchManager';
import MiniSearchProvider from '../../providers/MiniSearchProvider';
import { coreVetting } from '../../test-support/filesDoor';
import { TEST_PRIVATE_STORE_KDF, createEncryptedStore, createUserKeys, unwrapDek } from '../../utils/privateStoreCrypto';
import { formatPrivatePageName, privateUserKeysPath, storeMetaPath } from '../../utils/privateStorePath';
import { clearUnlockedPrivateStores, setUnlockedDek, unlockPrivateStores } from '../../utils/privateStoreUnlock';
import type { ActorContext } from '../../context/ActorContext';
import type { AssetRecord } from '../../types/Asset';
import { markSubject } from '../../context/coreMint';

const user = (username: string, roles: string[]): ActorContext =>
  (markSubject({ username, roles, isAuthenticated: true, privateStoreHandle: `sid-${username}` })) as never;
const ADMIN = user('admin', ['creator']);
const MOLLY = user('molly', ['rd', 'wr', 'vault-owner']);
const EVE = user('eve', ['rd', 'vault-owner']);
const BYTES = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0xfe, 0x80]);
const STORE = 'papers';

const allow = (id: string, role: string, actions: string[], type = 'page') => ({
  id, name: id, priority: 50, effect: 'allow',
  subjects: [{ type: 'role', value: role }],
  resources: [{ type, pattern: '*' }],
  actions
});
const POLICIES = [
  allow('r', 'rd', ['page-read', 'asset-read']),
  allow('w', 'wr', ['page-edit', 'asset-edit']),
  allow('c', 'creator', ['page-create', 'page-read', 'page-edit']),
  allow('vo', 'vault-owner', ['page-read', 'page-edit', 'page-delete', 'asset-read', 'asset-edit', 'asset-delete'], 'vault')
];

/** A word nobody would type by accident, so a hit can only come from the record that holds it. */
const word = (): string => `w${randomUUID().replace(/-/g, '').slice(0, 12)}`;

describe('FileManager.search on records (#3306)', () => {
  let site: RecordSite;
  let files: FileManager;
  let sm: SearchManager;
  let mini: MiniSearchProvider;
  let spies: { sharedPool: ReturnType<typeof vi.fn>; vaults: ReturnType<typeof vi.fn>; folders: ReturnType<typeof vi.fn> };
  let folderAssets: AssetRecord[];
  let folderTextHits: Record<string, string[]>;
  let legacyPool: AssetRecord[];
  let flag: string;

  const asset = (id: string, filename: string, extra: Partial<AssetRecord> = {}): AssetRecord => ({
    id, providerId: 'local', filename, keywords: [], encodingFormat: 'application/pdf', url: `/attachments/${id}`,
    mentions: [], metadata: {}, insertSnippet: `[{ATTACH src='${filename}'}]`, dateCreated: '2026-01-01T00:00:00.000Z', ...extra
  });

  beforeEach(async () => {
    flag = 'records';
    folderAssets = [];
    folderTextHits = {};
    legacyPool = [];
    site = await recordSite(POLICIES, { 'ngdpbase.search.provider.minisearch.flushinterval': 3_600_000, 'ngdpbase.search.maxresults': 2 });
    const base = site.managers.ConfigurationManager as { getProperty: (k: string, d: unknown) => unknown; getResolvedDataPath: (k: string, d: unknown) => unknown };
    site.managers.ConfigurationManager = {
      ...base,
      getProperty: (k: string, d: unknown) => (k === 'ngdpbase.files.storage' ? flag : base.getProperty(k, d)),
      getResolvedDataPath: (k: string, d: unknown) => (k === 'ngdpbase.search.provider.minisearch.indexdir' ? path.join(site.dir, 'search-index') : base.getResolvedDataPath(k, d))
    };
    mini = new MiniSearchProvider(site.engine as never);
    await mini.initialize();
    await mini.buildIndex();
    sm = new SearchManager(site.engine as never);
    (sm as unknown as { provider: unknown }).provider = mini;
    site.managers.SearchManager = sm;
    spies = {
      // As the store answers: with a query, the rows whose name matches.
      sharedPool: vi.fn(async (q?: { query?: string }) => legacyPool.filter((a) => !q?.query || a.filename.toLowerCase().includes(q.query.toLowerCase()))),
      vaults: vi.fn(async () => []),
      // The shared-folder read is the one legacy read that stays: a query keeps the folder files the stored text or name matches.
      folders: vi.fn(async (_ctx: unknown, q?: { query?: string }) => {
        const wanted = q?.query?.toLowerCase();
        const files = folderAssets.filter((a) => !wanted || a.filename.toLowerCase().includes(wanted) || (folderTextHits[wanted] ?? []).includes(a.id));
        return files.length ? [{ folder: 'finance', files }] : [];
      })
    };
    site.managers.AttachmentManager = {
      syncPageMentions: async () => {},
      mayInVault: async (ctx: ActorContext, _action: string, owner: string) => ctx.username === owner,
      sharedPoolAssetRecords: spies.sharedPool,
      readableVaultAssetRecords: spies.vaults,
      readableFolderAssetRecords: spies.folders,
      lockedVaultIds: async () => [],
      heldFilesIn: async () => []
    };
    site.managers.ImportManager = coreVetting;
    site.managers.SharedFolderManager = { mayInFolder: async () => true, folderNames: () => ['finance'], foldersReadableBy: async () => ['finance'] };
    site.managers.IdentityManager = { usernameOf: async (_c: unknown, n: string) => n, storedReferenceOf: async (_c: unknown, n: string) => n, identityIdOf: async (_c: unknown, n: string) => `id-${n}` };
    files = new FileManager(site.engine as never);
    site.managers.FileManager = files;
  });

  afterEach(async () => {
    await mini.close();
    clearUnlockedPrivateStores();
    await site.close();
  });

  const save = (name: string, metadata: Record<string, unknown> = {}, encodingFormat = 'application/pdf', actor: ActorContext = ADMIN, place?: { owner: string; store: string }) =>
    site.pm.saveFileRecord({ name, bytes: BYTES, encodingFormat, metadata: { 'system-category': 'general', author: 'molly', ...metadata }, ...(place ? { place } : {}) }, actor);

  /** Molly's sealed vault, made ready to hold files and unlocked for her session; a store is searched once it holds a page. */
  async function openVault(): Promise<void> {
    const created = await createUserKeys('pw', { kdf: TEST_PRIVATE_STORE_KDF });
    const record = createEncryptedStore(created.kek);
    await fs.ensureDir(path.dirname(privateUserKeysPath(site.pagesDir, 'molly')));
    await fs.writeJson(privateUserKeysPath(site.pagesDir, 'molly'), created.envelope);
    await fs.ensureDir(path.dirname(storeMetaPath(site.pagesDir, 'molly', STORE)));
    await fs.writeJson(storeMetaPath(site.pagesDir, 'molly', STORE), record);
    unlockPrivateStores('sid-molly', 'molly', created.kek);
    setUnlockedDek('sid-molly', STORE, unwrapDek(created.kek, record));
    site.managers.ValidationManager = { ...(site.managers.ValidationManager as object), generatePrivateSlug: () => 'vaults--molly-papers-contents' };
    await site.provider.savePage(formatPrivatePageName('molly', STORE, 'Contents'), 'what is in here', {}, MOLLY);
  }

  const ids = async (ctx: ActorContext, filter: Parameters<FileManager['search']>[1] = {}) => (await files.search(ctx, filter)).map((h) => h.file.id).sort();

  // 1
  test('a search returns each file once and never asks the old pool for public or vault files', async () => {
    const a = await save(`Lease ${word()}.pdf`);
    const b = await save(`Photo ${word()}.png`, {}, 'image/png');
    const hits = await files.search(MOLLY, {});
    expect(hits.map((h) => h.file.id).sort()).toEqual([a.uuid, b.uuid].sort());
    expect(new Set(hits.map((h) => h.file.id)).size).toBe(hits.length);
    expect(spies.sharedPool).not.toHaveBeenCalled();
    expect(spies.vaults).not.toHaveBeenCalled();
  });

  // 2
  test('a shared-folder file is found by its name and by its PDF text, and the filters apply to it', async () => {
    const inText = word();
    folderAssets = [asset('f1', 'Budget.pdf', { keywords: ['money'], author: 'molly' }), asset('f2', 'Minutes.png', { encodingFormat: 'image/png' })];
    folderTextHits[inText.toLowerCase()] = ['f1'];
    expect(await ids(MOLLY, { text: 'budget' })).toEqual(['f1']);
    expect(await ids(MOLLY, { text: inText })).toEqual(['f1']);
    expect(await ids(MOLLY, { type: 'image/' })).toEqual(['f2']);
    expect(await ids(MOLLY, { keywords: ['money'] })).toEqual(['f1']);
  });

  // 3
  test('the same files stored as records and as legacy rows give the same ids for the same filters', async () => {
    const lease = await save('Lease.pdf', { keywords: ['legal'], description: 'the lease', created: '2026-03-01T00:00:00.000Z' });
    const photo = await save('Walk.png', { keywords: ['trip'], created: '2026-05-01T00:00:00.000Z' }, 'image/png');
    const asLegacy = (r: { file: { id: string; filename: string; encodingFormat: string; keywords: string[]; description?: string; dateCreated?: string } }): AssetRecord =>
      asset(r.file.id, r.file.filename, { encodingFormat: r.file.encodingFormat, keywords: r.file.keywords, ...(r.file.description ? { description: r.file.description } : {}), ...(r.file.dateCreated ? { dateCreated: r.file.dateCreated } : {}), author: 'molly' });
    const all = await files.search(MOLLY, {});
    expect(all.map((h) => h.file.id).sort()).toEqual([lease.uuid, photo.uuid].sort());
    const filters = [{}, { type: 'image/' }, { owner: 'molly' }, { keywords: ['legal'] }, { category: 'general' }, { since: '2026-04-01' }, { until: '2026-04-01' }, { mimeCategory: 'document' as const }, { place: { kind: 'public' as const } }, { text: 'lease' }];
    const recordIds = await Promise.all(filters.map((f) => ids(MOLLY, f)));
    flag = 'legacy';
    legacyPool = all.map(asLegacy);
    const legacyIds = await Promise.all(filters.map((f) => ids(MOLLY, f)));
    expect(recordIds).toEqual(legacyIds);
    expect(recordIds[0]).toHaveLength(2);
  });

  // 4
  test('fields the index does not hold still match: owner, media type and a fragment of the file name', async () => {
    const saved = await save('Quarterly-Report-Final.pdf', { author: 'molly' });
    expect(await ids(MOLLY, { text: 'molly' })).toEqual([saved.uuid]);
    expect(await ids(MOLLY, { text: 'application/pdf' })).toEqual([saved.uuid]);
    expect(await ids(MOLLY, { text: 'erly-rep' })).toEqual([saved.uuid]);
    expect(await ids(MOLLY, { text: 'image/' })).toEqual([]);
  });

  // 5
  test('pages that outrank a file for the same word do not crowd it out, and the page search leaves files out', async () => {
    const w = word();
    const f1 = await save(`${w} one.pdf`);
    const f2 = await save(`${w} two.pdf`);
    const f3 = await save(`${w} three.pdf`);
    await site.pm.savePage(`Note ${w}`, `about ${w}`, { title: `Note ${w}`, 'system-category': 'general' }, ADMIN as never);
    await site.pm.savePage(`Other ${w}`, `also ${w}`, { title: `Other ${w}`, 'system-category': 'general' }, ADMIN as never);
    const found = await sm.searchFileIds(MOLLY, w);
    expect([...found].sort()).toEqual([f1.uuid, f2.uuid, f3.uuid].sort());
    const pages = await sm.advancedSearchWithContext({ userContext: MOLLY }, { query: w, searchIn: ['all'], kind: 'page', maxResults: 2 });
    expect(pages.map((p) => p.name).sort()).toEqual([`Note ${w}`, `Other ${w}`].sort());
    expect(pages.every((p) => p.kind === undefined)).toBe(true);
  });

  // 6
  test('a PDF is found through the index by a word in its text and by a word prefix; a vault PDF only by its owner', async () => {
    const inText = word();
    const pdf = await save('Scan.pdf', { bodyText: `the ${inText} clause` });
    expect(await ids(MOLLY, { text: inText })).toEqual([pdf.uuid]);
    expect(await ids(MOLLY, { text: inText.slice(0, 8) })).toEqual([pdf.uuid]);
    await openVault();
    const vaultWord = word();
    const vaultPdf = await savePrivate(MOLLY, `Diary ${word()}.pdf`, vaultWord);
    expect(await ids(MOLLY, { text: vaultWord })).toEqual([vaultPdf]);
    expect(await ids(EVE, { text: vaultWord })).toEqual([]);
  });

  // 7
  test('with legacy the scan answers from the old pool, as before', async () => {
    flag = 'legacy';
    legacyPool = [asset('p1', 'Old lease.pdf', { author: 'molly' })];
    const asked = vi.spyOn(sm, 'searchFileIds');
    const hits = await files.search(MOLLY, { text: 'lease' });
    expect(hits.map((h) => h.asset.id)).toEqual(['p1']);
    expect(asked).not.toHaveBeenCalled();
    expect(spies.sharedPool).toHaveBeenCalled();
  });

  // 8
  test('a reader gets a vault file only from their own vault, each file once', async () => {
    await openVault();
    const vaultWord = word();
    const mine = await savePrivate(MOLLY, `Mine ${word()}.pdf`, vaultWord);
    const pub = await save(`Pub ${word()}.pdf`);
    expect((await ids(MOLLY)).sort()).toEqual([mine, pub.uuid].sort());
    expect(await ids(EVE)).toEqual([pub.uuid]);
    expect(await ids(EVE, { text: vaultWord })).toEqual([]);
  });

  // 9
  test('the asset row of a record file has the keys of a legacy row of the same file', async () => {
    const saved = await save('Lease.pdf', { description: 'the lease', keywords: ['legal'], created: '2026-03-01T00:00:00.000Z' });
    const [hit] = await files.search(MOLLY, { text: 'lease' });
    const legacy = asset(saved.uuid, 'Lease.pdf', { description: 'the lease', keywords: ['legal'], contentSize: 8, dateModified: '2026-03-02T00:00:00.000Z', author: 'molly', name: 'Lease.pdf' });
    expect(Object.keys(hit.asset).filter((k) => k in legacy).sort()).toEqual(Object.keys(hit.asset).sort().filter((k) => k in legacy));
    for (const k of ['id', 'providerId', 'filename', 'description', 'keywords', 'encodingFormat', 'url', 'mentions', 'dateCreated', 'author', 'metadata', 'insertSnippet']) {
      expect(Object.keys(hit.asset)).toContain(k);
    }
    expect(hit.asset.id).toBe(saved.uuid);
    expect(hit.asset.providerId).toBe('local');
  });

  /** Saves a PDF in `ctx`'s own vault with `text` as its text layer; returns its uuid. */
  async function savePrivate(ctx: ActorContext, name: string, text: string): Promise<string> {
    const saved = await save(name, { bodyText: text, 'system-category': 'general' }, 'application/pdf', ctx, { owner: ctx.username, store: STORE });
    return saved.uuid;
  }
});
