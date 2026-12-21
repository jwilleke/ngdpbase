
import type { WikiEngine } from '../../../dist/src/types/WikiEngine.js';
import type PageManager from '../../../dist/src/managers/PageManager.js';
import type SearchManager from '../../../dist/src/managers/SearchManager.js';
import type { ActorContext } from '../../../dist/src/context/ActorContext.js';
import type { JournalAuthorCounter } from '../../../dist/src/types/Journal.js';
import type IdentityManager from '../../../dist/src/managers/IdentityManager.js';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface JournalIndexEntry {
  uuid: string;
  /**
   * The page's name — what it is opened, saved and deleted by. A public entry
   * is named by its title; a private one by its path,
   * `vaults/{user}/{vault}/{title}` (#1456).
   */
  name: string;
  slug: string;
  title: string;
  author: string;
  journalDate: string;       // YYYY-MM-DD
  mood?: string;
  tags: string[];
  isPrivate: boolean;
  lastModified: string;      // ISO 8601
}

export interface JournalQueryOptions {
  limit?: number;
  offset?: number;
  tag?: string;
  mood?: string;
}

/** An ISO timestamp, a YAML Date or an epoch number as `YYYY-MM-DD` in UTC, or '' when it is none of them. */
function utcDateOf(raw: unknown): string {
  const at = raw instanceof Date ? raw
    : typeof raw === 'string' && raw.trim() ? new Date(raw.trim())
      : typeof raw === 'number' ? new Date(raw)
        : null;
  return at && !isNaN(at.getTime()) ? at.toISOString().slice(0, 10) : '';
}

/**
 * The date a journal page is listed under (#2908): its `journal-date`, else
 * the first valid `YYYY-MM-DD` anywhere in its own title (JSPWiki imports are
 * named `2018-03-09-1-journal-jim`; others read `Journal — 2026-05-24`). An
 * impossible date such as `2018-13-45` is skipped and the next candidate is
 * tried, so the first VALID one wins. Failing both, the date the page was
 * created: its front-matter `created`, else `firstVersionAt` (the time of its
 * first saved version), else its `lastModified`, cut to `YYYY-MM-DD` in UTC.
 * '' only when the page carries no usable time at all.
 */
export function journalDateOf(metadata: Record<string, unknown>, title: string | undefined, firstVersionAt?: unknown): string {
  const explicit = metadata['journal-date'];
  if (typeof explicit === 'string' && explicit) return explicit;
  // #2889: an unquoted `journal-date: 2026-08-02` is read from YAML as a Date, at UTC midnight.
  if (explicit instanceof Date && !Number.isNaN(explicit.getTime())) return explicit.toISOString().slice(0, 10);
  for (const m of (title ?? '').matchAll(/(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/g)) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const real = new Date(Date.UTC(y, mo - 1, d));
    if (real.getUTCFullYear() === y && real.getUTCMonth() === mo - 1 && real.getUTCDate() === d) return m[0];
  }
  return utcDateOf(metadata['created']) || utcDateOf(firstVersionAt) || utcDateOf(metadata['lastModified']);
}

/** What the manager takes from the add-on host: a system context (#1813) and the log (#2933). */
export interface JournalHost {
  systemContext(reason: string): ActorContext;
  logger?: { warn(message: string): void };
}

/** A private page named for a log line: its owner, its store and its uuid, never its title (#1461). */
function pageForLog(name: string, uuid: string | undefined): string {
  const vault = /^vaults\/([^/]+)\/([^/]+)\//.exec(name);
  const where = vault ? `a page in ${vault[1]}'s store '${vault[2]}'` : `a page '${name}'`;
  return `${where} (uuid ${uuid ?? 'unknown'})`;
}

// ── Manager ───────────────────────────────────────────────────────────────────

/**
 * Journal entry query helpers.
 *
 * #800 / EPIC #790 retired the legacy on-disk `journal-index.json` sidecar.
 * All read methods now query the canonical sources on demand:
 *
 *   SearchManager.searchByCategory('journal')  →  PageManager.getPage(name)
 *   PageManager.getPagesByCreator(requester)    →  the requester's private entries
 *
 * #1456: a private entry is in no shared index — it is listed only from its
 * owner's stores, so every read names who is asking.
 *
 * The sidecar's only purpose was caching pre-extracted frontmatter; that's
 * already what SearchManager + PageManager.getPage produce. `indexEntry` /
 * `removeEntry` / `save` are kept as no-ops for back-compat with any caller
 * not yet updated — page saves through the unified `/save/<slug>` pipeline
 * already update the search index, so a separate sidecar update is redundant.
 *
 * Read methods are now async (previously synchronous in-memory map lookups).
 * Performance is fine at journal scale (≲100 entries); per-page metadata
 * reads are O(n) per call. If a deployment grows materially larger, an
 * engine-scoped cache with save-hook invalidation would be the next step.
 *
 * Implements core's `JournalAuthorCounter` (#1868): core calls countByAuthor
 * through that shape, so a signature change here fails the add-on build.
 *
 * A plain class (#1813): registered with `engine.registerManager`, reached by
 * name; MarqueePlugin finds `toMarqueeText` by name. It keeps no files, so
 * there is nothing to back up.
 */
class JournalDataManager implements JournalAuthorCounter {
  readonly description = 'Journal entry query helpers over SearchManager + PageManager';
  private readonly engine: WikiEngine;
  /** Core's system context maker (#1813), for reading an author's username (#2097). */
  private readonly host: JournalHost | null;

  constructor(engine: WikiEngine, host: JournalHost | null = null) {
    this.engine = engine;
    this.host = host;
  }

  /**
   * The username an entry's stored author names (#2097): pages store the
   * author's identity @id, and the journal compares authors, reads their
   * preferences and shows them by username. An orphan names nobody ('').
   */
  private async authorName(stored: string): Promise<string> {
    const identities = this.engine.getManager<IdentityManager>('IdentityManager');
    if (!stored || !identities || !this.host) return stored;
    return (await identities.usernameOf(this.host.systemContext('journal: an entry author username (#2097)'), stored)) ?? '';
  }

  // ── Persistence (retired — no-ops kept for back-compat) ──────────────────────
  //
  // #800 retired the sidecar; #1507 removed `dataPath`, which only located it.
  // A stale `journal-index.json` left on disk is read by nothing.

  async load(): Promise<void> { /* no-op — sidecar retired */ }

  async save(): Promise<void> { /* no-op — sidecar retired */ }

  async indexEntry(_entry: JournalIndexEntry): Promise<void> { /* no-op — sidecar retired */ }

  async removeEntry(_uuid: string): Promise<void> { /* no-op — sidecar retired */ }

  // ── Helpers ──────────────────────────────────────────────────────────────────

  /**
   * When a page's first version was saved, or undefined when its provider keeps
   * no history or the requester may not read it (#2908). The history is newest
   * first, so the oldest entry is the last.
   */
  private async firstVersionAt(pm: PageManager, name: string, ctx: ActorContext): Promise<string | undefined> {
    try {
      const read = await pm.readVersionHistory(name, ctx);
      return read.ok ? read.value[read.value.length - 1]?.timestamp : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Every journal entry this requester may list: the public ones, from the
   * shared search index, and the requester's own private ones, from their
   * stores (#1456). A page with neither a journal-date nor a date in its
   * title is listed under the date it was created (#2908).
   */
  private async loadAllEntries(ctx: ActorContext): Promise<JournalIndexEntry[]> {
    const sm = this.engine.getManager<SearchManager>('SearchManager');
    const pm = this.engine.getManager<PageManager>('PageManager');
    if (!sm || !pm) return [];

    // #1962: the shared index knows nothing of a page's audience or the
    // policies, so its names go through the page-list door — the decision
    // `/view` makes — before anything is read or listed.
    const publicNames = await pm.filterPagesFor(ctx, (await sm.searchByCategory('journal')).map(r => r.name));
    // #2933: the viewer's own vault index says which of their pages are journal
    // pages (`systemCategory`), so a page is opened only to show it. An entry
    // the index has no category for yet (a page that could not be read when the
    // index was filled) is opened to find out, as before.
    const ownPrivate = ctx.username
      ? (await pm.getPagesByCreator(ctx.username, ctx)).flatMap(e => {
        if (!e.isPrivate || !e.name) return [];
        if (e.systemCategory !== undefined && e.systemCategory.toLowerCase() !== 'journal') return [];
        return [{ name: e.name, uuid: e.uuid }];
      })
      : [];
    const uuidOf = new Map(ownPrivate.map(e => [e.name, e.uuid]));
    const pages = await Promise.all([...publicNames, ...ownPrivate.map(e => e.name)].map(async name => ({
      name,
      page: await pm.getPage(name, ctx)
    })));

    const entries = (await Promise.all(pages.map(async ({ name, page: p }) => {
      if (!p) {
        // #2933: an indexed page that will not open is said so, not dropped silently.
        this.host?.logger?.warn(`[journal] Not listed: ${pageForLog(name, uuidOf.get(name))} is in the index but could not be read`);
        return [];
      }
      const m = (p.metadata ?? {}) as Record<string, unknown>;
      // A private page reached by its path is a journal entry only if it says so.
      const category = m['system-category'];
      if (typeof category !== 'string' || category.toLowerCase() !== 'journal') return [];
      const uk = m['user-keywords'];
      // #2908: only a page with no date of its own, and no `created`, reads its
      // history: the first version's time stands in for its creation.
      const hasOwnDate = journalDateOf({ 'journal-date': m['journal-date'], created: m['created'] }, p.title) !== '';
      const journalDate = journalDateOf(m, p.title, hasOwnDate ? undefined : await this.firstVersionAt(pm, name, ctx));
      return [{
        uuid:         (m['uuid'] as string | undefined) ?? '',
        name,
        slug:         (m['slug'] as string | undefined) ?? p.title ?? '',
        title:        (m['title'] as string | undefined) ?? p.title ?? '',
        author:       (m['author'] as string | undefined) ?? '',
        journalDate,
        mood:         m['mood'] as string | undefined,
        // #799 — tags source from user-keywords (the legacy `journal-tags`
        // field is retired).
        tags:         Array.isArray(uk) ? (uk as unknown[]).map(String) : [],
        // #802 Slice 4: `private:true` is the sole privacy signal.
        isPrivate:    m['private'] === true,
        lastModified: (m['lastModified'] as string | undefined) ?? ''
      } satisfies JournalIndexEntry];
    }))).flat();
    for (const entry of entries) entry.author = await this.authorName(entry.author);
    return entries;
  }

  // ── Read operations ──────────────────────────────────────────────────────────

  async count(ctx: ActorContext): Promise<number> {
    return (await this.loadAllEntries(ctx)).length;
  }

  /**
   * An entry by its slug, title or page name, among those this requester may
   * list. A private entry's slug is `vaults--…` (#1456, #1507); its title is still
   * the `{date}-1-journal-{user}` name journal links were made with.
   */
  async getBySlug(slug: string, ctx: ActorContext): Promise<JournalIndexEntry | undefined> {
    return (await this.loadAllEntries(ctx)).find(e => e.slug === slug || e.title === slug || e.name === slug);
  }

  async listByAuthor(author: string, ctx: ActorContext, opts: JournalQueryOptions = {}): Promise<JournalIndexEntry[]> {
    let results = (await this.loadAllEntries(ctx)).filter(e => e.author === author);

    if (opts.tag) {
      // Bound to a const so both the root and the addon tsconfig narrow it:
      // the root build now rejects `opts.tag!` as a redundant assertion, while
      // the addon build still needs the narrowing spelled out.
      const tag = opts.tag;
      results = results.filter(e => e.tags.includes(tag));
    }
    if (opts.mood) {
      results = results.filter(e => e.mood === opts.mood);
    }

    results.sort((a, b) => b.journalDate.localeCompare(a.journalDate));

    const offset = opts.offset ?? 0;
    const limit  = opts.limit ?? results.length;
    return results.slice(offset, offset + limit);
  }

  async listAll(ctx: ActorContext, opts: JournalQueryOptions = {}): Promise<JournalIndexEntry[]> {
    const results = await this.loadAllEntries(ctx);
    results.sort((a, b) => b.journalDate.localeCompare(a.journalDate));
    const offset = opts.offset ?? 0;
    const limit  = opts.limit ?? results.length;
    return results.slice(offset, offset + limit);
  }

  async countByAuthor(author: string, ctx: ActorContext): Promise<number> {
    return (await this.loadAllEntries(ctx)).filter(e => e.author === author).length;
  }

  async getOnThisDay(author: string, ctx: ActorContext, date?: string): Promise<JournalIndexEntry[]> {
    const today = date ?? new Date().toISOString().slice(0, 10);
    const mmdd  = today.slice(5);
    const year  = today.slice(0, 4);
    return (await this.loadAllEntries(ctx))
      .filter(e =>
        e.author === author &&
        e.journalDate.slice(5)    === mmdd &&
        e.journalDate.slice(0, 4) !== year
      )
      .sort((a, b) => b.journalDate.localeCompare(a.journalDate));
  }

  async computeStreak(author: string, ctx: ActorContext): Promise<number> {
    const entries = (await this.loadAllEntries(ctx)).filter(e => e.author === author);
    const dates = [...new Set(entries.map(e => e.journalDate))].sort().reverse();

    if (dates.length === 0) return 0;

    let streak  = 0;
    let current = new Date().toISOString().slice(0, 10);
    for (const d of dates) {
      if (d === current) {
        streak++;
        const prev = new Date(`${current}T12:00:00`);
        prev.setDate(prev.getDate() - 1);
        current = prev.toISOString().slice(0, 10);
      } else if (d < current) {
        break;
      }
    }
    return streak;
  }

  async getMoodFacets(author: string, ctx: ActorContext): Promise<Array<{ mood: string; count: number }>> {
    const entries = (await this.loadAllEntries(ctx)).filter(e => e.author === author);
    const counts = new Map<string, number>();
    for (const e of entries) {
      if (e.mood) counts.set(e.mood, (counts.get(e.mood) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([mood, count]) => ({ mood, count }))
      .sort((a, b) => b.count - a.count);
  }

  async getTagFacets(author: string, ctx: ActorContext): Promise<Array<{ tag: string; count: number }>> {
    const entries = (await this.loadAllEntries(ctx)).filter(e => e.author === author);
    const counts = new Map<string, number>();
    for (const e of entries) {
      for (const tag of e.tags) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    return [...counts.entries()]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count);
  }

  // ── Counts and the marquee ───────────────────────────────────────────────────

  /**
   * How many public entries the shared index holds. Private entries are in
   * their owners' stores only (#1456), so no count without a requester sees them.
   */
  async publicCount(): Promise<number> {
    const sm = this.engine.getManager<SearchManager>('SearchManager');
    return sm ? (await sm.searchByCategory('journal')).length : 0;
  }

  async toMarqueeText(): Promise<string> {
    const total = await this.publicCount();
    return `Journal: ${total} public entr${total === 1 ? 'y' : 'ies'} indexed`;
  }
}

export default JournalDataManager;
