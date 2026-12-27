/**
 * JSPWiki `[1]` and `[#1]` footnotes → `[^1]` and `[^1]: text` (#1343).
 *
 * JSPWiki writes a footnote mark as `[1]` and its text as `[#1] text`. In
 * Markdown `[1]` is a shortcut reference and NCM reads it as a link to a page
 * named 1, so this runs only when the source is known to be JSPWiki (see
 * {@link JSPWIKI_SOURCE_STEPS}). `[^id]` footnotes already reach the footnote
 * list through `ncm/footnotes.ts` (#1125), so this only has to write them.
 *
 * It runs before the link steps, so `[1]` is a footnote before anything reads
 * it as a link.
 *
 * Deliberately narrow:
 *   - digits only: `[#note]` and `[text|1]` are links;
 *   - `[1](url)` is a Markdown link and `[1]: url` a link definition;
 *   - `[[1]` is the link escape and `~[1]` the tilde escape, both read as text;
 *   - never a line the renderer treats as code or HTML, an inline code span
 *     or a `[{Plugin}]` call.
 *
 * @module converters/ncm/fix/jspwikiFootnotes
 */

import type { FixStep } from './types.js';
import { buildBlockMap, joinLines } from './blocks.js';
import { inRanges, opaqueRanges, tildesBefore } from './jspwikiSourceText.js';

const DEFINITION = /^\[#(\d+)\](?![(:])[ \t]*(.*)$/;
const MARK = /(?<!\[)\[#?(\d+)\](?![(:])/g;

function footnoteLine(line: string): string {
  const def = DEFINITION.exec(line);
  let head = '';
  let rest = line;
  if (def) {
    head = def[2] ? `[^${def[1]}]: ` : `[^${def[1]}]:`;
    rest = def[2];
  }
  const opaque = opaqueRanges(rest);
  const marks = rest.replace(MARK, (m: string, id: string, offset: number) =>
    inRanges(opaque, offset) || tildesBefore(rest, offset) % 2 === 1 ? m : `[^${id}]`
  );
  return head + marks;
}

/** The footnote ids a body refers to but never defines. */
export function undefinedFootnotes(body: string): string[] {
  const refs = new Set((body.match(/\[\^(\d+)\](?!:)/g) ?? []).map((m) => m.slice(2, -1)));
  const defs = new Set((body.match(/^\[\^(\d+)\]:/gm) ?? []).map((m) => m.slice(2, -2)));
  return [...refs].filter((r) => !defs.has(r));
}

export const jspwikiFootnotes: FixStep = {
  id: 'jspwiki-footnotes',
  summary: 'JSPWiki [1] and [#1] footnotes became [^1] footnotes',
  apply(body) {
    if (!/\[#?\d+\]/.test(body)) return { content: body, lines: [] };
    const map = buildBlockMap(body);
    const out = [...map.lines];
    const lines: number[] = [];
    for (let i = 0; i < out.length; i++) {
      if (map.code[i] || map.html[i]) continue;
      const next = footnoteLine(out[i]);
      if (next === out[i]) continue;
      out[i] = next;
      lines.push(i + 1);
    }
    return { content: lines.length ? joinLines(out, map.eols) : body, lines };
  }
};
