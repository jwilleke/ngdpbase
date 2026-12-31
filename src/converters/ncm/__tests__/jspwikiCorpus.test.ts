/**
 * #1340 — the JSPWiki conversion corpus test.
 *
 * Every input in the corpus goes through the NCM entry points, and the output
 * must hold no JSPWiki-only construct. An entry the funnel cannot convert yet
 * is listed in KNOWN_GAPS (below, in one place), with the issue that closes it.
 * A listed entry that no longer leaks fails the test, so the list only shrinks.
 *
 * Entry points covered here:
 *  - `convert`: PageManager.convertPageToNcm, the door Convert to NCM,
 *    POST /api/page/ingest and the MCP create/update tools all call
 *    (funnelCoverage.test.ts pins that each reaches it);
 *  - `jspwiki-import`: a JSPWiki-format file import, the JSPWiki converter
 *    first, then the same fix steps (ImportManager.applyFixSteps).
 */
import PageManager from '../../../managers/PageManager';
import { withWriteDoorAllowing } from '../../../__tests__/__fixtures__/pageWriteDoor';
import { normalizeToNcm } from '../index';
import { CORPUS, ENTRY_POINTS, leaksIn, type CorpusEntry, type EntryPoint } from './__fixtures__/jspwikiCorpus';

/**
 * Corpus entries the funnel does not convert yet: `<entry id>:<entry point>`
 * to the issue that closes it and the leak it must show. The gap is visible
 * here, in one place.
 */
const KNOWN_GAPS: Readonly<Record<string, { issue: string; leak: string }>> = {
  // JSPWiki import converts [{SET}]; the funnel does not yet (honouring the [[ escape).
  'plugin/set:convert': { issue: '#2865', leak: '[{SET}]' },
  // [{SET}] the funnel does not convert yet.
  // #3167 converts this entry's footnotes when JSPWiki is declared; its [{SET}] remains.
  'core/link-dispatch:convert': { issue: '#2865', leak: '[{SET}]' },
  'core/plugin-body--nested-variable:convert': { issue: '#2865', leak: '[{SET}]' },
  'core/variable--escaped-value:convert': { issue: '#2865', leak: '[{SET}]' },
  'core/metadata-set:convert': { issue: '#2865', leak: '[{SET}]' },
  'core/metadata-set--spaces:convert': { issue: '#2865', leak: '[{SET}]' },
  'core/metadata-set--unquoted-spaces:convert': { issue: '#2865', leak: '[{SET}]' },
  'core/metadata-set--variable-ref:convert': { issue: '#2865', leak: '[{SET}]' },
  'core/metadata-set--then-paragraph:convert': { issue: '#2865', leak: '[{SET}]' },
  'core/metadata-set--invalid:convert': { issue: '#2865', leak: '[{SET}]' },
  'core/metadata-set--alias:convert': { issue: '#2865', leak: '[{SET}]' },
  'haddock/prettify-page-style:convert': { issue: '#2865', leak: '[{SET}]' },
  'haddock/prettify-nonum-page-style:convert': { issue: '#2865', leak: '[{SET}]' },
  'haddock/table-page-style:convert': { issue: '#2865', leak: '[{SET}]' },
  'haddock/wiki-slides:convert': { issue: '#2865', leak: '[{SET}]' },
  // '' inside a word.
  'core/italic--midword:convert': { issue: '#2968', leak: "''italic''" },
  'core/italic--midword:jspwiki-import': { issue: '#2968', leak: "''italic''" },
  // {{{ }}} inline forms.
  'core/code-inline--not-nested:convert': { issue: '#2969', leak: '{{{ }}}' },
  'core/code-inline--not-nested:jspwiki-import': { issue: '#2969', leak: '{{{ }}}' },
  'core/code-inline--multiline:convert': { issue: '#2969', leak: '{{{ }}}' },
  'core/code-inline--multiline:jspwiki-import': { issue: '#2969', leak: '{{{ }}}' },
  'core/code-escape-closer:convert': { issue: '#2969', leak: '{{{ }}}' },
  'core/code-escape-closer:jspwiki-import': { issue: '#2969', leak: '{{{ }}}' },
  'core/code-escape-closer--spaced:convert': { issue: '#2969', leak: '{{{ }}}' },
  'core/code-escape-closer--spaced:jspwiki-import': { issue: '#2969', leak: '{{{ }}}' },
  'core/stray-close-braces--triple:convert': { issue: '#2969', leak: '{{{ }}}' },
  'core/stray-close-braces--triple:jspwiki-import': { issue: '#2969', leak: '{{{ }}}' },
  // {{{ }}} block forms.
  'core/code-block--double-brace-inside:convert': { issue: '#2970', leak: '{{{ }}}' },
  'core/code-block--single-brace-inside:convert': { issue: '#2970', leak: '{{{ }}}' },
  'core/code-block--unclosed:convert': { issue: '#2970', leak: '{{{ }}}' },
  'core/code-block--text-after-closer:jspwiki-import': { issue: '#2970', leak: '{{{ }}}' },
  // empty ** item.
  'core/list-nesting--empty-second-level:convert': { issue: '#2971', leak: '* bullet' },
  // ;term forms.
  'core/definition-list--term-only:convert': { issue: '#2972', leak: ';term:def' },
  'core/definition-list--term-only:jspwiki-import': { issue: '#2972', leak: ';term:def' },
  'core/definition-list--smiley-line:convert': { issue: '#2972', leak: ';term:def' },
  'core/definition-list--smiley-line:jspwiki-import': { issue: '#2972', leak: ';term:def' },
  'core/definition-list--url-term:convert': { issue: '#2972', leak: ';term:def' },
  'core/definition-list--url-term:jspwiki-import': { issue: '#2972', leak: ';term:def' },
  // bare %% closer in text.
  'core/style-close-stray:convert': { issue: '#2973', leak: 'bare %% closer' },
  'core/style-close-stray:jspwiki-import': { issue: '#2973', leak: 'bare %% closer' },
  'core/style-close-stray--digit-after:convert': { issue: '#2973', leak: 'bare %% closer' },
  'core/style-close-stray--digit-after:jspwiki-import': { issue: '#2973', leak: 'bare %% closer' },
  // invalid [{SET}] forms in JSPWiki import.
  'core/metadata-set--unquoted-spaces:jspwiki-import': { issue: '#2974', leak: '[{SET}]' },
  'core/metadata-set--invalid:jspwiki-import': { issue: '#2974', leak: '[{SET}]' }
};

// `[1]` and `~` mean something else in Markdown, so these convert only when the caller declares JSPWiki (#3167).
const DECLARED_JSPWIKI = new Set(['footnote/number', 'footnote/escape', 'core/link-dispatch', 'core/footnote-ref', 'core/footnote-anchor', 'core/double-bracket-escape--tilde']);

function makePageManager(): PageManager {
  const cm = {
    getProperty: vi.fn((_key: string, dv: unknown) => dv),
    getResolvedDataPath: vi.fn((_key: string, dv: string) => dv)
  };
  const engine = { getManager: vi.fn(withWriteDoorAllowing((name: string) => (name === 'ConfigurationManager' ? cm : null))) };
  return new PageManager(engine);
}

function run(pm: PageManager, entryPoint: EntryPoint, input: string, id?: string): string {
  if (entryPoint === 'convert') {
    return id && DECLARED_JSPWIKI.has(id)
      ? pm.convertPageToNcm(input, { format: 'jspwiki' }).content
      : pm.convertPageToNcm(input).content;
  }
  const imported = normalizeToNcm(input, 'jspwiki').content;
  return pm.normalizePageContent(imported).content;
}

describe('#1340 JSPWiki conversion corpus', () => {
  const pm = makePageManager();

  test('the corpus has unique ids and is not empty', () => {
    const ids = CORPUS.map((c: CorpusEntry) => c.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
  });

  for (const entry of CORPUS) {
    for (const entryPoint of ENTRY_POINTS) {
      const key = `${entry.id}:${entryPoint}`;
      const gap = KNOWN_GAPS[key];
      test(`${key}${gap ? ` (known gap, ${gap.issue})` : ''}`, () => {
        const output = run(pm, entryPoint, entry.input, entry.id);
        const leaks = leaksIn(output, entryPoint);
        if (gap) {
          expect(leaks, `${key} is converted now, or leaks something else: fix its KNOWN_GAPS entry`).toContain(gap.leak);
        } else {
          expect(leaks, `${entry.construct} survived ${entryPoint}`).toEqual([]);
          if (entry.disposition === 'kept') expect(output).toMatchSnapshot();
        }
      });
    }
  }

  test('without a declared source the JSPWiki-only footnotes and ~ escapes stay as written', () => {
    for (const id of DECLARED_JSPWIKI) {
      const entry = CORPUS.find((c) => c.id === id);
      expect(entry, id).toBeDefined();
      expect(leaksIn(pm.convertPageToNcm(entry!.input).content, 'convert').length, id).toBeGreaterThan(0);
    }
  });

  test('a construct NCM keeps is not flagged as a leak', () => {
    for (const entry of CORPUS.filter((c) => c.disposition === 'kept')) {
      expect(leaksIn(entry.input, 'convert'), entry.id).toEqual([]);
    }
  });

  test('the detector sees each JSPWiki-only construct in the raw input', () => {
    for (const entry of CORPUS.filter((c) => c.disposition === 'converted')) {
      expect(leaksIn(entry.input, 'jspwiki-import'), `${entry.id} raw`).not.toEqual([]);
    }
  });

  test('a style written inside a {{{ }}} block stays as written', () => {
    const entry = CORPUS.find((c) => c.id === 'code/block-with-style-text');
    expect(entry).toBeDefined();
    expect(run(pm, 'convert', entry?.input ?? '')).toContain('%%small');
  });

  test('an example inside a code block is not a leak', () => {
    expect(leaksIn('```\n!! not a heading\n* not a bullet\n```\n', 'convert')).toEqual([]);
  });
});
