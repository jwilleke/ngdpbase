/**
 * #1332 — the fix steps, one describe per step, and the registry.
 */
import { describe, it, expect } from 'vitest';
import { jspwikiCodeMarkers } from '../jspwikiCodeMarkers.js';
import { jspwikiBullets } from '../jspwikiBullets.js';
import { styleClosers } from '../styleClosers.js';
import { jspwikiHeadings } from '../jspwikiHeadings.js';
import { jspwikiItalic } from '../jspwikiItalic.js';
import { jspwikiInsert } from '../jspwikiInsert.js';
import { jspwikiIndent } from '../jspwikiIndent.js';
import { jspwikiDefinitions } from '../jspwikiDefinitions.js';
import { moreInformationFooter } from '../moreInformationFooter.js';
import { bulletMarkers } from '../bulletMarkers.js';
import { tightenLists } from '../tightenLists.js';
import { jspwikiLinkLeftovers } from '../jspwikiLinkLeftovers.js';
import { FIX_STEPS, runFixes, selectFixSteps } from '../index.js';

describe('jspwiki-code-markers', () => {
  const apply = (md: string) => jspwikiCodeMarkers.apply(md);

  it('turns a {{{ }}} block into a fenced code block', () => {
    const r = apply('Text\n{{{\ncode line\n}}}\nAfter');
    expect(r.content).toBe('Text\n```\ncode line\n```\nAfter');
    expect(r.lines).toEqual([2, 4]);
  });

  it('moves text after {{{ onto the first code line', () => {
    expect(apply('{{{GetHash() = 0x0\nhashMerkleRoot = 0x4\n}}}').content).toBe('```\nGetHash() = 0x0\nhashMerkleRoot = 0x4\n```');
    expect(apply('{{{{\n  "id": 1\n}\n}}}').content).toBe('```\n{\n  "id": 1\n}\n```');
  });

  it('closes at the first }}}, keeping text before and after it on their own lines', () => {
    expect(apply('{{{\na\n  vMerkleTree: 4a5e1e}}}\n\n## Next').content).toBe('```\na\n  vMerkleTree: 4a5e1e\n```\n\n## Next');
    expect(apply('%%prettify\n{{{\nx = 1\n}}} /%\nAfter').content).toBe('%%prettify\n```\nx = 1\n```\n/%\nAfter');
  });

  it('leaves JSPWiki syntax inside the block as code, for the steps that run after it', () => {
    const r = runFixes('{{{\n* One\n** One.One\n}}}\n** real bullet', { steps: ['jspwiki-code-markers', 'jspwiki-bullets'] });
    expect(r.content).toBe('```\n* One\n** One.One\n```\n  - real bullet');
  });

  it('closes a {{{ block at a ``` line', () => {
    expect(apply('{{{export A=1\nkubectl config view\n```\nAfter').content).toBe('```\nexport A=1\nkubectl config view\n```\nAfter');
  });

  it('keeps the opener\'s indent on both fences', () => {
    expect(apply('- item\n\n  {{{\n  code\n  }}}').content).toBe('- item\n\n  ```\n  code\n  ```');
  });

  it('turns {{{x}}} on one line into an inline code span', () => {
    const r = apply('| Plugins | {{{[{LastModified}] and [{lastmodified}]}}} both work |');
    expect(r.content).toBe('| Plugins | `[{LastModified}] and [{lastmodified}]` both work |');
    expect(r.lines).toEqual([1]);
    expect(apply('|{{{ {PageName}.txt }}} ,`.properties` | {{{ {PageName}.txt}}}').content).toBe('|`{PageName}.txt` ,`.properties` | `{PageName}.txt`');
  });

  // WikiFormsPlugin: outside code `[[{` shows as `[{`, so that is what the
  // reader saw between the braces. Inside a code span it would show as `[[{`.
  it('drops the [[{ plugin escape inside a new code span', () => {
    expect(apply('|{{{[[{FormClose}]}}}|None').content).toBe('|`[{FormClose}]`|None');
    expect(apply('see {{{a[[b]]}}}').content).toBe('see `a[[b]]`');
  });

  it('uses a longer backtick run when the code holds a backtick', () => {
    expect(apply('see {{{a `b` c}}} here').content).toBe('see ``a `b` c`` here');
    expect(apply('see {{{`x}}} here').content).toBe('see `` `x `` here');
  });

  it('leaves braces inside code alone', () => {
    const md = '```\n{{{\n}}}\n```\n\nText `{{{x}}}` here\n\n    {{{ indented code }}}';
    expect(apply(md)).toEqual({ content: md, lines: [] });
  });

  it('leaves }}} with no opener alone', () => {
    const md = '{\\displaystyle {\\boldsymbol {\\tau }}}, the letter tau';
    expect(apply(md)).toEqual({ content: md, lines: [] });
  });

  it('leaves a {{{ that opens mid-line and closes on a later line alone', () => {
    const md = '- the formula {{{\nCH3CH2CO2H}}}[^1].';
    expect(apply(md)).toEqual({ content: md, lines: [] });
  });

  // Birthday Paradox, JSON Web Token: an old import turned the lone `{{{` of a
  // %%prettify block into ``` but left `}}} /%`, so the code ran on through
  // the rest of the page.
  it('closes a ``` block under a %% style line at }}} with /%', () => {
    const r = apply('%%prettify\n```\n22+21+...+1 = 253\n}}} /%\n\nSo comparing');
    expect(r.content).toBe('%%prettify\n```\n22+21+...+1 = 253\n```\n/%\n\nSo comparing');
    expect(r.lines).toEqual([4]);
    expect(apply('%%prettify\n```\nx\n}}}\n/%').content).toBe('%%prettify\n```\nx\n```\n/%');
    expect(apply('%%prettify\n```\nx\n}}} /%! [{$pagename}] Components\n* a').content)
      .toBe('%%prettify\n```\nx\n```\n/%\n! [{$pagename}] Components\n* a');
  });

  it('leaves }}} inside a ``` block alone without both the %% line and the /%', () => {
    const noStyle = '```\n{"a": {"b": {"c": 1}}}\n}}} /%\n```';
    expect(apply(noStyle)).toEqual({ content: noStyle, lines: [] });
    const noClose = '%%prettify\n```\nfunction f() {{{\n}}}\n```\n/%';
    expect(apply(noClose)).toEqual({ content: noClose, lines: [] });
  });

  it('changes nothing on a page with an unclosed {{{ block', () => {
    const md = '{{{a}}}\n\n{{{\ncode to the end';
    expect(apply(md)).toEqual({ content: md, lines: [] });
  });

  it('leaves an HTML block alone', () => {
    expect(apply('<div>\n{{{x}}}\n</div>\n\n{{{y}}}').content).toBe('<div>\n{{{x}}}\n</div>\n\n`y`');
  });

  it('preserves CRLF line endings', () => {
    expect(apply('{{{a\r\nb}}}\r\nc {{{d}}}\r\n').content).toBe('```\r\na\r\nb\r\n```\r\nc `d`\r\n');
  });

  it('is idempotent', () => {
    const once = apply('{{{x\ny}}} /%\n\nand {{{z}}}\n\n%%prettify\n```\nw\n}}} /%').content;
    expect(apply(once).lines).toEqual([]);
  });
});

describe('jspwiki-bullets (#1325)', () => {
  const apply = (md: string) => jspwikiBullets.apply(md);

  it('nests ** and *** under the * parent, 2 spaces per level', () => {
    const r = apply('* Laboratory tests:\n** Skin testing\n** Blood tests\n*** CBC');
    expect(r.content).toBe('* Laboratory tests:\n  - Skin testing\n  - Blood tests\n    - CBC');
    expect(r.lines).toEqual([2, 3, 4]);
  });

  it('leaves single-star bullets alone — they are valid CommonMark', () => {
    const md = '* one\n* two';
    expect(apply(md)).toEqual({ content: md, lines: [] });
  });

  it('leaves bold at the start of a line alone', () => {
    expect(apply('**Note:** this is bold, not a bullet').lines).toEqual([]);
  });

  it('never touches a fenced code block, indented or not', () => {
    const md = '```\n** not a bullet\n```\n- item\n\n  ```text\n  ** still code\n  ```\n** real bullet';
    const r = apply(md);
    expect(r.lines).toEqual([9]);
    expect(r.content).toContain('** not a bullet');
    expect(r.content).toContain('  ** still code');
    expect(r.content.endsWith('  - real bullet')).toBe(true);
  });

  it('keeps an example fence inside a column-0 block as the block\'s content', () => {
    const md = '```markdown\n    ```\n    ** inside\n    ```\n```\n** after';
    expect(apply(md).lines).toEqual([6]);
  });

  it('leaves an HTML block alone', () => {
    expect(apply('<div>\n** inside\n</div>\n\n** after').lines).toEqual([5]);
  });

  it('converts a ** item whose text starts with a no-break space', () => {
    expect(apply('* a\n** \u00a0b').content).toBe('* a\n  - \u00a0b');
  });

  it('preserves CRLF line endings', () => {
    expect(apply('* a\r\n** b\r\n').content).toBe('* a\r\n  - b\r\n');
  });

  it('is idempotent', () => {
    const once = apply('* a\n** b\n*** c').content;
    expect(apply(once).lines).toEqual([]);
  });
});

describe('bullet-markers (S1)', () => {
  const apply = (md: string) => bulletMarkers.apply(md);

  it('rewrites * and + bullets to -, keeping indent and spacing', () => {
    const r = apply('* a\n  + b\n*   c');
    expect(r.content).toBe('- a\n  - b\n-   c');
    expect(r.lines).toEqual([1, 2, 3]);
  });

  it('merges a list that was split only by a marker change', () => {
    expect(apply('* a\n- b').content).toBe('- a\n- b');
  });

  it('leaves thematic breaks, emphasis and ordered lists alone', () => {
    const md = '* * *\n\n***\n\n*italic* text\n\n1. one\n2) two';
    expect(apply(md)).toEqual({ content: md, lines: [] });
  });

  it('leaves indented code alone, but not a deep item inside a list', () => {
    expect(apply('Text\n\n    * code').lines).toEqual([]);
    expect(apply('- a\n  - b\n    * c').content).toBe('- a\n  - b\n    - c');
  });

  it('leaves fenced code and HTML blocks alone', () => {
    const md = '```\n* code\n```\n\n<ul>\n* not a list item\n</ul>';
    expect(apply(md).lines).toEqual([]);
  });

  it('rewrites a bullet inside a block quote, and a nested one on the same line', () => {
    expect(apply('> * q').content).toBe('> - q');
    expect(apply('- * a').content).toBe('- - a');
  });

  it('converts an item whose text starts with a no-break space', () => {
    expect(apply('- a\n* \u00a0b').content).toBe('- a\n- \u00a0b');
  });

  it('changes nothing when the new marker would change the items', () => {
    // `- - -` is a thematic break, not three nested items.
    expect(apply('* - -').lines).toEqual([]);
  });

  it('preserves CRLF and is idempotent', () => {
    const r = apply('* a\r\n* b\r\n');
    expect(r.content).toBe('- a\r\n- b\r\n');
    expect(apply(r.content).lines).toEqual([]);
  });
});

describe('tighten-lists', () => {
  const apply = (md: string) => tightenLists.apply(md);

  it('removes the empty lines between groups (the Anthrax "Medical Treatment" shape)', () => {
    const md = 'Therapy:\n\n- Antibiotics:\n  - Cipro\n  - Penicillin\n\n- Antitoxin:\n  - Raxibacumab\n\nAfter the list.';
    const r = apply(md);
    expect(r.content).toBe('Therapy:\n\n- Antibiotics:\n  - Cipro\n  - Penicillin\n- Antitoxin:\n  - Raxibacumab\n\nAfter the list.');
    expect(r.lines).toEqual([6]);
  });

  it('removes empty lines between sibling items and before a sub-list', () => {
    expect(apply('- a\n\n- b\n\n  - b1').content).toBe('- a\n- b\n  - b1');
  });

  it('keeps the empty lines that separate the list from text before and after it', () => {
    expect(apply('Intro\n\n- a\n- b\n\nOutro').lines).toEqual([]);
  });

  it('leaves a list alone when an item has a real second paragraph', () => {
    expect(apply('- a\n\n  second paragraph of a\n\n- b').lines).toEqual([]);
  });

  // Naturalization: showdown shows a two-line item as a <br> only while the
  // list is loose; tightening would join the lines until the converter swap.
  it('leaves a list alone when an item\'s text runs onto a second line', () => {
    expect(apply('- USCIS Fees:\nForm N-400:\n  - $710\n\n- Other').lines).toEqual([]);
    expect(apply('- USCIS Fees:\n  Form N-400:\n\n- Other').lines).toEqual([]);
  });

  it('keeps the empty line between two different lists', () => {
    // Without it, `2. b` would join item a's text as a lazy continuation.
    expect(apply('- a\n\n2. b').lines).toEqual([]);
  });

  it('does not count a paragraph after the list as part of it', () => {
    // One space is less than the item's content column: the list has ended.
    expect(apply('- a\n\n- b\n\n text after').content).toBe('- a\n- b\n\n text after');
  });

  it('tightens around a code block that belongs to an item', () => {
    expect(apply('- a\n  ```\n  code\n\n  more\n  ```\n\n- b').content).toBe('- a\n  ```\n  code\n\n  more\n  ```\n- b');
  });

  it('never touches fenced code', () => {
    expect(apply('```\n- a\n\n- b\n```\n- c\n\n- d').content).toBe('```\n- a\n\n- b\n```\n- c\n- d');
  });

  it('stops at a heading', () => {
    expect(apply('- a\n\n## Next\n\n- b').lines).toEqual([]);
  });

  it('tightens numbered lists too, and preserves CRLF', () => {
    expect(apply('1. a\r\n\r\n2. b\r\n').content).toBe('1. a\r\n2. b\r\n');
  });

  it('is idempotent', () => {
    const once = apply('- a\n\n- b\n\n  - c').content;
    expect(apply(once).lines).toEqual([]);
  });
});

describe('style-closers (#1346)', () => {
  const run = (body: string) => styleClosers.apply(body);

  it('a bare %% line that closes a block becomes /%', () => {
    const r = run('%%information\ntext\n%%\nafter');
    expect(r.content).toBe('%%information\ntext\n/%\nafter');
    expect(r.lines).toEqual([3]);
  });

  it('the inline form closes with /% too', () => {
    expect(run('a %%sub text%% b').content).toBe('a %%sub text/% b');
  });

  it('nested blocks: each bare closer closes the innermost', () => {
    expect(run('%%tabs\n%%tab-one\nx\n%%\n%%\n').content).toBe('%%tabs\n%%tab-one\nx\n/%\n/%\n');
  });

  it('dotted and parenthesised openers count as open blocks', () => {
    expect(run('%%size-20.bg-silver\nx\n%%').content).toBe('%%size-20.bg-silver\nx\n/%');
    expect(run('%%(color:red)\nx\n%%').content).toBe('%%(color:red)\nx\n/%');
  });

  it('a %% with nothing open is left for review', () => {
    const r = run('text\n%%\nmore');
    expect(r.lines).toEqual([]);
    expect(r.content).toBe('text\n%%\nmore');
  });

  it('an unclosed inline opener ends with its paragraph; a block opener does not', () => {
    expect(run('a %%sub never closed\n\n%%').lines).toEqual([]);
    expect(run('%%information\n\ntext\n\n%%').content).toBe('%%information\n\ntext\n\n/%');
  });

  it('/% closers are counted, so a later stray %% is not taken for one', () => {
    expect(run('%%information\nx\n/%\n%%').lines).toEqual([]);
  });

  it('never inside code: fences or inline spans', () => {
    expect(run('```\n%%information\n%%\n```').lines).toEqual([]);
    expect(run('%%information\nuse `%%` to close\n%%').content).toBe('%%information\nuse `%%` to close\n/%');
  });

  it('is idempotent', () => {
    const once = run('%%tabs\n%%tab-one\nx\n%%\n%%\na %%sub t%% b').content;
    expect(run(once).lines).toEqual([]);
  });
});

describe('more-information-footer (#1348)', () => {
  const run = (body: string) => moreInformationFooter.apply(body);
  const plugin = "[{ReferringPagesPlugin before='*' after='\\n' }]";
  const std = `## More Information\nThere might be more information for this subject on one of the following:\n${plugin}\n`;

  it('the standard footer at the end of a page goes, with the blank lines before it; the final newline stays', () => {
    const r = run(`# T\n\nBody.\n\n${std}`);
    expect(r.content).toBe('# T\n\nBody.\n');
    expect(r.lines).toEqual([4, 5, 6, 7]);
  });

  it('the variants stored pages carry', () => {
    for (const section of [
      `## More Information\nThere might be more information for this subject on one  the following:\n${plugin}`,
      `## More Information\nThere might be more information for this subject on one of the following:${plugin}`,
      `## More Information\nThere might be more information for this subject on one o\n\n${plugin}`,
      "## More Information\nThere might be more information for this subject on one of the following:\n[{ReferringPagesPlugin before='*' after='\\n' }",
      `## More Information\n\nPages that reference this topic:\n${plugin}`,
      '## More Information'
    ]) {
      expect(run(`Body.\n\n${section}`).content).toBe('Body.');
    }
  });

  it('a section with anything else under the heading is left for review', () => {
    const body = `Body.\n\n## More Information\n\nSee also: [Editing a Page]\n${plugin}\n`;
    expect(run(body).lines).toEqual([]);
  });

  it('mid-page: only the section goes, up to the next heading of its level', () => {
    expect(run(`# T\n\n${std}\n## Next\ntext`).content).toBe('# T\n\n## Next\ntext');
  });

  it('a deeper heading inside the section keeps it', () => {
    expect(run(`${std}\n### Sub\ntext`).lines).toEqual([]);
  });

  it('the plugin without the heading is valid NCM and stays', () => {
    expect(run(`Body.\n\n${plugin}\n`).lines).toEqual([]);
  });

  it('never inside code', () => {
    expect(run(`\`\`\`\n${std}\`\`\`\n`).lines).toEqual([]);
  });

  it('is idempotent', () => {
    const once = run(`# T\n\nBody.\n\n${std}`).content;
    expect(run(once).lines).toEqual([]);
  });
});

describe('jspwiki-headings (#1342)', () => {
  const run = (body: string) => jspwikiHeadings.apply(body);

  it('more marks are a larger heading: !!! to #, !! to ##, ! to ###', () => {
    const r = run('!!! Big\n!!Medium\n! Small\ntext');
    expect(r.content).toBe('# Big\n## Medium\n### Small\ntext');
    expect(r.lines).toEqual([1, 2, 3]);
  });

  it('a Markdown image is not a heading; a heading that starts with a link is', () => {
    expect(run('![alt](pic.png)').lines).toEqual([]);
    expect(run('![Main] page').content).toBe('### [Main] page');
  });

  it('only at the start of a line, with text after the marks, never in code', () => {
    expect(run(' ! indented\nwow!\n!\n```\n!! code\n```').lines).toEqual([]);
  });

  it('is idempotent', () => {
    const once = run('!!! Big\n! Small').content;
    expect(run(once).lines).toEqual([]);
  });
});

describe('jspwiki-italic (#1342)', () => {
  const run = (body: string) => jspwikiItalic.apply(body);

  it("''text'' on one line becomes *text*", () => {
    const r = run("a ''b'' c ''d''");
    expect(r.content).toBe('a *b* c *d*');
    expect(r.lines).toEqual([1]);
  });

  it('a run across lines of one paragraph keeps one pair', () => {
    expect(run("''one\ntwo''").content).toBe('*one\ntwo*');
  });

  it('a run across paragraphs is closed and reopened in each, as Apache does', () => {
    expect(run('"\'\'First.\n\nSecond.\n\nThird.\'\'"').content).toBe('"*First.*\n\n*Second.*\n\n*Third.*"');
  });

  it('a list inside the run: reopened after each marker', () => {
    expect(run("''Intro\n- one\n- two''").content).toBe('*Intro*\n- *one*\n- *two*');
  });

  it("a '' alone on its line closes on the line before; the line goes", () => {
    const r = run("''text\n''\nafter");
    expect(r.content).toBe('*text*\nafter');
  });

  it('the * goes before a closing line break', () => {
    expect(run("''a\\\\\n\nb''").content).toBe('*a*\\\\\n\n*b*');
  });

  it('a block that reopens only to close writes no empty emphasis', () => {
    expect(run("''a\n\n''b").content).toBe('*a*\n\nb');
  });

  it('never in code spans, fences or plugin calls; an odd count is left for review', () => {
    expect(run("use `''` here").lines).toEqual([]);
    expect(run("```\n''x''\n```").lines).toEqual([]);
    expect(run("[{Image src='a.png' caption=''}]").lines).toEqual([]);
    expect(run("one '' stray").lines).toEqual([]);
  });

  it("'''' toggles twice and is nothing", () => {
    expect(run("US '''' View Event").content).toBe('US  View Event');
  });

  it('spaces inside the marks move outside, so Markdown reads emphasis', () => {
    expect(run("a '' b '' c").content).toBe('a  *b*  c');
    expect(run("''quoted.\u00a0''").content).toBe('*quoted.*\u00a0');
  });

  it('a heading inside the run is closed on its own line', () => {
    expect(run("''Intro\n## Head\ntext''").content).toBe('*Intro*\n## *Head*\n*text*');
  });

  it('an open at the end of a line opens the next line', () => {
    expect(run("Quote: ''\nsaid this.''").content).toBe('Quote: \n*said this.*');
  });

  it('is idempotent', () => {
    const once = run("''a\n\nb''").content;
    expect(run(once).lines).toEqual([]);
  });
});

describe('jspwiki-insert (#1342)', () => {
  const run = (body: string) => jspwikiInsert.apply(body);

  it('INSERT, WHERE and the default package go; the parameters stay', () => {
    expect(run('[{INSERT CurrentTimePlugin WHERE format=zzzz}]').content).toBe('[{CurrentTimePlugin format=zzzz}]');
    expect(run('[{INSERT SessionsPlugin property=users}]').content).toBe('[{SessionsPlugin property=users}]');
    expect(run('[{INSERT org.apache.wiki.plugin.RecentChangesPlugin since=1}]').content).toBe('[{RecentChangesPlugin since=1}]');
    expect(run('[{org.apache.wiki.plugin.UnusedPagesPlugin}]').content).toBe('[{UnusedPagesPlugin}]');
  });

  it('two calls on one line, quoted parameters untouched', () => {
    expect(run("on [{INSERT CurrentTimePlugin format=zzzz}] at [{INSERT CurrentTimePlugin format='HH:mm'}].").content)
      .toBe("on [{CurrentTimePlugin format=zzzz}] at [{CurrentTimePlugin format='HH:mm'}].");
  });

  it('left alone: the short form, an escaped example, another package, code', () => {
    expect(run('[{CurrentTimePlugin}]').lines).toEqual([]);
    expect(run('[[{INSERT <plugin class> WHERE param1=value}]').lines).toEqual([]);
    expect(run('[{INSERT com.example.Plugin}]').lines).toEqual([]);
    expect(run('use `[{INSERT X}]` here').lines).toEqual([]);
    expect(run('```\n[{INSERT X}]\n```').lines).toEqual([]);
  });

  it('is idempotent', () => {
    const once = run('[{INSERT org.apache.wiki.plugin.X WHERE a=1}]').content;
    expect(run(once).lines).toEqual([]);
  });
});

describe('jspwiki-indent (#1342)', () => {
  const run = (body: string) => jspwikiIndent.apply(body);

  it(';:text becomes its own paragraph; consecutive ones stay separate', () => {
    const r = run('Intro\n;:**img** = the tag\n;:**caption** = the caption\nAfter');
    expect(r.content).toBe('Intro\n\n**img** = the tag\n\n**caption** = the caption\n\nAfter');
    expect(r.lines).toEqual([2, 3]);
  });

  it('keeps what follows the marker; an empty ;: is dropped', () => {
    expect(run(';: *Comment here.*').content).toBe('*Comment here.*');
    expect(run('a\n\n;:\n\nb').content).toBe('a\n\n\nb');
  });

  it('left alone: a term definition, code, text not at line start', () => {
    expect(run(';term:definition').lines).toEqual([]);
    expect(run('```\n;:x\n```').lines).toEqual([]);
    expect(run('a ;:b').lines).toEqual([]);
  });

  it('is idempotent', () => {
    const once = run('x\n;:a\n;:b\ny').content;
    expect(run(once).lines).toEqual([]);
  });
});

describe('jspwiki-definitions (#1342)', () => {
  const run = (body: string) => jspwikiDefinitions.apply(body);

  it(';term:definition becomes a bullet with a bold term', () => {
    const r = run('Intro\n;Wiki:A collaborative website\n;Page: One document\nAfter');
    expect(r.content).toBe('Intro\n- __Wiki:__ A collaborative website\n- __Page:__ One document\nAfter');
    expect(r.lines).toEqual([2, 3]);
  });

  it('a definition that holds a colon keeps it; an empty definition keeps the term', () => {
    expect(run(';URL:http://x.org/a').content).toBe('- __URL:__ http://x.org/a');
    expect(run(';Term:').content).toBe('- __Term:__');
  });

  it('left alone: a link or URL in the term position, a whitespace-only term', () => {
    expect(run(';[Foo|http://x.org]:def').content).toBe(';[Foo|http://x.org]:def');
    expect(run(';http://x.org/a').content).toBe(';http://x.org/a');
    expect(run(';  :x').lines).toEqual([]);
  });

  it('a link without a URL in the term still converts, at the colon outside it', () => {
    expect(run(';[Page]:def').content).toBe('- __[Page]:__ def');
    expect(run(';[a:b]:def').content).toBe('- __[a:b]:__ def');
  });

  it('left alone: ;: (the indent step), a bare ;term, code, HTML, text not at line start', () => {
    expect(run(';:text').lines).toEqual([]);
    expect(run(';term only').lines).toEqual([]);
    expect(run('```\n;a:b\n```').lines).toEqual([]);
    expect(run('<div>\n;a:b\n</div>').lines).toEqual([]);
    expect(run('x ;a:b').lines).toEqual([]);
  });

  it('left alone: a colon only inside [...], a lone ;, prose with colons', () => {
    expect(run(';[[a:b]]').lines).toEqual([]);
    expect(run(';').lines).toEqual([]);
    expect(run('Note: see a:b\nTime 10:30; later').lines).toEqual([]);
  });

  it('a {{{ }}} block through the funnel stays as written inside the code', () => {
    const r = runFixes('{{{\n;a:b\n}}}\n;c:d');
    expect(r.content).toBe('```\n;a:b\n```\n- __c:__ d');
  });

  it('a ;: line reaches the indent step first, in the funnel', () => {
    expect(runFixes(';:x:y').content).toBe('x:y');
  });

  it('is idempotent and is in the registry', () => {
    const once = run('x\n;a:b\ny').content;
    expect(run(once).lines).toEqual([]);
    expect(FIX_STEPS.map((s) => s.id)).toContain('jspwiki-definitions');
  });
});

describe('jspwiki-link-leftovers (#1492)', () => {
  const apply = (md: string) => jspwikiLinkLeftovers.apply(md);
  const url = 'https://www.example.org/data-breaches';

  it('url(url) and url(url|target=\'_blank\') with the same address become the address', () => {
    expect(apply(`See ${url}(${url}) now`).content).toBe(`See ${url} now`);
    expect(apply(`See ${url}(${url}|target='_blank') now`).content).toBe(`See ${url} now`);
    expect(apply(`See ${url}(${url}|target="_blank")`).lines).toEqual([1]);
  });

  it('a Markdown link destination loses the JSPWiki attribute', () => {
    expect(apply(`Read [the report](${url}|target='_blank') today`).content).toBe(`Read [the report](${url}) today`);
    expect(apply(`Title on the line above](${url}|target='_blank') - captured`).content).toBe(`Title on the line above](${url}) - captured`);
  });

  it('leaves two different addresses, a complete wiki link, and parentheses inside an address', () => {
    const different = `${url}(https://other.example.org/)`;
    expect(apply(different).lines).toEqual([]);
    expect(apply('https://en.wikipedia.org/wiki/Gold_(element)').lines).toEqual([]);
    expect(apply(`[Text|${url}|target='_blank']`).lines).toEqual([]);
  });

  it('never touches code', () => {
    expect(apply(`\`${url}(${url})\``).lines).toEqual([]);
    expect(apply(`\`\`\`\n${url}(${url})\n\`\`\``).lines).toEqual([]);
    expect(apply(`\`a\` ${url}(${url}) \`b\``).content).toBe(`\`a\` ${url} \`b\``);
  });

  it('is idempotent', () => {
    const once = apply(`${url}(${url}) and [x](${url}|target='_blank')`).content;
    expect(apply(once).lines).toEqual([]);
  });
});

describe('jspwiki-link-leftovers: wiki link split over two lines (#2443)', () => {
  const apply = (md: string) => jspwikiLinkLeftovers.apply(md);
  const url = 'https://www.example.org/report';

  it('joins a link whose address starts the second line with a pipe', () => {
    const r = apply(`See [A long title\n|${url}|target='_blank'] for more`);
    expect(r.content).toBe(`See [A long title|${url}|target='_blank'] for more`);
    expect(r.lines).toEqual([1, 2]);
  });

  it('joins a link whose first line ends with the pipe', () => {
    expect(apply(`[A long title|\n${url}|target='_blank']`).content).toBe(`[A long title|${url}|target='_blank']`);
  });

  it('joins a link with no target', () => {
    expect(apply(`[A long title\n|${url}]`).content).toBe(`[A long title|${url}]`);
  });

  it('reports the right line numbers and keeps the rest of the page', () => {
    const r = apply(`one\n[Title\n|${url}]\nthree`);
    expect(r.content).toBe(`one\n[Title|${url}]\nthree`);
    expect(r.lines).toEqual([2, 3]);
  });

  it('keeps CRLF line endings', () => {
    expect(apply(`[Title\r\n|${url}]\r\nnext`).content).toBe(`[Title|${url}]\r\nnext`);
  });

  it('leaves what it cannot be sure of', () => {
    expect(apply(`[Title\nplain words|${url}]`).lines).toEqual([]); // no pipe at the break
    expect(apply(`[Title]\n|${url}]`).lines).toEqual([]); // first line is already closed
    expect(apply(`[{Plugin\n|${url}]`).lines).toEqual([]); // plugin syntax
    expect(apply(`[Title\n\n|${url}]`).lines).toEqual([]); // a blank line between
    expect(apply('[Title\n|not an address]').lines).toEqual([]);
  });

  it('never touches code', () => {
    expect(apply(`\`\`\`\n[Title\n|${url}]\n\`\`\``).lines).toEqual([]);
    expect(apply(`\`[Title\` and\n|${url}]`).lines).toEqual([]);
  });

  it('is idempotent', () => {
    const once = apply(`[Title\n|${url}|target='_blank']`).content;
    expect(apply(once).lines).toEqual([]);
  });

  it('two split links on one line are both joined in one run, and a second run changes nothing', () => {
    const body = `[A\n|${url}] and [B\n|${url}b] end`;
    const once = apply(body);
    expect(once.content).toBe(`[A|${url}] and [B|${url}b] end`);
    expect(once.lines).toEqual([1, 2, 3]);
    expect(apply(once.content).lines).toEqual([]);
  });

  it('a doubled address on the joined line is fixed in the same run', () => {
    const body = `[A\n|${url}] ${url}(${url})`;
    const once = apply(body);
    expect(once.content).toBe(`[A|${url}] ${url}`);
    expect(apply(once.content).content).toBe(once.content);
  });

  it('one run equals two runs on a page of mixed leftovers', () => {
    const body = [`[A\n|${url}] [B`, `|${url}b|target='_blank'] x`, `${url}(${url}|target='_blank')`, '[C|', `${url}c]`].join('\n');
    const once = apply(body).content;
    expect(apply(once).content).toBe(once);
  });

  it('a very long line of repeated addresses is skipped quickly', () => {
    const line = 'https://a.com'.repeat(20000);
    const started = performance.now();
    const r = apply(`${line}\n[A\n|${url}]`);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(r.content).toBe(`${line}\n[A|${url}]`);
  });

  it('the next line is repaired before it is tested, so one run equals two runs', () => {
    const body = `[A\n|${url}(${url})|target='_blank']`;
    const once = apply(body);
    expect(once.content).toBe(`[A|${url}|target='_blank']`);
    expect(apply(once.content).lines).toEqual([]);
  });

  it('a long run of continuation lines is left as it is, quickly', () => {
    const body = ['[b', ...Array.from({ length: 3000 }, () => '|https://x.com] [c')].join('\n');
    const started = performance.now();
    const r = apply(body);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(r.content).toBe(body);
    expect(r.lines).toEqual([]);
  });

  it('many long lines of backtick runs, each starting with an address, are read within a length limit', () => {
    for (const unit of ['`', '``a`']) {
      const line = `http://x ${unit.repeat(Math.ceil(9900 / unit.length))}`.slice(0, 9900);
      const body = Array.from({ length: 100 }, () => line).join('\n');
      const started = performance.now();
      const r = apply(body);
      expect(performance.now() - started, unit).toBeLessThan(1000);
      expect(r.content).toBe(body);
    }
  });

  it('a few continuation lines within the length limit are still joined', () => {
    const r = apply(`[a\n|${url}] [b\n|${url}b] [c\n|${url}c]`);
    expect(r.content).toBe(`[a|${url}] [b|${url}b] [c|${url}c]`);
  });

  it('a normal line still gets the doubled address repaired next to long ones', () => {
    expect(apply(`${url}(${url})`).content).toBe(url);
  });
});

describe('jspwiki-link-leftovers: links that lost their opening bracket (#2451)', () => {
  const apply = (md: string) => jspwikiLinkLeftovers.apply(md);

  it('text before the pipe becomes the link text (Tucker Carlson page)', () => {
    const body = [
      "2023-06-13 Ep. 3 https://twitter.com/i/status/1668747661028081664 America's principles are at stake",
      '',
      "- 2023-06-15 EP 4|https://twitter.com/i/status/1669472439472988161|target='_blank'] Wannabe [Dictator]"
    ].join('\n');
    const r = apply(body);
    expect(r.content).toBe([
      "2023-06-13 Ep. 3 https://twitter.com/i/status/1668747661028081664 America's principles are at stake",
      '',
      '- [2023-06-15 EP 4](https://twitter.com/i/status/1669472439472988161) Wannabe [Dictator]'
    ].join('\n'));
    expect(r.lines).toEqual([3]);
  });

  it('no text before the pipe: the address itself is the link (CTILFiles page)', () => {
    const body = [
      ' content] messaging, create sock puppet accounts, and infiltrate private invite-only groups.',
      '',
      " |https://public.substack.com/p/ctil-files-1-us-and-uk-military-contractors|target='_blank'] - based on information obtained 2023-12-20"
    ].join('\n');
    const r = apply(body);
    expect(r.content).toBe([
      ' content] messaging, create sock puppet accounts, and infiltrate private invite-only groups.',
      '',
      ' https://public.substack.com/p/ctil-files-1-us-and-uk-military-contractors - based on information obtained 2023-12-20'
    ].join('\n'));
    expect(r.lines).toEqual([3]);
  });

  it('an address followed by the interwiki copy and the target becomes the address, with CRLF kept (Thing page)', () => {
    const body = [
      '[{$applicationname}]  refers you to Thing[^1]',
      '',
      "- [#1] - https://schema.org/Thing|Wikipedia:https://schema.org/Thing|target='_blank' - based on information obtained 2018-10-10-",
      ''
    ].join('\r\n');
    const r = apply(body);
    expect(r.content).toBe([
      '[{$applicationname}]  refers you to Thing[^1]',
      '',
      '- [#1] - https://schema.org/Thing - based on information obtained 2018-10-10-',
      ''
    ].join('\r\n'));
    expect(r.lines).toEqual([3]);
  });

  it('leaves lines that do not match a leftover shape', () => {
    const url = 'https://www.example.org/report';
    expect(apply(`[Text|${url}|target='_blank']`).lines).toEqual([]); // complete link
    expect(apply(`a [b|${url}|target='_blank'] c`).lines).toEqual([]);
    expect(apply(`words|${url}`).lines).toEqual([]); // no leftover target
    expect(apply(`${url}|https://other.example.org/x|target='_blank'`).lines).toEqual([]); // two different addresses
    // not at the start of the line, or text holding brackets: the address is split off the word, as no link text can be known (#2443)
    expect(apply(`\`code\` words|${url}|target='_blank']`).content).toBe(`\`code\` words ${url}`);
    expect(apply(`- see [a] words|${url}|target='_blank']`).content).toBe(`- see [a] words ${url}`);
  });

  it('never touches code', () => {
    const url = 'https://www.example.org/report';
    expect(apply(`\`\`\`\nText|${url}|target='_blank']\n\`\`\``).lines).toEqual([]);
    expect(apply(`\`Text|${url}|target='_blank']\``).lines).toEqual([]);
    expect(apply(`\`\`\`\n${url}|Wikipedia:${url}|target='_blank'\n\`\`\``).lines).toEqual([]);
  });

  it('a second half of a split link is still joined, not repaired as a lost bracket', () => {
    const url = 'https://www.example.org/report';
    expect(apply(`[A long title\n|${url}|target='_blank']`).content).toBe(`[A long title|${url}|target='_blank']`);
    // a refused join leaves the second line as it was
    expect(apply(`[{Plugin\n|${url}|target='_blank']`).lines).toEqual([]);
  });

  it('a long line of spaces or addresses with a target is read in linear time', () => {
    for (const line of [`${' '.repeat(9000)}|target='_blank']`, `${'https://a.com|'.repeat(600)}|target='_blank']`]) {
      const started = performance.now();
      apply(line);
      expect(performance.now() - started).toBeLessThan(1000);
    }
  });

  it('the label no longer starts with a quote marker: quotes keep working, and a line of them is read quickly', () => {
    expect(apply("> a b|http://x|target='_blank']").content).toBe('> [a b](http://x)');
    expect(apply("> > a b|http://x|target='_blank']").content).toBe('> > [a b](http://x)');
    const body = `${Array.from({ length: 10 }, () => `${'>'.repeat(9900)}|target=x`).join('\n')}\nhttp://z`;
    const started = performance.now();
    const r = apply(body);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(r.content).toBe(body);
  });

  it('an interwiki copy inside an open bracket keeps its closing bracket', () => {
    expect(apply("[see https://a.com|Wikipedia:https://a.com|target='_blank'] end").content).toBe('[see https://a.com] end');
    expect(apply("see [a] https://a.com|Wikipedia:https://a.com|target='_blank'] end").content).toBe('see [a] https://a.com end');
  });

  it('a long line of mismatched backtick runs before a leftover is read within the time limit', () => {
    const line = `x${'`'.repeat(5000)}${'a`'.repeat(2490)}`;
    const body = Array.from({ length: 3 }, () => `${line}\n|target=x\nhttp://z`).join('\n');
    const started = performance.now();
    const r = apply(body);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(r.content).toBe(body);
  });

  it('many pairs of long lines with spaces before a leftover are read within the time limit', () => {
    const pair = `[x${' '.repeat(9900)}y\n|http://z|target='_blank']`;
    const body = Array.from({ length: 20 }, () => pair).join('\n');
    const started = performance.now();
    apply(body);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('a heading keeps its marker, and the link text follows it', () => {
    expect(apply("# foo|https://a.com/x|target='_blank']").content).toBe('# [foo](https://a.com/x)');
    expect(apply("### Two words|https://a.com/x|target='_blank'] tail").content).toBe('### [Two words](https://a.com/x) tail');
    expect(apply("## |https://a.com/x|target='_blank']").content).toBe('## https://a.com/x');
  });

  it('a previous line of backticks is checked within the same length limit', () => {
    const previous = `a${'`'.repeat(100000)}a`;
    const started = performance.now();
    const r = apply(`${previous}\nText|https://x.example/p|target='_blank']`);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(r.content).toBe(`${previous}\n[Text](https://x.example/p)`);
  });

  it('an interwiki copy that still has its closing bracket loses the bracket too', () => {
    expect(apply("see https://a.com|Wikipedia:https://a.com|target='_blank'] end").content).toBe('see https://a.com end');
  });

  it('is idempotent', () => {
    const body = "- A B|https://x.example.org/p|target='_blank'] c\n\n |https://y.example.org/q|target='_blank'] d\n\n- https://z.example.org/r|Wikipedia:https://z.example.org/r|target='_blank' e";
    const once = apply(body).content;
    expect(apply(once).lines).toEqual([]);
  });
});

describe('jspwiki-link-leftovers: closing JSPWiki attribute left without its opening bracket (#2443)', () => {
  const apply = (md: string) => jspwikiLinkLeftovers.apply(md);

  it('COVID-19 Medical diagnosis: text|url|target after closed brackets becomes text url', () => {
    const line = "A study Estimating the heritability of [SARS-CoV-2] susceptibility and [COVID-19] severity|https://www.nature.com/articles/s41467-023-44250-7|target='_blank'], Published: 08 January 2024";
    const r = apply(line);
    expect(r.content).toBe('A study Estimating the heritability of [SARS-CoV-2] susceptibility and [COVID-19] severity https://www.nature.com/articles/s41467-023-44250-7, Published: 08 January 2024');
    expect(r.lines).toEqual([1]);
  });

  it('Disruption of Food and Agriculture: [text]|url|target becomes a Markdown link', () => {
    expect(apply("[URL]|https://www.c16bio.com/|target='_blank'] - A [Bill and Melinda Gates Foundation] investment").content)
      .toBe('[URL](https://www.c16bio.com/) - A [Bill and Melinda Gates Foundation] investment');
  });

  it('Donald Trump Indictment: an address followed by |target loses the attribute', () => {
    const u = 'https://www.thefp.com/p/alvin-braggs-dangerous-stunt?utm_source=post-email-title&publication_id=1&post_id=112546540';
    expect(apply(`${u}|target='_blank'] - based on information obtained 2023-04-04`).content).toBe(`${u} - based on information obtained 2023-04-04`);
    expect(apply(`See ${u}|target="_blank"] now`).content).toBe(`See ${u} now`);
  });

  it('leaves a link that still has its opening bracket, and the halves of a split link', () => {
    expect(apply("[Text|https://a.example.org/x|target='_blank']").lines).toEqual([]);
    expect(apply("See [A long title|https://a.example.org/x|target='_blank'] now").lines).toEqual([]);
    expect(apply("[x] see [a long|https://a.example.org/x|target='_blank'] and word|https://b.example.org/y|target='_blank'] x").content)
      .toBe("[x] see [a long|https://a.example.org/x|target='_blank'] and word https://b.example.org/y x"); // only the one with no `[`
    expect(apply("[A long title|\nhttps://a.example.org/x|target='_blank']").lines).toEqual([1, 2]); // joined, as before
    expect(apply("[A long title|\nhttps://a.example.org/x|target='_blank']").content).toBe("[A long title|https://a.example.org/x|target='_blank']");
  });

  it('leaves the start of a line that follows a line ending in an unclosed [', () => {
    expect(apply("[A long\ntitle|https://a.example.org/x|target='_blank']").lines).toEqual([]);
    expect(apply("[A long title\nhttps://a.example.org/x|target='_blank']").lines).toEqual([]);
    expect(apply("Done.\nhttps://a.example.org/x|target='_blank']").content).toBe('Done.\nhttps://a.example.org/x');
  });

  it('never touches code', () => {
    expect(apply("`https://a.example.org/x|target='_blank']`").lines).toEqual([]);
    expect(apply("```\nword|https://a.example.org/x|target='_blank']\n```").lines).toEqual([]);
  });

  it('is idempotent', () => {
    const once = apply("[x] see word|https://a.example.org/x|target='_blank'] and [URL]|https://b.example.org/|target='_blank'] and https://c.example.org/|target='_blank']").content;
    expect(once).toBe('[x] see word https://a.example.org/x and [URL](https://b.example.org/) and https://c.example.org/');
    expect(apply(once).lines).toEqual([]);
  });
});

describe('jspwiki-link-leftovers: dry run on a copy of jimstest, round 2 (#2443)', () => {
  const apply = (md: string) => jspwikiLinkLeftovers.apply(md);

  it('2026-11-17-capture-jim: [text] |url|target becomes a link, and an intact link after it is left as it is', () => {
    const line = "- The nonprofit power authority [NERC] |http://nerc.com/who-we-are|target='_blank'] ([North American Electric Reliability Corp].) [warned this spring|https://www.nerc.com/newsroom/nerc-issues-level-3-alert-reliability-guideline-focused-on-large-load-challenges|target='_blank'] that the [Electric grid] is so strained.";
    const r = apply(line);
    expect(r.content).toBe("- The nonprofit power authority [NERC](http://nerc.com/who-we-are) ([North American Electric Reliability Corp].) [warned this spring|https://www.nerc.com/newsroom/nerc-issues-level-3-alert-reliability-guideline-focused-on-large-load-challenges|target='_blank'] that the [Electric grid] is so strained.");
    expect(apply(r.content).lines).toEqual([]);
  });

  it('a stray closing bracket before an intact link does not make the link look like one that lost its bracket', () => {
    // as on a private page: `target='_blank']]` leaves one `]` too many, which used to hide the `[` of the next link
    const line = "His GitHub ([someone|https://github.com/someone|target='_blank']]) has hobby projects, see [#314|https://github.com/example/repo/issues/314#issuecomment-1|target='_blank'] (and more).";
    expect(apply(line).lines).toEqual([]);
    expect(apply(line).content).toBe(line);
  });

  it('an intact link after a stray closing bracket is left alone while a lost-bracket one after it is repaired', () => {
    const line = "x] [a long|https://a.example.org/x|target='_blank'] and [URL]|https://b.example.org/|target='_blank'] end";
    expect(apply(line).content).toBe("x] [a long|https://a.example.org/x|target='_blank'] and [URL](https://b.example.org/) end");
  });

  it('[text] |url|target with a space before the pipe becomes [text](url)', () => {
    expect(apply("See [NERC] |http://nerc.com/who-we-are|target='_blank'] now").content).toBe('See [NERC](http://nerc.com/who-we-are) now');
  });

  it('Regular Expression Syntax: a link split after its pipe is joined, and every character of the second line is kept', () => {
    // Expected since #2443: the dry-run report shows the second line as `(removed)` because it is now part of the first.
    const first = 'The supported blocks and categories are those of [The Unicode Standard, Version 3.0 | http://www.unicode.org/unicode/standard/standard.html]. The block names are those defined in Chapter 14 and in the file [Blocks-3.txt |';
    const second = 'http://www.unicode.org/Public/3.0-Update/Blocks-3.txt] of the [Unicode Character Database | http://www.unicode.org/Public/3.0-Update/UnicodeCharacterDatabase-3.0.0.html] except that the spaces are removed; "Basic Latin", for example, becomes "BasicLatin". The category names are those defined in table 4-5 of the Standard (p. 88), both normative and informative.';
    const r = apply(`${first}\n${second}\nNext line.`);
    expect(r.content).toBe(`${first}${second}\nNext line.`);
    expect(apply(r.content).lines).toEqual([]);
  });

  it('Energy density: a table cell with text|url|target keeps its text and loses the attribute', () => {
    const line = "|[Nuclear fusion] (of 100% U-235) (Used in nuclear power plants)|http://en.wikipedia.org/wiki/Fission_product_yield|target='_blank']|88,250,000|1,500,000,000|";
    expect(apply(line).content).toBe('|[Nuclear fusion] (of 100% U-235) (Used in nuclear power plants) http://en.wikipedia.org/wiki/Fission_product_yield|88,250,000|1,500,000,000|');
  });
});

describe('registry', () => {
  it('selects every step by default', () => {
    expect(selectFixSteps()).toEqual(FIX_STEPS);
  });

  it('picks steps by id, in registry order, and rejects an unknown id', () => {
    expect(selectFixSteps({ steps: ['tighten-lists', 'jspwiki-bullets'] }).map((s) => s.id)).toEqual(['jspwiki-bullets', 'tighten-lists']);
    expect(() => selectFixSteps({ steps: ['nope'] })).toThrow('Unknown fix step: nope');
  });

  it('runs each step on the previous one\'s output and reports only the steps that changed something', () => {
    const r = runFixes('* a\n\n** b\n\n* c');
    expect(r.content).toBe('- a\n  - b\n- c');
    expect(r.changes.map((c) => c.step)).toEqual(['jspwiki-bullets', 'bullet-markers', 'tighten-lists']);
    expect(runFixes(r.content).changes).toEqual([]);
  });

  it('every step is idempotent on a mixed page', () => {
    const page = '# T\n\n* a\n** b\n\n+ c\n\n```\n** code\n```\n\n%%information\nnote\n%%\n\n1. x\n\n2. y\n';
    const once = runFixes(page).content;
    for (const step of FIX_STEPS) expect(step.apply(once).lines).toEqual([]);
  });
});
