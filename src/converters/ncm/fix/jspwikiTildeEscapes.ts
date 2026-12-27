/**
 * JSPWiki `~` escapes → what Markdown and NCM read as the escaped text (#1343).
 *
 * In JSPWiki `~` takes the markup character after it literally: `~[NotALink]`,
 * `~__not bold__`, `~#1 is not a list`. NCM has no `~` escape (`~x~` is
 * subscript), so this runs only when the source is known to be JSPWiki (see
 * {@link JSPWIKI_SOURCE_STEPS}) and writes the escape NCM does read:
 *
 *   - `~[` becomes `[[`, the link escape;
 *   - `~` before `_ * # ! ' { } ] % ~ -` becomes a backslash before that
 *     character and before each one of the same run after it (`~__` is `\_\_`);
 *   - `~` before a CamelCase word is dropped, as the import always did;
 *   - any other `~` stays: `~|` is the table reader's, `~\\` is left to the
 *     renderer, which owns the `\\` line break (#1370), and `~ ` (a tilde and a
 *     space) is shown as written, which ends line-start state in JSPWiki and
 *     must not let a following `;` or `!` read as markup.
 *
 * Idempotent, which an unescape would not be (`~~x` must not go on to `x`):
 * the output holds no `~` before an escapable character, and a `~` after a
 * backslash is already escaped. The JSPWiki import still runs it once
 * (#1343), from `JSPWikiConverter`, never from the shared steps.
 *
 * Deliberately narrow: a line the renderer treats as code or HTML, an inline
 * code span, a `[{Plugin}]` call and the inside of a `[link]` are left alone.
 *
 * @module converters/ncm/fix/jspwikiTildeEscapes
 */

import type { FixStep } from './types.js';
import { buildBlockMap, joinLines } from './blocks.js';
import { inRanges, opaqueRanges } from './jspwikiSourceText.js';

const ESCAPABLE = "_*#!'{}]%~-";
const CAMEL_CASE = /^[A-Z][a-z]+(?:[A-Z][a-z]+)+/;

function backslashesBefore(line: string, index: number): number {
  let n = 0;
  while (index - n - 1 >= 0 && line[index - n - 1] === '\\') n++;
  return n;
}

function unescapeLine(line: string): string {
  const opaque = opaqueRanges(line);
  // The text of a [link] is read by the link steps, not here (`[a~|b|Main]`).
  for (const m of line.matchAll(/\[[^[\]\n]*\]/g)) opaque.push([m.index, m.index + m[0].length]);
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] !== '~' || inRanges(opaque, i) || backslashesBefore(line, i) % 2 === 1) {
      out += line[i++];
      continue;
    }
    const next = line[i + 1];
    if (next === undefined) {
      out += line[i++];
    } else if (next === '[') {
      out += '[[';
      i += 2;
    } else if (ESCAPABLE.includes(next)) {
      let end = i + 1;
      while (line[end] === next) end++;
      out += `\\${next}`.repeat(end - i - 1);
      i = end;
    } else if (CAMEL_CASE.test(line.slice(i + 1))) {
      i++;
    } else {
      out += line[i++];
    }
  }
  return out;
}

export const jspwikiTildeEscapes: FixStep = {
  id: 'jspwiki-tilde-escapes',
  summary: 'JSPWiki ~ escapes became escapes NCM reads',
  apply(body) {
    if (!body.includes('~')) return { content: body, lines: [] };
    const map = buildBlockMap(body);
    const out = [...map.lines];
    const lines: number[] = [];
    for (let i = 0; i < out.length; i++) {
      if (map.code[i] || map.html[i]) continue;
      const next = unescapeLine(out[i]);
      if (next === out[i]) continue;
      out[i] = next;
      lines.push(i + 1);
    }
    return { content: lines.length ? joinLines(out, map.eols) : body, lines };
  }
};
