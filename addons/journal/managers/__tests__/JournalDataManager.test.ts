'use strict';

import { v4 as uuidv4 } from 'uuid';

import JournalDataManager, { journalDateOf } from '../JournalDataManager';
import type { JournalIndexEntry } from '../JournalDataManager';

// ── Mock engine wiring ────────────────────────────────────────────────────────
//
// #800 retired the on-disk sidecar; JournalDataManager now queries
// SearchManager.searchByCategory('journal') + PageManager.getPage(name, ctx)
// on demand, plus the requester's own private entries from
// PageManager.getPagesByCreator (#1456). Tests mock both managers and feed pre-canned page metadata.

interface MockPage {
  title?: string;
  content?: string;
  metadata: Record<string, unknown>;
}

type MockPageOverrides = Partial<Omit<JournalIndexEntry, 'tags'>> & { tags?: string[]; content?: string };

function makeMockPage(overrides: MockPageOverrides = {}): MockPage {
  const slug = overrides.slug ?? `journal-alice-${overrides.journalDate ?? '2026-01-01'}`;
  const md: Record<string, unknown> = {
    uuid:               overrides.uuid          ?? uuidv4(),
    slug,
    title:              overrides.title         ?? 'Test Entry',
    author:             overrides.author        ?? 'alice',
    'system-category':  'journal',
    'journal-date':     overrides.journalDate   ?? '2026-01-01',
    lastModified:       overrides.lastModified  ?? new Date().toISOString()
  };
  if (overrides.mood !== undefined) md['mood'] = overrides.mood;
  if (overrides.tags !== undefined) md['user-keywords'] = overrides.tags;
  if (overrides.isPrivate) md['private'] = true;
  return { title: md['title'] as string, content: overrides.content ?? '', metadata: md };
}

/** A requester, as the routes pass one (#1456: every read names who is asking). */
function ctxFor(username: string): never {
  return { username, isAuthenticated: true, roles: ['authenticated'] } as never;
}
const alice = ctxFor('alice');

/** A private page: named by its path, reachable only by its owner. */
interface MockPrivatePage {
  owner: string;
  name: string;
  page: MockPage;
  /** The `system-category` the owner's vault index holds for it (#2933); none when the index predates the field. */
  indexCategory?: string;
  /** The page's uuid in the vault index. */
  indexUuid?: string;
}

/** A page's version history as the page door returns it, newest first, or an error for a provider that keeps none. */
type MockHistories = Record<string, Array<{ version: number; timestamp: string }> | Error>;

function makeMockEngine(pages: MockPage[], privatePages: MockPrivatePage[] = [], refused: string[] = [], histories: MockHistories = {}): {
  engine: never;
  searchByCategory: ReturnType<typeof vi.fn>;
  getPage: ReturnType<typeof vi.fn>;
  getPagesByCreator: ReturnType<typeof vi.fn>;
  filterPagesFor: ReturnType<typeof vi.fn>;
} {
  // SearchResults projection: searchByCategory returns { name } per hit;
  // the manager then calls getPage(name, ctx) for each. We match name → page.slug.
  // Private pages are in no shared index (#1456): they come only from the
  // requester's own getPagesByCreator, and getPage opens them only for their owner.
  const slugToPage = new Map<string, MockPage>(
    pages.map(p => [(p.metadata['slug'] as string), p])
  );
  const searchByCategory = vi.fn(async (category: string) => {
    if (category !== 'journal') return [];
    return pages.map(p => ({ name: p.metadata['slug'] as string }));
  });
  const getPage = vi.fn(async (name: string, ctx: { username?: string }) => {
    const priv = privatePages.find(p => p.name === name);
    if (priv) return priv.owner === ctx?.username ? priv.page : null;
    return slugToPage.get(name) ?? null;
  });
  const getPagesByCreator = vi.fn(async (username: string) =>
    privatePages
      .filter(p => p.owner === username)
      .map(p => ({
        name: p.name,
        title: p.page.title,
        isPrivate: true,
        ...(p.indexUuid ? { uuid: p.indexUuid } : {}),
        ...(p.indexCategory !== undefined ? { systemCategory: p.indexCategory } : {})
      })));

  // #1962: the page-list door decides which shared-index names the requester
  // may open; `refused` names the ones it turns down.
  const filterPagesFor = vi.fn(async (_ctx: unknown, names: string[]) => names.filter(n => !refused.includes(n)));

  // #2908: the first version's time dates a page that has no date of its own.
  const readVersionHistory = vi.fn(async (name: string) => {
    const h = histories[name];
    if (h instanceof Error) throw h;
    return { ok: true, name, metadata: {}, value: h ?? [] };
  });

  const engine = {
    getManager: vi.fn((name: string) => {
      if (name === 'SearchManager') return { searchByCategory };
      if (name === 'PageManager') return { getPage, getPagesByCreator, filterPagesFor, readVersionHistory };
      return undefined;
    })
  };
  return { engine: engine as never, searchByCategory, getPage, getPagesByCreator, filterPagesFor };
}

// ── Tests ──────────────────────────────────────────────────────────────────────

describe('JournalDataManager', () => {
  // ── No-op persistence (sidecar retired in #800) ────────────────────────────

  describe('load / save / indexEntry / removeEntry — sidecar retired no-ops', () => {
    it('load() does not throw when no sidecar file exists', async () => {
      const { engine } = makeMockEngine([]);
      const m = new JournalDataManager(engine);
      await m.load();
      expect(await m.count(alice)).toBe(0);
    });

    it('indexEntry is a no-op (does not throw; does not mutate state)', async () => {
      const { engine } = makeMockEngine([]);
      const m = new JournalDataManager(engine);
      const entry: JournalIndexEntry = {
        uuid: 'x', name: 'x', slug: 'x', title: 'x', author: 'alice',
        journalDate: '2026-01-01', tags: [], isPrivate: false, lastModified: ''
      };
      await m.indexEntry(entry);
      expect(await m.count(alice)).toBe(0);
    });

    it('removeEntry is a no-op (does not throw)', async () => {
      const { engine } = makeMockEngine([]);
      const m = new JournalDataManager(engine);
      await m.removeEntry('any-uuid');
      expect(await m.count(alice)).toBe(0);
    });

  });

  // ── listByAuthor ─────────────────────────────────────────────────────────────

  describe('listByAuthor', () => {
    it('returns only entries for the specified author', async () => {
      const { engine } = makeMockEngine([
        makeMockPage({ author: 'alice', journalDate: '2026-01-01' }),
        makeMockPage({ author: 'bob',   journalDate: '2026-01-02' })
      ]);
      const m = new JournalDataManager(engine);
      expect((await m.listByAuthor('alice', ctxFor('alice'))).map(e => e.author)).toEqual(['alice']);
      expect((await m.listByAuthor('bob', ctxFor('bob'))).map(e => e.author)).toEqual(['bob']);
    });

    it('returns entries sorted newest-first', async () => {
      const { engine } = makeMockEngine([
        makeMockPage({ journalDate: '2026-01-01' }),
        makeMockPage({ journalDate: '2026-01-03' }),
        makeMockPage({ journalDate: '2026-01-02' })
      ]);
      const m = new JournalDataManager(engine);
      const dates = (await m.listByAuthor('alice', ctxFor('alice'))).map(e => e.journalDate);
      expect(dates).toEqual(['2026-01-03', '2026-01-02', '2026-01-01']);
    });

    it('filters by tag (sourced from user-keywords per #799)', async () => {
      const { engine } = makeMockEngine([
        makeMockPage({ slug: 'e1', tags: ['happy', 'work'] }),
        makeMockPage({ slug: 'e2', tags: ['sad'] }),
        makeMockPage({ slug: 'e3', tags: [] })
      ]);
      const m = new JournalDataManager(engine);
      expect((await m.listByAuthor('alice', ctxFor('alice'), { tag: 'happy' })).map(e => e.slug)).toEqual(['e1']);
      expect((await m.listByAuthor('alice', ctxFor('alice'), { tag: 'missing' }))).toHaveLength(0);
    });

    it('filters by mood', async () => {
      const { engine } = makeMockEngine([
        makeMockPage({ slug: 'e1', mood: 'happy' }),
        makeMockPage({ slug: 'e2', mood: 'sad' })
      ]);
      const m = new JournalDataManager(engine);
      expect((await m.listByAuthor('alice', ctxFor('alice'), { mood: 'happy' })).map(e => e.slug)).toEqual(['e1']);
    });

    it('applies limit and offset', async () => {
      const { engine } = makeMockEngine([
        makeMockPage({ slug: 'e1', journalDate: '2026-01-01' }),
        makeMockPage({ slug: 'e2', journalDate: '2026-01-02' }),
        makeMockPage({ slug: 'e3', journalDate: '2026-01-03' }),
        makeMockPage({ slug: 'e4', journalDate: '2026-01-04' })
      ]);
      const m = new JournalDataManager(engine);
      const slice = await m.listByAuthor('alice', ctxFor('alice'), { limit: 2, offset: 1 });
      // Sorted newest-first: e4, e3, e2, e1. limit=2, offset=1 → e3, e2.
      expect(slice.map(e => e.slug)).toEqual(['e3', 'e2']);
    });
  });

  // ── computeStreak ────────────────────────────────────────────────────────────

  describe('computeStreak', () => {
    function today(): string { return new Date().toISOString().slice(0, 10); }
    function daysAgo(n: number): string {
      const d = new Date();
      d.setDate(d.getDate() - n);
      return d.toISOString().slice(0, 10);
    }

    it('returns 0 for author with no entries', async () => {
      const { engine } = makeMockEngine([]);
      const m = new JournalDataManager(engine);
      expect(await m.computeStreak('alice', ctxFor('alice'))).toBe(0);
    });

    it('counts a streak starting today', async () => {
      const { engine } = makeMockEngine([
        makeMockPage({ slug: 'e1', journalDate: today() }),
        makeMockPage({ slug: 'e2', journalDate: daysAgo(1) }),
        makeMockPage({ slug: 'e3', journalDate: daysAgo(2) })
      ]);
      const m = new JournalDataManager(engine);
      expect(await m.computeStreak('alice', ctxFor('alice'))).toBe(3);
    });

    it('breaks streak on a gap', async () => {
      const { engine } = makeMockEngine([
        makeMockPage({ slug: 'e1', journalDate: today() }),
        makeMockPage({ slug: 'e2', journalDate: daysAgo(1) }),
        // gap on daysAgo(2)
        makeMockPage({ slug: 'e3', journalDate: daysAgo(3) })
      ]);
      const m = new JournalDataManager(engine);
      expect(await m.computeStreak('alice', ctxFor('alice'))).toBe(2);
    });

    it('counts 1 for today only', async () => {
      const { engine } = makeMockEngine([
        makeMockPage({ journalDate: today() })
      ]);
      const m = new JournalDataManager(engine);
      expect(await m.computeStreak('alice', ctxFor('alice'))).toBe(1);
    });

    it('returns 0 when most recent entry is not today', async () => {
      const { engine } = makeMockEngine([
        makeMockPage({ journalDate: daysAgo(2) })
      ]);
      const m = new JournalDataManager(engine);
      expect(await m.computeStreak('alice', ctxFor('alice'))).toBe(0);
    });

    it('deduplicates multiple entries on the same day', async () => {
      // Two entries dated today (different slugs) should count as 1 streak day.
      const { engine } = makeMockEngine([
        makeMockPage({ slug: 'e1', journalDate: today() }),
        makeMockPage({ slug: 'e2', journalDate: today() })
      ]);
      const m = new JournalDataManager(engine);
      expect(await m.computeStreak('alice', ctxFor('alice'))).toBe(1);
    });

    it("does not count another author's entries in streak", async () => {
      const { engine } = makeMockEngine([
        makeMockPage({ slug: 'a1', author: 'alice', journalDate: today() }),
        makeMockPage({ slug: 'b1', author: 'bob',   journalDate: daysAgo(1) })
      ]);
      const m = new JournalDataManager(engine);
      expect(await m.computeStreak('alice', ctxFor('alice'))).toBe(1);
      expect(await m.computeStreak('bob', ctxFor('bob'))).toBe(0);
    });
  });

  // ── getOnThisDay ─────────────────────────────────────────────────────────────

  describe('getOnThisDay', () => {
    it('returns entries from the same MM-DD in prior years', async () => {
      const { engine } = makeMockEngine([
        makeMockPage({ slug: 'e1', journalDate: '2024-05-26' }),
        makeMockPage({ slug: 'e2', journalDate: '2025-05-26' }),
        makeMockPage({ slug: 'e3', journalDate: '2025-05-27' })
      ]);
      const m = new JournalDataManager(engine);
      const onDay = await m.getOnThisDay('alice', ctxFor('alice'), '2026-05-26');
      expect(onDay.map(e => e.slug)).toEqual(['e2', 'e1']);
    });

    it('excludes other authors', async () => {
      const { engine } = makeMockEngine([
        makeMockPage({ slug: 'a1', author: 'alice', journalDate: '2025-05-26' }),
        makeMockPage({ slug: 'b1', author: 'bob',   journalDate: '2025-05-26' })
      ]);
      const m = new JournalDataManager(engine);
      const onDay = await m.getOnThisDay('alice', ctxFor('alice'), '2026-05-26');
      expect(onDay.map(e => e.slug)).toEqual(['a1']);
    });
  });

  // ── getMoodFacets ────────────────────────────────────────────────────────────

  describe('getMoodFacets', () => {
    it('returns mood counts sorted by frequency', async () => {
      const { engine } = makeMockEngine([
        makeMockPage({ slug: 'e1', mood: 'happy' }),
        makeMockPage({ slug: 'e2', mood: 'happy' }),
        makeMockPage({ slug: 'e3', mood: 'sad' })
      ]);
      const m = new JournalDataManager(engine);
      expect(await m.getMoodFacets('alice', ctxFor('alice'))).toEqual([
        { mood: 'happy', count: 2 },
        { mood: 'sad',   count: 1 }
      ]);
    });

    it('excludes entries with no mood', async () => {
      const { engine } = makeMockEngine([
        makeMockPage({ slug: 'e1', mood: 'happy' }),
        makeMockPage({ slug: 'e2' })
      ]);
      const m = new JournalDataManager(engine);
      expect(await m.getMoodFacets('alice', ctxFor('alice'))).toEqual([{ mood: 'happy', count: 1 }]);
    });
  });

  // ── getTagFacets (sources from user-keywords per #799) ───────────────────────

  describe('getTagFacets', () => {
    it('returns tag counts sorted by frequency', async () => {
      const { engine } = makeMockEngine([
        makeMockPage({ slug: 'e1', tags: ['work', 'family'] }),
        makeMockPage({ slug: 'e2', tags: ['work'] })
      ]);
      const m = new JournalDataManager(engine);
      expect(await m.getTagFacets('alice', ctxFor('alice'))).toEqual([
        { tag: 'work',   count: 2 },
        { tag: 'family', count: 1 }
      ]);
    });

    it('returns empty array when no tags exist', async () => {
      const { engine } = makeMockEngine([
        makeMockPage({ slug: 'e1' })
      ]);
      const m = new JournalDataManager(engine);
      expect(await m.getTagFacets('alice', ctxFor('alice'))).toEqual([]);
    });
  });

  // ── toMarqueeText ────────────────────────────────────────────────────────────

  describe('toMarqueeText', () => {
    it('uses singular for 1 entry', async () => {
      const { engine } = makeMockEngine([
        makeMockPage({ slug: 'e1' })
      ]);
      const m = new JournalDataManager(engine);
      expect(await m.toMarqueeText()).toBe('Journal: 1 public entry indexed');
    });

    it('uses plural for 0 or multiple entries', async () => {
      const { engine: emptyEngine } = makeMockEngine([]);
      const m0 = new JournalDataManager(emptyEngine);
      expect(await m0.toMarqueeText()).toBe('Journal: 0 public entries indexed');

      const { engine: twoEngine } = makeMockEngine([
        makeMockPage({ slug: 'e1' }),
        makeMockPage({ slug: 'e2' })
      ]);
      const m2 = new JournalDataManager(twoEngine);
      expect(await m2.toMarqueeText()).toBe('Journal: 2 public entries indexed');
    });
  });

  // ── #1456: private entries come from the requester's own stores ──────────────

  describe('shared-index entries go through the page-list door (#1962)', () => {
    it('leaves out an entry the door refuses, and asks with the requester', async () => {
      const open = makeMockPage({ slug: 'journal-alice-open', journalDate: '2026-01-01' });
      const restricted = makeMockPage({ slug: 'journal-alice-restricted', journalDate: '2026-01-02' });
      const { engine, filterPagesFor, getPage } = makeMockEngine([open, restricted], [], ['journal-alice-restricted']);
      const m = new JournalDataManager(engine);
      expect((await m.listAll(alice)).map(e => e.slug)).toEqual(['journal-alice-open']);
      expect(filterPagesFor).toHaveBeenCalledWith(alice, ['journal-alice-open', 'journal-alice-restricted']);
      // Refused before anything is read.
      expect(getPage).not.toHaveBeenCalledWith('journal-alice-restricted', expect.anything());
    });
  });

  describe('private entries (#1456)', () => {
    const alicePrivateName = 'vaults/alice/default/2026-02-01-1-journal-alice';
    const bobPrivateName   = 'vaults/bob/default/2026-02-01-1-journal-bob';

    function privateFixture(): MockPrivatePage[] {
      return [
        {
          owner: 'alice',
          name: alicePrivateName,
          page: makeMockPage({ slug: '2026-02-01-1-journal-alice', author: 'alice', journalDate: '2026-02-01', isPrivate: true })
        },
        {
          owner: 'bob',
          name: bobPrivateName,
          page: makeMockPage({ slug: '2026-02-01-1-journal-bob', author: 'bob', journalDate: '2026-02-01', isPrivate: true })
        }
      ];
    }

    it("lists the requester's own private entry with its private name", async () => {
      const { engine, getPagesByCreator } = makeMockEngine(
        [makeMockPage({ slug: 'pub1', author: 'alice', journalDate: '2026-01-01' })],
        privateFixture()
      );
      const m = new JournalDataManager(engine);
      const entries = await m.listByAuthor('alice', alice);
      expect(entries.map(e => e.name)).toEqual([alicePrivateName, 'pub1']);
      const priv = entries.find(e => e.name === alicePrivateName)!;
      expect(priv.isPrivate).toBe(true);
      expect(priv.slug).toBe('2026-02-01-1-journal-alice');
      expect(getPagesByCreator).toHaveBeenCalledWith('alice', alice);
    });

    it("does not list another user's private entry", async () => {
      const { engine } = makeMockEngine([], privateFixture());
      const m = new JournalDataManager(engine);
      // Alice asking about bob sees none of bob's private entries…
      expect(await m.listByAuthor('bob', alice)).toEqual([]);
      expect((await m.listAll(alice)).map(e => e.name)).toEqual([alicePrivateName]);
      expect(await m.getBySlug(bobPrivateName, alice)).toBeUndefined();
      expect(await m.count(alice)).toBe(1);
      // …while bob sees his own.
      expect((await m.listByAuthor('bob', ctxFor('bob'))).map(e => e.name)).toEqual([bobPrivateName]);
    });

    it('getBySlug matches an entry by its slug or its name', async () => {
      const { engine } = makeMockEngine([], privateFixture());
      const m = new JournalDataManager(engine);
      expect((await m.getBySlug(alicePrivateName, alice))?.name).toBe(alicePrivateName);
      expect((await m.getBySlug('2026-02-01-1-journal-alice', alice))?.name).toBe(alicePrivateName);
    });

    it('a requester with no username lists public entries only', async () => {
      const { engine, getPagesByCreator } = makeMockEngine(
        [makeMockPage({ slug: 'pub1', author: 'alice' })],
        privateFixture()
      );
      const m = new JournalDataManager(engine);
      expect((await m.listAll({ username: undefined })).map(e => e.name)).toEqual(['pub1']);
      expect(getPagesByCreator).not.toHaveBeenCalled();
    });

    it('leaves out a private page that is not a journal entry', async () => {
      const notJournal = makeMockPage({ slug: 'notes', author: 'alice', journalDate: '2026-02-02', isPrivate: true });
      notJournal.metadata['system-category'] = 'general';
      const { engine } = makeMockEngine([], [{ owner: 'alice', name: 'vaults/alice/default/notes', page: notJournal }]);
      const m = new JournalDataManager(engine);
      expect(await m.listAll(alice)).toEqual([]);
    });

    it('private entries count toward the owner\'s streak and facets', async () => {
      const today = new Date().toISOString().slice(0, 10);
      const { engine } = makeMockEngine([], [{
        owner: 'alice',
        name: `vaults/alice/default/${today}-1-journal-alice`,
        page: makeMockPage({ slug: `${today}-1-journal-alice`, author: 'alice', journalDate: today, mood: 'calm', tags: ['walk'], isPrivate: true })
      }]);
      const m = new JournalDataManager(engine);
      expect(await m.computeStreak('alice', alice)).toBe(1);
      expect(await m.countByAuthor('alice', alice)).toBe(1);
      expect(await m.getMoodFacets('alice', alice)).toEqual([{ mood: 'calm', count: 1 }]);
      expect(await m.getTagFacets('alice', alice)).toEqual([{ tag: 'walk', count: 1 }]);
      expect(await m.computeStreak('alice', ctxFor('bob'))).toBe(0);
    });

    it('publicCount counts the shared index only, never a private entry', async () => {
      const { engine, getPagesByCreator } = makeMockEngine(
        [makeMockPage({ slug: 'pub1' })],
        privateFixture()
      );
      const m = new JournalDataManager(engine);
      expect(await m.publicCount()).toBe(1);
      expect(await m.toMarqueeText()).toBe('Journal: 1 public entry indexed');
      expect(getPagesByCreator).not.toHaveBeenCalled();
    });
  });

  // ── Defensive: gracefully handles missing managers ────────────────────────────

  describe('graceful degradation', () => {
    it('returns empty results when SearchManager / PageManager are unavailable', async () => {
      const engine = {
        getManager: vi.fn(() => undefined)
      } as never;
      const m = new JournalDataManager(engine);
      expect(await m.count(alice)).toBe(0);
      expect(await m.listByAuthor('alice', ctxFor('alice'))).toEqual([]);
      expect(await m.computeStreak('alice', ctxFor('alice'))).toBe(0);
      expect(await m.publicCount()).toBe(0);
    });
  });
});

// #2097: a page's author is stored as an identity @id; the journal compares,
// counts and shows authors by username. Sabotage: not resolving the author in
// loadAllEntries turned this red.
describe('JournalDataManager — authors stored as identity @ids (#2097)', () => {
  it('an @id author lists and counts under its username; an orphan under nobody', async () => {
    const pages = [
      makeMockPage({ author: 'urn:uuid:alice-1', journalDate: '2026-01-01', slug: 'j1' }),
      makeMockPage({ author: 'alice', journalDate: '2026-01-02', slug: 'j2' }),
      makeMockPage({ author: 'orphan:alice', journalDate: '2026-01-03', slug: 'j3' })
    ];
    const { engine } = makeMockEngine(pages);
    const identities = {
      usernameOf: async (_ctx: unknown, stored: string) =>
        (stored === 'urn:uuid:alice-1' ? 'alice' : stored.startsWith('orphan:') || stored.startsWith('urn:') ? null : stored)
    };
    const base = (engine as unknown as { getManager: (n: string) => unknown }).getManager;
    const withIdentities = { getManager: (n: string) => (n === 'IdentityManager' ? identities : base(n)) } as never;
    const m = new JournalDataManager(withIdentities, { systemContext: (reason: string) => ({ username: 'system', reason }) as never });
    expect(await m.countByAuthor('alice', alice)).toBe(2);
    expect((await m.listAll(alice)).map((e) => e.author).sort()).toEqual(['', 'alice', 'alice']);
  });
});

// #2908: a journal page with no journal-date takes its date from the first valid
// YYYY-MM-DD in its own title.
describe('JournalDataManager — date from the title (#2908)', () => {
  function undated(title: string, slug: string): MockPage {
    const page = makeMockPage({ slug, title });
    delete page.metadata['journal-date'];
    return page;
  }

  it('lists a page with no journal-date under the leading date of its title', async () => {
    const { engine } = makeMockEngine([undated('2018-03-09-1-journal-jim', 'j1')]);
    const entries = await new JournalDataManager(engine).listAll(alice);
    expect(entries.map(e => e.journalDate)).toEqual(['2018-03-09']);
  });

  it('lets an explicit journal-date win over the title', async () => {
    const page = makeMockPage({ slug: 'j1', title: '2018-03-09-1-journal-jim', journalDate: '2020-05-06' });
    const { engine } = makeMockEngine([page]);
    const entries = await new JournalDataManager(engine).listAll(alice);
    expect(entries.map(e => e.journalDate)).toEqual(['2020-05-06']);
  });

  it('takes the date from the middle or end of a title', async () => {
    const { engine } = makeMockEngine([
      undated('Journal — 2026-05-24', 'j1'),
      undated('Journal — jim — 2026-05-05', 'j2')
    ]);
    const entries = await new JournalDataManager(engine).listAll(alice);
    expect(entries.map(e => e.journalDate)).toEqual(['2026-05-24', '2026-05-05']);
  });

  it('takes the first valid date when an impossible one comes first', async () => {
    const { engine } = makeMockEngine([undated('Journal 2018-13-45 then 2019-04-01', 'j1')]);
    const entries = await new JournalDataManager(engine).listAll(alice);
    expect(entries.map(e => e.journalDate)).toEqual(['2019-04-01']);
  });

  it('skips a title date that is not on the calendar and falls back to the created date', async () => {
    const pages = ['2018-13-45-1-journal-jim', '2019-02-29-1-journal-jim', 'Journal 2018-13-45'].map((t, i) => {
      const page = undated(t, `j${i}`);
      page.metadata['created'] = '2020-07-08T10:00:00.000Z';
      return page;
    });
    const { engine } = makeMockEngine(pages);
    const entries = await new JournalDataManager(engine).listAll(alice);
    expect(entries.map(e => e.journalDate)).toEqual(['2020-07-08', '2020-07-08', '2020-07-08']);
  });

  it('dates a private vault entry from its title, not its path', async () => {
    const page = undated('2012-07-15-2-journal-alice', 'unused');
    const { engine } = makeMockEngine([], [{ owner: 'alice', name: 'vaults/alice/default/2012-07-15-2-journal-alice', page }]);
    const entries = await new JournalDataManager(engine).listAll(alice);
    expect(entries.map(e => e.journalDate)).toEqual(['2012-07-15']);
  });

  it('feeds getBySlug, countByAuthor and listByAuthor the same date', async () => {
    const { engine } = makeMockEngine([undated('2018-03-09-1-journal-jim', 'j1')]);
    const m = new JournalDataManager(engine);
    expect((await m.getBySlug('2018-03-09-1-journal-jim', alice))?.journalDate).toBe('2018-03-09');
    expect(await m.countByAuthor('alice', alice)).toBe(1);
    expect((await m.listByAuthor('alice', alice)).map(e => e.journalDate)).toEqual(['2018-03-09']);
  });

  // #2889: YAML reads an unquoted `journal-date: 2026-08-02` as a Date, not text.
  it('lists a page whose unquoted journal-date was read as a Date, under that day', async () => {
    const page = undated('Some notes', 'j1');
    page.metadata['journal-date'] = new Date(Date.UTC(2026, 7, 2));
    const { engine } = makeMockEngine([page]);
    const entries = await new JournalDataManager(engine).listAll(alice);
    expect(entries.map(e => e.journalDate)).toEqual(['2026-08-02']);
  });
});

// #2908: with no journal-date and no date in the title, a journal page is listed
// under the date it was created, never dropped.
describe('JournalDataManager — created date as the last fallback (#2908)', () => {
  function undated(slug: string, extra: Record<string, unknown> = {}): MockPage {
    const page = makeMockPage({ slug, title: 'Some notes', lastModified: '2025-12-31T12:00:00.000Z' });
    delete page.metadata['journal-date'];
    Object.assign(page.metadata, extra);
    return page;
  }

  it('lists the page under its front-matter created date', async () => {
    const { engine } = makeMockEngine([undated('j1', { created: '2024-02-03T08:00:00.000Z' })]);
    const entries = await new JournalDataManager(engine).listAll(alice);
    expect(entries.map(e => e.journalDate)).toEqual(['2024-02-03']);
  });

  it('reads a created that YAML parsed to a Date', async () => {
    const { engine } = makeMockEngine([undated('j1', { created: new Date('2024-02-03T08:00:00.000Z') })]);
    const entries = await new JournalDataManager(engine).listAll(alice);
    expect(entries.map(e => e.journalDate)).toEqual(['2024-02-03']);
  });

  it('cuts the date in UTC, not in the offset it was written in', async () => {
    const { engine } = makeMockEngine([undated('j1', { created: '2024-03-05T23:30:00-05:00' })]);
    const entries = await new JournalDataManager(engine).listAll(alice);
    expect(entries.map(e => e.journalDate)).toEqual(['2024-03-06']);
  });

  it('takes the oldest version when the page has no created', async () => {
    const histories: MockHistories = {
      j1: [
        { version: 3, timestamp: '2025-06-01T00:00:00.000Z' },
        { version: 2, timestamp: '2024-09-09T00:00:00.000Z' },
        { version: 1, timestamp: '2023-04-05T22:00:00.000Z' }
      ]
    };
    const { engine } = makeMockEngine([undated('j1')], [], [], histories);
    const entries = await new JournalDataManager(engine).listAll(alice);
    expect(entries.map(e => e.journalDate)).toEqual(['2023-04-05']);
  });

  it('takes lastModified when there is no created and no history', async () => {
    const { engine } = makeMockEngine([undated('j1')], [], [], { j1: new Error('no history') });
    const entries = await new JournalDataManager(engine).listAll(alice);
    expect(entries.map(e => e.journalDate)).toEqual(['2025-12-31']);
  });

  it('does not read a history when the page has a date of its own', async () => {
    const page = makeMockPage({ slug: 'j1', title: 'x', journalDate: '2020-05-06' });
    const { engine } = makeMockEngine([page]);
    await new JournalDataManager(engine).listAll(alice);
    const pm = (engine as { getManager(n: string): { readVersionHistory: ReturnType<typeof vi.fn> } }).getManager('PageManager');
    expect(pm.readVersionHistory).not.toHaveBeenCalled();
  });

  it('keeps a journal-date or a title date ahead of created', async () => {
    const titled = makeMockPage({ slug: 'j2', title: '2018-03-09-1-journal-jim' });
    delete titled.metadata['journal-date'];
    titled.metadata['created'] = '2024-02-03T08:00:00.000Z';
    const dated = makeMockPage({ slug: 'j3', title: 'x', journalDate: '2020-05-06' });
    dated.metadata['created'] = '2024-02-03T08:00:00.000Z';
    const { engine } = makeMockEngine([titled, dated]);
    const entries = await new JournalDataManager(engine).listAll(alice);
    expect(entries.map(e => e.journalDate).sort()).toEqual(['2018-03-09', '2020-05-06']);
  });

  it('journalDateOf falls back to created, then the first version, then lastModified', () => {
    expect(journalDateOf({ created: '2024-02-03T08:00:00.000Z', lastModified: '2025-01-01T00:00:00.000Z' }, 'x', '2023-01-01T00:00:00.000Z')).toBe('2024-02-03');
    expect(journalDateOf({ lastModified: '2025-01-01T00:00:00.000Z' }, 'x', '2023-01-01T00:00:00.000Z')).toBe('2023-01-01');
    expect(journalDateOf({ lastModified: '2025-01-01T00:00:00.000Z' }, 'x')).toBe('2025-01-01');
    expect(journalDateOf({}, 'x')).toBe('');
  });
});

describe('JournalDataManager — the private side comes from the vault index (#2933)', () => {
  const journalName = 'vaults/alice/default/Entry A';
  const noteName = 'vaults/alice/default/Shopping';

  function hostWithLog(): { host: { systemContext: () => never; logger: { warn: ReturnType<typeof vi.fn> } }; warn: ReturnType<typeof vi.fn> } {
    const warn = vi.fn();
    return { host: { systemContext: () => alice, logger: { warn } }, warn };
  }

  function journalPage(): MockPage {
    return makeMockPage({ slug: 'a', author: 'alice', journalDate: '2026-03-01', isPrivate: true });
  }

  it('lists an indexed journal entry, whatever the case of its category', async () => {
    const { engine } = makeMockEngine([], [
      { owner: 'alice', name: journalName, page: journalPage(), indexCategory: 'Journal' }
    ]);
    expect((await new JournalDataManager(engine).listAll(alice)).map(e => e.name)).toEqual([journalName]);
  });

  it('does not open a private page its index entry says is not a journal page', async () => {
    const { engine, getPage } = makeMockEngine([], [
      { owner: 'alice', name: journalName, page: journalPage(), indexCategory: 'journal' },
      { owner: 'alice', name: noteName, page: makeMockPage({ slug: 'n' }), indexCategory: 'general' }
    ]);
    const entries = await new JournalDataManager(engine).listAll(alice);
    expect(entries.map(e => e.name)).toEqual([journalName]);
    expect(getPage.mock.calls.map(c => c[0])).not.toContain(noteName);
  });

  it('logs an indexed journal entry whose page cannot be read, with its name, and lists the rest', async () => {
    const { host, warn } = hostWithLog();
    const { engine } = makeMockEngine([], [
      { owner: 'alice', name: journalName, page: journalPage(), indexCategory: 'journal' },
      { owner: 'alice', name: 'vaults/alice/default/Broken', page: journalPage(), indexCategory: 'journal', indexUuid: 'uuid-broken' }
    ]);
    // The mock opens a private page only for its owner: this one reads as missing.
    const pm = (engine as { getManager(n: string): { getPage: ReturnType<typeof vi.fn> } }).getManager('PageManager');
    const open = pm.getPage.getMockImplementation() as (n: string, c: unknown) => Promise<unknown>;
    pm.getPage.mockImplementation(async (n: string, c: unknown) => n.endsWith('/Broken') ? null : open(n, c));
    const entries = await new JournalDataManager(engine, host).listAll(alice);
    expect(entries.map(e => e.name)).toEqual([journalName]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('uuid-broken');
    expect(String(warn.mock.calls[0][0])).toContain('alice');
  });

  it('still opens an entry whose index has no category yet, and logs it when it cannot be read', async () => {
    const { host, warn } = hostWithLog();
    const { engine, getPage } = makeMockEngine([], [
      { owner: 'alice', name: journalName, page: journalPage() }
    ]);
    // An index that predates the field: neither entry carries a category. The second names a page that is not there.
    const pm = (engine as { getManager(n: string): { getPagesByCreator: ReturnType<typeof vi.fn> } }).getManager('PageManager');
    pm.getPagesByCreator.mockResolvedValue([
      { name: journalName, title: 'Entry A', isPrivate: true },
      { name: 'vaults/alice/default/Gone', title: 'Gone', uuid: 'uuid-gone', isPrivate: true }
    ]);
    const entries = await new JournalDataManager(engine, host).listAll(alice);
    expect(entries.map(e => e.name)).toEqual([journalName]);
    expect(getPage.mock.calls.map(c => c[0])).toContain(journalName);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('uuid-gone');
  });
});
