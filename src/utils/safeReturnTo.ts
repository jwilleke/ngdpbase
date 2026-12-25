/**
 * safeReturnTo — validate a returnTo query value for the media item page (#3063).
 *
 * /search links a media result to /media/item/<id>?returnTo=<the search URL>,
 * and the item page shows a Back button pointing at it. The value comes from
 * the query string, so it is attacker-controllable and must never become an
 * off-site or javascript: link.
 *
 * Reuses safeRedirect's same-site allow-list (#1041), then re-parses the result
 * against a fixed origin and returns only the normalised path and query.
 * Returns null when there is no usable same-site target, so the page falls
 * back to its usual Media / keyword button.
 */

import { safeRedirect } from './safeRedirect.js';

const BASE = 'http://localhost';

export function safeReturnTo(target: unknown): string | null {
  if (typeof target !== 'string') return null;
  // Check control characters before trimming, so a trailing newline is rejected too.
  for (let i = 0; i < target.length; i++) {
    const code = target.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  const value = target.trim();
  if (value === '') return null;

  const safe = safeRedirect(value);
  // safeRedirect answers '/' for a rejected target; keep '/' only if asked for.
  if (safe === '/' && value !== '/') return null;
  // A backslash anywhere can be normalised to '/' by browsers.
  if (safe.includes('\\')) return null;

  let url: URL;
  try {
    url = new URL(safe, BASE);
  } catch {
    return null;
  }
  if (url.origin !== BASE) return null;
  if (!url.pathname.startsWith('/') || url.pathname.startsWith('//')) return null;

  return url.pathname + url.search;
}

export default safeReturnTo;
