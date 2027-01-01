/**
 * #3307: the shared search index keeps a `files/{uuid}` document only while its public record exists.
 * A site that starts from a usable page-index.json (the fast start) lists no page directory, so the
 * provider must still know its public records, or the warm purge would drop every live file.
 */
vi.unmock('../../managers/PageManager');
vi.unmock('../VersioningFileProvider');
vi.unmock('../FileSystemProvider');
vi.unmock('../MiniSearchProvider');

import fs from 'fs-extra';
import path from 'path';
import { randomUUID } from 'crypto';
import { recordSite, type RecordSite } from '../../__tests__/__fixtures__/recordSite';
import PageManager from '../../managers/PageManager';
import VersioningFileProvider from '../VersioningFileProvider';
import MiniSearchProvider from '../MiniSearchProvider';
import { markSubject } from '../../context/coreMint';

const ADMIN = markSubject({ username: 'admin', roles: ['creator'], isAuthenticated: true }) as never;
const BYTES = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]);
const POLICIES = [{
  id: 'all', name: 'all', priority: 50, effect: 'allow',
  subjects: [{ type: 'role', value: 'creator' }],
  resources: [{ type: 'page', pattern: '*' }, { type: 'asset', pattern: '*' }],
  actions: ['page-create', 'page-read', 'page-edit', 'page-delete', 'asset-read', 'asset-edit', 'asset-delete']
}];

const document = (id: string) => ({
  id, title: id, content: 'a body', body: 'a body', systemCategory: 'general', knowledgeRole: '',
  userKeywords: '', tags: '', keywords: '', urlTokens: '', lastModified: '2026-09-22T00:00:00.000Z', uuid: id
});

describe('a warm search start after a fast provider start keeps live public files (#3307)', () => {
  let site: RecordSite;
  let fast: VersioningFileProvider;
  let mini: MiniSearchProvider;

  beforeEach(async () => {
    site = await recordSite(POLICIES, { 'ngdpbase.search.provider.minisearch.flushinterval': 3_600_000 });
  });

  afterEach(async () => {
    await mini?.close();
    await site.close();
  });

  test('a usable page-index.json: the live file document stays, the one whose record is gone is dropped', async () => {
    await site.pm.savePage('Home', 'hello', { author: 'admin' }, ADMIN);
    const live = await site.pm.saveFileRecord({ name: 'Live.pdf', bytes: BYTES, encodingFormat: 'application/pdf' }, ADMIN);
    const gone = `files/${randomUUID()}`;
    await site.provider.close?.();

    fast = new VersioningFileProvider(site.engine as never);
    await fast.initialize();
    expect((fast as unknown as { pageIndex: unknown }).pageIndex).not.toBeNull();
    const pm = new PageManager(site.engine as never);
    pm.__setProviderForTest(fast as never);
    site.managers.PageManager = pm;

    const indexDir = path.join(site.dir, 'search-index');
    await fs.ensureDir(indexDir);
    await fs.writeJson(path.join(indexDir, 'documents.json'), {
      savedAt: '2026-09-22T00:00:00.000Z',
      documents: { Home: document('Home'), [`files/${live.uuid}`]: { ...document(`files/${live.uuid}`), kind: 'file' }, [gone]: { ...document(gone), kind: 'file' } }
    });
    site.managers.ConfigurationManager = {
      ...(site.managers.ConfigurationManager as object),
      getResolvedDataPath: (k: string, d: unknown) => (k === 'ngdpbase.search.provider.minisearch.indexdir' ? indexDir : d)
    };
    mini = new MiniSearchProvider(site.engine as never);
    await mini.initialize();
    await mini.buildIndex('startup');

    const kept = Object.keys((await fs.readJson(path.join(indexDir, 'documents.json'))).documents).sort();
    expect(kept).toEqual(['Home', `files/${live.uuid}`].sort());
  });
});
