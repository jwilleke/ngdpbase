/**
 * Markdown fix module (#1332): every conversion of page text in one place.
 *
 * Each step is small, pure and idempotent, reads the page through the
 * markdown-it block map ({@link buildBlockMap}) and edits only the source lines
 * it must. Steps run in registry order, each on the previous step's output.
 *
 * In the app only managers call this — PageManager through
 * `normalizePageContent` — so Convert to NCM, ingest and import all apply the
 * same rules. An ordinary save never runs them. The offline migration (scripts/fix-page-markdown.ts)
 * calls {@link runFixes} directly: the same steps, without booting the engine
 * for a dry run. It works on the page body; frontmatter is the caller's.
 *
 * @module converters/ncm/fix
 */

import type { FixResult, FixStep } from './types.js';
import { jspwikiCodeMarkers } from './jspwikiCodeMarkers.js';
import { jspwikiHeadings } from './jspwikiHeadings.js';
import { jspwikiItalic } from './jspwikiItalic.js';
import { jspwikiLinkLeftovers } from './jspwikiLinkLeftovers.js';
import { jspwikiInsert } from './jspwikiInsert.js';
import { jspwikiIndent } from './jspwikiIndent.js';
import { jspwikiDefinitions } from './jspwikiDefinitions.js';
import { styleClosers } from './styleClosers.js';
import { haddockTabbedSection } from './haddockTabbedSection.js';
import { moreInformationFooter } from './moreInformationFooter.js';
import { jspwikiBullets } from './jspwikiBullets.js';
import { bulletMarkers } from './bulletMarkers.js';
import { tightenLists } from './tightenLists.js';
import { jspwikiFootnotes } from './jspwikiFootnotes.js';
import { jspwikiStarBullets } from './jspwikiStarBullets.js';
import { jspwikiOrderedLists } from './jspwikiOrderedLists.js';
import { jspwikiRuleSpacing } from './jspwikiRuleSpacing.js';
import { jspwikiTildeEscapes } from './jspwikiTildeEscapes.js';

export type { FixResult, FixStep, FixChange, FixStepResult } from './types.js';
export { buildBlockMap } from './blocks.js';
export { undefinedFootnotes } from './jspwikiFootnotes.js';
export type { BlockMap, ListInfo, ListItem, ItemBlock } from './blocks.js';

/**
 * Every step, in the order they run. Order matters: `{{{ }}}` blocks become
 * code first, so the steps after never edit the examples inside them (a
 * `%%` in an example stays as written); `!` headings become `#` before the
 * footer step looks for a "More Information" heading; `**`
 * bullets become list items before the marker and spacing steps look at the
 * lists. `jspwikiDefinitions` follows `jspwikiIndent`, so `;:text` reaches the
 * indent step first.
 */
export const FIX_STEPS: readonly FixStep[] = [jspwikiCodeMarkers, jspwikiHeadings, jspwikiItalic, jspwikiLinkLeftovers, jspwikiInsert, jspwikiIndent, jspwikiDefinitions, styleClosers, haddockTabbedSection, moreInformationFooter, jspwikiBullets, bulletMarkers, tightenLists];

/**
 * The steps that run only when the source is known to be JSPWiki (#1343),
 * in the order they run. Each reads a construct that is valid Markdown or NCM
 * with another meaning (`# item` a heading, `[1]` a page link, `~` the start of
 * subscript, `*text*` emphasis, `text` over `----` a setext heading), so they
 * are not in {@link FIX_STEPS}: an ordinary save, ingest or Convert to NCM
 * never runs them, and a `#` in a stored page stays a heading.
 *
 * Order matters: footnotes first, so `[1]` is a footnote before any link step
 * reads it and `~[1]` is still seen as escaped; `~` last, so the steps before
 * it never see a backslash it wrote.
 *
 * Run them once. They are idempotent, but the JSPWiki import runs them from
 * `JSPWikiConverter` and the funnel pass after the import (`applyFixSteps`)
 * does not pass a source.
 */
export const JSPWIKI_SOURCE_STEPS: readonly FixStep[] = [jspwikiFootnotes, jspwikiStarBullets, jspwikiOrderedLists, jspwikiRuleSpacing, jspwikiTildeEscapes];

export interface RunFixesOptions {
  /** Run exactly these step ids, in registry order. Default: every step. */
  steps?: readonly string[];
  /**
   * The page is known to be JSPWiki: run {@link JSPWIKI_SOURCE_STEPS} first,
   * then the selected shared steps. Never guessed from the content.
   */
  source?: 'jspwiki';
}

/** The steps an id list selects (default every step), in registry order. */
export function selectFixSteps(options: RunFixesOptions = {}): FixStep[] {
  if (!options.steps) return [...FIX_STEPS];
  const unknown = options.steps.filter((id) => !FIX_STEPS.some((s) => s.id === id));
  if (unknown.length) throw new Error(`Unknown fix step: ${unknown.join(', ')}`);
  return FIX_STEPS.filter((s) => options.steps?.includes(s.id));
}

/** Run the selected steps over a page body. */
export function runFixes(body: string, options: RunFixesOptions = {}): FixResult {
  let content = body;
  const changes: FixResult['changes'] = [];
  const steps = options.source === 'jspwiki' ? [...JSPWIKI_SOURCE_STEPS, ...selectFixSteps(options)] : selectFixSteps(options);
  for (const step of steps) {
    const r = step.apply(content);
    if (!r.lines.length) continue;
    content = r.content;
    changes.push({ step: step.id, summary: step.summary, lines: r.lines });
  }
  return { content, changes };
}
