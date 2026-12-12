/**
 * Who gets the single slot to read a PDF (#2774): interactive uploads go ahead
 * of an import run's, a run or user may use only so much reading time, a
 * run or user whose PDFs keep timing out is paused for a while, and the queue
 * has a length. The reader is a stand-in process that answers at once or
 * never, so the tests do not depend on how long a real parse takes.
 */
import { extractPdfText, resetPdfTextAccounts, type PdfTextLimits, type PdfTextOutcome, type ReaderLaunch } from '../pdfText';
import { pdfWithPages } from '../../test-support/pdfFixtures';
import { pdfTextAccountCount, takeTurn } from '../pdfTextTurns';
import { tookTooLong } from '../pdfTextReasons';

const LIMITS: PdfTextLimits = {
  maxBytes: 50_000_000, maxPages: 50, timeoutMs: 300, minPageChars: 30, maxChars: 1000, maxMemoryMb: 4000, memoryCheckMs: 20,
  maxTotalChars: 5_000_000, maxConcurrent: 1, maxWaitMs: 5000, killGraceMs: 5000,
  maxQueue: 50, maxQueuePerUser: 50, budgetMs: 600_000, budgetWindowMs: 3_600_000, breakerFailures: 100, breakerPauseMs: 60_000
};

/** Answers at once. */
const FAST: ReaderLaunch = { command: process.execPath, args: ['-e', 'process.stdout.write(JSON.stringify({ text: "fine", pages: 1, needsOcr: [] }))'] };
/** Never answers: the time allowed ends it. */
const STALL: ReaderLaunch = { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'] };

/** What a read that is meant to finish is given: a slow machine starts even a quick process slowly, and only a stall is meant to run out of time. */
const PATIENT = 30_000;

const user = (name: string) => ({ user: name });
const run = (id: string, name = 'importer') => ({ user: name, run: id });
const isText = (out: PdfTextOutcome): boolean => 'text' in out;

let pdf: Buffer;
beforeAll(async () => { pdf = await pdfWithPages(['plain']); });
beforeEach(() => { resetPdfTextAccounts(); });
afterEach(() => { vi.useRealTimers(); });

describe('interactive uploads go ahead of an import run\'s (#2774)', () => {
  test('an import of stalling PDFs and one normal upload: the upload still gets its text within max-wait-ms', async () => {
    const limits = { ...LIMITS, timeoutMs: 1000, maxWaitMs: 3000 };
    const finished: string[] = [];
    const imported = Array.from({ length: 5 }, (_, i) => extractPdfText(pdf, limits, STALL, run('big-zip')).then(out => { finished.push(`import ${i}`); return out; }));
    await new Promise(resolve => setTimeout(resolve, 100));
    const upload = await extractPdfText(pdf, { ...limits, timeoutMs: PATIENT }, FAST, user('editor'));
    finished.push('upload');
    expect(isText(upload)).toBe(true);
    expect(finished.indexOf('upload')).toBeLessThanOrEqual(1);
    await Promise.all(imported);
  }, 30_000);

  test('two interactive uploads are read in the order they came', async () => {
    const limits = { ...LIMITS, timeoutMs: 600 };
    const order: string[] = [];
    const first = extractPdfText(pdf, limits, STALL, user('a')).then(() => order.push('stall'));
    await new Promise(resolve => setTimeout(resolve, 50));
    const second = extractPdfText(pdf, { ...limits, timeoutMs: PATIENT }, FAST, user('b')).then(() => order.push('second'));
    const third = extractPdfText(pdf, { ...limits, timeoutMs: PATIENT }, FAST, user('c')).then(() => order.push('third'));
    await Promise.all([first, second, third]);
    expect(order).toEqual(['stall', 'second', 'third']);
  }, 30_000);
});

describe('the reading time a run or user may use (#2774)', () => {
  test('past budget-ms in the window a run\'s PDFs are kept without text, and the budget is a window: it comes back', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const limits = { ...LIMITS, timeoutMs: 400, budgetMs: 1000, budgetWindowMs: 3_600_000 };
    for (let i = 0; i < 3; i++) expect(await extractPdfText(pdf, limits, STALL, run('r1'))).toEqual({ skipped: expect.stringMatching(/took longer/) });
    expect(await extractPdfText(pdf, { ...limits, timeoutMs: PATIENT }, FAST, run('r1'))).toEqual({ skipped: expect.stringMatching(/PDF reading it is allowed/) });
    expect(isText(await extractPdfText(pdf, { ...limits, timeoutMs: PATIENT }, FAST, run('r2', 'someone else')))).toBe(true);
    vi.setSystemTime(Date.now() + limits.budgetWindowMs + 1);
    expect(isText(await extractPdfText(pdf, { ...limits, timeoutMs: PATIENT }, FAST, run('r1')))).toBe(true);
  }, 30_000);

  test('the budget is the user\'s too: a second run of the same user shares it', async () => {
    const limits = { ...LIMITS, timeoutMs: 400, budgetMs: 1000 };
    for (let i = 0; i < 3; i++) await extractPdfText(pdf, limits, STALL, run('r1', 'same'));
    expect(await extractPdfText(pdf, { ...limits, timeoutMs: PATIENT }, FAST, run('r2', 'same'))).toEqual({ skipped: expect.stringMatching(/PDF reading it is allowed/) });
    expect(await extractPdfText(pdf, { ...limits, timeoutMs: PATIENT }, FAST, user('same'))).toEqual({ skipped: expect.stringMatching(/PDF reading it is allowed/) });
  }, 30_000);
});

describe('the breaker (#2774)', () => {
  test('opens after breaker-failures timeouts in a row, keeps that user\'s PDFs out of the reader, and closes after its pause', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const limits = { ...LIMITS, timeoutMs: 200, breakerFailures: 3, breakerPauseMs: 60_000 };
    for (let i = 0; i < 3; i++) expect(await extractPdfText(pdf, limits, STALL, user('u'))).toEqual({ skipped: expect.stringMatching(/took longer/) });
    expect(await extractPdfText(pdf, { ...limits, timeoutMs: PATIENT }, FAST, user('u'))).toEqual({ skipped: expect.stringMatching(/paused/) });
    expect(isText(await extractPdfText(pdf, { ...limits, timeoutMs: PATIENT }, FAST, user('v')))).toBe(true);
    vi.setSystemTime(Date.now() + limits.breakerPauseMs - 1000);
    expect(await extractPdfText(pdf, { ...limits, timeoutMs: PATIENT }, FAST, user('u'))).toEqual({ skipped: expect.stringMatching(/paused/) });
    vi.setSystemTime(Date.now() + 2000);
    expect(isText(await extractPdfText(pdf, { ...limits, timeoutMs: PATIENT }, FAST, user('u')))).toBe(true);
  }, 30_000);

  test('a read that ends by itself resets the count: failures must be in a row', async () => {
    const limits = { ...LIMITS, timeoutMs: 200, breakerFailures: 3 };
    for (const launch of [STALL, STALL, FAST, STALL, STALL]) await extractPdfText(pdf, launch === FAST ? { ...limits, timeoutMs: PATIENT } : limits, launch, user('u'));
    expect(isText(await extractPdfText(pdf, { ...limits, timeoutMs: PATIENT }, FAST, user('u')))).toBe(true);
  }, 30_000);

  test('a run\'s breaker holds for that run, and a memory kill counts as a timeout does', async () => {
    const limits = { ...LIMITS, timeoutMs: 5000, memoryCheckMs: 20, maxMemoryMb: 150, breakerFailures: 2 };
    const hog: ReaderLaunch = { command: process.execPath, args: ['-e', 'const keep = []; setInterval(() => keep.push(Buffer.alloc(20 * 1024 * 1024, 1)), 5)'] };
    for (let i = 0; i < 2; i++) expect(await extractPdfText(pdf, limits, hog, run('hog', 'sam'))).toEqual({ skipped: expect.stringMatching(/more memory/) });
    expect(await extractPdfText(pdf, { ...limits, timeoutMs: PATIENT }, FAST, run('hog', 'sam'))).toEqual({ skipped: expect.stringMatching(/paused/) });
    expect(isText(await extractPdfText(pdf, { ...limits, timeoutMs: PATIENT }, FAST, run('other', 'pat')))).toBe(true);
  }, 30_000);
});

describe('the queue has a length (#2774)', () => {
  test('past max-queue the next PDF is kept without text at once; an interactive upload takes the place of an import\'s', async () => {
    const limits = { ...LIMITS, timeoutMs: 800, maxQueue: 2 };
    const running = extractPdfText(pdf, limits, STALL, run('r'));
    await new Promise(resolve => setTimeout(resolve, 50));
    const queued = [extractPdfText(pdf, { ...limits, timeoutMs: PATIENT }, FAST, run('r', 'a')), extractPdfText(pdf, { ...limits, timeoutMs: PATIENT }, FAST, run('r', 'b'))];
    expect(await extractPdfText(pdf, { ...limits, timeoutMs: PATIENT }, FAST, run('r', 'c'))).toEqual({ skipped: expect.stringMatching(/already waiting/) });
    const upload = extractPdfText(pdf, { ...limits, timeoutMs: PATIENT }, FAST, user('editor'));
    expect(await queued[1]).toEqual({ skipped: expect.stringMatching(/already waiting/) });
    expect(isText(await upload)).toBe(true);
    expect(isText(await queued[0])).toBe(true);
    await running;
    expect(await extractPdfText(pdf, { ...limits, maxQueue: 1, timeoutMs: PATIENT }, FAST, user('x'))).toMatchObject({ pages: 1 });
  }, 30_000);
});

describe('one user cannot crowd out the others (#2775)', () => {
  test('one user queues many stalling uploads: another user\'s single upload is read next and gets its text within max-wait-ms', async () => {
    const limits = { ...LIMITS, timeoutMs: 300, maxWaitMs: 5000, maxQueuePerUser: 20 };
    const finished: string[] = [];
    const hog = Array.from({ length: 7 }, (_, i) => extractPdfText(pdf, limits, STALL, user('hog')).then(out => { finished.push(`hog ${i}`); return out; }));
    await new Promise(resolve => setTimeout(resolve, 100));
    const asked = Date.now();
    const victim = await extractPdfText(pdf, { ...limits, timeoutMs: PATIENT }, FAST, user('victim'));
    finished.push('victim');
    expect(isText(victim)).toBe(true);
    expect(Date.now() - asked).toBeLessThan(limits.maxWaitMs);
    // After the one read in progress, not after the user's six others: the order does not depend on how fast the machine is.
    expect(finished.indexOf('victim')).toBeLessThanOrEqual(1);
    await Promise.all(hog);
  }, 30_000);

  test('users with several waiting each are served in turn', async () => {
    const limits = { ...LIMITS, timeoutMs: 200, maxQueuePerUser: 20 };
    const finished: string[] = [];
    const first = extractPdfText(pdf, limits, STALL, user('a')).then(() => finished.push('a'));
    await new Promise(resolve => setTimeout(resolve, 50));
    const patient = { ...limits, timeoutMs: PATIENT };
    const queued = ['a', 'a', 'b', 'b', 'c'].map(name => extractPdfText(pdf, patient, FAST, user(name)).then(() => finished.push(name)));
    await Promise.all([first, ...queued]);
    expect(finished).toEqual(['a', 'b', 'c', 'a', 'b', 'a']);
  }, 30_000);

  test('one user cannot hold more than max-queue-per-user entries: the next is kept without text at once, and other users are not affected', async () => {
    const limits = { ...LIMITS, timeoutMs: 800, maxQueuePerUser: 2 };
    const patient = { ...limits, timeoutMs: PATIENT };
    let readingEnded = false;
    const reading = extractPdfText(pdf, limits, STALL, user('hog')).then(out => { readingEnded = true; return out; });
    await new Promise(resolve => setTimeout(resolve, 50));
    const held = [extractPdfText(pdf, patient, FAST, user('hog')), extractPdfText(pdf, patient, FAST, run('zip', 'hog'))];
    expect(await extractPdfText(pdf, patient, FAST, user('hog'))).toEqual({ skipped: expect.stringMatching(/user already has 2 PDFs waiting/) });
    expect(readingEnded).toBe(false);
    expect(isText(await extractPdfText(pdf, patient, FAST, user('other')))).toBe(true);
    for (const out of await Promise.all(held)) expect(isText(out)).toBe(true);
    await reading;
    expect(isText(await extractPdfText(pdf, patient, FAST, user('hog')))).toBe(true);
  }, 30_000);
});

describe('the accounts do not outlive their window (#2775)', () => {
  test('500 runs with one timeout each leave nothing once the window has passed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const limits = { ...LIMITS, breakerFailures: 3 };
    for (let i = 0; i < 500; i++) {
      const turn = await takeTurn(limits, run(`run${i}`, `user${i}`));
      if (!('give' in turn)) throw new Error(`read ${i} was refused`);
      turn.give();
      turn.account(10, { skipped: tookTooLong(limits) });
    }
    expect(pdfTextAccountCount()).toBe(1000);
    vi.setSystemTime(Date.now() + limits.budgetWindowMs + 1);
    const turn = await takeTurn(limits);
    if (!('give' in turn)) throw new Error('read was refused');
    turn.give();
    expect(pdfTextAccountCount()).toBe(0);
  });
});
