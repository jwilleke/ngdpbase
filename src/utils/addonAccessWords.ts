/**
 * The plain words an add-on declares for its rows of a person's access view
 * (#1825 slice 3). They sit in the add-on's own `config/default-config.json`
 * under `ngdpbase.addons.<slug>.access-words`, a map of name to text:
 *
 *     "ngdpbase.addons.phr.access-words": {
 *       "phr-record-read": "viewed a lab result",
 *       "phr-record": "a lab result"
 *     }
 *
 * A name is an event type the add-on records (the text is the whole phrase for
 * that row) or a resource type of its own (the text names the record, and core
 * puts its own verb in front of it for a refusal). Either way the name starts
 * `<slug>-`, as `host.access` requires of a resource type, so an add-on cannot
 * describe core's event types or another add-on's.
 *
 * No add-on code runs: core reads a file and takes short plain text. The page
 * escapes every value it shows.
 */

import logger from './logger.js';

/** The longest words core keeps, in characters; more is cut. */
export const ACCESS_WORDS_MAX = 120;

/** Where an add-on declares its words. */
export const accessWordsKey = (slug: string): string => `ngdpbase.addons.${slug}.access-words`;

// Control characters, and the two Unicode line separators.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
// A tab, a line break or a Unicode line separator reads as one space.
const LINE_OR_TAB = /[\t\n\r\u2028\u2029]/g;

/** A line of a log made safe: no control character, at most 80 characters. */
const forLog = (text: string): string => text.replace(CONTROL, '?').slice(0, 80);

/**
 * The words one add-on declares, cleaned. `declared` is what its own file says
 * (`ConfigurationManager.getAddonDeclaredDefaults`); `installed` names every
 * installed add-on, so a name that is another add-on's is left to it.
 * Logs what it takes (info) and what it refuses or cuts (warn), by add-on and name.
 */
export function readAccessWords(slug: string, declared: Record<string, unknown>, installed: readonly string[] = []): Map<string, string> {
  const words = new Map<string, string>();
  const key = accessWordsKey(slug);
  const refuse = (name: string, why: string): void => {
    logger.warn(`[AddonsManager] access words refused: addon=${slug} key=${forLog(name)} why=${why}`);
  };
  const raw = declared[key];
  if (raw === undefined) return words;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    refuse(key, 'not a map of name to text');
    return words;
  }
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!name.startsWith(`${slug}-`) || name.length === slug.length + 1) {
      refuse(name, `not one of this add-on's own names (${slug}-...)`);
      continue;
    }
    const owner = installed.find((other) => other.length > slug.length && other.startsWith(`${slug}-`) && name.startsWith(`${other}-`));
    if (owner) {
      refuse(name, `the name belongs to the add-on ${owner}`);
      continue;
    }
    if (typeof value !== 'string') {
      refuse(name, 'not text');
      continue;
    }
    const text = value.replace(LINE_OR_TAB, ' ').replace(CONTROL, '').replace(/ {2,}/g, ' ').trim();
    if (text === '') {
      refuse(name, 'nothing left after cleaning');
      continue;
    }
    const letters = Array.from(text);
    if (letters.length > ACCESS_WORDS_MAX) {
      logger.warn(`[AddonsManager] access words cut: addon=${slug} key=${forLog(name)} why=longer than ${ACCESS_WORDS_MAX} characters`);
      words.set(name, letters.slice(0, ACCESS_WORDS_MAX).join('').trimEnd());
      continue;
    }
    words.set(name, text);
  }
  if (words.size > 0) logger.info(`[AddonsManager] access words loaded: addon=${slug} count=${words.size}`);
  return words;
}
