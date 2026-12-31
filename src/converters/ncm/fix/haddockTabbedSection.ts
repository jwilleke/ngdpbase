/**
 * Haddock `%%tabbedSection` → `[{Tabs}]` (#1344).
 *
 * Haddock writes tabs as a `%%tabbedSection` block holding one `%%tab-Name`
 * block per pane. Nothing here styles that class, so the panes show as plain
 * text. The same page in NCM uses the Tabs plugin:
 * `[{Tabs}]` with a `[{Tab name='Name'}]` … `[{/Tab}]` per pane.
 *
 * Deliberately narrow:
 *   - the opener and each pane opener are alone on their line, and the
 *     closers are `/%` lines (`styleClosers` runs first and turns bare `%%`
 *     into `/%`);
 *   - a block whose openers and closers do not balance, or that holds text
 *     outside a pane or no pane, is left as written;
 *   - a pane name is `[A-Za-z0-9_-]+`, copied as written;
 *   - never in code or an HTML block.
 *
 * @module converters/ncm/fix/haddockTabbedSection
 */

import type { FixStep } from './types.js';
import { buildBlockMap, isBlank, joinLines } from './blocks.js';
import { STYLE_BLOCK_OPENER } from '../../../parsers/styleBlockSyntax.js';

const SECTION = /^\s*%%tabbedSection[ \t]*$/;
const PANE = /^\s*%%tab-([A-Za-z0-9_-]+)[ \t]*$/;
const CLOSER = /^\s*\/%[ \t]*$/;

export const haddockTabbedSection: FixStep = {
  id: 'haddock-tabbed-section',
  summary: 'Haddock %%tabbedSection blocks became [{Tabs}] with a [{Tab}] per pane',
  apply(body) {
    if (!body.includes('%%tabbedSection')) return { content: body, lines: [] };
    const map = buildBlockMap(body);
    const out = [...map.lines];
    const lines: number[] = [];
    const skip = (i: number): boolean | undefined => map.code[i] || map.html[i];

    for (let i = 0; i < out.length; i++) {
      if (skip(i) || !SECTION.test(out[i])) continue;
      // Walk to the matching closer; each pane's opener and closer are at depth 1.
      const edits = new Map<number, string>();
      let depth = 1;
      let inPane = false;
      let panes = 0;
      let end = -1;
      let ok = true;
      for (let j = i + 1; j < out.length && ok; j++) {
        if (skip(j)) continue;
        const line = out[j];
        const pane = PANE.exec(line);
        if (depth === 1 && pane) {
          edits.set(j, `[{Tab name='${pane[1]}'}]`);
          depth = 2;
          inPane = true;
          panes++;
        } else if (CLOSER.test(line)) {
          depth--;
          if (depth === 1 && inPane) {
            edits.set(j, '[{/Tab}]');
            inPane = false;
          } else if (depth === 0) {
            end = j;
            break;
          }
        } else if (STYLE_BLOCK_OPENER.test(line)) {
          if (depth === 1) ok = false;
          depth++;
        } else if (depth === 1 && !isBlank(line)) {
          ok = false;
        }
      }
      if (!ok || end === -1 || panes === 0 || inPane) continue;
      edits.set(i, '[{Tabs}]');
      edits.set(end, '[{/Tabs}]');
      for (const [n, text] of edits) {
        out[n] = text;
        lines.push(n + 1);
      }
      i = end;
    }
    lines.sort((a, b) => a - b);
    return { content: lines.length ? joinLines(out, map.eols) : body, lines };
  }
};
