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
 * allows. A file that hits a limit is kept without text. The process ends with
 * this one, limits itself too, takes in only what an answer can hold, and is
 * confined with Node's permission model where the build allows (#2773).
 *
 * A page with fewer than `minPageChars` characters is marked as needing OCR:
 * a scan often carries a 1 to 5 character invisible layer, so "has some text"
 * is not "has its text". Marking is all this step does about it.
 */
import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import logger from '../utils/logger.js';
import { sizeWords } from '../utils/zipArchive.js';
import { tookTooLong, usedTooMuchMemory } from './pdfTextReasons.js';
import { takeTurn, type PdfReadSource } from './pdfTextTurns.js';

export { resetPdfTextAccounts, type PdfReadSource } from './pdfTextTurns.js';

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
  /** How long, in milliseconds, after a reader is killed it may take to be gone before its turn is given back anyway (#2773). */
  killGraceMs: number;
  /** How many PDFs may wait for a turn (#2774); past it the next is kept without text at once. */
  maxQueue: number;
  /** How many of those one user may hold (#2775); past it that user's next PDF is kept without text at once, and other users' are not affected. */
  maxQueuePerUser: number;
  /** The most reading time, in milliseconds, one import run, and one user, may use in `budgetWindowMs`; past it their PDFs are kept without text. */
  budgetMs: number;
  /** The window `budgetMs` is counted in, in milliseconds. */
  budgetWindowMs: number;
  /** How many timeouts or memory kills in a row from one run or user pause reading its PDFs. */
  breakerFailures: number;
  /** How long, in milliseconds, that pause lasts. */
  breakerPauseMs: number;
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

const DEFAULTS: PdfTextLimits = { maxBytes: 52_428_800, maxPages: 500, timeoutMs: 30_000, minPageChars: 30, maxChars: 200_000, maxMemoryMb: 1024, memoryCheckMs: 50, maxTotalChars: 5_000_000, maxConcurrent: 1, maxWaitMs: 60_000, killGraceMs: 5000,
  maxQueue: 100, maxQueuePerUser: 10, budgetMs: 600_000, budgetWindowMs: 3_600_000, breakerFailures: 3, breakerPauseMs: 900_000 };

const KEYS: Record<keyof PdfTextLimits, string> = {
  maxBytes: 'max-bytes', maxPages: 'max-pages', timeoutMs: 'timeout-ms', minPageChars: 'min-page-chars', maxChars: 'max-chars',
  maxMemoryMb: 'max-memory-mb', memoryCheckMs: 'memory-check-ms', maxTotalChars: 'max-total-chars',
  maxConcurrent: 'max-concurrent', maxWaitMs: 'max-wait-ms', killGraceMs: 'kill-grace-ms',
  maxQueue: 'max-queue', maxQueuePerUser: 'max-queue-per-user', budgetMs: 'budget-ms', budgetWindowMs: 'budget-window-ms', breakerFailures: 'breaker-failures', breakerPauseMs: 'breaker-pause-ms'
};

/**
 * Does the site's `ngdpbase.attachment.allowedtypes` take a PDF? Empty means
 * every type, as the store reads it (#2778).
 */
function allowsPdf(allowedTypes: string): boolean {
  const patterns = allowedTypes.split(',').map(t => t.trim().toLowerCase()).filter(Boolean);
  return patterns.length === 0 || patterns.some(p => (p.endsWith('/*') ? 'application/pdf'.startsWith(p.slice(0, -1)) : p === 'application/pdf'));
}

/**
 * The limits the site has set, or null when it has turned the step off
 * (`ngdpbase.import.engine.pdf-text.enabled`) or its allowed types refuse a
 * PDF, which the store would throw away after the read (#2778). A value that is not a positive
 * number is the shipped default.
 */
export function pdfTextLimits(read: (key: string, fallback: unknown) => unknown): PdfTextLimits | null {
  if (read('ngdpbase.import.engine.pdf-text.enabled', true) === false) return null;
  if (!allowsPdf(String(read('ngdpbase.attachment.allowedtypes', '')))) return null;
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

/**
 * The resident memory of process `pid` in MB; 0 when it has gone, or is ending
 * and holds none; null when the system will not say.
 */
export async function residentMb(pid: number): Promise<number | null> {
  try {
    const status = await readFile(`/proc/${pid}/status`, 'utf8');
    const kb = /^VmRSS:\s+(\d+)/m.exec(status)?.[1];
    // A process that is ending has given its memory back before it is gone: its status has no VmRSS line.
    return kb ? Number(kb) / 1024 : /^State:/m.test(status) ? 0 : null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' && existsSync('/proc/self')) return 0;
    // Not Linux: ask ps, which reads RSS in kB on the other systems this runs on.
    return new Promise(resolve => {
      execFile('ps', ['-o', 'rss=', '-p', String(pid)], (psErr, out) => {
        if (!psErr && /^\s*\d+\s*$/.test(out)) {
          resolve(Number(out) / 1024);
          return;
        }
        // macOS ps exits with 1 when the process has gone.
        if (pid > 0) {
          try {
            process.kill(pid, 0);
          } catch (killErr) {
            if ((killErr as NodeJS.ErrnoException).code === 'ESRCH') {
              resolve(0);
              return;
            }
          }
        }
        resolve(null);
      });
    });
  }
}

let memoryUnwatchedLogged = false;

/** Where the reader's process is, beside this file: the .js compiled, the .ts from source (vitest, tsx), which needs tsx's loader. */
export interface ReaderEntry {
  file: string;
  /** Built (a .js): it runs confined; from source it cannot, tsx's loader starts a helper process and reads outside the build. */
  compiled: boolean;
}

/** How a reader's process is started: the program, and its arguments. */
export interface ReaderLaunch {
  command: string;
  args: string[];
}

function readerEntry(): ReaderEntry {
  const compiled = !import.meta.url.endsWith('.ts');
  return { file: fileURLToPath(new URL(compiled ? './pdfTextChild.js' : './pdfTextChild.ts', import.meta.url)), compiled };
}

/**
 * Node's permission model for a built reader (#2773): it may read its own
 * files, the site's `node_modules` and the `package.json` that says its files
 * are modules, and run a thread (the parse); nothing else: no other file, no
 * write, no process, no addon. `--allow-worker` is Node's own caution to use
 * with care; the thread inherits the same limits.
 */
export function sandboxFlags(file: string): string[] {
  const modules = fileURLToPath(import.meta.resolve('unpdf'));
  const modulesDir = modules.slice(0, modules.lastIndexOf(`${path.sep}node_modules${path.sep}`) + `${path.sep}node_modules`.length);
  let packageJson = path.dirname(file);
  while (!existsSync(path.join(packageJson, 'package.json')) && path.dirname(packageJson) !== packageJson) packageJson = path.dirname(packageJson);
  return ['--permission', `--allow-fs-read=${path.dirname(file)}`, `--allow-fs-read=${modulesDir}`, `--allow-fs-read=${path.join(packageJson, 'package.json')}`, '--allow-worker'];
}

/** The process to start for `limits`. Its heap is capped at the memory the site allows, so a script that fills the heap ends there. */
export function readerLaunch(limits: PdfTextLimits, entry: ReaderEntry = readerEntry()): ReaderLaunch {
  return {
    command: process.execPath,
    args: [...(entry.compiled ? sandboxFlags(entry.file) : ['--import', 'tsx']), `--max-old-space-size=${Math.floor(limits.maxMemoryMb)}`, entry.file, JSON.stringify(limits)]
  };
}

/** What one character of text costs at most in an answer: a control character is written as a \\uXXXX escape, with headroom. */
const ANSWER_BYTES_PER_CHAR = 8;
/** What one page costs at most in an answer's list of pages that need OCR: its number, a comma, headroom. */
const ANSWER_BYTES_PER_PAGE = 8;
/** What the rest of an answer costs at most: its field names, and a reason in place of the text. */
const ANSWER_ENVELOPE_BYTES = 1024;

/** The most an answer can hold within `limits`; a reader that sends more is not answering. */
export function maxAnswerBytes(limits: PdfTextLimits): number {
  return limits.maxChars * ANSWER_BYTES_PER_CHAR + limits.maxPages * ANSWER_BYTES_PER_PAGE + ANSWER_ENVELOPE_BYTES;
}

/** The longest reason, in characters, taken from a reader: the ones it gives are a sentence, and one goes to the log and back to the caller, so a longer one is cut. A limit of this protocol, not a setting. */
const ANSWER_REASON_CHARS = 200;

/** The answer's fields and no others, or null when what the reader sent is not the shape of one. */
function asOutcome(value: unknown, limits: PdfTextLimits): PdfTextOutcome | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const answer = value as Record<string, unknown>;
  if (typeof answer.skipped === 'string') return { skipped: answer.skipped.slice(0, ANSWER_REASON_CHARS) };
  const { text, pages, needsOcr } = answer;
  if (typeof text !== 'string' || text.length > limits.maxChars) return null;
  if (typeof pages !== 'number' || !Number.isInteger(pages) || pages < 0) return null;
  if (!Array.isArray(needsOcr) || needsOcr.length > pages || !needsOcr.every(n => Number.isInteger(n) && n >= 1 && n <= pages)) return null;
  return { text, pages, needsOcr: needsOcr as number[], ...(answer.truncated === true ? { truncated: true as const } : {}) };
}

/**
 * Read `bytes` in a process of its own and wait for its outcome, killing it
 * when it runs past `timeoutMs` or holds more than `maxMemoryMb`, or sends
 * more than an answer can hold. The resident-memory watch is what stops
 * buffers outside the heap, which is where a deflate bomb's output goes.
 * `gone` is called once, when the process has ended and not before: the turn
 * it held is given back only then, or `killGraceMs` after the kill when the
 * process will not go. It is also called when the process could not be started.
 */
function readInProcess(bytes: Buffer, limits: PdfTextLimits, launch: ReaderLaunch | undefined, gone: () => void): Promise<PdfTextOutcome> {
  return new Promise(resolve => {
    let child: ChildProcessByStdio<Writable, Readable, null>;
    try {
      const { command, args } = launch ?? readerLaunch(limits);
      child = spawn(command, args, { stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: process.env.PATH ?? '', NODE_ENV: process.env.NODE_ENV ?? '' } });
    } catch {
      gone();
      resolve({ skipped: 'the PDF reader could not be started' });
      return;
    }
    const { stdin, stdout } = child;
    let out: Buffer[] = [];
    let received = 0;
    let settled = false;
    let ended = false;
    let reap: NodeJS.Timeout | undefined;
    const end = (): void => {
      if (ended) return;
      ended = true;
      clearTimeout(reap);
      gone();
    };
    let watch: NodeJS.Timeout | undefined;
    const settle = (outcome: PdfTextOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(watch);
      child.kill('SIGKILL');
      stdin.destroy();
      out = [];
      if (!ended) {
        reap = setTimeout(() => {
          logger.warn('📄 PDF text: a reader did not end when it was killed, its turn is given back');
          end();
        }, limits.killGraceMs);
      }
      resolve(outcome);
    };
    const timer = setTimeout(() => settle({ skipped: tookTooLong(limits) }), limits.timeoutMs);
    const overMemory = { skipped: usedTooMuchMemory(limits) };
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
    const cap = maxAnswerBytes(limits);
    stdout.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > cap) return settle({ skipped: `the PDF reader sent more than the ${cap} bytes an answer can hold` });
      out.push(chunk);
    });
    stdin.on('error', () => undefined);
    child.on('error', () => {
      settle({ skipped: 'the PDF reader could not be started' });
      end();
    });
    child.on('close', (code, signal) => {
      end();
      if (settled) return;
      // The heap limit ends the process with an abort: it is the memory limit too.
      if (signal === 'SIGABRT' || code === 134) return settle(overMemory);
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.concat(out).toString('utf8'));
      } catch {
        return settle({ skipped: 'the PDF reader stopped without an answer' });
      }
      settle(asOutcome(parsed, limits) ?? { skipped: 'the PDF reader gave something that is not an answer' });
    });
    // The bytes after their length, and stdin left open: the reader ends when it closes, as when this process dies.
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    stdin.write(length);
    stdin.write(bytes);
  });
}

/**
 * Read a PDF's text layer. Never throws: what cannot be read comes back as
 * `{ skipped: reason }`, the reason for a log line, never the file's name.
 */
export async function extractPdfText(bytes: Buffer, limits: PdfTextLimits, launch?: ReaderLaunch, source?: PdfReadSource): Promise<PdfTextOutcome> {
  if (!looksLikePdf(bytes)) return { skipped: 'the bytes are not a PDF' };
  if (bytes.length > limits.maxBytes) return { skipped: `the file is larger than the ${sizeWords(limits.maxBytes)} allowed` };
  const turn = await takeTurn(limits, source);
  if ('skipped' in turn) return turn;
  const started = performance.now();
  const outcome = await readInProcess(bytes, limits, launch, turn.give);
  turn.account(performance.now() - started, outcome);
  return outcome;
}
