/**
 * #3308: a file's search document carries `kind: 'file'` also when it was
 * written before the marker existed, and when an index is rebuilt.
 *
 * Public index: a `documents.json` saved without the marker is marked at the
 * next start, with no read of any record; a cold or forced rebuild and the
 * first start of a site with no `documents.json` mark it as they build it.
 * Vault index: a store's `search-index.json` saved without the marker is
 * marked when missing indexes are built, and a repair of the store index keeps
 * its file documents.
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
import SearchManager from '../SearchManager';
import MiniSearchProvider from '../../providers/MiniSearchProvider';
import { formatPrivatePageName } from '../../utils/privateStorePath';
import type PageManager from '../PageManager';
import type { ActorContext } from '../../context/ActorContext';
import { markSubject } from '../../context/coreMint';

const user = (username: string, roles: string[]): ActorContext => (markSubject({ username, roles, isAuthenticated: true, privateStoreHandle: `sid-${username}` })) as never;
const ADMIN = user('admin', ['creator']);
const MOLLY = user('molly', ['rd', 'wr', 'vault-owner']);
const EVE = user('eve', ['rd', 'vault-owner']);
const BYTES = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0xfe, 0x80]);
const STORE = 'papers';
const LONG_AGO = new Date('2020-01-01T00:00:00Z');

const allow = (id: string, role: string, actions: string[], type = 'page') => ({
  id, name: id, priority: 50, effect: 'allow',
  subjects: [{ type: 'role', value: role }],
  resources: [{ type, pattern: '*' }],
  actions
});
const POLICIES = [
  allow('r', 'rd', ['page-read', 'asset-read']),
  allow('c', 'creator', ['page-create', 'page-read', 'page-edit']),
  allow('vo', 'vault-owner', ['page-create', 'page-read', 'page-edit', 'page-delete', 'asset-read', 'asset-edit', 'asset-delete'], 'vault')
];
const word = (): string => `w${randomUUID().replace(/-/g, '').slice(0, 12)}`;

describe('the public index marks a file document (#3308)', () => {
  let site: RecordSite;
  let pm: PageManager;
  let sm: SearchManager;
  let mini: MiniSearchProvider;
  let documentsFile: string;
  let fileWord: string;
  let pageWord: string;
  let fileKey: string;

  const start = async (): Promise<void> => {
    mini = new MiniSearchProvider(site.engine as never);
    await mini.initialize();
    await mini.buildIndex('startup');
    sm = new SearchManager(site.engine as never);
    (sm as unknown as { provider: unknown }).provider = mini;
    site.managers.SearchManager = sm;
  };
  const onDisk = async (): Promise<Record<string, { kind?: string }>> => (await fs.readJson(documentsFile)).documents;
  const find = (q: string) => sm.searchWithContext({ userContext: EVE }, q);
  /** The saved index as an older version wrote it: no document has a marker. */
  const stripMarkers = async (): Promise<void> => {
    const saved = await fs.readJson(documentsFile) as { documents: Record<string, Record<string, unknown>> };
    for (const doc of Object.values(saved.documents)) delete doc.kind;
    await fs.writeJson(documentsFile, saved);
    await fs.utimes(documentsFile, LONG_AGO, LONG_AGO);
  };

  beforeEach(async () => {
    site = await recordSite(POLICIES, { 'ngdpbase.search.provider.minisearch.flushinterval': 3_600_000 });
    site.managers.ConfigurationManager = {
      ...(site.managers.ConfigurationManager as object),
      getResolvedDataPath: (k: string, d: unknown) => (k === 'ngdpbase.search.provider.minisearch.indexdir' ? path.join(site.dir, 'search-index') : d)
    };
    pm = site.pm;
    documentsFile = path.join(site.dir, 'search-index', 'documents.json');
    await start();
    [fileWord, pageWord] = [word(), word()];
    const saved = await pm.saveFileRecord({ name: `Lease ${word()}.pdf`, bytes: BYTES, encodingFormat: 'application/pdf', metadata: { 'system-category': 'general', bodyText: fileWord } }, ADMIN);
    fileKey = `files/${saved.uuid}`;
    await pm.savePage(`Notes ${word()}`, `about ${pageWord}`, { 'system-category': 'general' }, ADMIN);
    await (mini as unknown as { persistDocuments(): Promise<void> }).persistDocuments();
    await mini.close();
    await stripMarkers();
  });

  afterEach(async () => {
    await mini.close();
    await site.close();
  });

  test('a saved index without the marker is marked at start: the file hit carries it, the page hit does not, and the disk holds it', async () => {
    await start();
    const [fileHit] = await find(fileWord);
    expect(fileHit).toMatchObject({ name: fileKey, kind: 'file' });
    const [pageHit] = await find(pageWord);
    expect('kind' in pageHit).toBe(false);

    const saved = await onDisk();
    expect(saved[fileKey].kind).toBe('file');
    expect(Object.entries(saved).filter(([name, doc]) => name !== fileKey && 'kind' in doc)).toEqual([]);
  });

  test('a second start finds every file document marked and writes nothing', async () => {
    await start();
    await mini.close();
    await fs.utimes(documentsFile, LONG_AGO, LONG_AGO);
    const before = await fs.readFile(documentsFile, 'utf8');

    const getAllRecords = vi.spyOn(pm, 'listSharedFileSearchData');
    await start();
    expect(getAllRecords).not.toHaveBeenCalled();
    expect((await fs.stat(documentsFile)).mtimeMs).toBe(LONG_AGO.getTime());
    expect(await fs.readFile(documentsFile, 'utf8')).toBe(before);
    expect((await find(fileWord))[0]).toMatchObject({ kind: 'file' });
  });

  test('a forced rebuild in the same process keeps the marker, on the hit and on disk', async () => {
    await start();
    await mini.rebuild();
    const [fileHit] = await find(fileWord);
    expect(fileHit).toMatchObject({ name: fileKey, kind: 'file' });
    const [pageHit] = await find(pageWord);
    expect('kind' in pageHit).toBe(false);
    const saved = await onDisk();
    expect(saved[fileKey].kind).toBe('file');
    expect(Object.entries(saved).filter(([name, doc]) => name !== fileKey && 'kind' in doc)).toEqual([]);
  });

  test('the first start of a site with no documents.json marks the file as it builds the index', async () => {
    await fs.remove(documentsFile);
    await start();
    const [fileHit] = await find(fileWord);
    expect(fileHit).toMatchObject({ name: fileKey, kind: 'file' });
    const [pageHit] = await find(pageWord);
    expect('kind' in pageHit).toBe(false);
    expect((await onDisk())[fileKey].kind).toBe('file');
  });
});

describe("a vault's search index marks its file documents (#3308)", () => {
  let site: RecordSite;
  let pm: PageManager;
  let uuid: string;
  let pageUuid: string;

  const read = () => site.provider.readStoreSearchDocuments!(MOLLY, 'molly', STORE);
  /** The store's index as an older version wrote it: no document has a marker. */
  const stripMarkers = async (): Promise<void> => {
    const docs = await read();
    for (const doc of Object.values<Record<string, unknown>>(docs)) delete doc.kind;
    await site.provider.writeStoreSearchDocuments!(MOLLY, 'molly', STORE, docs);
  };

  beforeEach(async () => {
    site = await recordSite(POLICIES);
    pm = site.pm;
    site.managers.ValidationManager = { ...(site.managers.ValidationManager as object), generatePrivateSlug: () => 'vaults--molly-papers-contents' };
    await pm.savePage(formatPrivatePageName('molly', STORE, 'Contents'), `what is in here ${word()}`, {}, MOLLY);
    uuid = (await pm.saveFileRecord({ name: 'Diary Scan.pdf', bytes: BYTES, encodingFormat: 'application/pdf', metadata: { bodyText: word() }, place: { owner: 'molly', store: STORE } }, MOLLY)).uuid;
    pageUuid = Object.keys(await read()).find(id => id !== uuid)!;
    await stripMarkers();
  });

  afterEach(async () => {
    await site.close();
  });

  test('a saved index without the marker is marked when missing indexes are built; the page document is not', async () => {
    expect('kind' in (await read())[uuid]).toBe(false);
    await pm.buildMissingStoreSearchIndexes(MOLLY, 'molly');
    const docs = await read();
    expect(docs[uuid]).toMatchObject({ uuid, kind: 'file', title: 'Diary Scan.pdf' });
    expect('kind' in docs[pageUuid]).toBe(false);
    const [match] = await pm.searchOwnPrivatePages(MOLLY, { query: 'Diary' });
    expect(match.document).toMatchObject({ uuid, kind: 'file' });
  });

  test('a second run reads no record and writes nothing', async () => {
    await pm.buildMissingStoreSearchIndexes(MOLLY, 'molly');
    const reads = vi.spyOn(site.provider, 'getFileRecordMetadata');
    const writes = vi.spyOn(site.provider, 'writeStoreSearchDocuments');
    await pm.buildMissingStoreSearchIndexes(MOLLY, 'molly');
    expect(reads).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
  });

  test('a record with no document in the index gets one, marked', async () => {
    const docs = await read();
    delete docs[uuid];
    await site.provider.writeStoreSearchDocuments!(MOLLY, 'molly', STORE, docs);
    await pm.buildMissingStoreSearchIndexes(MOLLY, 'molly');
    expect((await read())[uuid]).toMatchObject({ uuid, kind: 'file', title: 'Diary Scan.pdf' });
  });

  test('a repair of the store index keeps the file document, marked', async () => {
    expect(await pm.rebuildStoreSearchIndex(MOLLY, 'molly', STORE)).toBe(2);
    const docs = await read();
    expect(docs[uuid]).toMatchObject({ uuid, kind: 'file', title: 'Diary Scan.pdf' });
    expect('kind' in docs[pageUuid]).toBe(false);
  });
});
