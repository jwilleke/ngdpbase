/**
 * #3275: a file record is in the same search index as the pages, with the same
 * visibility cut. A real PageManager and versioning provider, a real
 * SearchManager over a real MiniSearchProvider, and the real policy stack, all
 * on a temp directory.
 *
 * A PDF is found by its name and by the text ICE vetting keeps on the record
 * (`bodyText`); a photo, video or zip by its name, description and keywords
 * only. A hit is kept only when the record walk of #3274 lets the reader read
 * the record, so a reader it refuses gets no row and no snippet. A vault's
 * file goes to its store's own index, never the shared one.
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
import logger from '../../utils/logger';
import { formatPrivatePageName, privateUserKeysPath, storeMetaPath } from '../../utils/privateStorePath';
import { TEST_PRIVATE_STORE_KDF, createEncryptedStore, createUserKeys, unwrapDek } from '../../utils/privateStoreCrypto';
import { clearUnlockedPrivateStores, setUnlockedDek, unlockPrivateStores } from '../../utils/privateStoreUnlock';
import type PageManager from '../PageManager';
import type { ActorContext } from '../../context/ActorContext';
import { markSubject } from '../../context/coreMint';

const user = (username: string, roles: string[]): ActorContext => (markSubject({ username, roles, isAuthenticated: true, privateStoreHandle: `sid-${username}` })) as never;
/** Saves the generated pages and the public files. */
const ADMIN = user('admin', ['creator']);
const MOLLY = user('molly', ['rd', 'wr', 'vault-owner']);
const EVE = user('eve', ['rd', 'vault-owner']);
/** Holds no read on the public space at all. */
const DELETER = user('kay', ['rd', 'deleter']);
const NOBODY = user('nobody', ['vault-owner']);
const ANON = markSubject({ username: 'Anonymous', roles: ['anonymous'], isAuthenticated: false }) as never;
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
  // A role that may edit pages and not files: what a record stored as markdown must not reach.
  allow('pe', 'page-editor', ['page-read', 'page-edit', 'asset-read']),
  allow('po', 'page-only', ['page-read']),
  allow('c', 'creator', ['page-create', 'page-read', 'page-edit']),
  allow('dl', 'deleter', ['page-delete', 'asset-delete']),
  allow('vo', 'vault-owner', ['page-read', 'page-edit', 'page-delete', 'asset-read', 'asset-edit', 'asset-delete'], 'vault')
];

/** A word nobody would type by accident, so a hit can only come from the record that holds it. */
const word = (): string => `w${randomUUID().replace(/-/g, '').slice(0, 12)}`;

describe('file records share the search index with pages (#3275)', () => {
  let site: RecordSite;
  let pm: PageManager;
  let sm: SearchManager;
  let mini: MiniSearchProvider;

  beforeEach(async () => {
    site = await recordSite(POLICIES, { 'ngdpbase.search.provider.minisearch.flushinterval': 3_600_000 });
    site.managers.ConfigurationManager = {
      ...(site.managers.ConfigurationManager as object),
      getResolvedDataPath: (k: string, d: unknown) => (k === 'ngdpbase.search.provider.minisearch.indexdir' ? path.join(site.dir, 'search-index') : d)
    };
    pm = site.pm;
    mini = new MiniSearchProvider(site.engine as never);
    await mini.initialize();
    await mini.buildIndex();
    sm = new SearchManager(site.engine as never);
    (sm as unknown as { provider: unknown }).provider = mini;
    site.managers.SearchManager = sm;
  });

  afterEach(async () => {
    await mini.close();
    clearUnlockedPrivateStores();
    await site.close();
  });

  const find = (ctx: unknown, q: string) => sm.searchWithContext({ userContext: ctx }, q);
  const savePdf = (name: string, text: string, metadata: Record<string, unknown> = {}) =>
    pm.saveFileRecord({ name, bytes: BYTES, encodingFormat: 'application/pdf', metadata: { 'system-category': 'general', bodyText: text, ...metadata } }, ADMIN);
  const key = (uuid: string) => `files/${uuid}`;

  describe('a PDF', () => {
    test('a reader the walk allows finds it by its name and by its text, with a snippet of the text', async () => {
      const inText = word();
      const saved = await savePdf(`Lease ${word()}.pdf`, `The ${inText} clause of the lease.`, { audience: ['molly'] });
      const byName = await find(MOLLY, (await pm.getFileRecord(saved.uuid, MOLLY))!.metadata.title as string);
      expect(byName.map(h => h.name)).toContain(key(saved.uuid));
      const byText = await find(MOLLY, inText);
      expect(byText.map(h => h.name)).toEqual([key(saved.uuid)]);
      expect(byText[0].snippet).toContain(inText);
    });

    test('a reader outside its audience gets no hit and no snippet, by name or by text', async () => {
      const inText = word();
      const title = word();
      await savePdf(`${title}.pdf`, `The ${inText} clause.`, { audience: ['molly'] });
      for (const ctx of [EVE, ANON]) {
        for (const q of [inText, title]) {
          const hits = await find(ctx, q);
          expect(hits).toEqual([]);
        }
      }
    });

    test('a reader with no read on the place the record sits in gets no hit and no snippet', async () => {
      const inText = word();
      await savePdf(`Menu ${word()}.pdf`, `Soup of the day: ${inText}.`);
      expect((await find(EVE, inText)).length).toBe(1);
      const hits = await find(NOBODY, inText);
      expect(hits).toEqual([]);
      expect(JSON.stringify(hits)).not.toContain(inText);
    });

    test('the walk is asked as a file: a reader with page-read and no asset-read gets no hit', async () => {
      const inText = word();
      await savePdf(`Notice ${word()}.pdf`, inText);
      expect((await find(EVE, inText)).length).toBe(1);
      expect(await find(user('pia', ['page-only']), inText)).toEqual([]);
    });

    test('its text and key are not offered as suggestions, which no reader check stands in front of', async () => {
      const inText = word();
      const saved = await savePdf(`Lease ${word()}.pdf`, `The ${inText} clause.`, { audience: ['molly'] });
      expect((await find(MOLLY, inText)).length).toBe(1);
      expect(await sm.getSuggestions(inText.slice(0, 6))).not.toContain(inText);
      expect(await sm.getSuggestions(saved.uuid.slice(0, 8))).not.toContain(key(saved.uuid));
    });

    test('a name shaped like a file key with no record behind it is dropped, never decided as a page', async () => {
      expect(await pm.filterPagesFor(EVE, [key(randomUUID())])).toEqual([]);
    });

    test('a Rebuild from disk keeps it', async () => {
      const inText = word();
      const saved = await savePdf(`Deed ${word()}.pdf`, inText);
      await sm.rebuildFromDisk();
      expect((await find(EVE, inText)).map(h => h.name)).toEqual([key(saved.uuid)]);
    });

    test('a page and a file are found by one search', async () => {
      const shared = word();
      const saved = await savePdf(`Report ${word()}.pdf`, `Findings on ${shared}.`);
      await pm.savePage(`Notes ${word()}`, `Reading about ${shared}.`, { 'system-category': 'general' }, ADMIN);
      const hits = await find(EVE, shared);
      expect(hits.length).toBe(2);
      expect(hits.map(h => h.name)).toContain(key(saved.uuid));
    });
  });

  describe('a photo, a video and a zip', () => {
    test.each([
      ['image/jpeg', 'Harbour.jpg'],
      ['video/mp4', 'Harbour.mp4'],
      ['application/zip', 'Harbour.zip']
    ])('%s is found by name, description and keywords, and not by text kept on its record', async (encodingFormat, base) => {
      const [inName, inDescription, inKeywords, inText] = [word(), word(), word(), word()];
      const saved = await pm.saveFileRecord({
        name: `${inName} ${base}`,
        bytes: BYTES,
        encodingFormat,
        metadata: { 'system-category': 'general', description: `Taken at ${inDescription}.`, keywords: [inKeywords, 'harbour'], bodyText: inText }
      }, ADMIN);
      for (const q of [inName, inDescription, inKeywords]) {
        expect((await find(EVE, q)).map(h => h.name), q).toEqual([key(saved.uuid)]);
      }
      expect(await find(EVE, inText)).toEqual([]);
    });
  });

  describe('a sealed vault', () => {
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

    test("its file is not in the shared index, goes to the store's own index, and is found by its owner only", async () => {
      const inText = word();
      const place = { owner: 'molly', store: STORE };
      // A store is searched once its page index exists: it holds a page.
      site.managers.ValidationManager = { ...(site.managers.ValidationManager as object), generatePrivateSlug: () => 'vaults--molly-papers-contents' };
      await site.provider.savePage(formatPrivatePageName('molly', STORE, 'Contents'), 'what is in here', {}, MOLLY);
      const saved = await pm.saveFileRecord({ name: 'Diary Scan.pdf', bytes: BYTES, encodingFormat: 'application/pdf', metadata: { bodyText: `Entry ${inText}.` }, place }, MOLLY);

      const shared = await mini.getAllDocuments();
      expect(shared.map(d => d.name).filter(n => n.includes(saved.uuid))).toEqual([]);
      await (mini as unknown as { persistDocuments(): Promise<void> }).persistDocuments();
      const onDisk = await fs.readFile(path.join(site.dir, 'search-index', 'documents.json'), 'utf8').catch(() => '');
      expect(onDisk).not.toContain(inText);
      expect(onDisk).not.toContain(saved.uuid);

      const own = await site.provider.readStoreSearchDocuments!(MOLLY, 'molly', STORE);
      expect(Object.keys(own)).toContain(saved.uuid);
      expect(own[saved.uuid].text).toContain(inText);

      const mine = await find(MOLLY, inText);
      expect(mine.map(h => h.title)).toEqual(['Diary Scan.pdf']);
      expect(await find(EVE, inText)).toEqual([]);
    });
  });

  describe('delete and orphans (#3307)', () => {
    const savedDocuments = async (): Promise<Record<string, unknown>> => {
      await (mini as unknown as { persistDocuments(): Promise<void> }).persistDocuments();
      return ((await fs.readJson(path.join(site.dir, 'search-index', 'documents.json'))) as { documents: Record<string, unknown> }).documents;
    };
    const liveDocuments = (m: MiniSearchProvider) => (m as unknown as { documents: Record<string, unknown> }).documents;

    test('after delete, a search by the file name and by its PDF text finds nothing and documents.json has no key for it', async () => {
      const [title, inText] = [word(), word()];
      const saved = await savePdf(`${title}.pdf`, `The ${inText} clause.`);
      expect((await find(EVE, inText)).length).toBe(1);
      expect(Object.keys(await savedDocuments())).toContain(key(saved.uuid));
      expect(await pm.deleteFileRecord(saved.uuid, DELETER)).toBe(true);
      expect(await find(EVE, title)).toEqual([]);
      expect(await find(EVE, inText)).toEqual([]);
      expect(Object.keys(await savedDocuments())).not.toContain(key(saved.uuid));
    });

    test("after delete of a vault file, the store's index holds no document for it and a page with the same title keeps its own", async () => {
      const created = await createUserKeys('pw', { kdf: TEST_PRIVATE_STORE_KDF });
      const record = createEncryptedStore(created.kek);
      await fs.ensureDir(path.dirname(privateUserKeysPath(site.pagesDir, 'molly')));
      await fs.writeJson(privateUserKeysPath(site.pagesDir, 'molly'), created.envelope);
      await fs.ensureDir(path.dirname(storeMetaPath(site.pagesDir, 'molly', STORE)));
      await fs.writeJson(storeMetaPath(site.pagesDir, 'molly', STORE), record);
      unlockPrivateStores('sid-molly', 'molly', created.kek);
      setUnlockedDek('sid-molly', STORE, unwrapDek(created.kek, record));
      const place = { owner: 'molly', store: STORE };
      const saved = await pm.saveFileRecord({ name: 'Diary Scan.pdf', bytes: BYTES, encodingFormat: 'application/pdf', place }, MOLLY);
      const docs = await site.provider.readStoreSearchDocuments!(MOLLY, 'molly', STORE);
      const pageKey = randomUUID();
      docs[pageKey] = { ...docs[saved.uuid], kind: undefined };
      await site.provider.writeStoreSearchDocuments!(MOLLY, 'molly', STORE, docs);
      expect(await pm.deleteFileRecord(saved.uuid, MOLLY, { place })).toBe(true);
      const after = await site.provider.readStoreSearchDocuments!(MOLLY, 'molly', STORE);
      expect(Object.keys(after)).not.toContain(saved.uuid);
      expect(Object.keys(after)).toContain(pageKey);
    });

    test('a delete whose index step throws still succeeds and logs the error', async () => {
      const saved = await savePdf(`Plan ${word()}.pdf`, word());
      vi.spyOn(sm, 'removePageFromIndex').mockRejectedValueOnce(new Error('disk full'));
      expect(await pm.deleteFileRecord(saved.uuid, DELETER)).toBe(true);
      expect(await pm.getFileRecord(saved.uuid, ADMIN)).toBeNull();
      expect(vi.mocked(logger.error).mock.calls.map(c => String(c[0])).join('\n')).toContain("Shared index step 'search remove' failed");
    });

    test('isSharedIndexable of files/{uuid} is false with no record and true with one, found with no file opened', async () => {
      const saved = await savePdf(`Plan ${word()}.pdf`, word());
      expect(pm.isSharedIndexable(key(saved.uuid))).toBe(true);
      expect(pm.isSharedIndexable(key(randomUUID()))).toBe(false);
      const reads: string[] = [];
      const spy = vi.spyOn(fs, 'readFile').mockImplementation(((file: unknown, ...rest: unknown[]) => {
        reads.push(String(file));
        return (fs.promises.readFile as (...a: unknown[]) => unknown)(file, ...rest);
      }));
      try {
        await site.provider.refreshPageList();
      } finally {
        spy.mockRestore();
      }
      expect(pm.isSharedIndexable(key(saved.uuid))).toBe(true);
      expect(reads.filter(r => r.endsWith('.file'))).toEqual([]);
      await pm.deleteFileRecord(saved.uuid, DELETER);
      expect(pm.isSharedIndexable(key(saved.uuid))).toBe(false);
    });

    test('a page titled files/{uuid} does not hide or replace the file document', async () => {
      const inText = word();
      const saved = await savePdf(`Plan ${word()}.pdf`, inText);
      await fs.writeFile(path.join(site.pagesDir, `${randomUUID()}.md`), `---\ntitle: ${key(saved.uuid)}\nuuid: ${randomUUID()}\nsystem-category: general\n---\nimpostor\n`);
      await site.provider.refreshPageList();
      expect(pm.pageExists(key(saved.uuid))).toBe(true);
      expect(pm.isSharedIndexable(key(saved.uuid))).toBe(false);
      expect((await find(EVE, inText)).map(h => h.name)).toEqual([key(saved.uuid)]);
    });

    test('at startup, a persisted files/{uuid} document with no record is dropped and saved away; one with a record stays', async () => {
      const kept = await savePdf(`Keep ${word()}.pdf`, word());
      const orphan = key(randomUUID());
      liveDocuments(mini)[orphan] = { ...(liveDocuments(mini)[key(kept.uuid)] as object), id: orphan, name: orphan };
      expect(Object.keys(await savedDocuments())).toContain(orphan);
      await mini.close();
      mini = new MiniSearchProvider(site.engine as never);
      await mini.initialize();
      await mini.buildIndex('startup');
      expect(Object.keys(liveDocuments(mini))).not.toContain(orphan);
      expect(Object.keys(liveDocuments(mini))).toContain(key(kept.uuid));
      const onDisk = ((await fs.readJson(path.join(site.dir, 'search-index', 'documents.json'))) as { documents: Record<string, unknown> }).documents;
      expect(Object.keys(onDisk)).not.toContain(orphan);
      expect(Object.keys(onDisk)).toContain(key(kept.uuid));
    });

    test("at startup, a store's file document with no record is removed, page and file documents that stand are kept, and a second run writes nothing", async () => {
      const place = { owner: 'molly', store: 'plain' };
      // A store is visited once it holds a page.
      site.managers.ValidationManager = { ...(site.managers.ValidationManager as object), generatePrivateSlug: () => 'vaults--molly-plain-contents' };
      await site.provider.savePage(formatPrivatePageName('molly', 'plain', 'Contents'), 'what is in here', {}, MOLLY);
      const saved = await pm.saveFileRecord({ name: 'Scan.pdf', bytes: BYTES, encodingFormat: 'application/pdf', place }, MOLLY);
      const docs = await site.provider.readStoreSearchDocuments!(MOLLY, 'molly', 'plain');
      const [orphan, pageKey] = [randomUUID(), randomUUID()];
      docs[orphan] = { ...docs[saved.uuid] };
      docs[pageKey] = { ...docs[saved.uuid], kind: undefined };
      await site.provider.writeStoreSearchDocuments!(MOLLY, 'molly', 'plain', docs);
      await pm.buildMissingStoreSearchIndexes(MOLLY, 'molly');
      const after = await site.provider.readStoreSearchDocuments!(MOLLY, 'molly', 'plain');
      expect(Object.keys(after).sort()).toEqual([pageKey, saved.uuid].sort());
      const write = vi.spyOn(site.provider, 'writeStoreSearchDocuments');
      await pm.buildMissingStoreSearchIndexes(MOLLY, 'molly');
      expect(write).not.toHaveBeenCalled();
    });
  });

  describe('the signals', () => {
    test('a record put in the shared index logs it by uuid, and one that fails to go in says so', async () => {
      const info = vi.mocked(logger.info);
      const saved = await savePdf(`Plan ${word()}.pdf`, word());
      expect(info).toHaveBeenCalledWith('[PageManager] File record indexed', { uuid: saved.uuid, index: 'shared' });

      const warn = vi.mocked(logger.warn);
      vi.spyOn(sm, 'updatePageInIndex').mockRejectedValueOnce(new Error('disk full'));
      const failed = await savePdf(`Plan ${word()}.pdf`, word());
      expect(warn).toHaveBeenCalledWith('[PageManager] File record not indexed', { uuid: failed.uuid, index: 'shared' });
    });

    test('a vault record logs the store index, with no title', async () => {
      const info = vi.mocked(logger.info);
      const place = { owner: 'molly', store: 'plain' };
      const saved = await pm.saveFileRecord({ name: 'Private Name.pdf', bytes: BYTES, encodingFormat: 'application/pdf', place }, MOLLY);
      expect(info).toHaveBeenCalledWith('[PageManager] File record indexed', { uuid: saved.uuid, index: 'store' });
    });
  });
});

describe('a file record stored as markdown is still walked as a file (#3274 review)', () => {
  let site: RecordSite;

  beforeEach(async () => {
    site = await recordSite(POLICIES);
  });

  afterEach(async () => {
    await site.close();
  });

  test('a role holding page-edit and not asset-edit may not edit it', async () => {
    const saved = await site.pm.saveFileRecord({ name: 'notes.md', bytes: Buffer.from('# hi'), encodingFormat: 'text/markdown', metadata: { 'system-category': 'general' } }, ADMIN);
    const pageEditor = user('pat', ['page-editor']);
    expect(await site.pm.mayActOnFileRecord(saved.uuid, 'view', pageEditor)).toBe(true);
    expect(await site.pm.mayActOnFileRecord(saved.uuid, 'edit', pageEditor)).toBe(false);
    expect(await site.pm.mayActOnFileRecord(saved.uuid, 'edit', MOLLY)).toBe(true);
  });
});

describe('index size before and after file records, on generated files (#3275)', () => {
  let site: RecordSite;
  let mini: MiniSearchProvider;

  beforeEach(async () => {
    site = await recordSite(POLICIES, { 'ngdpbase.search.provider.minisearch.flushinterval': 3_600_000 });
    site.managers.ConfigurationManager = {
      ...(site.managers.ConfigurationManager as object),
      getResolvedDataPath: (k: string, d: unknown) => (k === 'ngdpbase.search.provider.minisearch.indexdir' ? path.join(site.dir, 'search-index') : d)
    };
    mini = new MiniSearchProvider(site.engine as never);
    await mini.initialize();
    await mini.buildIndex();
    const sm = new SearchManager(site.engine as never);
    (sm as unknown as { provider: unknown }).provider = mini;
    site.managers.SearchManager = sm;
  });

  afterEach(async () => {
    await mini.close();
    await site.close();
  });

  const sizeOnDisk = async (): Promise<number> => {
    await (mini as unknown as { persistDocuments(): Promise<void> }).persistDocuments();
    return (await fs.stat(path.join(site.dir, 'search-index', 'documents.json'))).size;
  };
  const prose = (chars: number): string => {
    const out: string[] = [];
    let n = 0;
    while (n < chars) {
      const w = word();
      out.push(w);
      n += w.length + 1;
    }
    return out.join(' ').slice(0, chars);
  };

  test('PDF text adds about its own length, a photo about its metadata, and both are reported', async () => {
    const PAGES = 40, PDFS = 10, PHOTOS = 30, PAGE_CHARS = 2_000, PDF_CHARS = 5_000;
    for (let i = 0; i < PAGES; i++) {
      await site.pm.savePage(`Generated page ${i}`, prose(PAGE_CHARS), { 'system-category': 'general' }, ADMIN);
    }
    const before = await sizeOnDisk();

    for (let i = 0; i < PDFS; i++) {
      await site.pm.saveFileRecord({ name: `Generated ${i}.pdf`, bytes: BYTES, encodingFormat: 'application/pdf', metadata: { 'system-category': 'general', bodyText: prose(PDF_CHARS) } }, ADMIN);
    }
    const afterPdfs = await sizeOnDisk();
    for (let i = 0; i < PHOTOS; i++) {
      await site.pm.saveFileRecord({ name: `Photo ${i}.jpg`, bytes: BYTES, encodingFormat: 'image/jpeg', metadata: { 'system-category': 'general', description: prose(80), keywords: [word(), word()] } }, ADMIN);
    }
    const after = await sizeOnDisk();

    const perPdf = (afterPdfs - before) / PDFS;
    const perPhoto = (after - afterPdfs) / PHOTOS;
    // The console is silenced in tests; the report goes to the run's own output.
    process.stdout.write(`[#3275 index size] ${PAGES} pages of ${PAGE_CHARS} chars: ${before} bytes; ` +
      `+${PDFS} PDFs of ${PDF_CHARS} chars: ${afterPdfs} bytes (${Math.round(perPdf)} per PDF); ` +
      `+${PHOTOS} photos: ${after} bytes (${Math.round(perPhoto)} per photo)\n`);

    // The text is held about twice (content and body) as a page's is; past that a record costs well under 1 KB.
    expect(perPdf).toBeGreaterThan(PDF_CHARS);
    expect(perPdf).toBeLessThan(2 * PDF_CHARS + 1_024);
    expect(perPhoto).toBeGreaterThan(80);
    expect(perPhoto).toBeLessThan(1_024);
  });
});
