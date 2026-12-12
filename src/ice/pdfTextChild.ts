/**
 * The PDF reader's process (#2770), started by `extractPdfText`: the PDF's
 * bytes come in on stdin after a 4-byte length, the limits as JSON in argv[2],
 * and the outcome goes out on stdout as JSON. One file per process.
 *
 * It ends when its parent does (#2773): stdin is kept open by the site's
 * thread until it has the answer, so a closed stdin, or a parent that is no
 * longer this process's parent, means nobody is waiting. It limits itself
 * too, from its main thread: the parse runs in a thread of its own
 * (`pdfTextWorker.ts`) that this thread can end, and this thread watches the
 * time and the memory the site allows, so a limit holds whether or not the
 * site's thread is there to enforce it.
 */
import { Worker } from 'node:worker_threads';
import { tookTooLong, usedTooMuchMemory } from './pdfTextReasons.js';
import type { PdfTextLimits } from './pdfText.js';

const limits = JSON.parse(process.argv[2]) as PdfTextLimits;
const parent = process.ppid;
let answered = false;

function answer(outcome: unknown): void {
  if (answered) return;
  answered = true;
  process.stdout.write(JSON.stringify(outcome), () => process.exit(0));
}

function start(bytes: Buffer): void {
  const here = import.meta.url.endsWith('.ts') ? './pdfTextWorker.ts' : './pdfTextWorker.js';
  const worker = new Worker(new URL(here, import.meta.url), {
    workerData: { bytes, limits },
    resourceLimits: { maxOldGenerationSizeMb: limits.maxMemoryMb }
  });
  worker.once('message', answer);
  worker.once('error', (err: NodeJS.ErrnoException) => answer({ skipped: err.code === 'ERR_WORKER_OUT_OF_MEMORY' ? usedTooMuchMemory(limits) : 'the PDF reader stopped without an answer' }));
  worker.once('exit', () => answer({ skipped: 'the PDF reader stopped without an answer' }));
  setTimeout(() => answer({ skipped: tookTooLong(limits) }), limits.timeoutMs);
  setInterval(() => {
    if (process.memoryUsage.rss() / 1024 / 1024 > limits.maxMemoryMb) answer({ skipped: usedTooMuchMemory(limits) });
    if (process.ppid !== parent) process.exit(1);
  }, limits.memoryCheckMs);
}

const chunks: Buffer[] = [];
let have = 0;
let want: number | undefined;
let started = false;
process.stdin.on('data', (chunk: Buffer) => {
  if (started) return;
  chunks.push(chunk);
  have += chunk.length;
  // The length is read once, and the bytes joined once, when they are all here: joining on every chunk is quadratic.
  if (want === undefined && have >= 4) want = (chunks[0].length >= 4 ? chunks[0] : Buffer.concat(chunks)).readUInt32BE(0);
  if (want === undefined || have < 4 + want) return;
  started = true;
  start(Buffer.concat(chunks).subarray(4, 4 + want));
});
process.stdin.on('end', () => process.exit(1));
process.stdin.on('error', () => process.exit(1));
