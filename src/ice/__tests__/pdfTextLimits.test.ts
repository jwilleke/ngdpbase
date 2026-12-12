/**
 * The PDF text step's hard limits (#2770): a hostile PDF cannot stall the
 * site's event loop, outrun the time allowed, or take more memory than the
 * site allows, and a file that hits a limit is kept without its text. The
 * attack files are written here, a few KB to a few MB on disk.
 */
import { randomBytes } from 'node:crypto';
import fs from 'fs-extra';
import { extractPdfText, type PdfTextLimits } from '../pdfText';
import { deflateBombPage, encryptedPdf, operatorFloodPage, rawPdf, textPage, type RawPage } from '../../test-support/pdfFixtures';

const LIMITS: PdfTextLimits = {
  maxBytes: 50_000_000, maxPages: 50, timeoutMs: 1500, minPageChars: 30, maxChars: 100_000, maxMemoryMb: 400, memoryCheckMs: 20,
  maxTotalChars: 5_000_000, maxConcurrent: 1, maxWaitMs: 60_000, killGraceMs: 5000,
  maxQueue: 100, maxQueuePerUser: 10, budgetMs: 600_000_000, budgetWindowMs: 3_600_000, breakerFailures: 1_000_000, breakerPauseMs: 900_000
};

/** The longest stretch the event loop did not run while `work` ran, and how long `work` took. */
async function timed<T>(work: () => Promise<T>): Promise<{ out: T; ms: number; maxLagMs: number }> {
  let last = performance.now();
  let maxLagMs = 0;
  const probe = setInterval(() => {
    const now = performance.now();
    maxLagMs = Math.max(maxLagMs, now - last - 20);
    last = now;
  }, 20);
  const start = performance.now();
  try {
    const out = await work();
    return { out, ms: performance.now() - start, maxLagMs };
  } finally {
    clearInterval(probe);
  }
}

/** How many reader processes this process has, and the resident memory of them all in MB (Linux). */
function children(): { count: number; mb: number } {
  let kb = 0;
  let count = 0;
  for (const pid of fs.readdirSync('/proc').filter(n => /^\d+$/.test(n))) {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      if (Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]) !== process.pid) continue;
      // Only the readers: the `ps` the memory watch runs when a process has just gone is a child too, and a zombie has no command line.
      if (!fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('pdfTextChild')) continue;
      count++;
      kb += Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0);
    } catch { /* gone between listing and reading */ }
  }
  return { count, mb: kb / 1024 };
}
const childrenRssMb = (): number => children().mb;

/** Wait, up to 5 s, for every child process to be gone: a killed one outlives the answer by a moment. */
async function noChildren(): Promise<void> {
  for (let i = 0; i < 250 && children().count > 0; i++) await new Promise(resolve => setTimeout(resolve, 20));
}

describe('a PDF that takes too long (#2770)', () => {
  let flood: RawPage;
  beforeAll(() => { flood = operatorFloodPage(2_000_000); });

  test('2M text operators on one page: stopped at the time allowed, the loop never blocked, kept without text', async () => {
    // The memory limit is lifted: a flood grows by about 250 MB a second, so a memory limit near what it reaches in the time allowed makes which limit fires first a matter of machine speed.
    const limits = { ...LIMITS, maxMemoryMb: 8000 };
    let ticks = 0;
    const probe = setInterval(() => { ticks++; }, 20);
    const start = performance.now();
    const out = await extractPdfText(rawPdf([flood]), limits);
    const ms = performance.now() - start;
    clearInterval(probe);
    expect(out).toEqual({ skipped: expect.stringMatching(/took longer than the 1500 ms allowed/) });
    expect(ms).toBeGreaterThanOrEqual(limits.timeoutMs);
    // The loop ran while the reading did: a loop the parse blocked would have ticked about once.
    expect(ticks).toBeGreaterThan(5);
  }, 60_000);

  test('the text is counted as pages are read: at maxChars it stops, and never reads the page after', async () => {
    const pdf = rawPdf([textPage('A page that already holds more than fifty characters of text'), flood]);
    const { out, ms } = await timed(() => extractPdfText(pdf, { ...LIMITS, maxChars: 50, timeoutMs: 20_000 }));
    expect('text' in out && out.text.length).toBeLessThanOrEqual(50);
    expect(out).toMatchObject({ truncated: true, pages: 2 });
    expect(ms).toBeLessThan(10_000);
  }, 30_000);
});

describe('a PDF that expands without end (#2770)', () => {
  let bomb: Buffer;
  beforeAll(async () => { bomb = rawPdf([await deflateBombPage(1024)]); }, 30_000);

  test('a 1 GB deflate bomb under 5 MB on disk: stopped at the memory allowed, in a process of its own, none left running', async () => {
    expect(bomb.length).toBeLessThan(5_000_000);
    const rssBefore = process.memoryUsage().rss;
    let peakChildMb = 0;
    let peakOwnMb = 0;
    const sampler = setInterval(() => {
      peakChildMb = Math.max(peakChildMb, childrenRssMb());
      peakOwnMb = Math.max(peakOwnMb, (process.memoryUsage().rss - rssBefore) / 1024 / 1024);
    }, 10);
    const { out, ms } = await timed(() => extractPdfText(bomb, { ...LIMITS, timeoutMs: 25_000 }));
    clearInterval(sampler);
    expect(out).toEqual({ skipped: expect.stringMatching(/more memory than the 400 MB allowed/) });
    expect(ms).toBeLessThan(15_000);
    expect(peakChildMb).toBeGreaterThan(100);
    expect(peakChildMb).toBeLessThan(LIMITS.maxMemoryMb * 2);
    expect(peakOwnMb).toBeLessThan(250);
    await noChildren();
    expect(children().count).toBe(0);
  }, 40_000);
});

describe('an encrypted PDF (#2770)', () => {
  test('is kept without text and says it is encrypted, as before the work moved to its own process', async () => {
    expect(await extractPdfText(encryptedPdf(), { ...LIMITS, timeoutMs: 30_000 })).toEqual({ skipped: expect.stringMatching(/encrypted/) });
  });
});

describe('how many PDFs are read at once (#2772)', () => {
  let flood: RawPage;
  let plain: Buffer;
  beforeAll(() => {
    flood = operatorFloodPage(2_000_000);
    plain = rawPdf([textPage('A page of plain text, read in a moment')]);
  });

  /** Start `n` reads of `pdf` together and return the most reading processes seen at one moment, and each outcome. */
  async function together(n: number, pdf: Buffer, limits: PdfTextLimits): Promise<{ peak: number; outs: Awaited<ReturnType<typeof extractPdfText>>[] }> {
    await noChildren();
    let peak = 0;
    const sampler = setInterval(() => { peak = Math.max(peak, children().count); }, 5);
    try {
      return { outs: await Promise.all(Array.from({ length: n }, () => extractPdfText(pdf, limits))), peak };
    } finally {
      clearInterval(sampler);
    }
  }

  test('four started together with max-concurrent 2: never more than two run, and two do', async () => {
    const { peak, outs } = await together(4, rawPdf([flood]), { ...LIMITS, timeoutMs: 1200, maxConcurrent: 2, maxMemoryMb: 4000 });
    expect(peak).toBe(2);
    expect(outs).toHaveLength(4);
  }, 30_000);

  test('the default is one at a time, and the ones that wait are still read', async () => {
    const { peak, outs } = await together(3, plain, { ...LIMITS, timeoutMs: 30_000 });
    expect(peak).toBe(1);
    for (const out of outs) expect(out).toMatchObject({ pages: 1 });
  }, 30_000);

  test('a file that waits longer than max-wait-ms is kept without text, with the reason; the one running is not disturbed', async () => {
    const limits = { ...LIMITS, timeoutMs: 2000, maxWaitMs: 300, maxMemoryMb: 4000 };
    const first = extractPdfText(rawPdf([flood]), limits);
    const { out } = await timed(() => extractPdfText(plain, limits));
    expect(out).toEqual({ skipped: expect.stringMatching(/waited more than the 300 ms allowed for a turn/) });
    expect(await first).toEqual({ skipped: expect.stringMatching(/took longer/) });
  }, 30_000);

  test('a turn is given back when the one reading is killed: the next in line is read', async () => {
    const limits = { ...LIMITS, timeoutMs: 1000, maxMemoryMb: 4000 };
    const first = extractPdfText(rawPdf([flood]), limits);
    // The one waiting is not the one the time limit is for: a slow machine starts it slowly.
    const second = extractPdfText(plain, { ...limits, timeoutMs: 30_000 });
    expect(await first).toEqual({ skipped: expect.stringMatching(/took longer/) });
    expect(await second).toMatchObject({ pages: 1 });
  }, 30_000);
});

describe('a large file that only starts like a PDF (#2775)', () => {
  test('a 50 MB file that starts %PDF- does not hold the reader for long: its bytes are joined once', async () => {
    // Random bytes fail the parse at once (a run of one letter takes it seconds), so the time left is the reader taking its input in.
    const junk = Buffer.concat([Buffer.from('%PDF-1.4\n'), randomBytes(50 * 1024 * 1024 - 9)]);
    const { out, ms } = await timed(() => extractPdfText(junk, { ...LIMITS, maxBytes: 60_000_000, timeoutMs: 100_000, maxMemoryMb: 8000 }));
    expect(out).toEqual({ skipped: expect.any(String) });
    expect(ms).toBeLessThan(10_000);
  }, 120_000);
});
