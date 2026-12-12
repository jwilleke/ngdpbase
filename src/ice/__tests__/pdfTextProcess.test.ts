/**
 * The PDF reader's process (#2773): it ends with its parent, answers within
 * what the parent will take, and a failure to start or to stop it never holds
 * the turn to read.
 */
import { spawn, ChildProcess } from 'node:child_process';
import fs from 'fs-extra';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractPdfText, readerLaunch, residentMb, type PdfTextLimits } from '../pdfText';
import logger from '../../utils/logger';
import { pdfWithPages } from '../../test-support/pdfFixtures';

const LIMITS: PdfTextLimits = {
  maxBytes: 50_000_000, maxPages: 50, timeoutMs: 20_000, minPageChars: 30, maxChars: 1000, maxMemoryMb: 4000, memoryCheckMs: 20,
  maxTotalChars: 5_000_000, maxConcurrent: 1, maxWaitMs: 4000, killGraceMs: 5000,
  maxQueue: 100, maxQueuePerUser: 10, budgetMs: 600_000_000, budgetWindowMs: 3_600_000, breakerFailures: 1_000_000, breakerPauseMs: 900_000
};
const PROBE = fileURLToPath(new URL('../../test-support/pdfParentProbe.ts', import.meta.url));

/** Is process `pid` still running? A zombie has ended and only waits for its exit to be collected. */
function running(pid: number): boolean {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z';
  } catch {
    return false;
  }
}

async function until(done: () => boolean, ms: number): Promise<void> {
  for (let waited = 0; !done() && waited < ms; waited += 25) await new Promise(resolve => setTimeout(resolve, 25));
}

describe('the reader ends with its parent (#2773)', () => {
  test.each([
    ['is killed (SIGKILL)', 'wait', 'SIGKILL'],
    ['calls process.exit()', 'exit', null],
    ['throws and is not caught', 'throw', null],
    ['is asked to stop (SIGTERM)', 'wait', 'SIGTERM']
  ] as const)('a parent that %s leaves no reader running', async (_name, mode, signal) => {
    const parent = spawn(process.execPath, ['--import', 'tsx', PROBE, mode, JSON.stringify(LIMITS)], { stdio: ['ignore', 'pipe', 'ignore'] });
    let readers: number[] = [];
    try {
      let seen = '';
      for await (const chunk of parent.stdout) {
        seen += String(chunk);
        const found = /READER ([\d,]+)/.exec(seen);
        if (found) { readers = found[1].split(',').map(Number); break; }
      }
      expect(readers.length).toBeGreaterThan(0);
      expect(readers.every(running)).toBe(true);
      if (signal) { await new Promise(resolve => setTimeout(resolve, 500)); parent.kill(signal); }
      await until(() => readers.every(pid => !running(pid)), 5000);
      expect(readers.filter(running)).toEqual([]);
    } finally {
      parent.kill('SIGKILL');
      for (const pid of readers) if (running(pid)) process.kill(pid, 'SIGKILL');
    }
  }, 60_000);
});

describe('what the reader may send back (#2773)', () => {
  const junk = { command: process.execPath, args: ['-e', 'const b = Buffer.alloc(65536, 97); (function w() { while (process.stdout.write(b)); process.stdout.once("drain", w); })()'] };

  test('a reader that streams junk is stopped at the size an answer can have, and the parent\'s memory stays bounded', async () => {
    const before = process.memoryUsage().rss;
    let peak = 0;
    const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss - before); }, 5);
    const out = await extractPdfText(await pdfWithPages(['plain']), { ...LIMITS, timeoutMs: 1500 }, junk);
    clearInterval(sampler);
    expect(out).toEqual({ skipped: expect.stringMatching(/more than/) });
    expect(peak / 1024 / 1024).toBeLessThan(100);
  }, 30_000);

  test('an answer that is not the shape of one is not taken', async () => {
    for (const answer of ['{"text":"x","pages":"2","needsOcr":[]}', '{"text":5,"pages":1,"needsOcr":[]}', '[1,2]', '{"pages":1}', '{"text":"x","pages":1,"needsOcr":["a"]}']) {
      const fake = { command: process.execPath, args: ['-e', `process.stdout.write(${JSON.stringify(answer)})`] };
      expect(await extractPdfText(await pdfWithPages(['plain']), LIMITS, fake)).toEqual({ skipped: expect.stringMatching(/not an answer|without an answer/) });
    }
  }, 30_000);

  test('a reason the reader gives is cut to a short length before it is logged, and a short one is kept whole', async () => {
    const limits = { ...LIMITS, maxChars: 200_000 };
    const say = (reason: string) => ({ command: process.execPath, args: ['-e', `process.stdout.write(JSON.stringify({ skipped: ${reason} }))`] });
    const long = await extractPdfText(await pdfWithPages(['plain']), limits, say('"x".repeat(1000000)'));
    expect(long).toEqual({ skipped: expect.stringMatching(/^x+$/) });
    expect('skipped' in long && long.skipped.length).toBeLessThan(1000);
    expect('skipped' in long && long.skipped.length).toBeGreaterThan(0);
    expect(await extractPdfText(await pdfWithPages(['plain']), limits, say('"the file is encrypted"'))).toEqual({ skipped: 'the file is encrypted' });
  }, 30_000);

  test('an answer is cut to the fields it should have', async () => {
    const answer = JSON.stringify({ text: 'ok', pages: 1, needsOcr: [], extra: 'x'.repeat(10) });
    const fake = { command: process.execPath, args: ['-e', `process.stdout.write(${JSON.stringify(answer)})`] };
    expect(await extractPdfText(await pdfWithPages(['plain']), LIMITS, fake)).toEqual({ text: 'ok', pages: 1, needsOcr: [] });
  });
});

describe('the turn to read is never held by a failure (#2773)', () => {
  test('a spawn that throws is a skip, and the next parse works', async () => {
    const bad = { command: process.execPath, args: ['a\0b'] };
    const pdf = await pdfWithPages(['plain']);
    expect(await extractPdfText(pdf, LIMITS, bad)).toEqual({ skipped: expect.stringMatching(/could not be started/) });
    expect(await extractPdfText(pdf, LIMITS)).toMatchObject({ pages: 1 });
  }, 30_000);

  test('a reader that cannot be reaped gives its turn back after killGraceMs', async () => {
    const pdf = await pdfWithPages(['plain']);
    const kill = vi.spyOn(ChildProcess.prototype, 'kill').mockReturnValue(true);
    const hung = { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 4000)'] };
    try {
      const first = await extractPdfText(pdf, { ...LIMITS, timeoutMs: 200, killGraceMs: 300 }, hung);
      expect(first).toEqual({ skipped: expect.stringMatching(/took longer/) });
      kill.mockRestore();
      expect(await extractPdfText(pdf, { ...LIMITS, killGraceMs: 300 })).toMatchObject({ pages: 1 });
    } finally {
      kill.mockRestore();
    }
  }, 60_000);
});

describe('the reader runs with only what it needs (#2773)', () => {
  const root = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
  let dir: string;
  let entry: string;
  beforeAll(async () => {
    // The reader as the build writes it, beside the site's package.json so that node_modules is found.
    const ts = (await import('typescript')).default;
    dir = path.join(root, 'node_modules', '.cache', `pdf-text-built-${process.pid}`);
    await fs.ensureDir(dir);
    for (const name of ['pdfTextChild', 'pdfTextWorker', 'pdfTextParse', 'pdfTextReasons']) {
      const source = await fs.readFile(fileURLToPath(new URL(`../${name}.ts`, import.meta.url)), 'utf8');
      await fs.writeFile(path.join(dir, `${name}.js`), ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
    }
    entry = path.join(dir, 'pdfTextChild.js');
  }, 30_000);
  afterAll(async () => { await fs.remove(dir); });

  test('a built reader reads a PDF under --permission, and the process cannot read a file outside what it needs', async () => {
    const launch = readerLaunch(LIMITS, { file: entry, compiled: true });
    expect(launch.args).toContain('--permission');
    expect(await extractPdfText(await pdfWithPages(['plain text']), LIMITS, launch)).toMatchObject({ pages: 1, text: 'plain text' });
    const probe = spawn(process.execPath, [...launch.args.slice(0, launch.args.indexOf(entry)), '-e', 'try { require("node:fs").readFileSync("/etc/hostname"); console.log("read") } catch (e) { console.log(e.code) }'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let said = '';
    for await (const chunk of probe.stdout) said += String(chunk);
    expect(said.trim()).toBe('ERR_ACCESS_DENIED');
  }, 60_000);
});

describe('the watch on the reader\'s memory (#2773)', () => {
  const FAST = { command: process.execPath, args: ['-e', 'process.stdout.write(JSON.stringify({ text: "fine", pages: 1, needsOcr: [] }))'] };

  test('a process that has gone holds no memory: it is not "cannot be read"', async () => {
    const gone = spawn(process.execPath, ['-e', '']);
    await new Promise(resolve => gone.once('close', resolve));
    expect(await residentMb(gone.pid ?? 0)).toBe(0);
  });

  test('a normal run does not end with a warning that the memory cannot be read', async () => {
    vi.mocked(logger.warn).mockClear();
    const pdf = await pdfWithPages(['plain']);
    for (let i = 0; i < 20; i++) await extractPdfText(pdf, { ...LIMITS, memoryCheckMs: 1 }, FAST);
    expect(vi.mocked(logger.warn).mock.calls.filter(c => /memory cannot be read/.test(String(c[0])))).toEqual([]);
  }, 60_000);
});
