/**
 * JSPWiki conversion corpus (#1340), slice 1: a seed of JSPWiki constructs,
 * each one input the NCM funnel must convert or deliberately keep.
 *
 * Entries are grouped by construct. `apache` is where in Apache's parser the
 * construct is defined; it is empty until the 408 core and 361 Haddock inputs
 * from the operator's local `private/jspwiki-syntax/` are committed here (see
 * the "Later slices" list on #1340).
 */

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

export const CORPUS: readonly CorpusEntry[] = [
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
