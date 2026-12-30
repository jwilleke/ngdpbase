/**
 * The /profile/access page (#1825): who read or changed what a person owns,
 * rendered from core's audit log, not a second log. The words for a row come
 * from the table below, keyed by event type, with a generic fallback for the
 * types it does not know. An add-on's own types read in the plain words it
 * declared (`ngdpbase.addons.<slug>.access-words`, see addonAccessWords.ts),
 * when it is running; core's verbs for core event types always win.
 * Which rows are the person's is the provider's question
 * (`searchEntriesAbout`); this only says them and pages them.
 */

import type { AuditEvent } from '../utils/auditEvents.js';

/** Normal is the default: other people's access. All adds the person's own. */
export type AccessView = 'normal' | 'all';

/** Rows to a page. */
export const ACCESS_PAGE_SIZE = 25;

/** One row as the page shows it. */
export interface AccessRow {
  /** ISO 8601, as recorded. */
  when: string;
  /** Who, in words: an account, "ann, acting for you", a share link, a system job. */
  who: string;
  /** What, in words: "viewed Lab results", "tried to open Lab results". */
  what: string;
  /** True for an attempt that was refused. */
  refused: boolean;
  /** Why it was refused, when the record says. */
  reason?: string;
}

/** What the page renders. */
export interface AccessPageData {
  view: AccessView;
  rows: AccessRow[];
  total: number;
  /** 1-based position of the first and last row shown; 0 and 0 on an empty page. */
  from: number;
  to: number;
  prevHref: string | null;
  nextHref: string | null;
  /** The first page, when the page asked for is past the last one; else null. */
  firstHref: string | null;
  /** The other view's first page, for the toggle. */
  otherViewHref: string;
}

/** The page's rows as `searchEntriesAbout` returns them. */
interface AccessResults {
  results: AuditEvent[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

/** Past tense, then the verb for a refused attempt, for the event types core records. */
const WORDS: Record<string, { done: string; refused: string }> = {
  'page-read': { done: 'viewed', refused: 'tried to open' },
  'page-edit': { done: 'changed', refused: 'tried to change' },
  'page-raw-edit': { done: 'changed', refused: 'tried to change' },
  'page-create': { done: 'created', refused: 'tried to create' },
  'page-delete': { done: 'deleted', refused: 'tried to delete' },
  'page-rename': { done: 'renamed', refused: 'tried to rename' },
  'page-export': { done: 'exported', refused: 'tried to export' },
  'asset-read': { done: 'opened', refused: 'tried to open' },
  'asset-upload': { done: 'uploaded', refused: 'tried to upload' },
  'asset-edit': { done: 'changed', refused: 'tried to change' },
  'asset-delete': { done: 'deleted', refused: 'tried to delete' },
  'comment-create': { done: 'commented on', refused: 'tried to comment on' },
  'comment-delete': { done: 'deleted a comment on', refused: 'tried to delete a comment on' },
  'vault-proxy': { done: 'opened the private store of', refused: 'tried to open the private store of' },
  'authorization-deny': { done: 'tried to open', refused: 'tried to open' }
};

/** An add-on's declared words, by event type or resource type, as `AddonsManager.accessWordsFor` offers them. */
export type AccessWords = ReadonlyMap<string, string>;

/** `all` only when the query says exactly that: a missing or odd value is Normal. */
export function accessViewOf(query: unknown): AccessView {
  return query === 'all' ? 'all' : 'normal';
}

/** The row offset of the page the query asks for (`page`, 1-based); a bad value is the first page. */
export function accessOffsetOf(query: unknown): number {
  const page = typeof query === 'string' && /^\d{1,6}$/.test(query) ? Number(query) : 1;
  return page > 1 ? (page - 1) * ACCESS_PAGE_SIZE : 0;
}

/** The address of a page of a view: the first page of Normal is the bare address. */
export function accessHref(view: AccessView, offset: number): string {
  const params: string[] = [];
  if (view === 'all') params.push('view=all');
  const page = Math.floor(offset / ACCESS_PAGE_SIZE) + 1;
  if (page > 1) params.push(`page=${page}`);
  return `/profile/access${params.length ? `?${params.join('&')}` : ''}`;
}

const asText = (value: unknown): string => (typeof value === 'string' ? value : '');

function whoOf(entry: AuditEvent, person: string): string {
  const meta = (entry.metadata ?? {});
  const user = asText(entry.user);
  const actor = asText(entry.actor);
  if (actor && actor !== user) return `${actor}, acting for ${user === person ? 'you' : user}`;
  if (meta.delegated === 'share') return 'Someone with a share link you made';
  if (meta.origin === 'job') return `${user} (a system job)`;
  if (user === person) return meta.delegated === 'token' ? 'You, through an agent token' : 'You';
  return user || 'Someone';
}

function whatOf(entry: AuditEvent, refused: boolean, addonWords?: AccessWords): string {
  const type = asText(entry.eventType);
  const resource = asText(entry.resource);
  const resourceType = asText(entry.resourceType);
  const words = WORDS[type];
  // Core's verb for a core event type; an add-on names the record, never the verb.
  if (words) return `${refused ? words.refused : words.done} ${addonWords?.get(resourceType) ?? (resource || resourceType || 'a record')}`;
  // An add-on's own event type, in its own words; a refused one is never read as the thing it was not allowed.
  const own = addonWords?.get(type);
  if (own && !refused) return own;
  // An event type nothing knows: its own name and what it was on.
  const name = type.replace(/-/g, ' ') || 'did something';
  const on = [resourceType, resource].filter(Boolean).join(' ');
  return `${refused ? `${name} (refused)` : name}${on ? ` on ${on}` : ''}`;
}

/** One entry, in words, for the person whose page it is. */
export function describeAccess(entry: AuditEvent, person: string, addonWords?: AccessWords): AccessRow {
  const refused = entry.result === 'deny' || entry.eventType === 'authorization-deny';
  const reason = asText(entry.reason);
  return {
    when: asText((entry as unknown as { timestamp?: unknown }).timestamp),
    who: whoOf(entry, person),
    what: whatOf(entry, refused, addonWords),
    refused,
    ...(refused && reason ? { reason } : {})
  };
}

/** A page of `searchEntriesAbout` as the template renders it. */
export function accessPageData(person: string, found: AccessResults, view: AccessView, addonWords?: AccessWords): AccessPageData {
  const rows = found.results.map((entry) => describeAccess(entry, person, addonWords));
  const next = found.offset + found.limit;
  return {
    view,
    rows,
    total: found.total,
    from: rows.length ? found.offset + 1 : 0,
    to: rows.length ? found.offset + rows.length : 0,
    prevHref: found.offset > 0 ? accessHref(view, Math.max(0, found.offset - ACCESS_PAGE_SIZE)) : null,
    nextHref: found.hasMore ? accessHref(view, next) : null,
    firstHref: !rows.length && found.total > 0 ? accessHref(view, 0) : null,
    otherViewHref: accessHref(view === 'all' ? 'normal' : 'all', 0)
  };
}
