/**
 * JSPWiki `----` rule under a line of text → `---` after a blank line (#1343).
 *
 * In JSPWiki `----` is a rule, whatever is above it. In Markdown a line of
 * text directly above `---` is a setext heading, so a rule under text needs
 * a blank line first. This runs only when the source is known to be JSPWiki
 * (see {@link JSPWIKI_SOURCE_STEPS}): on an NCM page `text` over `----` was
 * written to be a heading. A run of four or more dashes is written `---`.
 *
 * Deliberately narrow: a line the renderer treats as code or HTML is left
 * alone.
 *
 * @module converters/ncm/fix/jspwikiRuleSpacing
 */

import type { FixStep } from './types.js';
import { buildBlockMap, joinLines } from './blocks.js';

const JSPWIKI_RULE = /^-{4,}[ \t]*$/;

export const jspwikiRuleSpacing: FixStep = {
  id: 'jspwiki-rule-spacing',
  summary: 'JSPWiki ---- rules became --- with a blank line above',
  apply(body) {
    if (!/^-{4,}/m.test(body)) return { content: body, lines: [] };
    const map = buildBlockMap(body);
    const out: string[] = [];
    const eols: string[] = [];
    const lines: number[] = [];
    for (let i = 0; i < map.lines.length; i++) {
      if (map.code[i] || map.html[i] || !JSPWIKI_RULE.test(map.lines[i])) {
        out.push(map.lines[i]);
        eols.push(map.eols[i]);
        continue;
      }
      if (out.length > 0 && out[out.length - 1].trim() !== '') {
        out.push('');
        eols.push(map.eols[i]);
      }
      out.push('---');
      eols.push(map.eols[i]);
      lines.push(i + 1);
    }
    return { content: lines.length ? joinLines(out, eols) : body, lines };
  }
};
