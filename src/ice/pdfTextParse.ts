/**
 * Reading a PDF's text layer (#2767) with unpdf, the part that runs in the
 * reader's own process (`pdfTextChild.ts`, started by `pdfText.ts`): parsing
 * is CPU and memory work no timer on the site's thread can interrupt (#2770).
 * Imports nothing of the site, so the process starts with only what it needs.
 */
import { extractText, getDocumentProxy } from 'unpdf';
import type { PdfTextLimits, PdfTextOutcome } from './pdfText.js';
import { tookTooLong } from './pdfTextReasons.js';

/** Separates one page's text from the next in a PDF's text. */
export const PAGE_BREAK = '\f';

/** The text layer of `bytes`, page by page, counting characters as the pages are read; never throws. */
export async function readPdfText(bytes: Buffer, limits: PdfTextLimits): Promise<PdfTextOutcome> {
  const deadline = performance.now() + limits.timeoutMs;
  let destroy: (() => Promise<void>) | undefined;
  try {
    // A copy: pdf.js takes ownership of the array it is given.
    const pdf = await getDocumentProxy(new Uint8Array(bytes), { verbosity: 0 });
    destroy = () => pdf.loadingTask.destroy();
    if (pdf.numPages > limits.maxPages) {
      return { skipped: `the file has ${pdf.numPages} pages, more than the ${limits.maxPages} allowed` };
    }
    const pages: string[] = [];
    let length = 0;
    let truncated = false;
    for (let n = 1; n <= pdf.numPages; n++) {
      if (performance.now() > deadline) return { skipped: tookTooLong(limits) };
      const { text } = await extractText(pdf, { mergePages: false, pages: [n] });
      const page = (text[0] ?? '').replace(/\s+/g, ' ').trim();
      pages.push(page);
      length += page.length + (pages.length > 1 ? PAGE_BREAK.length : 0);
      // The pages after this one are not read: what is kept is the first maxChars characters.
      if (length > limits.maxChars || (length === limits.maxChars && n < pdf.numPages)) {
        truncated = true;
        break;
      }
    }
    const needsOcr = pages.flatMap((page, i) => (page.length < limits.minPageChars ? [i + 1] : []));
    const joined = pages.join(PAGE_BREAK);
    return {
      text: joined.length > limits.maxChars ? joined.slice(0, limits.maxChars) : joined,
      pages: pdf.numPages,
      needsOcr,
      ...(truncated ? { truncated: true as const } : {})
    };
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    if (name === 'PasswordException') return { skipped: 'the file is encrypted, so its text could not be read' };
    return { skipped: `the file could not be read as a PDF (${name || 'error'}: it may be truncated or damaged)` };
  } finally {
    await destroy?.().catch(() => undefined);
  }
}
