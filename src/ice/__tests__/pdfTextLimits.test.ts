/**
 * The PDF text step's hard limits (#2770): a hostile PDF cannot stall the
 * site's event loop, outrun the time allowed, or take more memory than the
 * site allows, and a file that hits a limit is kept without its text. The
 * attack files are written here, a few KB to a few MB on disk.
 */
import fs from 'fs-extra';
import { extractPdfText, type PdfTextLimits } from '../pdfText';
import { deflateBombPage, encryptedPdf, operatorFloodPage, rawPdf, textPage, type RawPage } from '../../test-support/pdfFixtures';

const LIMITS: PdfTextLimits = {
  maxBytes: 50_000_000, maxPages: 50, timeoutMs: 1500, minPageChars: 30, maxChars: 100_000, maxMemoryMb: 400, memoryCheckMs: 20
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

/** The resident memory, in MB, of this process's own child processes (Linux). */
function childrenRssMb(): number {
  let kb = 0;
  for (const pid of fs.readdirSync('/proc').filter(n => /^\d+$/.test(n))) {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      if (Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]) !== process.pid) continue;
      kb += Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0);
    } catch { /* gone between listing and reading */ }
  }
  return kb / 1024;
}

describe('a PDF that takes too long (#2770)', () => {
  let flood: RawPage;
  beforeAll(() => { flood = operatorFloodPage(2_000_000); });

  test('2M text operators on one page: stopped at the time allowed, the loop never blocked, kept without text', async () => {
    const { out, ms, maxLagMs } = await timed(() => extractPdfText(rawPdf([flood]), LIMITS));
    expect(out).toEqual({ skipped: expect.stringMatching(/took longer than the 1500 ms allowed/) });
    expect(ms).toBeLessThan(LIMITS.timeoutMs + 1500);
    expect(maxLagMs).toBeLessThan(400);
  }, 30_000);

  test('the text is counted as pages are read: at maxChars it stops, and never reads the page after', async () => {
    const pdf = rawPdf([textPage('A page that already holds more than fifty characters of text'), flood]);
    const { out, ms } = await timed(() => extractPdfText(pdf, { ...LIMITS, maxChars: 50, timeoutMs: 20_000 }));
    expect('text' in out && out.text.length).toBeLessThanOrEqual(50);
    expect(out).toMatchObject({ truncated: true, pages: 2 });
    expect(ms).toBeLessThan(3000);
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
    expect(childrenRssMb()).toBe(0);
  }, 40_000);
});

describe('an encrypted PDF (#2770)', () => {
  test('is kept without text and says it is encrypted, as before the work moved to its own process', async () => {
    expect(await extractPdfText(encryptedPdf(), LIMITS)).toEqual({ skipped: expect.stringMatching(/encrypted/) });
  });
});
