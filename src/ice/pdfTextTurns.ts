/**
 * Who reads a PDF next (#2774). The reads run `maxConcurrent` at a time, site
 * wide, so one run or user must not be able to hold the slot: an interactive
 * upload goes ahead of an import run's and the uploads are read by turns of
 * their users (#2775), the queue has a length, and so does each user's share
 * of it, a run or user may use only so much reading time in a window, and one whose PDFs time out
 * or outgrow the memory allowed, again and again, is paused for a while.
 * A read with no source is counted against nobody.
 */
import logger from '../utils/logger.js';
import { tookTooLong, usedTooMuchMemory } from './pdfTextReasons.js';
import type { PdfTextLimits, PdfTextOutcome } from './pdfText.js';

/** Who a PDF comes from: the signed-in user, and the import run when it comes from one. */
export interface PdfReadSource {
  user: string;
  run?: string;
}

/** A turn to read, held until {@link PdfTurn.give} is called. */
export interface PdfTurn {
  /** When the reader's process has ended: gives the turn to the next in line. Once. */
  give: () => void;
  /** What the read was: its time, and what it ended in, for the budget and the breaker. */
  account: (ms: number, outcome: PdfTextOutcome) => void;
}

interface Account {
  spent: Array<{ at: number; ms: number }>;
  failures: number;
  pausedUntil: number;
}

interface Waiting {
  limits: PdfTextLimits;
  source?: PdfReadSource;
  interactive: boolean;
  /** Whose turn it is in the round robin: the user's, or '' for a read with no source. */
  who: string;
  timer: NodeJS.Timeout;
  resolve: (turn: PdfTurn | { skipped: string }) => void;
}

const accounts = new Map<string, Account>();
let running = 0;
const queue: Waiting[] = [];
/** When each user last had a turn, as a count; the one served longest ago goes next. Forgotten when nobody waits. */
const served = new Map<string, number>();
let turns = 0;

const whoIs = (source: PdfReadSource | undefined): string => (source ? `user:${source.user}` : '');

/** The accounts a read is counted against, and what each is called in a reason (never a name or id). */
function accountsOf(source: PdfReadSource): Array<{ key: string; label: string }> {
  return [...(source.run ? [{ key: `run:${source.run}`, label: 'this import run' }] : []), { key: `user:${source.user}`, label: 'this user' }];
}

/** Why `source` may not read now, or null. */
function refusal(limits: PdfTextLimits, source: PdfReadSource | undefined): string | null {
  if (!source) return null;
  const now = Date.now();
  for (const { key, label } of accountsOf(source)) {
    const account = accounts.get(key);
    if (!account) continue;
    if (now < account.pausedUntil) return `PDF reading is paused for ${label} after ${limits.breakerFailures} timeouts or memory kills in a row`;
    account.spent = account.spent.filter(s => s.at > now - limits.budgetWindowMs);
    if (account.spent.reduce((sum, s) => sum + s.ms, 0) >= limits.budgetMs) {
      return `${label} has used the ${limits.budgetMs} ms of PDF reading it is allowed in ${limits.budgetWindowMs} ms`;
    }
  }
  return null;
}

/** Drop the accounts with nothing left to say: no reading time in the window and no pause running, whatever their count of failures. */
function forgetSpent(limits: PdfTextLimits, now: number): void {
  for (const [key, account] of accounts) {
    if (now >= account.pausedUntil && account.spent.every(s => s.at <= now - limits.budgetWindowMs)) accounts.delete(key);
  }
}

function grant(source: PdfReadSource | undefined, limits: PdfTextLimits): PdfTurn {
  running++;
  served.set(whoIs(source), ++turns);
  let given = false;
  return {
    give: () => {
      if (given) return;
      given = true;
      running--;
      dispatch();
    },
    account: (ms, outcome) => {
      if (!source) return;
      const now = Date.now();
      const failed = 'skipped' in outcome && (outcome.skipped === tookTooLong(limits) || outcome.skipped === usedTooMuchMemory(limits));
      for (const { key, label } of accountsOf(source)) {
        const account = accounts.get(key) ?? { spent: [], failures: 0, pausedUntil: 0 };
        account.spent.push({ at: now, ms });
        account.failures = failed ? account.failures + 1 : 0;
        if (account.failures >= limits.breakerFailures) {
          account.failures = 0;
          account.pausedUntil = now + limits.breakerPauseMs;
          logger.warn(`📄 PDF text: reading is paused for ${label} for ${limits.breakerPauseMs} ms after ${limits.breakerFailures} timeouts or memory kills in a row`);
        }
        accounts.set(key, account);
      }
      forgetSpent(limits, now);
    }
  };
}

/** The next to read: an interactive upload of the user served longest ago (the first come among them), otherwise the import read that came first. */
function nextInLine(): Waiting {
  let next: Waiting | undefined;
  for (const w of queue) if (w.interactive && (!next || (served.get(w.who) ?? 0) < (served.get(next.who) ?? 0))) next = w;
  return next ?? queue[0];
}

/** Give the free turns to those waiting. */
function dispatch(): void {
  if (queue.length === 0) served.clear();
  while (queue.length > 0) {
    const next = nextInLine();
    if (running >= next.limits.maxConcurrent) return;
    queue.splice(queue.indexOf(next), 1);
    clearTimeout(next.timer);
    const refused = refusal(next.limits, next.source);
    next.resolve(refused ? { skipped: refused } : grant(next.source, next.limits));
  }
}

const fullForUser = (limits: PdfTextLimits): { skipped: string } => ({ skipped: `this user already has ${limits.maxQueuePerUser} PDFs waiting for a turn to be read, the most allowed` });

const full = (limits: PdfTextLimits): { skipped: string } => ({ skipped: `${limits.maxQueue} PDFs are already waiting for a turn to be read, the most allowed` });

/** Wait for a turn to read, or be told why there is none: refused, the queue full, or `maxWaitMs` passed. */
export function takeTurn(limits: PdfTextLimits, source?: PdfReadSource): Promise<PdfTurn | { skipped: string }> {
  forgetSpent(limits, Date.now());
  const refused = refusal(limits, source);
  if (refused) return Promise.resolve({ skipped: refused });
  if (running < limits.maxConcurrent && queue.length === 0) return Promise.resolve(grant(source, limits));
  const interactive = !source?.run;
  if (source && queue.filter(w => w.source?.user === source.user).length >= limits.maxQueuePerUser) return Promise.resolve(fullForUser(limits));
  if (queue.length >= limits.maxQueue) {
    // An interactive upload takes the place of the import read that came last.
    let last = -1;
    if (interactive) for (let i = queue.length - 1; i >= 0 && last < 0; i--) if (!queue[i].interactive) last = i;
    if (last < 0) return Promise.resolve(full(limits));
    const [evicted] = queue.splice(last, 1);
    clearTimeout(evicted.timer);
    evicted.resolve(full(evicted.limits));
  }
  return new Promise(resolve => {
    const waiting: Waiting = {
      limits, interactive, resolve, who: whoIs(source),
      ...(source ? { source } : {}),
      timer: setTimeout(() => {
        queue.splice(queue.indexOf(waiting), 1);
        resolve({ skipped: `it waited more than the ${limits.maxWaitMs} ms allowed for a turn to be read, ${limits.maxConcurrent} at a time` });
      }, limits.maxWaitMs)
    };
    queue.push(waiting);
  });
}

/** Forget who has read what and who is paused: for a test. */
export function resetPdfTextAccounts(): void {
  accounts.clear();
}

/** How many accounts are held: for a test. */
export function pdfTextAccountCount(): number {
  return accounts.size;
}
