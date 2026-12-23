/**
 * Body plugin pairs (#2786): `[{Name params}]body[{/Name}]`.
 *
 * Finds the outermost pairs in markup so the parser can lift each one out as a
 * single plugin call carrying its body. Tags inside inline code spans are not
 * tags. A tag written `[[{...}]` is the escape, shown and never run. An opening
 * tag with no end tag, and an end tag with no opening tag, are not part of any
 * pair and are left for the single-call rules, as they were before pairs existed.
 *
 * The same name nests: an end tag closes the nearest open tag of its name. Only
 * the outermost pairs are returned; the body of one still holds the pairs
 * inside it, which the plugin renders through the parser as it does any markup.
 */

/** One outermost pair found in the text. */
export interface BodyPluginPair {
  /** Index of the `[` that opens the opening tag. */
  start: number;
  /** Index just past the `]` of the end tag. */
  end: number;
  /** Plugin name. */
  name: string;
  /** The opening tag's inner text: name and parameters, as `[{...}]` holds them. */
  inner: string;
  /** The text between the opening and end tags, untouched. */
  body: string;
}

interface Tag {
  closing: boolean;
  name: string;
  inner: string;
  start: number;
  end: number;
}

// `[{Name params}]` and `[{/Name}]`. Not preceded by `[` (the escape) or by an
// odd run of backslashes (CommonMark's `\[`, as UNESCAPED_BRACKET reads it).
const TAG_PATTERN = /(?<!\[)(?<=(?:^|[^\\])(?:\\\\)*)\[\{(?:(\/)([A-Za-z]\w*)\s*|([A-Za-z]\w*)(?=[\s}])([^}]*))\}\]/g;

// Inline code, as pluginCalls.ts reads it: a run of backticks to the same run.
const INLINE_CODE_PATTERN = /(`+)[^`\n]*?\1/g;

function codeRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const re = new RegExp(INLINE_CODE_PATTERN.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) ranges.push([m.index, m.index + m[0].length]);
  return ranges;
}

function readTags(text: string): Tag[] {
  const code = codeRanges(text);
  const tags: Tag[] = [];
  const re = new RegExp(TAG_PATTERN.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const start = m.index;
    if (code.some(([from, to]) => start >= from && start < to)) continue;
    const closing = m[1] === '/';
    const name = closing ? m[2] : m[3];
    tags.push({
      closing,
      name,
      inner: closing ? name : `${name}${m[4] ?? ''}`.trim(),
      start,
      end: start + m[0].length
    });
  }
  return tags;
}

/**
 * Finds the outermost `[{Name}]...[{/Name}]` pairs in `text`, in order of position.
 *
 * @param text - Markup with fenced code already lifted out
 * @returns The pairs, each with its body; empty when there is none
 */
export function findBodyPluginPairs(text: string): BodyPluginPair[] {
  if (!text.includes('[{/')) return [];
  const open: Tag[] = [];
  const pairs: BodyPluginPair[] = [];
  for (const tag of readTags(text)) {
    if (!tag.closing) {
      open.push(tag);
      continue;
    }
    let i = open.length - 1;
    while (i >= 0 && open[i].name !== tag.name) i--;
    if (i < 0) continue; // an end tag with nothing to close stays as written
    const opener = open[i];
    // Whatever was opened after it is inside this body; it is not open any more.
    open.length = i;
    pairs.push({
      start: opener.start,
      end: tag.end,
      name: opener.name,
      inner: opener.inner,
      body: text.slice(opener.end, tag.start)
    });
  }
  // Pairs close inside-out; keep those no other pair contains.
  const outermost = pairs.filter((p) => !pairs.some((q) => q !== p && q.start <= p.start && q.end >= p.end));
  return outermost.sort((a, b) => a.start - b.start);
}
