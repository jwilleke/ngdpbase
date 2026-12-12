/**
 * A stand-in for the site's process, for the tests of what becomes of the PDF
 * reader's process when its parent ends (#2773). It starts a read of a PDF that
 * stalls the parser, tells its caller the reader's process ids, then ends the
 * way its first argument says: `exit`, `throw`, or `wait` (to be signalled).
 */
import fs from 'node:fs';
import { extractPdfText, type PdfTextLimits } from '../ice/pdfText.js';
import { rawPdf, stallPage } from './pdfFixtures.js';

const limits = JSON.parse(process.argv[3]) as PdfTextLimits;

function readers(): number[] {
  const found: number[] = [];
  for (const pid of fs.readdirSync('/proc').filter(n => /^\d+$/.test(n))) {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      if (Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]) !== process.pid) continue;
      if (fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('pdfTextChild')) found.push(Number(pid));
    } catch { /* gone */ }
  }
  return found;
}

void extractPdfText(rawPdf([stallPage(5_000_000)]), limits);
const watch = setInterval(() => {
  const pids = readers();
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
