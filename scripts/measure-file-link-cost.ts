/**
 * The cost of a link by file name on one page render (#1854, item 5 of the
 * approved HOW): 50 distinct bracket names, half naming a public file and
 * half missing, drawn through DOMLinkHandler.createNodeFromExtract over a
 * stand-in list of 5,000 file records and 2,000 pages. Prints the FileManager
 * list calls per render and the median render time with the lookup and with
 * no FileManager. The stand-in list returns at once, so FileManager's own
 * read is not in the figure.
 *
 * Run: npx tsx scripts/measure-file-link-cost.ts
 */
import DOMLinkHandler from '../src/parsers/dom/handlers/DOMLinkHandler';
import WikiDocument from '../src/parsers/dom/WikiDocument';

const NAMES = 50;
const RECORDS = 5000;
const PAGES = 2000;
const RENDERS = 20;

const records = Array.from({ length: RECORDS }, (_, i) => ({ id: `id${i}`, filename: `File ${i}.pdf`, place: { kind: 'public' } }));
const pages = Array.from({ length: PAGES }, (_, i) => `Page ${i}`);
const names = Array.from({ length: NAMES }, (_, i) => (i % 2 === 0 ? `File ${i * 7}.pdf` : `Missing ${i}.pdf`));

function engineWith(withFiles: boolean, calls: { list: number }) {
  const managers: Record<string, unknown> = {
    PageManager: { getAllPages: async () => pages, getFormerTitleLinkNames: async () => [] },
    ConfigurationManager: { getProperty: (_k: string, dv: unknown) => dv }
  };
  if (withFiles) {
    managers.FileManager = { list: async () => { calls.list++; return records; } };
  }
  return { getManager: (n: string) => managers[n] ?? null };
}

async function medianRender(withFiles: boolean): Promise<{ median: number; listPerRender: number[] }> {
  const calls = { list: 0 };
  const handler = new DOMLinkHandler(engineWith(withFiles, calls) as never);
  await handler.initialize();
  const times: number[] = [];
  const listPerRender: number[] = [];
  for (let r = 0; r < RENDERS; r++) {
    const before = calls.list;
    const context = { pageName: 'Home' };
    const doc = new WikiDocument('');
    const start = performance.now();
    for (const [i, target] of names.entries()) {
      await handler.createNodeFromExtract({ type: 'link', target, id: i } as never, context as never, doc);
    }
    times.push(performance.now() - start);
    listPerRender.push(calls.list - before);
  }
  times.sort((a, b) => a - b);
  return { median: (times[RENDERS / 2 - 1] + times[RENDERS / 2]) / 2, listPerRender };
}

const withLookup = await medianRender(true);
const without = await medianRender(false);
console.log(`${NAMES} names, ${RECORDS} records, ${PAGES} pages, ${RENDERS} renders`);
console.log(`list calls per render: ${[...new Set(withLookup.listPerRender)].join(', ')}`);
console.log(`median render with the lookup: ${withLookup.median.toFixed(2)} ms`);
console.log(`median render with no FileManager: ${without.median.toFixed(2)} ms`);
