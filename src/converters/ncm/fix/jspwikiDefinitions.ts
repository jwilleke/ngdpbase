/**
 * JSPWiki `;term:definition` → `- __term:__ definition` (#1342).
 *
 * `;term:definition` is a JSPWiki definition list; NCM has no definition list,
 * so the line becomes a bullet with a bold term. `;` at the start of a line is
 * never Markdown, so this runs on every NCM path.
 *
 * Deliberately narrow:
 *   - only a line that starts with `;` and has a non-empty term before the
 *     first `:` (`;:text` is the indent step's);
 *   - a `;term` with no `:` is left as written;
 *   - never a line the renderer treats as code or HTML.
 *
 * @module converters/ncm/fix/jspwikiDefinitions
 */

import type { FixStep } from './types.js';
import { buildBlockMap } from './blocks.js';

const DEFINITION = /^;([^:\n]+):[ \t]*(.*)$/;

export const jspwikiDefinitions: FixStep = {
  id: 'jspwiki-definitions',
  summary: 'JSPWiki ;term:definition lines became bullets',
  apply(body) {
    if (!/^;[^:\n]+:/m.test(body)) return { content: body, lines: [] };
    const map = buildBlockMap(body);
    const changed: number[] = [];
    const lines = map.lines.map((line, i) => {
      const m = !map.code[i] && !map.html[i] ? DEFINITION.exec(line) : null;
      if (!m) return line;
      changed.push(i + 1);
      return `- __${m[1].trim()}:__${m[2] ? ` ${m[2]}` : ''}`;
    });
    if (!changed.length) return { content: body, lines: [] };
    return { content: lines.map((l, k) => l + (map.eols[k] ?? '')).join('\n'), lines: changed };
  }
};
