/**
 * The PDF text step (#2767): after the bytes are read as a PDF, the embedded
 * text layer is read page by page. A page with fewer than `minPageChars`
 * characters is marked as needing OCR; a PDF that cannot be read, or is over
 * a limit, is not refused: it has no text layer and a reason.
 */
import { vetFile } from '../vet';
import fs from 'fs-extra';
import path from 'path';
import { extractPdfText, pdfTextLimits, type PdfTextLimits } from '../pdfText';
import { PNG_BYTES, pdfWithPages } from '../../test-support/pdfFixtures';

const LIMITS: PdfTextLimits = { maxBytes: 5_000_000, maxPages: 50, timeoutMs: 20_000, minPageChars: 30, maxChars: 100_000, maxMemoryMb: 1024, memoryCheckMs: 50, maxTotalChars: 5_000_000, maxConcurrent: 1, maxWaitMs: 60_000, killGraceMs: 5000, maxQueue: 100, maxQueuePerUser: 10, budgetMs: 600_000, budgetWindowMs: 3_600_000, breakerFailures: 3, breakerPauseMs: 900_000 };
const BODY = 'Quarterly zyxwvut reconciliation notes for the board meeting';

describe('extractPdfText (#2767)', () => {
  test('reads the text layer page by page', async () => {
    const out = await extractPdfText(await pdfWithPages([BODY, `${BODY} second page`]), LIMITS);
    expect(out).toMatchObject({ pages: 2, needsOcr: [] });
    expect('text' in out && out.text.split('\f')).toEqual([BODY, `${BODY} second page`]);
  });

  test('a page under 30 characters is marked as needing OCR, a ghost layer included', async () => {
    const out = await extractPdfText(await pdfWithPages([BODY, 'ab', '', BODY]), LIMITS);
    expect(out).toMatchObject({ pages: 4, needsOcr: [2, 3] });
  });

  test('the threshold is the site\'s: minPageChars', async () => {
    const out = await extractPdfText(await pdfWithPages(['ab']), { ...LIMITS, minPageChars: 2 });
    expect(out).toMatchObject({ needsOcr: [] });
  });

  test('bytes that are not a PDF are refused, not read', async () => {
    expect(await extractPdfText(PNG_BYTES, LIMITS)).toEqual({ skipped: expect.stringMatching(/not a PDF/) });
  });

  test('a truncated PDF has no text layer and says why', async () => {
    const whole = await pdfWithPages([BODY]);
    const out = await extractPdfText(whole.subarray(0, Math.floor(whole.length / 2)), LIMITS);
    expect(out).toEqual({ skipped: expect.stringMatching(/could not be read/) });
  });

  test('a PDF over maxBytes, over maxPages, or past the time allowed is skipped with that reason', async () => {
    const bytes = await pdfWithPages([BODY, BODY, BODY]);
    expect(await extractPdfText(bytes, { ...LIMITS, maxBytes: 100 })).toEqual({ skipped: expect.stringMatching(/larger than the 100 bytes allowed/) });
    expect(await extractPdfText(bytes, { ...LIMITS, maxPages: 2 })).toEqual({ skipped: expect.stringMatching(/3 pages, more than the 2 allowed/) });
    expect(await extractPdfText(bytes, { ...LIMITS, timeoutMs: 0.001 })).toEqual({ skipped: expect.stringMatching(/took longer than/) });
  });

  test('the text kept is capped at maxChars', async () => {
    const out = await extractPdfText(await pdfWithPages([BODY, BODY]), { ...LIMITS, maxChars: 70 });
    expect('text' in out && out.text.length).toBeLessThanOrEqual(70);
    expect(out).toMatchObject({ truncated: true });
  });

  test('the bytes it was given are left whole', async () => {
    const bytes = await pdfWithPages([BODY]);
    const before = Buffer.from(bytes);
    await extractPdfText(bytes, LIMITS);
    expect(bytes.length).toBe(before.length);
    expect(bytes.equals(before)).toBe(true);
  });
});

describe('vetFile with the PDF text step (#2767)', () => {
  const upload = (name: string, bytes: Buffer) => ({ name, bytes, mediaType: 'application/pdf' });

  test('a PDF is vetted unchanged and carries its text layer', async () => {
    const bytes = await pdfWithPages([BODY]);
    const out = await vetFile([], upload('minutes.pdf', bytes), { pdfText: LIMITS });
    expect(out.bytes).toBe(bytes);
    expect(out.mediaType).toBe('application/pdf');
    expect(out.text).toMatchObject({ pages: 1, needsOcr: [] });
  });

  test('an image misnamed .pdf is read as the image it is, and no text is taken from it', async () => {
    const out = await vetFile([], upload('scan.pdf', PNG_BYTES), { pdfText: LIMITS });
    expect(out.mediaType).toBe('image/png');
    expect(out.text).toBeUndefined();
    expect(out.textSkipped).toBeUndefined();
  });

  test('a truncated PDF is vetted anyway: no text, and the reason', async () => {
    const whole = await pdfWithPages([BODY]);
    const out = await vetFile([], upload('cut.pdf', whole.subarray(0, 200)), { pdfText: LIMITS });
    expect(out.bytes.length).toBe(200);
    expect(out.text).toBeUndefined();
    expect(out.textSkipped).toMatch(/could not be read/);
  });

  test('without limits the step does not run', async () => {
    const out = await vetFile([], upload('minutes.pdf', await pdfWithPages([BODY])));
    expect(out.text).toBeUndefined();
    expect(out.textSkipped).toBeUndefined();
  });
});

describe('the limits are the site\'s configuration (#2767)', () => {
  const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../config/app-default-config.json'), 'utf8')) as Record<string, unknown>;
  const read = (config: Record<string, unknown>) => (key: string, fallback: unknown) => (key in config ? config[key] : fallback);

  test('every limit has a shipped default, and the step is on', () => {
    expect(pdfTextLimits(read(shipped))).toEqual({
      maxBytes: shipped['ngdpbase.import.engine.pdf-text.max-bytes'],
      maxPages: shipped['ngdpbase.import.engine.pdf-text.max-pages'],
      timeoutMs: shipped['ngdpbase.import.engine.pdf-text.timeout-ms'],
      minPageChars: 30,
      maxChars: shipped['ngdpbase.import.engine.pdf-text.max-chars'],
      maxMemoryMb: shipped['ngdpbase.import.engine.pdf-text.max-memory-mb'],
      memoryCheckMs: shipped['ngdpbase.import.engine.pdf-text.memory-check-ms'],
      maxTotalChars: shipped['ngdpbase.import.engine.pdf-text.max-total-chars'],
      maxConcurrent: shipped['ngdpbase.import.engine.pdf-text.max-concurrent'],
      maxWaitMs: shipped['ngdpbase.import.engine.pdf-text.max-wait-ms'],
      killGraceMs: shipped['ngdpbase.import.engine.pdf-text.kill-grace-ms'],
      maxQueue: shipped['ngdpbase.import.engine.pdf-text.max-queue'],
      maxQueuePerUser: shipped['ngdpbase.import.engine.pdf-text.max-queue-per-user'],
      budgetMs: shipped['ngdpbase.import.engine.pdf-text.budget-ms'],
      budgetWindowMs: shipped['ngdpbase.import.engine.pdf-text.budget-window-ms'],
      breakerFailures: shipped['ngdpbase.import.engine.pdf-text.breaker-failures'],
      breakerPauseMs: shipped['ngdpbase.import.engine.pdf-text.breaker-pause-ms']
    });
    for (const key of ['max-bytes', 'max-pages', 'timeout-ms', 'min-page-chars', 'max-chars', 'max-memory-mb', 'memory-check-ms', 'max-total-chars', 'max-concurrent', 'max-wait-ms', 'kill-grace-ms', 'max-queue', 'max-queue-per-user', 'budget-ms', 'budget-window-ms', 'breaker-failures', 'breaker-pause-ms']) {
      expect(shipped[`ngdpbase.import.engine.pdf-text.${key}`]).toEqual(expect.any(Number));
    }
    expect(shipped['ngdpbase.import.engine.pdf-text.enabled']).toBe(true);
  });

  test('a site changes a limit, and turns the step off', () => {
    expect(pdfTextLimits(read({ ...shipped, 'ngdpbase.import.engine.pdf-text.max-pages': 7 }))?.maxPages).toBe(7);
    expect(pdfTextLimits(read({ ...shipped, 'ngdpbase.import.engine.pdf-text.enabled': false }))).toBeNull();
  });
});
