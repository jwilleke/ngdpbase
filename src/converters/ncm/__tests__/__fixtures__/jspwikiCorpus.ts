/**
 * JSPWiki conversion corpus (#1340): a seed of JSPWiki constructs (slice 1),
 * then the 408 core and 361 Haddock inputs from `jspwiki-syntax/` (slice 2),
 * each one input the NCM funnel must convert or deliberately keep.
 *
 * A loaded input is `converted` when the leak detector sees a JSPWiki-only
 * construct in the raw source, else `kept`. Its construct is the verdict in
 * `core-verdicts.md` / `haddock-classify.md`; an input with no verdict throws.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

/** What the funnel does with the construct. */
export type CorpusDisposition = 'converted' | 'kept';

export interface CorpusEntry {
  /** Stable id, `<group>/<name>`. */
  id: string;
  /** The JSPWiki construct the input exercises. */
  construct: string;
  /** The page body to convert. */
  input: string;
  /** `converted`: JSPWiki-only, must not survive. `kept`: NCM keeps it as written. */
  disposition: CorpusDisposition;
  /** Apache source file/line or test method, once matched. */
  apache?: string;
}

const e = (id: string, construct: string, disposition: CorpusDisposition, input: string): CorpusEntry => ({
  id,
  construct,
  disposition,
  input
});

const SEED: readonly CorpusEntry[] = [
  // Headings
  e('heading/h1', '! heading', 'converted', '!!! Big\n\ntext\n'),
  e('heading/h2', '!! heading', 'converted', '!! Middle\n\ntext\n'),
  e('heading/h3', '! heading', 'converted', '! Small\n\ntext\n'),
  // Emphasis and code
  e('emphasis/italic', "''italic''", 'converted', "a ''slanted'' word\n"),
  e('emphasis/italic-two-paragraphs', "''italic'' across blocks", 'converted', "''one\n\ntwo''\n"),
  e('emphasis/bold', '__bold__', 'kept', 'a __bold__ word\n'),
  e('code/block', '{{{ }}} block', 'converted', 'before\n\n{{{\nline one\nline two\n}}}\n\nafter\n'),
  e('code/inline', '{{{ }}} inline', 'converted', 'type {{{ls -l}}} now\n'),
  e('code/block-with-style-text', '%% inside {{{ }}}', 'converted', '{{{\n%%small\nnot a style /%\n}}}\n'),
  e('code/mono-import-only', '{{mono}}', 'converted', 'the {{name}} field\n'),
  // Lists
  e('list/star', '* bullets', 'converted', '* one\n* two\n'),
  e('list/star-nested', '** nested bullets', 'converted', '* one\n** two\n*** three\n'),
  e('list/star-nested-with-blank-line', '** nested bullets, blank line', 'converted', '* Tests:\n** Skin\n\n* Other\n'),
  e('list/hyphen', '- bullets', 'kept', '- one\n  - two\n'),
  e('list/definition', ';term:def', 'converted', ';term:the definition\n'),
  e('list/definition-no-term', ';:indent', 'converted', ';:indented text\n'),
  // Rules and breaks
  e('break/line', '\\\\ line break', 'kept', 'one\\\\two\n'),
  e('break/clear', '\\\\\\ clear', 'kept', 'one\\\\\\\ntwo\n'),
  e('rule/four-dashes', '---- rule', 'kept', 'above\n\n----\n\nbelow\n'),
  // Tables
  e('table/header-and-rows', '|| |', 'kept', '||A||B\n|1|2\n'),
  e('table/no-trailing-pipe', '| last cell, no trailing pipe', 'kept', '||A||B||\n|1|2\n|3|4\n'),
  e('table/styled', '%%table-filter', 'kept', '%%table-filter\n||A||B\n|1|2\n/%\n'),
  // Links
  e('link/page', '[PageName]', 'kept', 'see [PageName] here\n'),
  e('link/text-page', '[text|PageName]', 'kept', 'see [the page|PageName] here\n'),
  e('link/external', '[text|http://...]', 'kept', 'see [site|http://example.com] here\n'),
  e('link/external-target', "[text|http://...|target='_blank']", 'kept', "see [site|http://example.com|target='_blank'] here\n"),
  e('link/interwiki', '[text|Site:Ref]', 'kept', 'see [Wikipedia|Wikipedia:Cat] here\n'),
  e('link/escape', '[[ escape', 'kept', 'write [[PageName] to show it\n'),
  // Plugins, variables, SET, INSERT
  e('plugin/call', '[{Plugin}]', 'kept', "[{ReferringPagesPlugin before='*' after='\\n'}]\n"),
  e('variable/pagename', '[{$pagename}]', 'kept', 'this is [{$pagename}]\n'),
  e('plugin/insert', '[{INSERT Plugin}]', 'converted', '[{INSERT SamplePlugin}]\n'),
  e('plugin/insert-where', '[{INSERT Plugin WHERE a=1}]', 'converted', '[{INSERT SamplePlugin WHERE a=1}]\n'),
  e('plugin/package-name', '[{org.apache.wiki.plugin.Plugin}]', 'converted', '[{org.apache.wiki.plugin.SamplePlugin}]\n'),
  e('plugin/set', "[{SET name='value'}]", 'converted', "[{SET alias='Other'}]\n\nbody\n"),
  // Style blocks
  e('style/block', '%%class ... /%', 'kept', '%%information\nnote\n/%\n'),
  e('style/inline', '%%class text /%', 'kept', 'a %%small tiny /% word\n'),
  e('style/css', '%%(css) text /%', 'kept', 'a %%(color:red) red /% word\n'),
  e('style/bare-closer', '%% closer', 'converted', '%%information\nnote\n%%\n'),
  e('style/inline-bare-closer', '%% closer, inline', 'converted', 'a %%small tiny%% word\n'),
  e('style/sub', '%%sub', 'kept', 'H%%sub 2 /%O\n'),
  e('style/sup', '%%sup', 'kept', 'X%%sup 2 /%\n'),
  e('style/strike', '%%strike', 'kept', 'a %%strike gone /% word\n'),
  // Footnotes
  e('footnote/number', '[1] footnote', 'converted', 'a claim[1]\n\n[#1] the source\n'),
  e('footnote/escape', '~ escape', 'converted', 'show ~[not a link] here\n')
];

export type EntryPoint = 'convert' | 'jspwiki-import';
export const ENTRY_POINTS: readonly EntryPoint[] = ['convert', 'jspwiki-import'];

/** Constructs that are JSPWiki-only and must not survive a conversion. */
export interface Leak {
  name: string;
  test: RegExp;
  /** Only an entry point that knows the source is JSPWiki converts it (#1343). */
  entryPoints?: readonly EntryPoint[];
}

export const LEAKS: readonly Leak[] = [
  { name: '! heading', test: /^!{1,3}\s*\S/m },
  { name: "''italic''", test: /''/ },
  { name: '{{{ }}}', test: /\{\{\{|\}\}\}/ },
  { name: '{{mono}}', test: /\{\{[^{}\n]+\}\}/, entryPoints: ['jspwiki-import'] },
  { name: '* bullet', test: /^\s*\*+\s+\S/m },
  { name: ';term:def', test: /^;/m },
  { name: '[{INSERT}]', test: /\[\{INSERT\b/ },
  { name: '[{org.apache...}]', test: /\[\{org\.apache\./ },
  { name: '[{SET}]', test: /\[\{SET\b/ },
  { name: 'bare %% closer', test: /%%(?![A-Za-z(])/ },
  { name: '[1] / [#1] footnote', test: /(?<!\[)\[#?\d+\](?![(:])/ },
  { name: '~ escape', test: /~\[/ }
];

/** The text outside code: fenced blocks and backtick spans are blanked first. */
function outsideCode(text: string): string {
  return text.replace(/^```[\s\S]*?^```/gm, '').replace(/`[^`\n]*`/g, '');
}

export function leaksIn(output: string, entryPoint: EntryPoint): string[] {
  const text = outsideCode(output);
  return LEAKS.filter((l) => !l.entryPoints || l.entryPoints.includes(entryPoint))
    .filter((l) => l.test.test(text))
    .map((l) => l.name);
}

/**
 * Corpus entries the funnel does not convert yet: `<entry id>:<entry point>`
 * to the issue that closes it and the leak it must show. The gap is visible
 * here, in one place.
 */
export const KNOWN_GAPS: Readonly<Record<string, { issue: string; leak: string }>> = {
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

const SYNTAX_DIR = path.join(__dirname, 'jspwiki-syntax');

const readSyntax = (name: string): string => readFileSync(path.join(SYNTAX_DIR, name), 'utf8');

/** `- construct — VERDICT — …` lines of core-verdicts.md: construct to verdict. */
function coreVerdicts(): Map<string, string> {
  const verdicts = new Map<string, string>();
  for (const m of readSyntax('core-verdicts.md').matchAll(/^- ([a-z0-9-]+) — ([A-Z/]+) —/gm)) verdicts.set(m[1], m[2]);
  return verdicts;
}

/** `- `id` — class …` lines of haddock-classify.md: input id to its class. */
function haddockVerdicts(): Map<string, string> {
  const verdicts = new Map<string, string>();
  for (const m of readSyntax('haddock-classify.md').matchAll(/^- `([^`]+)` — ([^;]+);/gm)) verdicts.set(m[1], m[2]);
  return verdicts;
}

function load(prefix: string, file: string, verdictFor: (id: string) => string | undefined): CorpusEntry[] {
  const inputs = JSON.parse(readSyntax(file)) as Record<string, string>;
  return Object.entries(inputs).map(([id, input]) => {
    const verdict = verdictFor(id);
    if (!verdict) throw new Error(`${file}: input ${id} has no verdict`);
    const leaks = leaksIn(input, 'jspwiki-import');
    return {
      id: `${prefix}/${id}`,
      construct: `${id} (${verdict})`,
      input,
      disposition: leaks.length > 0 ? 'converted' : 'kept'
    };
  });
}

const core = coreVerdicts();
const haddock = haddockVerdicts();

export const CORPUS: readonly CorpusEntry[] = [...SEED, ...load('core', 'core-corpus.json', (id) => core.get(id.split('--')[0])), ...load('haddock', 'haddock-corpus.json', (id) => haddock.get(id))];
