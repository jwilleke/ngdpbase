/**
 * The PDF text step (#2767): the embedded text layer of a PDF, page by page,
 * read with unpdf (pdf.js built for servers, pure JavaScript, no native code).
 * It runs after the bytes have been read as a PDF (`sniffMime`, #1624), so an
 * image saved with a `.pdf` name never reaches it. It reads; the file is not
 * changed, and a PDF it cannot read is not refused: the caller keeps the file
 * and says why there is no text.
 *
 * A page with fewer than `minPageChars` characters is marked as needing OCR:
 * a scan often carries a 1 to 5 character invisible layer, so "has some text"
 * is not "has its text". Marking is all this step does about it.
 */
import { extractText, getDocumentProxy } from 'unpdf';
import { sizeWords } from '../utils/zipArchive.js';

/** What a site allows, from `ngdpbase.import.engine.pdf-text.*`. */
export interface PdfTextLimits {
  /** A larger PDF is not read. */
  maxBytes: number;
  /** A PDF with more pages is not read. */
  maxPages: number;
  /** The time one PDF may take to read, in milliseconds. */
  timeoutMs: number;
  /** A page with fewer characters than this is marked as needing OCR. */
  minPageChars: number;
  /** The most text kept for one PDF. */
  maxChars: number;
}

/** A PDF's text layer: its pages' text joined by a form feed, and which pages hold too little of it. */
export interface PdfTextLayer {
  text: string;
  pages: number;
  /** Page numbers (from 1) with fewer than `minPageChars` characters. */
  needsOcr: number[];
  /** Set when the text was cut at `maxChars`. */
  truncated?: true;
}

/** The text layer, or why there is none. */
export type PdfTextOutcome = PdfTextLayer | { skipped: string };

/** Separates one page's text from the next in {@link PdfTextLayer.text}. */
export const PAGE_BREAK = '\f';

const DEFAULTS: PdfTextLimits = { maxBytes: 52_428_800, maxPages: 500, timeoutMs: 30_000, minPageChars: 30, maxChars: 200_000 };

const KEYS: Record<keyof PdfTextLimits, string> = {
  maxBytes: 'max-bytes', maxPages: 'max-pages', timeoutMs: 'timeout-ms', minPageChars: 'min-page-chars', maxChars: 'max-chars'
};

/**
 * The limits the site has set, or null when it has turned the step off
 * (`ngdpbase.import.engine.pdf-text.enabled`). A value that is not a positive
 * number is the shipped default.
 */
export function pdfTextLimits(read: (key: string, fallback: unknown) => unknown): PdfTextLimits | null {
  if (read('ngdpbase.import.engine.pdf-text.enabled', true) === false) return null;
  const limits = { ...DEFAULTS };
  for (const name of Object.keys(KEYS) as Array<keyof PdfTextLimits>) {
    const n = Number(read(`ngdpbase.import.engine.pdf-text.${KEYS[name]}`, DEFAULTS[name]));
    if (Number.isFinite(n) && n > 0) limits[name] = n;
  }
  return limits;
}

/** Does this start like a PDF? The header may follow up to 1024 bytes of leading junk. */
function looksLikePdf(bytes: Buffer): boolean {
  return bytes.subarray(0, 1024).includes('%PDF-');
}

class TimedOut extends Error {}

/**
 * Read a PDF's text layer. Never throws: what cannot be read comes back as
 * `{ skipped: reason }`, the reason for a log line, never the file's name.
 */
export async function extractPdfText(bytes: Buffer, limits: PdfTextLimits): Promise<PdfTextOutcome> {
  if (!looksLikePdf(bytes)) return { skipped: 'the bytes are not a PDF' };
  if (bytes.length > limits.maxBytes) return { skipped: `the file is larger than the ${sizeWords(limits.maxBytes)} allowed` };
  const deadline = performance.now() + limits.timeoutMs;
  let timer: NodeJS.Timeout | undefined;
  let destroy: (() => Promise<void>) | undefined;
  const work = (async (): Promise<PdfTextOutcome> => {
    // A copy: pdf.js takes ownership of the array it is given, and the caller's bytes are what is kept.
    const pdf = await getDocumentProxy(new Uint8Array(bytes), { verbosity: 0 });
    destroy = () => pdf.loadingTask.destroy();
    if (pdf.numPages > limits.maxPages) {
      return { skipped: `the file has ${pdf.numPages} pages, more than the ${limits.maxPages} allowed` };
    }
    // One page at a time, the clock checked between them: a parse is CPU work no timer can interrupt.
    const pages: string[] = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      if (performance.now() > deadline) return { skipped: `reading it took longer than the ${limits.timeoutMs} ms allowed` };
      const { text } = await extractText(pdf, { mergePages: false, pages: [n] });
      pages.push((text[0] ?? '').replace(/\s+/g, ' ').trim());
    }
    const needsOcr = pages.flatMap((page, i) => (page.length < limits.minPageChars ? [i + 1] : []));
    const joined = pages.join(PAGE_BREAK);
    const truncated = joined.length > limits.maxChars;
    return { text: truncated ? joined.slice(0, limits.maxChars) : joined, pages: pages.length, needsOcr, ...(truncated ? { truncated: true as const } : {}) };
  })();
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimedOut()), limits.timeoutMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } catch (err) {
    if (err instanceof TimedOut) {
      work.catch(() => undefined);
      return { skipped: `reading it took longer than the ${limits.timeoutMs} ms allowed` };
    }
    const name = err instanceof Error ? err.name : '';
    if (name === 'PasswordException') return { skipped: 'the file is encrypted, so its text could not be read' };
    return { skipped: `the file could not be read as a PDF (${name || 'error'}: it may be truncated or damaged)` };
  } finally {
    clearTimeout(timer);
    await destroy?.().catch(() => undefined);
  }
}
