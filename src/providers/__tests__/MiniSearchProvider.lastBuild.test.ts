/**
 * The search index's last build is recorded and kept across a restart (#2955):
 * when buildIndex() finished, why it ran, how many documents it holds and
 * whether it came from the saved copy or a page scan.
 */

vi.unmock('../MiniSearchProvider');

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import MiniSearchProvider from '../MiniSearchProvider';

const doc = (name: string) => ({
  id: name, title: name, content: 'body', body: 'body', systemCategory: 'general', knowledgeRole: '',
  userKeywords: '', tags: '', keywords: '', urlTokens: '', lastModified: '2026-09-22T00:00:00.000Z', uuid: `uuid-${name}`
});

describe('MiniSearchProvider records its last build (#2955)', () => {
  let indexDir: string;
  const pageManager = {
    getAllPages: vi.fn().mockResolvedValue(['One', 'Two']),
    getPage: vi.fn(async (name: string) => ({ content: 'body', metadata: { uuid: `u-${name}`, title: name } })),
    isSharedIndexable: vi.fn().mockReturnValue(true)
  };

  const newProvider = async (): Promise<MiniSearchProvider> => {
    const engine = {
      getManager: (name: string) => {
        if (name === 'ConfigurationManager') {
          return {
            getProperty: (key: string, def: unknown) => (key === 'ngdpbase.search.provider.minisearch.flushinterval' ? 3600000 : def),
            getResolvedDataPath: (key: string, def: string) => (key === 'ngdpbase.search.provider.minisearch.indexdir' ? indexDir : def)
          };
        }
        return name === 'PageManager' ? pageManager : null;
      }
    };
    const provider = new MiniSearchProvider(engine);
    await provider.initialize();
    return provider;
  };

  beforeEach(async () => {
    indexDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lunr-lastbuild-'));
  });

  afterEach(async () => {
    await fs.remove(indexDir);
  });

  test('nothing is recorded before a build', async () => {
    expect((await newProvider()).getLastBuild()).toBeNull();
  });

  test('a page scan records the time, the trigger, the count and the path', async () => {
    const provider = await newProvider();
    const before = Date.now();
    await provider.buildIndex('startup');
    const last = provider.getLastBuild();
    expect(last).toMatchObject({ trigger: 'startup', documents: 2, path: 'page scan' });
    expect(Date.parse(last!.at)).toBeGreaterThanOrEqual(before);
  });

  test('a build from the saved copy says so, and names who asked', async () => {
    await fs.writeJson(path.join(indexDir, 'documents.json'), { savedAt: '2026-09-22T00:00:00.000Z', documents: { One: doc('One') } });
    const provider = await newProvider();
    await provider.buildIndex('Reindex by jim');
    expect(provider.getLastBuild()).toMatchObject({ trigger: 'Reindex by jim', documents: 1, path: 'saved copy' });
  });

  test('a rebuild is a page scan, whoever asked', async () => {
    await fs.writeJson(path.join(indexDir, 'documents.json'), { savedAt: '2026-09-22T00:00:00.000Z', documents: { One: doc('One') } });
    const provider = await newProvider();
    await provider.rebuild('Rebuild by jim');
    expect(provider.getLastBuild()).toMatchObject({ trigger: 'Rebuild by jim', documents: 2, path: 'page scan' });
  });

  test('a restart does not blank it', async () => {
    const first = await newProvider();
    await first.buildIndex('startup');
    const recorded = first.getLastBuild();
    await first.close();
    expect((await newProvider()).getLastBuild()).toEqual(recorded);
  });
});
