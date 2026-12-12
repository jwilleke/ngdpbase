/**
 * A stand-in for the site's process, for the tests of what becomes of the PDF
 * reader's process when its parent ends (#2773). It starts a read of a PDF that
 * stalls the parser, tells its caller the reader's process ids, then ends the
 * way its first argument says: `exit`, `throw`, or `wait` (to be signalled).
 */
import { extractPdfText, type PdfTextLimits } from '../ice/pdfText.js';
import { rawPdf, stallPage } from './pdfFixtures.js';
import { readerPids } from './procReaders.js';

const limits = JSON.parse(process.argv[3]) as PdfTextLimits;

void extractPdfText(rawPdf([stallPage(5_000_000)]), limits);
const watch = setInterval(() => {
  const pids = readerPids(process.pid);
  if (pids.length === 0) return;
  clearInterval(watch);
  process.stdout.write(`READER ${pids.join(',')}\n`, () => {
    // Long enough for the reader to be well into the stall before the parent goes.
    setTimeout(() => {
      if (process.argv[2] === 'exit') process.exit(0);
      if (process.argv[2] === 'throw') throw new Error('the site fell over');
    }, 1000);
  });
}, 20);
