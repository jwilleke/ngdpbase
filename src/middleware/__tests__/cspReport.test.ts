/**
 * #1705, first step: POST /csp-report collects what a browser would have
 * blocked under the report-only script policy. Anyone can post to it, so
 * it takes two content types, caps the body, logs short sanitised lines and
 * stores nothing.
 */
import express from 'express';
import request from 'supertest';
import logger from '../../utils/logger.js';
import { CSP_REPORT_PATH, cspReportHandlers, cspReportRateLimiter } from '../cspReport';

vi.mock('../../utils/logger.js', () => ({
  default: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

function app() {
  const a = express();
  a.post(CSP_REPORT_PATH, ...cspReportHandlers);
  a.use(express.json());
  a.post('/other', (req, res) => { res.json({ parsed: req.body !== undefined }); });
  return a;
}

const legacy = (report: Record<string, unknown>) => JSON.stringify({ 'csp-report': report });
const logged = (): string[] => vi.mocked(logger.info).mock.calls.map(c => String(c[0])).filter(l => l.includes('CSP-REPORT'));

beforeEach(() => {
  cspReportRateLimiter.reset();
  vi.mocked(logger.info).mockClear();
  vi.mocked(logger.warn).mockClear();
});

describe('POST /csp-report (#1705)', () => {
  test('takes application/csp-report, answers 204 and logs one line with the three fields', async () => {
    const res = await request(app()).post(CSP_REPORT_PATH).set('Content-Type', 'application/csp-report')
      .send(legacy({ 'blocked-uri': 'https://evil.example/x.js', 'violated-directive': 'script-src-elem', 'source-file': 'https://wiki.example/page' }));
    expect(res.status).toBe(204);
    const lines = logged();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('https://evil.example/x.js');
    expect(lines[0]).toContain('script-src-elem');
    expect(lines[0]).toContain('https://wiki.example/page');
  });

  test('takes application/reports+json, one line per report', async () => {
    const body = JSON.stringify([
      { type: 'csp-violation', body: { blockedURL: 'inline', effectiveDirective: 'script-src-elem', sourceFile: 'https://wiki.example/a' } },
      { type: 'csp-violation', body: { blockedURL: 'eval', effectiveDirective: 'script-src', sourceFile: 'https://wiki.example/b' } }
    ]);
    const res = await request(app()).post(CSP_REPORT_PATH).set('Content-Type', 'application/reports+json').send(body);
    expect(res.status).toBe(204);
    expect(logged()).toHaveLength(2);
  });

  test.each(['application/json', 'text/plain', 'application/x-www-form-urlencoded'])('%s gets 415 and nothing is logged', async (type) => {
    const res = await request(app()).post(CSP_REPORT_PATH).set('Content-Type', type).send(legacy({ 'blocked-uri': 'inline' }));
    expect(res.status).toBe(415);
    expect(logged()).toHaveLength(0);
  });

  test('a body over 16 KB gets 413 and nothing is logged', async () => {
    const res = await request(app()).post(CSP_REPORT_PATH).set('Content-Type', 'application/csp-report')
      .send(legacy({ 'blocked-uri': 'a'.repeat(17 * 1024) }));
    expect(res.status).toBe(413);
    expect(logged()).toHaveLength(0);
  });

  test('a body that is not JSON gets 400 and nothing is logged', async () => {
    const res = await request(app()).post(CSP_REPORT_PATH).set('Content-Type', 'application/csp-report').send('{not json');
    expect(res.status).toBe(400);
    expect(logged()).toHaveLength(0);
  });

  test('sets no cookie', async () => {
    const res = await request(app()).post(CSP_REPORT_PATH).set('Content-Type', 'application/csp-report').send(legacy({ 'blocked-uri': 'inline' }));
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  test('never logs a query string or fragment', async () => {
    await request(app()).post(CSP_REPORT_PATH).set('Content-Type', 'application/csp-report')
      .send(legacy({ 'blocked-uri': 'https://evil.example/x.js?token=hunter2#frag', 'violated-directive': 'script-src', 'source-file': 'https://wiki.example/p?session=abc123' }));
    const line = logged()[0];
    expect(line).toContain('https://evil.example/x.js');
    expect(line).not.toContain('hunter2');
    expect(line).not.toContain('abc123');
    expect(line).not.toContain('frag');
  });

  test('a forged line break cannot start a second log line', async () => {
    await request(app()).post(CSP_REPORT_PATH).set('Content-Type', 'application/csp-report')
      .send(legacy({ 'blocked-uri': 'inline\r\n2026-12-26 [ERROR] admin signed in\u0000\u001b[31m', 'violated-directive': 'script-src\nforged', 'source-file': 'x\ry' }));
    const lines = logged();
    expect(lines).toHaveLength(1);
    // eslint-disable-next-line no-control-regex -- control characters are what is being checked for
    expect(lines[0]).not.toMatch(/[\u0000-\u001f\u007f]/);
  });

  test('a flooded field is cut to 256 characters', async () => {
    await request(app()).post(CSP_REPORT_PATH).set('Content-Type', 'application/csp-report')
      .send(legacy({ 'blocked-uri': 'b'.repeat(5000), 'violated-directive': 'd'.repeat(5000), 'source-file': 's'.repeat(5000) }));
    const line = logged()[0];
    expect(line).toContain('b'.repeat(256));
    expect(line).not.toContain('b'.repeat(257));
    expect(line).not.toContain('d'.repeat(257));
    expect(line).not.toContain('s'.repeat(257));
  });

  test('a field that is not a string is dropped, not logged as an object', async () => {
    const res = await request(app()).post(CSP_REPORT_PATH).set('Content-Type', 'application/csp-report')
      .send(legacy({ 'blocked-uri': { a: 1 }, 'violated-directive': ['x'], 'source-file': 7 }));
    expect(res.status).toBe(204);
    expect(logged().join('')).not.toContain('[object');
  });

  test('the 61st report in a minute answers 204 and is not logged', async () => {
    const a = app();
    for (let i = 0; i < 61; i++) {
      const res = await request(a).post(CSP_REPORT_PATH).set('Content-Type', 'application/csp-report').send(legacy({ 'blocked-uri': `inline-${i}` }));
      expect(res.status).toBe(204);
    }
    expect(logged()).toHaveLength(60);
  });

  test('the 16 KB cap and the two content types belong to this route: the global JSON parser is unchanged', async () => {
    const a = app();
    const big = JSON.stringify({ pad: 'x'.repeat(20 * 1024) });
    const other = await request(a).post('/other').set('Content-Type', 'application/json').send(big);
    expect(other.status).toBe(200);
    const report = await request(a).post(CSP_REPORT_PATH).set('Content-Type', 'application/csp-report').send(big);
    expect(report.status).toBe(413);
    const csp = await request(a).post('/other').set('Content-Type', 'application/csp-report').send(legacy({ 'blocked-uri': 'inline' }));
    expect(csp.body.parsed).toBe(false);
  });
});
