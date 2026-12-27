/**
 * Shared helpers of the JSPWiki source steps (#1343).
 *
 * A source step reads a line the block map says is not code or HTML, and
 * then must still leave alone what a line holds that is not wiki text: an
 * inline code span and a `[{Plugin}]` call.
 *
 * @module converters/ncm/fix/jspwikiSourceText
 */

export type Range = readonly [start: number, end: number];

/** Inline code spans and `[{...}]` plugin calls on one line, as [start, end) ranges. */
export function opaqueRanges(line: string): Range[] {
  const ranges: Range[] = [];
  for (const m of line.matchAll(/(`+)(?:(?!\1)[^`]|`+(?!\1(?!`)))*?\1(?!`)/g)) ranges.push([m.index, m.index + m[0].length]);
  for (const m of line.matchAll(/\[\{[^\n]*?\}\]/g)) ranges.push([m.index, m.index + m[0].length]);
  return ranges;
}

export function inRanges(ranges: readonly Range[], index: number): boolean {
  return ranges.some(([start, end]) => index >= start && index < end);
}

/** How many `~` end right before `index`. An odd count means the character at `index` is escaped. */
export function tildesBefore(line: string, index: number): number {
  let n = 0;
  while (index - n - 1 >= 0 && line[index - n - 1] === '~') n++;
  return n;
}
