/**
 * #3308: a search hit for a file says it is a file, so its link opens the file.
 * A real PageManager and versioning provider, a real SearchManager over a real
 * MiniSearchProvider and the real policy stack, on a temp directory.
 *
 * The marker is set from the code path that saves a file record, never from a
 * page's front matter or from a name: a page named `files/{uuid}` keeps its
 * page link.
 */
vi.unmock('../PageManager');
vi.unmock('../SearchManager');
vi.unmock('../../providers/VersioningFileProvider');
vi.unmock('../../providers/FileSystemProvider');
vi.unmock('../../providers/MiniSearchProvider');

import path from 'path';
import { randomUUID } from 'crypto';
import { recordSite, type RecordSite } from '../../__tests__/__fixtures__/recordSite';
import SearchManager from '../SearchManager';
import MiniSearchProvider from '../../providers/MiniSearchProvider';
import { storeSearchDocument } from '../../utils/storeSearchIndex';
import { formatPrivatePageName } from '../../utils/privateStorePath';
import { hitUrl, pageUrl } from '../../utils/pageUrl';
import type PageManager from '../PageManager';
import type { ActorContext } from '../../context/ActorContext';
import { markSubject } from '../../context/coreMint';

const user = (username: string, roles: string[]): ActorContext => (markSubject({ username, roles, isAuthenticated: true, privateStoreHandle: `sid-${username}` })) as never;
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
  allow('vo', 'vault-owner', ['page-create', 'page-read', 'page-edit', 'page-delete', 'asset-read', 'asset-edit', 'asset-delete'], 'vault')
];
const word = (): string => `w${randomUUID().replace(/-/g, '').slice(0, 12)}`;

describe('storeSearchDocument keeps the file marker (#3308)', () => {
  test('an explicit kind is written to the document, and none is written when it is not given', () => {
    const uuid = randomUUID();
    const base = { uuid, title: 'Scan.pdf', content: 'text', metadata: {} };
    expect(storeSearchDocument({ ...base, kind: 'file' }).kind).toBe('file');
    expect('kind' in storeSearchDocument(base)).toBe(false);
  });

  test('a kind in the front matter is not copied: only the caller says it', () => {
    const doc = storeSearchDocument({ uuid: randomUUID(), title: 'Page', content: 'x', metadata: { kind: 'file' } });
    expect('kind' in doc).toBe(false);
  });
});

describe('a search hit for a file carries its marker (#3308)', () => {
  let site: RecordSite;
  let pm: PageManager;
  let sm: SearchManager;
  let mini: MiniSearchProvider;

  const build = async (overrides: Record<string, unknown> = {}) => {
    site = await recordSite(POLICIES, { 'ngdpbase.search.provider.minisearch.flushinterval': 3_600_000, ...overrides });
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
  };

  afterEach(async () => {
    await mini.close();
    await site.close();
  });

  const find = (ctx: unknown, q: string) => sm.searchWithContext({ userContext: ctx }, q);
  const savePdf = (name: string, text: string) =>
    pm.saveFileRecord({ name, bytes: BYTES, encodingFormat: 'application/pdf', metadata: { 'system-category': 'general', bodyText: text } }, ADMIN);

  describe('public files', () => {
    beforeEach(() => build());

    test('search, advanced search with text and advanced search with none each return kind "file", and the link opens the file', async () => {
      const inText = word();
      const saved = await savePdf(`Lease ${word()}.pdf`, `The ${inText} clause.`);

      const [text] = await find(EVE, inText);
      expect(text).toMatchObject({ name: `files/${saved.uuid}`, kind: 'file' });
      expect(hitUrl(text as never)).toBe(`/view/files/${saved.uuid}`);

      const withText = await sm.advancedSearchWithContext({ userContext: EVE }, { query: inText, searchIn: ['all'] });
      expect(withText.map(h => [h.name, h.kind])).toEqual([[`files/${saved.uuid}`, 'file']]);

      const noText = await sm.advancedSearchWithContext({ userContext: EVE }, { query: '', categories: ['general'] });
      expect(noText.find(h => h.name === `files/${saved.uuid}`)?.kind).toBe('file');
    });

    test('a page keeps its page link and carries no marker', async () => {
      const inText = word();
      await pm.savePage('Harbour Notes', `Reading about ${inText}.`, { 'system-category': 'general' }, ADMIN);
      const [hit] = await find(EVE, inText);
      expect(hit.name).toBe('Harbour Notes');
      expect('kind' in hit).toBe(false);
      expect(hitUrl(hit as never)).toBe(pageUrl('Harbour Notes'));
    });

    test('a page named like a file key, saved through the page path, gets no marker, and front matter cannot set one', async () => {
      const inText = word();
      const key = `files/${randomUUID()}`;
      await mini.updatePageInIndex(key, { name: key, content: `Reading about ${inText}.`, metadata: { title: key, kind: 'file' } });
      const hits = await mini.search(inText);
      expect(hits.map(h => h.name)).toEqual([key]);
      expect('kind' in hits[0]).toBe(false);
      expect(hitUrl(hits[0] as never)).toBe(pageUrl(key));
    });

    test('a name that is not a file key gets no marker even when the caller says file', async () => {
      const inText = word();
      await mini.updatePageInIndex('Harbour Notes', { name: 'Harbour Notes', content: inText, kind: 'file', metadata: { title: 'Harbour Notes' } });
      const hits = await mini.search(inText);
      expect('kind' in hits[0]).toBe(false);
    });
  });

  describe('with ngdpbase.files.storage at legacy', () => {
    beforeEach(() => build({ 'ngdpbase.files.storage': 'legacy' }));

    test('no hit carries the marker and every link is as before', async () => {
      const inText = word();
      await pm.savePage('Legacy Notes', `Reading about ${inText}.`, { 'system-category': 'general' }, ADMIN);
      const hits = await find(EVE, inText);
      expect(hits.map(h => h.name)).toEqual(['Legacy Notes']);
      expect(hits.some(h => 'kind' in h)).toBe(false);
      expect(hitUrl(hits[0] as never)).toBe('/view/Legacy%20Notes');
      await expect(savePdf('x.pdf', 'y')).rejects.toThrow();
    });
  });

  describe("a vault's files", () => {
    const pageWord = word();
    beforeEach(async () => {
      await build();
      site.managers.ValidationManager = { ...(site.managers.ValidationManager as object), generatePrivateSlug: () => 'vaults--molly-papers-contents' };
      await pm.savePage(formatPrivatePageName('molly', STORE, 'Contents'), `what is in here ${pageWord}`, {}, MOLLY);
    });

    test('its document, the owner search and the result row carry the marker and the uuid', async () => {
      const inText = word();
      const saved = await pm.saveFileRecord({ name: 'Diary Scan.pdf', bytes: BYTES, encodingFormat: 'application/pdf', metadata: { bodyText: `Entry ${inText}.` }, place: { owner: 'molly', store: STORE } }, MOLLY);

      const own = await site.provider.readStoreSearchDocuments!(MOLLY, 'molly', STORE);
      expect(own[saved.uuid]).toMatchObject({ uuid: saved.uuid, kind: 'file' });

      const [match] = await pm.searchOwnPrivatePages(MOLLY, { query: inText });
      expect(match.document).toMatchObject({ uuid: saved.uuid, kind: 'file' });

      const [row] = await find(MOLLY, inText);
      expect(row).toMatchObject({ title: 'Diary Scan.pdf', kind: 'file', uuid: saved.uuid, isPrivate: true });
      expect(hitUrl(row as never)).toBe(`/view/files/${saved.uuid}`);
    });

    test('a page of the vault carries neither', async () => {
      const [row] = await find(MOLLY, pageWord);
      expect(row.title).toBe('Contents');
      expect('kind' in row).toBe(false);
      expect(hitUrl(row as never)).toBe(pageUrl(row.name));
    });

    test('another reader gets no row', async () => {
      const inText = word();
      await pm.saveFileRecord({ name: 'Diary Scan.pdf', bytes: BYTES, encodingFormat: 'application/pdf', metadata: { bodyText: inText }, place: { owner: 'molly', store: STORE } }, MOLLY);
      expect(await find(EVE, inText)).toEqual([]);
    });
  });
});
