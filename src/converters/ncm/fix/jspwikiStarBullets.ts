/**
 * JSPWiki `*text` bullets with no space → `* text` (#1343).
 *
 * JSPWiki reads a `*` at the start of a line as a bullet whatever follows, so
 * `*text*` is a bullet holding `text*`. Markdown reads it as emphasis, so
 * this runs only when the source is known to be JSPWiki (see
 * {@link JSPWIKI_SOURCE_STEPS}). It only adds the space after the stars; the
 * `jspwiki-bullets` step (#1325) then nests `** item` and `bullet-markers`
 * writes `-`. `* item` and `** item` already have their space and are not
 * this step's business.
 *
 * A line of stars with no text (`**`) is an empty bullet, written `  - ` as the
 * import always did. A star followed by a space is left to the steps named
 * above, and so is any line the renderer treats as code or HTML.
 *
 * @module converters/ncm/fix/jspwikiStarBullets
 */

import type { FixStep } from './types.js';
import { buildBlockMap, joinLines } from './blocks.js';

const STAR_LINE = /^(\*+)(?!\*)(.*)$/;

export const jspwikiStarBullets: FixStep = {
  id: 'jspwiki-star-bullets',
  summary: 'JSPWiki *text bullets got the space Markdown needs',
  apply(body) {
    if (!/^\*/m.test(body)) return { content: body, lines: [] };
    const map = buildBlockMap(body);
    const out = [...map.lines];
    const lines: number[] = [];
    for (let i = 0; i < out.length; i++) {
      if (map.code[i] || map.html[i]) continue;
      const m = STAR_LINE.exec(out[i]);
      if (!m) continue;
      const [, stars, rest] = m;
      if (rest.trim() === '') out[i] = `${'  '.repeat(stars.length - 1)}- `;
      else if (/^[ \t]/.test(rest)) continue;
      else out[i] = `${stars} ${rest}`;
      lines.push(i + 1);
    }
    return { content: lines.length ? joinLines(out, map.eols) : body, lines };
  }
};
