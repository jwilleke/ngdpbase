/**
 * JSPWiki `#` lists → Markdown numbered lists (#1343).
 *
 * In JSPWiki `# item` is a numbered list item and `## item` a nested one. In
 * Markdown the same line is a heading, so this runs only when the source is
 * known to be JSPWiki (see {@link JSPWIKI_SOURCE_STEPS}), and before the
 * heading step turns `!` headings into `#` headings. `# item` becomes
 * `1. item` and each level below the first is indented 2 spaces, the house
 * style.
 *
 * Deliberately narrow: a line the renderer treats as code or HTML is left
 * alone. A `##` with no text is an empty numbered item, as the import always
 * wrote it.
 *
 * @module converters/ncm/fix/jspwikiOrderedLists
 */

import type { FixStep } from './types.js';
import { buildBlockMap, joinLines } from './blocks.js';

const JSPWIKI_NUMBERED = /^(#+)(?!#)[ \t]*(.*)$/;

export const jspwikiOrderedLists: FixStep = {
  id: 'jspwiki-ordered-lists',
  summary: 'JSPWiki # lists became numbered lists',
  apply(body) {
    if (!/^#/m.test(body)) return { content: body, lines: [] };
    const map = buildBlockMap(body);
    const out = [...map.lines];
    const lines: number[] = [];
    for (let i = 0; i < out.length; i++) {
      if (map.code[i] || map.html[i]) continue;
      const m = JSPWIKI_NUMBERED.exec(out[i]);
      if (!m) continue;
      out[i] = `${'  '.repeat(m[1].length - 1)}1. ${m[2]}`;
      lines.push(i + 1);
    }
    return { content: lines.length ? joinLines(out, map.eols) : body, lines };
  }
};
