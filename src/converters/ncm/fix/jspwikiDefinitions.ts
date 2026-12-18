/**
 * JSPWiki `;term:definition` → `- __term:__ definition` (#1342).
 *
 * `;term:definition` is a JSPWiki definition list; NCM has no definition list,
 * so the line becomes a bullet with a bold term. `;` at the start of a line is
 * never Markdown, so this runs on every NCM path.
 *
 * Deliberately narrow:
 *   - only a line that starts with `;` and has a non-blank term before the
 *     first `:` outside `[...]` (`;:text` is the indent step's);
 *   - a term holding `://`, or a `:` that opens one, is a URL: the line stays;
 *   - a `;term` with no `:` is left as written;
 *   - never a line the renderer treats as code or HTML.
 *
 * @module converters/ncm/fix/jspwikiDefinitions
 */

import type { FixStep } from './types.js';
import { buildBlockMap } from './blocks.js';

// The separator is the first ':' outside [...]; a ':' that opens '://' is a URL scheme.
function splitDefinition(line: string): { term: string; text: string } | null {
  if (!line.startsWith(';')) return null;
  let depth = 0;
  for (let i = 1; i < line.length; i++) {
    const c = line[i];
    if (c === '[') depth++;
    else if (c === ']') depth = Math.max(0, depth - 1);
    else if (c === ':' && depth === 0) {
      const term = line.slice(1, i);
      if (!term.trim() || term.includes('://') || line.startsWith('//', i + 1)) return null;
      return { term: term.trim(), text: line.slice(i + 1).trimStart() };
    }
  }
  return null;
}

export const jspwikiDefinitions: FixStep = {
  id: 'jspwiki-definitions',
  summary: 'JSPWiki ;term:definition lines became bullets',
  apply(body) {
    if (!/^;[^\n]*:/m.test(body)) return { content: body, lines: [] };
    const map = buildBlockMap(body);
    const changed: number[] = [];
    const lines = map.lines.map((line, i) => {
      const m = !map.code[i] && !map.html[i] ? splitDefinition(line) : null;
      if (!m) return line;
      changed.push(i + 1);
      return `- __${m.term}:__${m.text ? ` ${m.text}` : ''}`;
    });
    if (!changed.length) return { content: body, lines: [] };
    return { content: lines.map((l, k) => l + (map.eols[k] ?? '')).join('\n'), lines: changed };
  }
};
