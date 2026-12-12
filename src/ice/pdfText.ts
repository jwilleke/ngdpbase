/**
 * The PDF text step (#2767): the embedded text layer of a PDF, page by page,
 * read with unpdf (pdf.js built for servers, pure JavaScript, no native code).
 * It runs after the bytes have been read as a PDF (`sniffMime`, #1624), so an
 * image saved with a `.pdf` name never reaches it. It reads; the file is not
 * changed, and a PDF it cannot read is not refused: the caller keeps the file
 * and says why there is no text.
 *
 * Reading runs in a process of its own (#2770, `pdfTextChild.ts`): a parse is
 * CPU and memory work that no timer on this thread can interrupt, and a deflate
 * bomb takes memory the JavaScript heap limit does not count. This thread only
 * waits for the process, and kills it at the time (`timeout-ms`) or the
 * resident memory (`max-memory-mb`, read from the operating system) the site
 * allows. A file that hits a limit is kept without text.
 *
 * A page with fewer than `minPageChars` characters is marked as needing OCR:
 * a scan often carries a 1 to 5 character invisible layer, so "has some text"
 * is not "has its text". Marking is all this step does about it.
 */
import { execFile, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import logger from '../utils/logger.js';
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
  /** The most text kept for one PDF; the pages after the one that reaches it are not read. */
  maxChars: number;
  /** The most resident memory, in MB, the reading may use (its process and what it holds, the runtime's own base included). */
  maxMemoryMb: number;
  /** How often, in milliseconds, the reading's memory is checked: the most it can outgrow the limit in is what it allocates in this time. */
  memoryCheckMs: number;
  /**
   * The most text, in characters, the shared pool holds in all, and each store
   * holds in all (#2771); a PDF that would pass it is kept without text. Counted
   * where the text is stored, by the provider, not by this step.
   */
  maxTotalChars: number;
  /** How many PDFs are read at once (#2772); the others wait their turn. */
  maxConcurrent: number;
  /** How long, in milliseconds, a PDF waits for its turn before it is kept without text. */
  maxWaitMs: number;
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

const DEFAULTS: PdfTextLimits = { maxBytes: 52_428_800, maxPages: 500, timeoutMs: 30_000, minPageChars: 30, maxChars: 200_000, maxMemoryMb: 1024, memoryCheckMs: 50, maxTotalChars: 5_000_000, maxConcurrent: 1, maxWaitMs: 60_000 };

const KEYS: Record<keyof PdfTextLimits, string> = {
  maxBytes: 'max-bytes', maxPages: 'max-pages', timeoutMs: 'timeout-ms', minPageChars: 'min-page-chars', maxChars: 'max-chars',
  maxMemoryMb: 'max-memory-mb', memoryCheckMs: 'memory-check-ms', maxTotalChars: 'max-total-chars',
  maxConcurrent: 'max-concurrent', maxWaitMs: 'max-wait-ms'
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

/** The resident memory of process `pid` in MB, or null when the system will not say. */
async function residentMb(pid: number): Promise<number | null> {
  try {
    const status = await readFile(`/proc/${pid}/status`, 'utf8');
    const kb = /^VmRSS:\s+(\d+)/m.exec(status)?.[1];
    return kb ? Number(kb) / 1024 : null;
  } catch {
    // Not Linux, or the process has gone: ask ps, which reads RSS in kB on the other systems this runs on.
    return new Promise(resolve => {
      execFile('ps', ['-o', 'rss=', '-p', String(pid)], (err, out) => resolve(err || !/^\s*\d+\s*$/.test(out) ? null : Number(out) / 1024));
    });
  }
}

let memoryUnwatchedLogged = false;

/** The reads now running, and the PDFs waiting for a turn, first come first served (#2772). */
let running = 0;
const queue: Array<{ max: number; start: () => void }> = [];

/** Wait for a turn to read: false when `maxWaitMs` passed first. A turn taken is given back with {@link giveTurn}, once the process that held it has ended. */
function takeTurn(limits: PdfTextLimits): Promise<boolean> {
  if (running < limits.maxConcurrent && queue.length === 0) {
    running++;
    return Promise.resolve(true);
  }
  return new Promise(resolve => {
    const place = { max: limits.maxConcurrent, start: () => { clearTimeout(timer); running++; resolve(true); } };
    const timer = setTimeout(() => {
      queue.splice(queue.indexOf(place), 1);
      resolve(false);
    }, limits.maxWaitMs);
    queue.push(place);
  });
}

function giveTurn(): void {
  running--;
  if (queue.length > 0 && running < queue[0].max) queue.shift()?.start();
}

/** Where the reader's process is, beside this file: the .js compiled, the .ts from source (vitest, tsx), which needs tsx's loader. */
function readerEntry(): { entry: string; loader: string[] } {
  const fromSource = import.meta.url.endsWith('.ts');
  return { entry: fileURLToPath(new URL(fromSource ? './pdfTextChild.ts' : './pdfTextChild.js', import.meta.url)), loader: fromSource ? ['--import', 'tsx'] : [] };
}

/**
 * Read `bytes` in a process of its own and wait for its outcome, killing it
 * when it runs past `timeoutMs` or holds more than `maxMemoryMb`. Its heap is
 * capped at the same figure, so a script that fills the heap ends there; the
 * resident-memory watch is what stops buffers outside the heap, which is where
 * a deflate bomb's output goes. `gone` is called once, when the process has
 * ended and not before: the turn it held is given back only then.
 */
function readInProcess(bytes: Buffer, limits: PdfTextLimits, gone: () => void): Promise<PdfTextOutcome> {
  const { entry, loader } = readerEntry();
  return new Promise(resolve => {
    const child = spawn(
      process.execPath,
      [...loader, `--max-old-space-size=${Math.floor(limits.maxMemoryMb)}`, entry, JSON.stringify(limits)],
      { stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: process.env.PATH ?? '', NODE_ENV: process.env.NODE_ENV ?? '' } }
    );
    const out: Buffer[] = [];
    let settled = false;
    let ended = false;
    const end = (): void => {
      if (ended) return;
      ended = true;
      gone();
    };
    let watch: NodeJS.Timeout | undefined;
    const settle = (outcome: PdfTextOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(watch);
      child.kill('SIGKILL');
      resolve(outcome);
    };
    const timer = setTimeout(() => settle({ skipped: `reading it took longer than the ${limits.timeoutMs} ms allowed` }), limits.timeoutMs);
    const overMemory = { skipped: `reading it used more memory than the ${limits.maxMemoryMb} MB allowed` };
    const check = async (): Promise<void> => {
      const mb = child.pid === undefined ? null : await residentMb(child.pid);
      if (settled) return;
      if (mb === null && child.exitCode === null && child.signalCode === null && !memoryUnwatchedLogged) {
        memoryUnwatchedLogged = true;
        logger.warn('📄 PDF text: the reader\'s memory cannot be read on this system, so only its heap and time limits apply');
      }
      if (mb !== null && mb > limits.maxMemoryMb) settle(overMemory);
      else watch = setTimeout(() => void check(), limits.memoryCheckMs);
    };
    watch = setTimeout(() => void check(), limits.memoryCheckMs);
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stdin.on('error', () => undefined);
    child.on('error', () => {
      settle({ skipped: 'the PDF reader could not be started' });
      end();
    });
    child.on('close', (code, signal) => {
      end();
      if (settled) return;
      // The heap limit ends the process with an abort: it is the memory limit too.
      if (signal === 'SIGABRT' || code === 134) return settle(overMemory);
      try {
        const outcome = JSON.parse(Buffer.concat(out).toString('utf8')) as PdfTextOutcome;
        settle(outcome);
      } catch {
        settle({ skipped: 'the PDF reader stopped without an answer' });
      }
    });
    child.stdin.end(bytes);
  });
}

/**
 * Read a PDF's text layer. Never throws: what cannot be read comes back as
 * `{ skipped: reason }`, the reason for a log line, never the file's name.
 */
export async function extractPdfText(bytes: Buffer, limits: PdfTextLimits): Promise<PdfTextOutcome> {
  if (!looksLikePdf(bytes)) return { skipped: 'the bytes are not a PDF' };
  if (bytes.length > limits.maxBytes) return { skipped: `the file is larger than the ${sizeWords(limits.maxBytes)} allowed` };
  if (!(await takeTurn(limits))) return { skipped: `it waited more than the ${limits.maxWaitMs} ms allowed for a turn to be read, ${limits.maxConcurrent} at a time` };
  return readInProcess(bytes, limits, giveTurn);
}
