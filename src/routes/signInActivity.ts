/**
 * The /profile/sign-in-activity page (#1766): a person's sign-ins, failed
 * attempts, credential and token changes, and what was done for them under a
 * proxy grant, in words, from core's audit log. Which rows are the person's is
 * the provider's question (`signInActivityRead`); this words them, groups the
 * failed attempts and pages the result. There are no impersonation words yet:
 * those wait on the records #1763 will write.
 */

import type { AuditEvent } from '../utils/auditEvents.js';
import { describeAccess } from './profileAccess.js';
import { describeBrowser } from '../utils/browserDescription.js';

/** Rows to a page. */
export const SIGN_IN_PAGE_SIZE = 25;

const PAGE_ADDRESS = '/profile/sign-in-activity';

/** One row as the page shows it. */
export interface SignInRow {
  /** ISO 8601, as recorded; the newest of a group of failed attempts. */
  when: string;
  /** Who, in words: "You", an account, or the person who acted for you. */
  who: string;
  /** What, in words. */
  what: string;
  /** How, from where and in which browser, for a sign-in; null when the record says none. */
  detail: string | null;
  /** True for a group of failed attempts. */
  failed: boolean;
}

/** What the page renders. */
export interface SignInPageData {
  rows: SignInRow[];
  /** Rows after grouping, over every page. */
  total: number;
  /** 1-based position of the first and last row shown; 0 and 0 on an empty page. */
  from: number;
  to: number;
  prevHref: string | null;
  nextHref: string | null;
  /** True when the log could not be read in full, so the list may be short. */
  truncated: boolean;
}

/** What `AuditManager.signInActivity` returns. */
interface SignInActivityFound {
  results: AuditEvent[];
  truncated: boolean;
}

const asText = (value: unknown): string => (typeof value === 'string' ? value : '');

/** The row offset of the page the query asks for (`page`, 1-based); a bad value is the first page. */
export function signInOffsetOf(query: unknown): number {
  const page = typeof query === 'string' && /^\d{1,6}$/.test(query) ? Number(query) : 1;
  return page > 1 ? (page - 1) * SIGN_IN_PAGE_SIZE : 0;
}

/** The address of the page at `offset`: the first page is the bare address. */
export function signInHref(offset: number): string {
  const page = Math.floor(offset / SIGN_IN_PAGE_SIZE) + 1;
  return page > 1 ? `${PAGE_ADDRESS}?page=${page}` : PAGE_ADDRESS;
}

const CREDENTIAL_VERB: Record<string, string> = { 'credential-add': 'added', 'credential-remove': 'removed', 'credential-rename': 'renamed' };
const TOKEN_VERB: Record<string, string> = { 'token-mint': 'created', 'token-revoke': 'revoked', 'token-extend': 'extended' };
const SWITCH_WORDS: Record<string, string> = {
  chosen: 'switched to your account',
  'switched-back': 'switched back from your account',
  'grant-ended': 'was switched back when the grant ended',
  'proxy-access-off': 'was switched back when proxy access was turned off',
  'vault-opened': 'opened your private store'
};

const metaOf = (entry: AuditEvent): Record<string, unknown> => ((entry as { metadata?: Record<string, unknown> }).metadata ?? {});

/** `a passkey credential "Phone"`, from what the record names. */
function credentialOf(entry: AuditEvent): string {
  const meta = metaOf(entry);
  const kind = asText(meta.kind);
  const label = asText(meta.label);
  return `a ${kind ? `${kind} ` : ''}credential${label ? ` "${label}"` : ''}`;
}

function whatOf(entry: AuditEvent, person: string): string {
  const type = asText(entry.eventType);
  const action = asText((entry as { action?: unknown }).action);
  const meta = metaOf(entry);
  if (type === 'authentication-success') return 'Signed in';
  if (type === 'user-edit' && CREDENTIAL_VERB[action]) return `${CREDENTIAL_VERB[action]} ${credentialOf(entry)}`;
  if (type === 'recovery-credential-remove') return `removed ${credentialOf(entry)} during account recovery`;
  if (TOKEN_VERB[type]) return `${TOKEN_VERB[type]} an agent token${asText(meta.name) ? ` "${asText(meta.name)}"` : ''}`;
  if (type === 'proxy-switch') return SWITCH_WORDS[asText(entry.reason)] ?? 'changed who they act as';
  return describeAccess(entry, person).what;
}

/** How, from where and in which browser a sign-in was; null when none is known. */
function signInDetail(entry: AuditEvent): string | null {
  const { context, ipAddress, userAgent } = entry as unknown as { context?: { loginMethod?: unknown }; ipAddress?: unknown; userAgent?: unknown };
  const method = asText(context?.loginMethod);
  const address = asText(ipAddress);
  const browser = describeBrowser(asText(userAgent) || undefined);
  const parts = [method && `with ${method}`, address && `from ${address}`, browser && `in ${browser}`].filter(Boolean);
  return parts.length ? parts.join(', ') : null;
}

/** The server's local calendar day of a timestamp, as a stable key and as words ("Oct 11"). */
function dayOf(timestamp: string): { key: string; words: string } {
  const date = new Date(timestamp);
  const key = `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return { key, words: date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) }) };
}

/**
 * The entries as the page's rows, newest first. Failed attempts from one
 * address on one local day are one row, placed where the newest of them is.
 * A row done for the person under a proxy grant is always worded as that.
 */
export function describeSignInActivity(entries: AuditEvent[], person: string): SignInRow[] {
  const rows: SignInRow[] = [];
  const groups = new Map<string, { row: SignInRow; count: number; address: string; day: string }>();
  for (const entry of entries) {
    const when = asText((entry as { timestamp?: unknown }).timestamp);
    if (entry.eventType === 'authentication-failed') {
      const address = asText(entry.ipAddress);
      const day = dayOf(when);
      const key = `${address}|${day.key}`;
      let group = groups.get(key);
      if (!group) {
        group = { row: { when, who: 'Someone', what: '', detail: null, failed: true }, count: 0, address, day: day.words };
        groups.set(key, group);
        rows.push(group.row);
      }
      group.count++;
      group.row.what = `${group.count} failed ${group.count === 1 ? 'attempt' : 'attempts'} from ${group.address || 'an unknown address'} on ${group.day}`;
      continue;
    }
    const actor = asText(entry.actor);
    const proxied = Boolean(actor) && actor !== person && entry.user === person;
    const what = whatOf(entry, person);
    rows.push({
      when,
      who: proxied ? actor : entry.user === person ? 'You' : asText(entry.user) || 'Someone',
      what: proxied ? `acted for you: ${what}` : what,
      detail: entry.eventType === 'authentication-success' ? signInDetail(entry) : null,
      failed: false
    });
  }
  return rows;
}

/** A page of the person's sign-in activity as the template renders it. */
export function signInActivityPage(person: string, found: SignInActivityFound, offset: number): SignInPageData {
  const all = describeSignInActivity(found.results, person);
  const rows = all.slice(offset, offset + SIGN_IN_PAGE_SIZE);
  return {
    rows,
    total: all.length,
    from: rows.length ? offset + 1 : 0,
    to: rows.length ? offset + rows.length : 0,
    prevHref: offset > 0 ? signInHref(Math.max(0, offset - SIGN_IN_PAGE_SIZE)) : null,
    nextHref: offset + SIGN_IN_PAGE_SIZE < all.length ? signInHref(offset + SIGN_IN_PAGE_SIZE) : null,
    truncated: found.truncated
  };
}
