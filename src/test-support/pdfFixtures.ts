/**
 * PDFs for tests (#2767), written with pdf-lib: one page per string, the
 * string drawn as its text layer (an empty string is a page with none).
 */
import { createDeflate, deflateSync } from 'node:zlib';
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

/** One page of {@link rawPdf}: its content stream as written (already encoded when `filter` is set). */
export interface RawPage {
  content: Buffer;
  filter?: 'FlateDecode';
}

/**
 * A PDF written by hand, for the cases pdf-lib will not write: a page whose
 * content stream is whatever the test says (an operator flood, a deflate
 * bomb), and an `/Encrypt` entry. `trailerExtra` goes into the trailer.
 */
export function rawPdf(pages: readonly RawPage[], trailerExtra = ''): Buffer {
  const objects: Buffer[] = [];
  const add = (body: string | Buffer): number => objects.push(Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1'));
  const pageIds = pages.map((_, i) => 4 + i * 2);
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add(`<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`);
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  for (const [i, page] of pages.entries()) {
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageIds[i] + 1} 0 R >>`);
    add(Buffer.concat([
      Buffer.from(`<< /Length ${page.content.length}${page.filter ? ` /Filter /${page.filter}` : ''} >>\nstream\n`, 'latin1'),
      page.content,
      Buffer.from('\nendstream', 'latin1')
    ]));
  }
  const parts: Buffer[] = [Buffer.from('%PDF-1.7\n', 'latin1')];
  const offsets: number[] = [];
  let at = parts[0].length;
  for (const [i, body] of objects.entries()) {
    offsets.push(at);
    const part = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1')]);
    parts.push(part);
    at += part.length;
  }
  const xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  parts.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${trailerExtra} >>\nstartxref\n${at}\n%%EOF\n`, 'latin1'));
  return Buffer.concat(parts);
}

/** A page of `operators` text-matrix and show operators: about 100 KB deflated, about 1 GB and 8 s to parse (#2770). */
export function operatorFloodPage(operators: number): RawPage {
  const content = Buffer.from(`BT /F1 12 Tf 20 700 Td ${'1 0 0 1 5 5 Tm (a) Tj '.repeat(operators)}ET`, 'latin1');
  return { content: deflateSync(content, { level: 9 }), filter: 'FlateDecode' };
}

/** A page that stalls the parser inside one content stream, where no deadline between pages can reach it (#2773): `n` graphics-state pushes, about 2 bytes a thousand once deflated. */
export function stallPage(n: number): RawPage {
  return { content: deflateSync(Buffer.from(`${'q '.repeat(n)}`, 'latin1'), { level: 9 }), filter: 'FlateDecode' };
}

/** A page whose content stream inflates to `megabytes` of spaces: about 1 MB on disk per GB (#2770). */
export async function deflateBombPage(megabytes: number): Promise<RawPage> {
  const deflate = createDeflate({ level: 9 });
  const chunks: Buffer[] = [];
  deflate.on('data', (c: Buffer) => chunks.push(c));
  const finished = new Promise<void>(resolve => deflate.on('end', resolve));
  const block = Buffer.alloc(1024 * 1024, 0x20);
  for (let i = 0; i < megabytes; i++) {
    if (!deflate.write(block)) await new Promise<void>(resolve => deflate.once('drain', resolve));
  }
  deflate.end();
  await finished;
  return { content: Buffer.concat(chunks), filter: 'FlateDecode' };
}

/** A page of ordinary text, for {@link rawPdf}. */
export function textPage(text: string): RawPage {
  return { content: Buffer.from(`BT /F1 12 Tf 20 700 Td (${text}) Tj ET`, 'latin1') };
}

/**
 * A PDF with the standard security handler (RC4 40-bit) whose owner and user
 * entries are not those of the empty password, so reading it asks for a
 * password, as an encrypted file does.
 */
export function encryptedPdf(): Buffer {
  const hex = (b: number): string => b.toString(16).padStart(2, '0').repeat(32);
  const trailerExtra = `/ID [<${hex(0xab)}> <${hex(0xab)}>] /Encrypt << /Filter /Standard /V 1 /R 2 /Length 40 /P -4 /O <${hex(0x11)}> /U <${hex(0x22)}> >>`;
  return rawPdf([textPage('Hidden text of an encrypted file')], trailerExtra);
}
