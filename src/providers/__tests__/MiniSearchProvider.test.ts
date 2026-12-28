/**
 * Unit tests for MiniSearchProvider — author/editor filtering (#339)
 *
 * We instantiate the compiled provider (from dist/), inject documents
 * directly via the private `documents` field (accessible at runtime despite
 * TypeScript's `private` keyword), and call advancedSearch() to verify
 * filtering behaviour without needing a full engine or disk index.
 *
 * Covers:
 * - author filter: exact case-insensitive match against document.author
 * - editor filter: exact case-insensitive match against document.editor
 * - author + category combined filter
 * - editor + keyword combined filter
 * - author/editor returned in result metadata
 * - No filter: all documents returned
 * - Empty filter string: no filtering applied
 */

// Use the compiled output (same as CI — no build step required for this file).
// The provider is a class exported via module.exports from the dist file.
import MiniSearchProvider from '../../../dist/src/providers/MiniSearchProvider';

// ---------------------------------------------------------------------------
// Minimal mock engine (only needs ConfigurationManager for initialize())
// ---------------------------------------------------------------------------

function makeEngine(snippetLength = 200) {
  return {
    getManager: (name) => {
      if (name === 'ConfigurationManager') {
        return {
          getProperty: (key, def) => {
            if (key === 'ngdpbase.search.provider.minisearch.stemming') return false;
            if (key === 'ngdpbase.search.provider.minisearch.snippetlength') return snippetLength;
            if (key.startsWith('ngdpbase.search.provider.minisearch.boost')) return 1;
            if (key === 'ngdpbase.search.provider.minisearch.maxresults') return 100;
            return def;
          },
          getResolvedDataPath: (_key, def) => def
        };
      }
      if (name === 'MetricsManager') return null;
      return null;
    }
  };
}

// ---------------------------------------------------------------------------
// Helper to build a minimal IndexedDocument (all required fields)
// ---------------------------------------------------------------------------

function makeDoc(id, opts: {
  title?: string;
  content?: string;
  systemCategory?: string;
  knowledgeRole?: string;
  userKeywords?: string;
  systemKeywords?: string;
  status?: string;
  author?: string;
  editor?: string;
} = {}) {
  return {
    id,
    title: opts.title ?? id,
    content: opts.content ?? `Content for ${id}`,
    body: opts.content ?? `Content for ${id}`,
    systemCategory: opts.systemCategory ?? 'general',
    knowledgeRole: opts.knowledgeRole ?? '',
    userKeywords: opts.userKeywords ?? '',
    systemKeywords: opts.systemKeywords ?? undefined,
    status: opts.status ?? undefined,
    tags: '',
    keywords: opts.userKeywords ?? '',
    lastModified: '2026-01-01T00:00:00.000Z',
    uuid: `uuid-${id}`,
    author: opts.author ?? undefined,
    editor: opts.editor ?? undefined,
    isPrivate: undefined,
    creator: undefined
  };
}

// ---------------------------------------------------------------------------
// Setup: create provider, skip initialize(), inject documents directly
// ---------------------------------------------------------------------------

let provider;

beforeEach(() => {
  provider = new MiniSearchProvider(makeEngine());

  // Inject test documents directly — bypasses disk I/O and full index build.
  // TypeScript `private` does not affect runtime access.
  provider['documents'] = {
    'JimPage1':   makeDoc('JimPage1',   { author: 'jim',   editor: 'jim',   systemCategory: 'general',       userKeywords: 'foo' }),
    'JimPage2':   makeDoc('JimPage2',   { author: 'jim',   editor: 'alice', systemCategory: 'documentation', userKeywords: 'bar' }),
    'AlicePage1': makeDoc('AlicePage1', { author: 'alice', editor: 'alice', systemCategory: 'general',       userKeywords: 'foo' }),
    'AlicePage2': makeDoc('AlicePage2', { author: 'alice', editor: 'bob',   systemCategory: 'documentation', userKeywords: 'baz' }),
    'NoAuthor':   makeDoc('NoAuthor',   { /* no author/editor */            systemCategory: 'general',       userKeywords: 'foo' })
  };

  // Provide a minimal config so advancedSearch can read maxResults / snippetLength
  provider['config'] = {
    indexDir: '/tmp',
    stemming: false,
    boost: { title: 1, systemCategory: 1, knowledgeRole: 1, userKeywords: 1, tags: 1, keywords: 1 },
    maxResults: 100,
    snippetLength: 200
  };
});

// ---------------------------------------------------------------------------
// No filters — returns all documents
// ---------------------------------------------------------------------------

describe('MiniSearchProvider.advancedSearch — no filters', () => {
  test('returns all documents when no criteria given', async () => {
    const results = await provider.advancedSearch({});
    expect(results).toHaveLength(5);
  });

  test('empty author string does not filter', async () => {
    const results = await provider.advancedSearch({ author: '' });
    expect(results).toHaveLength(5);
  });

  test('empty editor string does not filter', async () => {
    const results = await provider.advancedSearch({ editor: '' });
    expect(results).toHaveLength(5);
  });
});

// ---------------------------------------------------------------------------
// author filter
// ---------------------------------------------------------------------------

describe('MiniSearchProvider.advancedSearch — author filter', () => {
  test('filters to pages authored by jim', async () => {
    const results = await provider.advancedSearch({ author: 'jim' });
    expect(results).toHaveLength(2);
    const names = results.map(r => r.name);
    expect(names).toContain('JimPage1');
    expect(names).toContain('JimPage2');
    expect(names).not.toContain('AlicePage1');
    expect(names).not.toContain('NoAuthor');
  });

  test('filters to pages authored by alice', async () => {
    const results = await provider.advancedSearch({ author: 'alice' });
    expect(results).toHaveLength(2);
    const names = results.map(r => r.name);
    expect(names).toContain('AlicePage1');
    expect(names).toContain('AlicePage2');
  });

  test('author filter is case-insensitive', async () => {
    const upper = await provider.advancedSearch({ author: 'JIM' });
    const lower = await provider.advancedSearch({ author: 'jim' });
    expect(upper).toHaveLength(lower.length);
    expect(upper.map(r => r.name).sort()).toEqual(lower.map(r => r.name).sort());
  });

  test('unknown author returns empty array', async () => {
    const results = await provider.advancedSearch({ author: 'nobody' });
    expect(results).toHaveLength(0);
  });

  test('author filter excludes pages with no author set', async () => {
    const results = await provider.advancedSearch({ author: 'jim' });
    expect(results.map(r => r.name)).not.toContain('NoAuthor');
  });
});

// ---------------------------------------------------------------------------
// editor filter
// ---------------------------------------------------------------------------

describe('MiniSearchProvider.advancedSearch — editor filter', () => {
  test('filters to pages last edited by jim', async () => {
    const results = await provider.advancedSearch({ editor: 'jim' });
    expect(results).toHaveLength(1);
    expect(results[0].name).toBe('JimPage1');
  });

  test('filters to pages last edited by alice', async () => {
    const results = await provider.advancedSearch({ editor: 'alice' });
    expect(results).toHaveLength(2);
    const names = results.map(r => r.name);
    expect(names).toContain('JimPage2');
    expect(names).toContain('AlicePage1');
  });

  test('editor filter is case-insensitive', async () => {
    const upper = await provider.advancedSearch({ editor: 'ALICE' });
    const lower = await provider.advancedSearch({ editor: 'alice' });
    expect(upper).toHaveLength(lower.length);
  });

  test('unknown editor returns empty array', async () => {
    const results = await provider.advancedSearch({ editor: 'ghost' });
    expect(results).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Combined filters
// ---------------------------------------------------------------------------

describe('MiniSearchProvider.advancedSearch — combined filters', () => {
  test('author + category narrows results', async () => {
    // jim has 2 pages: JimPage1 (general) and JimPage2 (documentation)
    const results = await provider.advancedSearch({
      author: 'jim',
      categories: ['documentation']
    });
    expect(results).toHaveLength(1);
    expect(results[0].name).toBe('JimPage2');
  });

  test('editor + keyword narrows results', async () => {
    // alice edited JimPage2 (bar) and AlicePage1 (foo)
    const results = await provider.advancedSearch({
      editor: 'alice',
      userKeywords: ['foo']
    });
    expect(results).toHaveLength(1);
    expect(results[0].name).toBe('AlicePage1');
  });

  test('author + editor on same page returns that page', async () => {
    // JimPage1: author=jim, editor=jim
    const results = await provider.advancedSearch({ author: 'jim', editor: 'jim' });
    expect(results).toHaveLength(1);
    expect(results[0].name).toBe('JimPage1');
  });

  test('incompatible author + editor returns empty', async () => {
    // No page has author=jim AND editor=bob
    const results = await provider.advancedSearch({ author: 'jim', editor: 'bob' });
    expect(results).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// author/editor in result metadata
// ---------------------------------------------------------------------------

describe('MiniSearchProvider.advancedSearch — metadata fields', () => {
  test('result metadata includes author field', async () => {
    const results = await provider.advancedSearch({ author: 'jim' });
    for (const result of results) {
      expect(result.metadata).toHaveProperty('author');
      expect(result.metadata.author).toBe('jim');
    }
  });

  test('result metadata includes editor field', async () => {
    const results = await provider.advancedSearch({ editor: 'alice' });
    for (const result of results) {
      expect(result.metadata).toHaveProperty('editor');
      expect(result.metadata.editor).toBe('alice');
    }
  });

  test('result metadata includes both author and editor', async () => {
    const results = await provider.advancedSearch({});
    const jimPage1 = results.find(r => r.name === 'JimPage1');
    expect(jimPage1).toBeDefined();
    expect(jimPage1.metadata.author).toBe('jim');
    expect(jimPage1.metadata.editor).toBe('jim');

    const jimPage2 = results.find(r => r.name === 'JimPage2');
    expect(jimPage2).toBeDefined();
    expect(jimPage2.metadata.author).toBe('jim');
    expect(jimPage2.metadata.editor).toBe('alice');
  });
});

// ---------------------------------------------------------------------------
// #740 — single-field (title) multi-word search is field-scoped AND
// ---------------------------------------------------------------------------

describe('MiniSearchProvider.advancedSearch — #740 field-scoped AND (title)', () => {
  beforeEach(() => {
    provider['documents'] = {
      'PubEd':   makeDoc('PubEd',   { title: 'Public Education Programs', content: 'about local schools' }),
      'Boise':   makeDoc('Boise',   { title: 'Boise, ID', content: 'mentions Public services and Education separately' }),
      'OnlyPub': makeDoc('OnlyPub', { title: 'Public Notices', content: 'nothing relevant' })
    };
    provider['rebuildSearchIndexFromDocuments']();
  });

  test('quoted multi-word title search requires ALL tokens in the title', async () => {
    // Mirrors the reported URL q=%22Public+Education%22 (literal quotes) with
    // the #739 title default (searchIn=['title']).
    const results = await provider.advancedSearch({ query: '"Public Education"', searchIn: ['title'] });
    const names = results.map(r => r.name);
    expect(names).toContain('PubEd');       // both tokens in title
    expect(names).not.toContain('Boise');   // tokens only in content → not title-scoped
    expect(names).not.toContain('OnlyPub'); // only "Public" in title → AND fails
  });

  test('single-token title search still matches', async () => {
    const results = await provider.advancedSearch({ query: 'Public', searchIn: ['title'] });
    const names = results.map(r => r.name);
    expect(names).toContain('PubEd');
    expect(names).toContain('OnlyPub');
    expect(names).not.toContain('Boise'); // "Public" not in Boise's title
  });
});

// ---------------------------------------------------------------------------
// #724 — rebuild() drops ghosts (deleted-page entries) by re-scanning disk
// ---------------------------------------------------------------------------

describe('MiniSearchProvider.rebuild — #724 ghost reconciliation', () => {
  function makeEngineWithPages(realPages: string[]) {
    return {
      getManager: (name) => {
        if (name === 'ConfigurationManager') {
          return {
            getProperty: (key, def) => {
              if (key === 'ngdpbase.search.provider.minisearch.stemming') return false;
              if (key === 'ngdpbase.search.provider.minisearch.snippetlength') return 200;
              if (key.startsWith('ngdpbase.search.provider.minisearch.boost')) return 1;
              if (key === 'ngdpbase.search.provider.minisearch.maxresults') return 100;
              return def;
            },
            getResolvedDataPath: (_key, def) => def
          };
        }
        if (name === 'PageManager') {
          return {
            getAllPages: async () => realPages,
            getPage: async (n) =>
              realPages.includes(n)
                ? { title: n, content: `Content for ${n}`, metadata: { uuid: `uuid-${n}` } }
                : null
          };
        }
        if (name === 'MetricsManager') return null;
        return null;
      }
    };
  }

  test('drops a ghost (indexed page no longer on disk) and keeps real pages', async () => {
    const prov = new MiniSearchProvider(makeEngineWithPages(['RealPage']));
    prov['config'] = {
      indexDir: '/tmp', stemming: false,
      boost: { title: 1, systemCategory: 1, knowledgeRole: 1, userKeywords: 1, tags: 1, keywords: 1 },
      maxResults: 100, snippetLength: 200
    };
    // documentsPath stays null (initialize() not called) → no disk I/O.
    prov['documents'] = {
      RealPage: makeDoc('RealPage'),
      GhostPage: makeDoc('GhostPage') // deleted from disk but still indexed
    };

    expect(Object.keys(prov['documents'])).toContain('GhostPage');

    await prov.rebuild();

    const keys = Object.keys(prov['documents']);
    expect(keys).toContain('RealPage');     // real page re-indexed from disk
    expect(keys).not.toContain('GhostPage'); // ghost dropped by construction
  });

  test('rebuild starts from an empty map even if a stale persisted map exists', async () => {
    const prov = new MiniSearchProvider(makeEngineWithPages([]));
    prov['config'] = {
      indexDir: '/tmp', stemming: false,
      boost: { title: 1, systemCategory: 1, knowledgeRole: 1, userKeywords: 1, tags: 1, keywords: 1 },
      maxResults: 100, snippetLength: 200
    };
    prov['documents'] = { OldGhost: makeDoc('OldGhost') };

    await prov.rebuild();

    // No pages on disk → index ends empty (ghost cannot survive a rebuild).
    expect(Object.keys(prov['documents'])).toHaveLength(0);
  });

  test('#1168: not healthy before its index is built; healthy once built, even when empty', async () => {
    const prov = new MiniSearchProvider(makeEngineWithPages([]));
    prov['config'] = {
      indexDir: '/tmp', stemming: false,
      boost: { title: 1, systemCategory: 1, knowledgeRole: 1, userKeywords: 1, tags: 1, keywords: 1 },
      maxResults: 100, snippetLength: 200
    };
    prov['initialized'] = true;
    expect(await prov.isHealthy()).toBe(false);

    await prov.rebuild();

    // A new site has no pages; an empty, built index is working search.
    expect(await prov.isHealthy()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// #774 — dateField=created filter
// ---------------------------------------------------------------------------

function makeDateDoc(id, created, lastModified) {
  return {
    id,
    title: id,
    content: `Content for ${id}`,
    body: `Content for ${id}`,
    systemCategory: 'general',
    knowledgeRole: '',
    userKeywords: '',
    tags: '',
    keywords: '',
    lastModified,
    created,
    uuid: `uuid-${id}`,
    author: undefined,
    editor: undefined,
    isPrivate: undefined,
    creator: undefined
  };
}

describe('MiniSearchProvider.advancedSearch — dateField=created (#774)', () => {
  let prov;
  beforeEach(() => {
    prov = new MiniSearchProvider(makeEngine());
    // Three pages — A created in Jan, B in June, C in Dec; lastModified
    // intentionally inverted so a `dateField=created` filter must read
    // `created` (not lastModified) to get the right answer.
    prov['documents'] = {
      A: makeDateDoc('A', '2024-01-15T00:00:00.000Z', '2025-12-15T00:00:00.000Z'),
      B: makeDateDoc('B', '2024-06-15T00:00:00.000Z', '2025-06-15T00:00:00.000Z'),
      C: makeDateDoc('C', '2024-12-15T00:00:00.000Z', '2025-01-15T00:00:00.000Z')
    };
    prov['config'] = {
      indexDir: '/tmp', stemming: false,
      boost: { title: 1, systemCategory: 1, knowledgeRole: 1, userKeywords: 1, tags: 1, keywords: 1 },
      maxResults: 100, snippetLength: 200
    };
  });

  test('default dateField (modified) filters lastModified — back-compat with #643', async () => {
    const results = await prov.advancedSearch({
      dateRange: { from: '2025-05-01', to: '2025-07-01' }
    });
    // 2025-06-15 (B) is the only lastModified in that window.
    expect(results.map(r => r.name)).toEqual(['B']);
  });

  test('explicit dateField=modified is equivalent to the default', async () => {
    const results = await prov.advancedSearch({
      dateRange: { from: '2025-05-01', to: '2025-07-01' },
      dateField: 'modified'
    });
    expect(results.map(r => r.name)).toEqual(['B']);
  });

  test('dateField=created filters on metadata.created instead of lastModified', async () => {
    const results = await prov.advancedSearch({
      dateRange: { from: '2024-05-01', to: '2024-07-01' },
      dateField: 'created'
    });
    // 2024-06-15 (B) is the only created in that window. (Its lastModified
    // is 2025-06-15, which would NOT pass an identical range — proves the
    // filter is reading `created` and not lastModified.)
    expect(results.map(r => r.name)).toEqual(['B']);
  });

  test('dateField=created returns no matches when no document falls in the range', async () => {
    const results = await prov.advancedSearch({
      dateRange: { from: '2023-01-01', to: '2023-12-31' },
      dateField: 'created'
    });
    expect(results).toEqual([]);
  });

  test('dateField=created excludes documents missing the created field', async () => {
    // Inject a doc with no `created` to confirm the non-match policy.
    prov['documents'] = {
      WithCreated: makeDateDoc('WithCreated', '2024-06-15T00:00:00.000Z', '2024-06-15T00:00:00.000Z'),
      NoCreated: { ...makeDateDoc('NoCreated', undefined, '2024-06-15T00:00:00.000Z'), created: undefined }
    };
    const results = await prov.advancedSearch({
      dateRange: { from: '2024-01-01', to: '2024-12-31' },
      dateField: 'created'
    });
    expect(results.map(r => r.name)).toEqual(['WithCreated']);
  });
});

// ---------------------------------------------------------------------------
// #893 (Slice 1 of #869): systemKeywords + status filters, getAllSystemKeywords
// ---------------------------------------------------------------------------

describe('MiniSearchProvider.advancedSearch — systemKeywords filter (#893)', () => {
  beforeEach(() => {
    provider['documents'] = {
      Captured: makeDoc('Captured', { systemKeywords: 'capture', userKeywords: 'travel' }),
      MultiSys: makeDoc('MultiSys', { systemKeywords: 'general,capture' }),
      Plain:    makeDoc('Plain',    { userKeywords: 'travel' })
    };
  });

  test('filters to docs carrying the system keyword', async () => {
    const results = await provider.advancedSearch({ systemKeywords: ['capture'] });
    expect(results.map(r => r.name).sort()).toEqual(['Captured', 'MultiSys']);
  });

  test('comma-joined multi-keyword docs match exactly (#862 contract)', async () => {
    const results = await provider.advancedSearch({ systemKeywords: ['general'] });
    expect(results.map(r => r.name)).toEqual(['MultiSys']);
  });

  test('case-insensitive matching', async () => {
    const results = await provider.advancedSearch({ systemKeywords: ['CAPTURE'] });
    expect(results.map(r => r.name).sort()).toEqual(['Captured', 'MultiSys']);
  });

  test('no filter returns everything', async () => {
    const results = await provider.advancedSearch({});
    expect(results).toHaveLength(3);
  });
});

describe('MiniSearchProvider.advancedSearch — status filter (#893)', () => {
  beforeEach(() => {
    provider['documents'] = {
      Draft:     makeDoc('Draft',     { status: 'draft' }),
      Review:    makeDoc('Review',    { status: 'review' }),
      Published: makeDoc('Published', { status: 'published' }),
      NoStatus:  makeDoc('NoStatus',  {})
    };
  });

  test('filters by explicit status', async () => {
    const results = await provider.advancedSearch({ statuses: ['draft'] });
    expect(results.map(r => r.name)).toEqual(['Draft']);
  });

  test('absent status counts as published', async () => {
    const results = await provider.advancedSearch({ statuses: ['published'] });
    expect(results.map(r => r.name).sort()).toEqual(['NoStatus', 'Published']);
  });

  test('multiple statuses OR together', async () => {
    const results = await provider.advancedSearch({ statuses: ['draft', 'review'] });
    expect(results.map(r => r.name).sort()).toEqual(['Draft', 'Review']);
  });
});

describe('MiniSearchProvider.getAllSystemKeywords (#893)', () => {
  test('returns sorted unique system keywords across docs', async () => {
    provider['documents'] = {
      A: makeDoc('A', { systemKeywords: 'capture,general' }),
      B: makeDoc('B', { systemKeywords: 'general' }),
      C: makeDoc('C', {})
    };
    const kws = await provider.getAllSystemKeywords();
    expect(kws).toEqual(['capture', 'general']);
  });

  test('returns empty when no docs carry system keywords', async () => {
    provider['documents'] = { C: makeDoc('C', {}) };
    expect(await provider.getAllSystemKeywords()).toEqual([]);
  });
});

// #2097: SearchManager hands a list (a user's identity @id and username); any of them matches.
// Sabotage: matching only the first value of the list turned this red.
describe('MiniSearchProvider.advancedSearch — author and editor lists (#2097)', () => {
  test('a list matches any of its values, an @id included', async () => {
    provider['documents']['ById'] = makeDoc('ById', { author: 'urn:uuid:jim-1', editor: 'urn:uuid:jim-1', systemCategory: 'general', userKeywords: 'foo' });
    provider['documents']['Orphan'] = makeDoc('Orphan', { author: 'orphan:jim', editor: 'orphan:jim', systemCategory: 'general', userKeywords: 'foo' });
    const byAuthor = (await provider.advancedSearch({ author: ['urn:uuid:jim-1', 'jim'] })).map(r => r.name).sort();
    expect(byAuthor).toEqual(['ById', 'JimPage1', 'JimPage2']);
    const byEditor = (await provider.advancedSearch({ editor: ['urn:uuid:jim-1', 'jim'] })).map(r => r.name).sort();
    expect(byEditor).toEqual(['ById', 'JimPage1']);
  });
});
