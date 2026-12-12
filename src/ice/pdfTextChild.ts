/**
 * The PDF reader's process (#2770), started by `extractPdfText`: the PDF's
 * bytes come in on stdin, the limits as JSON in argv[2], and the outcome goes
 * out on stdout as JSON. One file per process; the site's thread kills it at
 * the time or memory the site allows.
 */
import { readPdfText } from './pdfTextParse.js';
import type { PdfTextLimits } from './pdfText.js';

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
const outcome = await readPdfText(Buffer.concat(chunks), JSON.parse(process.argv[2]) as PdfTextLimits);
process.stdout.write(JSON.stringify(outcome), () => process.exit(0));
