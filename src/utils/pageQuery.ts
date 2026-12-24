/**
 * The no-code page queries behind [{Stat}], [{List}] and [{DataTable}] (#3001).
 *
 * A query starts from the pages the viewer may open, the list
 * `PageManager.listPagesFor` returns for IndexPlugin, and narrows it by what the
 * page author wrote:
 *
 * - `tag='ops, weekly'`: a page with any of those keywords (user, system or `tags`)
 * - `category='Notes'`: a page whose `category` or `system-category` is any of those
 * - `where='status=open, author=jim'`: every clause matches a frontmatter field;
 *   a field that holds a list matches when one element does
 *
 * Matching ignores case. A page the viewer may not open is never read, so
 * neither its title nor its frontmatter reaches the output.
 *
 * Error strings are HTML-safe: text from the page author is escaped inside them.
 */
import type { PluginContext, PluginParams, PluginFormatters } from '../plugins/types.js';

type Meta = Record<string, unknown>;

export interface MatchedPage {
  /** The name PageManager and `pageUrl` take. */
  name: string;
  /** What to show: the page's own title, else its name. */
  title: string;
  /** The page's frontmatter; null when it was not read or could not be. */
  metadata: Meta | null;
}

export type PageQueryResult = { ok: true; pages: MatchedPage[] } | { ok: false; error: string };

interface PageManagerLike {
  listPagesFor(subject: unknown, action: string): Promise<string[]>;
  getPageMetadata(name: string, subject: unknown): Promise<Meta | null>;
}

interface Clause { key: string; value: string }

/** How many pages' metadata are read at once. */
const READ_BATCH = 50;

/** Fields that hold who may read a page or a secret: no column shows them and no `where` reads them. */
const WITHHELD = /acl|audience|password|secret|token|credential|permission|access|allow|deny|encrypt|signature/i;

/** True for a frontmatter field name that holds access rules or secrets. */
export function isWithheldField(key: string): boolean {
  return WITHHELD.test(key);
}

/** The frontmatter field `key` as the page itself holds it; never one inherited from Object.prototype. */
export function ownField(meta: Meta | null | undefined, key: string): unknown {
  return meta && Object.hasOwn(meta, key) ? meta[key] : undefined;
}

const SORT_KEYS = ['title', 'modified', 'created'];

const isScalar = (value: unknown): value is string | number | boolean =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

const text = (value: unknown): string => (isScalar(value) ? String(value) : '');

function wanted(f: PluginFormatters, value: PluginParams[string]): string[] {
  return f.splitParam(value).map((v) => v.toLowerCase());
}

/** True when the params ask for a page query: a non-blank tag, category or where. */
export function hasPageQuery(params: PluginParams): boolean {
  return ['tag', 'category', 'where'].some((key) => text(params[key]).trim() !== '');
}

function parseWhere(f: PluginFormatters, where: string): { clauses: Clause[] } | { error: string } {
  const clauses: Clause[] = [];
  for (const raw of f.splitParam(where)) {
    const at = raw.indexOf('=');
    const key = at > 0 ? raw.slice(0, at).trim() : '';
    if (!key) {
      return { error: `Invalid "where" parameter: '${f.escapeHtml(raw)}' is not key=value. Write where='status=open' or where='status=open, author=jim'.` };
    }
    if (isWithheldField(key)) {
      return { error: `The "where" field "${f.escapeHtml(key)}" cannot be used: it holds access rules or secrets. Name a different frontmatter field in where.` };
    }
    clauses.push({ key, value: raw.slice(at + 1).trim().toLowerCase() });
  }
  return { clauses };
}

/** A frontmatter value as the list of lowercase strings it holds. */
function valuesOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(valuesOf);
  return isScalar(value) ? [String(value).toLowerCase()] : [];
}

function matches(meta: Meta, tags: string[], categories: string[], clauses: Clause[]): boolean {
  if (tags.length > 0) {
    const have = [meta['user-keywords'], meta['system-keywords'], meta['tags']].flatMap(valuesOf);
    if (!tags.some((t) => have.includes(t))) return false;
  }
  if (categories.length > 0) {
    const have = [meta['category'], meta['system-category']].flatMap(valuesOf);
    if (!categories.some((c) => have.includes(c))) return false;
  }
  return clauses.every((c) => valuesOf(ownField(meta, c.key)).includes(c.value));
}

/**
 * The pages the viewer may open that match the query in `params`.
 *
 * @param options.withMetadata - read each page's frontmatter even with no filter, for a caller that shows or sorts on it
 */
export async function queryPages(
  context: PluginContext,
  params: PluginParams,
  options: { withMetadata?: boolean } = {}
): Promise<PageQueryResult> {
  const pageManager = context.engine?.getManager?.('PageManager') as PageManagerLike | undefined;
  if (!pageManager || typeof pageManager.listPagesFor !== 'function') {
    return { ok: false, error: 'PageManager not available. The page query was not run; reload the page, or ask an administrator if it keeps happening.' };
  }
  const viewer = context['userContext'];
  if (!viewer) {
    return { ok: false, error: 'No requester to list pages for. The page query was not run; sign in or reload the page.' };
  }

  const f = context.formatters;
  const parsed = parseWhere(f, text(params['where']));
  if ('error' in parsed) return { ok: false, error: parsed.error };
  const tags = wanted(f, params['tag']);
  const categories = wanted(f, params['category']);
  const filtering = tags.length > 0 || categories.length > 0 || parsed.clauses.length > 0;

  const names = await pageManager.listPagesFor(viewer, 'view');
  const pages: MatchedPage[] = [];
  for (let i = 0; i < names.length; i += READ_BATCH) {
    const batch = names.slice(i, i + READ_BATCH);
    if (!filtering && !options.withMetadata) {
      pages.push(...batch.map((name) => ({ name, title: name, metadata: null })));
      continue;
    }
    const metas = await Promise.all(batch.map((name) => pageManager.getPageMetadata(name, viewer).catch(() => null)));
    batch.forEach((name, n) => {
      const metadata = metas[n] ?? null;
      if (filtering && (!metadata || !matches(metadata, tags, categories, parsed.clauses))) return;
      pages.push({ name, title: text(metadata?.['title']).trim() || name, metadata });
    });
  }
  return { ok: true, pages };
}

const timeOf = (page: MatchedPage, key: 'lastModified' | 'created'): number => {
  const time = Date.parse(text(ownField(page.metadata, key)));
  return Number.isNaN(time) ? 0 : time;
};

/**
 * A sorted copy. `sort` is `title`, `modified` or `created`, with `-asc` or
 * `-desc` (ascending when neither); anything else sorts by title.
 */
export function sortPages(f: PluginFormatters, pages: MatchedPage[], sort: string | undefined): MatchedPage[] {
  const { key, order } = f.parseSortParam(sort, SORT_KEYS, 'title');
  const byTitle = (a: MatchedPage, b: MatchedPage): number => a.title.toLowerCase().localeCompare(b.title.toLowerCase());
  const compare = key === 'modified' ? (a: MatchedPage, b: MatchedPage) => timeOf(a, 'lastModified') - timeOf(b, 'lastModified')
    : key === 'created' ? (a: MatchedPage, b: MatchedPage) => timeOf(a, 'created') - timeOf(b, 'created')
      : byTitle;
  const direction = order === 'desc' ? -1 : 1;
  return [...pages].sort((a, b) => compare(a, b) * direction || byTitle(a, b));
}
