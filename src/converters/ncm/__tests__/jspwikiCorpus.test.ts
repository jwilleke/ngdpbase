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
import { CORPUS, type CorpusEntry } from './__fixtures__/jspwikiCorpus';

type EntryPoint = 'convert' | 'jspwiki-import';
const ENTRY_POINTS: readonly EntryPoint[] = ['convert', 'jspwiki-import'];

/** Constructs that are JSPWiki-only and must not survive a conversion. */
interface Leak {
  name: string;
  test: RegExp;
  /** Only an entry point that knows the source is JSPWiki converts it (#1343). */
  entryPoints?: readonly EntryPoint[];
}

const LEAKS: readonly Leak[] = [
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

function leaksIn(output: string, entryPoint: EntryPoint): string[] {
  const text = outsideCode(output);
  return LEAKS.filter((l) => !l.entryPoints || l.entryPoints.includes(entryPoint))
    .filter((l) => l.test.test(text))
    .map((l) => l.name);
}

/**
 * Corpus entries the funnel does not convert yet: `<entry id>:<entry point>`
 * to the issue that closes it. The gap is visible here, in one place.
 */
const KNOWN_GAPS: Readonly<Record<string, string>> = {
  // JSPWiki import converts [{SET}]; the funnel does not yet (honouring the [[ escape).
  'plugin/set:convert': '#2865',
  // `[1]` is a Markdown shortcut reference, so only a known-JSPWiki source converts it.
  'footnote/number:convert': '#1343',
  'footnote/escape:convert': '#1343',
  'footnote/escape:jspwiki-import': '#1343'
};

function makePageManager(): PageManager {
  const cm = {
    getProperty: vi.fn((_key: string, dv: unknown) => dv),
    getResolvedDataPath: vi.fn((_key: string, dv: string) => dv)
  };
  const engine = { getManager: vi.fn(withWriteDoorAllowing((name: string) => (name === 'ConfigurationManager' ? cm : null))) };
  return new PageManager(engine);
}

function run(pm: PageManager, entryPoint: EntryPoint, input: string): string {
  if (entryPoint === 'convert') return pm.convertPageToNcm(input).content;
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
      test(`${key}${gap ? ` (known gap, ${gap})` : ''}`, () => {
        const leaks = leaksIn(run(pm, entryPoint, entry.input), entryPoint);
        if (gap) {
          expect(leaks, `${key} is converted now: remove it from KNOWN_GAPS`).not.toEqual([]);
        } else {
          expect(leaks, `${entry.construct} survived ${entryPoint}`).toEqual([]);
        }
      });
    }
  }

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
