/**
 * #1343 — the steps that run only when the source is known to be JSPWiki.
 *
 * `#` lists, `~` escapes, `[1]` footnotes, `*text` bullets and the line above
 * `----` mean something else in Markdown, so they are not in the default step
 * list. `runFixes(body, { source: 'jspwiki' })` runs them first, then the
 * shared steps.
 */
import { describe, it, expect } from 'vitest';
import { FIX_STEPS, runFixes } from '../index.js';
import { normalizeToNcm } from '../../index.js';

const jspwiki = (body: string, steps?: string[]) => runFixes(body, { source: 'jspwiki', ...(steps ? { steps } : {}) }).content;
/** Only the source steps: no shared step follows. */
const sourceOnly = (body: string) => jspwiki(body, []);

describe('source steps are opt-in (#1343)', () => {
  it('a normal run leaves every JSPWiki-only construct as written', () => {
    const body = '# heading\n\n~~x ~[a]\n\ntext[1]\n[#1] note\n*word*\n\ntext\n----\n';
    expect(runFixes(body).content).toBe(body);
  });

  it('none of the shared steps is a source step', () => {
    expect(FIX_STEPS.map((s) => s.id).filter((id) => /footnotes|ordered-lists|star-bullets|rule-spacing|tilde/.test(id))).toEqual([]);
  });

  it('source jspwiki runs the source steps, then the shared steps', () => {
    const r = runFixes('# one\n! Heading\n', { source: 'jspwiki' });
    expect(r.content).toBe('1. one\n### Heading\n');
    expect(r.changes.map((c) => c.step)).toEqual(['jspwiki-ordered-lists', 'jspwiki-headings']);
  });
});

describe('jspwiki-ordered-lists: # lists', () => {
  it('turns # and ## items into numbered items, two spaces per level', () => {
    expect(sourceOnly('# First\n## Nested\n# Second')).toBe('1. First\n  1. Nested\n1. Second');
  });

  it('writes a ## with no text as an empty numbered item, as the import always did', () => {
    expect(sourceOnly('A\n\n##\n\nB')).toBe('A\n\n  1. \n\nB');
  });

  it('reads # without a space after it', () => {
    expect(sourceOnly('#First')).toBe('1. First');
  });

  it('leaves a # inside a fenced code block, an indented block and HTML as written', () => {
    const body = '```\n# x\n```\n\n    # y\n\n<div>\n# z\n</div>\n\n# real';
    expect(sourceOnly(body)).toBe('```\n# x\n```\n\n    # y\n\n<div>\n# z\n</div>\n\n1. real');
  });

  it('a # list line is converted before a ! heading becomes a # heading', () => {
    expect(jspwiki('!! Section\n# item')).toBe('## Section\n1. item');
  });

  it('running it twice changes nothing more', () => {
    const once = sourceOnly('# a\n## b\n# c');
    expect(sourceOnly(once)).toBe(once);
  });
});

describe('jspwiki-footnotes: [1] and [#1]', () => {
  it('turns [1] into a reference and [#1] text into its definition', () => {
    expect(sourceOnly('a claim[1]\n\n[#1] the source')).toBe('a claim[^1]\n\n[^1]: the source');
  });

  it('turns a [#1] in the middle of a line into a reference', () => {
    expect(sourceOnly('see [#1] and [2]')).toBe('see [^1] and [^2]');
  });

  it('leaves links and look-alikes alone', () => {
    const body = 'a [1](http://x.org) b [[1] c [text|1] d [#note] e [^1]\n[1]: http://x.org';
    expect(sourceOnly(body)).toBe(body);
  });

  it('leaves [1] inside a code span, a code block and a plugin call alone', () => {
    const body = 'use `a[1]` here and [{Image alt="[1]"}]\n\n```\nb[2]\n[#3] c\n```';
    expect(sourceOnly(body)).toBe(body);
  });

  it('a ~[1] is an escaped bracket, not a footnote', () => {
    expect(sourceOnly('x ~[1] y')).toBe('x [[1] y');
  });

  it('running it twice changes nothing more', () => {
    const once = sourceOnly('a[1] [#2] b\n[#1] text');
    expect(sourceOnly(once)).toBe(once);
  });
});

describe('jspwiki-star-bullets: *text bullets', () => {
  it('reads *text* at the start of a line as a bullet, as JSPWiki does', () => {
    expect(jspwiki('*text* here')).toBe('- text* here');
  });

  it('writes a line of stars with no text as an empty bullet, as the import always did', () => {
    expect(jspwiki('A\n\n**\n\nB')).toBe('A\n\n  - \n\nB');
  });

  it('reads **text and *** text as nested bullets', () => {
    expect(jspwiki('* a\n**b\n*** c')).toBe('- a\n  - b\n    - c');
  });

  it('leaves a star inside code and a spaced thematic break alone', () => {
    const body = '```\n*x*\n```\n\n* * *';
    expect(jspwiki(body)).toBe(body);
  });

  it('running it twice changes nothing more', () => {
    const once = sourceOnly('*a\n**b');
    expect(sourceOnly(once)).toBe(once);
  });
});

describe('jspwiki-rule-spacing: text directly above ----', () => {
  it('puts a blank line between the text and the rule, and writes the rule as ---', () => {
    expect(sourceOnly('Before\n----\nAfter')).toBe('Before\n\n---\nAfter');
  });

  it('leaves a rule that already has a blank line above it', () => {
    expect(sourceOnly('Before\n\n----\nAfter')).toBe('Before\n\n---\nAfter');
  });

  it('writes a long run of dashes as ---', () => {
    expect(sourceOnly('--------')).toBe('---');
  });

  it('leaves ---- inside a code block as written', () => {
    expect(sourceOnly('```\ntext\n----\n```')).toBe('```\ntext\n----\n```');
  });

  it('running it twice changes nothing more', () => {
    const once = sourceOnly('a\n----\nb');
    expect(sourceOnly(once)).toBe(once);
  });
});

describe('jspwiki-tilde-escapes: ~', () => {
  it.each([
    ['~[NotALink]', '[[NotALink]'],
    ['~#1 is not a list', '\\#1 is not a list'],
    ['~* not a list', '\\* not a list'],
    ['~!not heading', '\\!not heading'],
    ['~__not bold~__', '\\_\\_not bold\\_\\_'],
    ["~''x~''", "\\'\\'x\\'\\'"],
    ['~~x', '\\~x'],
    ['~----', '\\-\\-\\-\\-'],
    ['~%%foo test~%%', '\\%\\%foo test\\%\\%'],
    ['This is not a ~HyperLink.', 'This is not a HyperLink.']
  ])('%s', (input, expected) => {
    expect(sourceOnly(input)).toBe(expected);
  });

  it('leaves a ~ that escapes nothing, the ~ of a table escape and anything inside code', () => {
    const body = 'a ~x b | c~| d ~ !x 1~\\\\2 `~[x]`\n\n```\n~[a]\n```\n\n[a~|b|Main]';
    expect(sourceOnly(body)).toBe(body);
  });

  it('~ before an ordinary word stays: it is not a JSPWiki escape there', () => {
    expect(sourceOnly('~word and 5~6')).toBe('~word and 5~6');
  });

  it('running it twice does not unescape again (~~x must not become x)', () => {
    for (const input of ['~~x', '~~~~', '~[a] ~__b~__ ~#c', 'a~~b']) {
      const once = sourceOnly(input);
      expect(sourceOnly(once), input).toBe(once);
    }
    expect(sourceOnly('~~x')).not.toBe('x');
  });
});

describe('the JSPWiki import runs the source steps once (#1343)', () => {
  const importBody = (input: string): string => normalizeToNcm(input, 'jspwiki').content.replace(/^---[\s\S]*?---\n/, '');
  /** What ImportManager.applyFixSteps does next: every shared step, no source. */
  const afterImport = (input: string): string => runFixes(importBody(input)).content;

  it('the funnel pass after the import changes nothing the import wrote', () => {
    for (const input of ['~~x\n', '# a\n## b\n', 'x[1]\n\n[#1] n\n', '*text*\n', 'a\n----\nb\n', '~[a] ~__b~__\n']) {
      expect(afterImport(input), input).toBe(importBody(input));
    }
  });

  it('~~x is ~x after the import and after the funnel pass', () => {
    expect(afterImport('~~x\n')).toBe('\\~x\n');
  });

  it('a # or ~ inside {{{ }}} stays as written, a # outside it becomes a list', () => {
    const out = importBody('{{{\n# x\n~[a]\nb[1]\n}}}\n# real\n');
    expect(out).toBe('```\n# x\n~[a]\nb[1]\n```\n1. real\n');
  });

  it('the same holds inside a %%prettify block', () => {
    const out = importBody('%%prettify\n{{{\n# x\n~~y\n}}}\n/%\n# real\n');
    expect(out).toContain('```\n# x\n~~y\n```');
    expect(out).toContain('1. real');
  });

  it('[1] and [#1] are footnotes before the link leftovers step reads the page', () => {
    const out = importBody('[Main] [JSPWiki:Main] [#1] [1]\n');
    expect(out).toBe('[Main] [JSPWiki:Main] [^1] [^1]\n');
  });
});
