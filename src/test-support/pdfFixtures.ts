/**
 * PDFs for tests (#2767), written with pdf-lib: one page per string, the
 * string drawn as its text layer (an empty string is a page with none).
 */
import { PDFDocument, StandardFonts } from 'pdf-lib';

export async function pdfWithPages(pages: readonly string[]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of pages) {
    const page = doc.addPage();
    if (text) page.drawText(text, { font, size: 12, x: 20, y: 700 });
  }
  return Buffer.from(await doc.save());
}

/** A PNG's signature and header, enough for the type to be read from the bytes (#1624). */
export const PNG_BYTES = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63000100000005000100', 'hex');
