/**
 * Individual keyword suggestions for the media item Details / Edit dialog
 * (#3102). Unlike the page editor's one-click keyword *sets* (#883), the media
 * dialog offers single keywords: keywords used on media items first (most-used
 * first), then keywords from the author's recent pages, deduplicated.
 *
 * Pure — no I/O.
 */

import { KEYWORD_POOL_SKIP } from './buildKeywordPool.js';
import type { KeywordSetSuggestion } from './suggestedKeywords.js';

export interface MediaKeywordSuggestionOptions {
  /** Max media keywords offered. Default 8. */
  maxMedia?: number;
  /** Max page keywords offered (after the media ones). Default 5. */
  maxPages?: number;
}

/** Case/space-insensitive de-dup key, same rule as suggestedKeywords. */
function norm(kw: string): string {
  return kw.trim().toLowerCase();
}

/**
 * Flatten raw keyword values into individual keywords. Values may be a string,
 * an array of strings, or a comma-joined string (media EXIF and legacy page
 * metadata both occur that way); non-strings are ignored.
 */
export function splitKeywordValues(raw: unknown): string[] {
  const list: unknown[] = Array.isArray(raw) ? raw : [raw];
  const out: string[] = [];
  for (const v of list) {
    if (typeof v !== 'string') continue;
    for (const part of v.split(',')) {
      const k = part.trim();
      if (k) out.push(k);
    }
  }
  return out;
}

/**
 * Build the media dialog's keyword suggestions.
 *
 * @param mediaCounts     media keyword -> number of items using it
 * @param pageSuggestions ranked keyword-set suggestions from recent pages
 * @param currentKeywords keywords already on the item (never suggested)
 */
export function getMediaKeywordSuggestions(
  mediaCounts: Record<string, number> | null | undefined,
  pageSuggestions: KeywordSetSuggestion[] | null | undefined,
  currentKeywords: unknown = [],
  opts: MediaKeywordSuggestionOptions = {}
): KeywordSetSuggestion[] {
  const maxMedia = opts.maxMedia ?? 8;
  const maxPages = opts.maxPages ?? 5;
  const skip = new Set(KEYWORD_POOL_SKIP);

  const excluded = new Set(splitKeywordValues(currentKeywords).map(norm));
  const taken = new Set<string>();

  const usable = (k: string): boolean => {
    const n = norm(k);
    return n !== '' && !skip.has(n) && !excluded.has(n) && !taken.has(n);
  };

  // Media keywords, merged case-insensitively (counts add up), most-used first.
  const media = new Map<string, { label: string; count: number }>();
  if (mediaCounts && typeof mediaCounts === 'object') {
    for (const [rawKey, rawCount] of Object.entries(mediaCounts)) {
      const count = typeof rawCount === 'number' && Number.isFinite(rawCount) ? rawCount : 0;
      for (const k of splitKeywordValues(rawKey)) {
        const n = norm(k);
        const prior = media.get(n);
        if (prior) prior.count += count;
        else media.set(n, { label: k, count });
      }
    }
  }
  const mediaRanked = [...media.values()].sort(
    (a, b) => b.count - a.count || a.label.localeCompare(b.label)
  );

  const out: KeywordSetSuggestion[] = [];
  for (const m of mediaRanked) {
    if (out.length >= maxMedia) break;
    if (!usable(m.label)) continue;
    taken.add(norm(m.label));
    out.push({ keywords: [m.label], source: 'media items', score: m.count });
  }

  // Page keywords, in the order the ranked page sets present them.
  let pagesAdded = 0;
  for (const set of Array.isArray(pageSuggestions) ? pageSuggestions : []) {
    if (pagesAdded >= maxPages) break;
    if (!set || !Array.isArray(set.keywords)) continue;
    for (const k of splitKeywordValues(set.keywords)) {
      if (pagesAdded >= maxPages) break;
      if (!usable(k)) continue;
      taken.add(norm(k));
      pagesAdded++;
      out.push({ keywords: [k], source: set.source || 'recent pages', score: set.score ?? 0 });
    }
  }

  return out;
}
