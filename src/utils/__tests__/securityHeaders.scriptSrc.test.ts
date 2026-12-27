/**
 * #1705, first step: a script policy sent as report-only beside the base
 * policy. It reports what a nonce-based `script-src` would block and blocks
 * nothing; there is no enforce value yet.
 */
import {
  CSP_POLICY,
  scriptSrcModeOf,
  securityHeaders,
  securityHeadersFromConfig
} from '../securityHeaders';

const NONCE = 'abc123+/xyz==';
const REPORT_ONLY = 'Content-Security-Policy-Report-Only';

/** A configuration reader that answers from a map and falls back to the caller's default. */
const config = (values: Record<string, unknown>) => ({
  getProperty: (key: string, fallback: unknown): unknown => (key in values ? values[key] : fallback)
});

describe('script policy, report-only (#1705)', () => {
  test('csp-mode report-only with the script policy on sends both policies, the base one unchanged', () => {
    const h = securityHeaders('report-only', { mode: 'report-only', nonce: NONCE });
    const policies = h[REPORT_ONLY].split(', ');
    expect(policies).toHaveLength(2);
    expect(policies[0]).toBe(CSP_POLICY);
    expect(policies[1]).toContain(`script-src 'self' 'nonce-${NONCE}'`);
    expect(h['Content-Security-Policy']).toBeUndefined();
  });

  test('the script policy names this response nonce, the three CDN origins and the report address', () => {
    const script = securityHeaders('report-only', { mode: 'report-only', nonce: NONCE })[REPORT_ONLY].split(', ')[1];
    expect(script).toContain('https://cdn.jsdelivr.net');
    expect(script).toContain('https://cdnjs.cloudflare.com');
    expect(script).toContain('https://code.jquery.com');
    expect(script).toContain('report-uri /csp-report');
    expect(script).not.toContain('unsafe-inline');
  });

  test('csp-mode enforce keeps the base policy enforced and puts the script policy in the report-only header alone', () => {
    const h = securityHeaders('enforce', { mode: 'report-only', nonce: NONCE });
    expect(h['Content-Security-Policy']).toBe(CSP_POLICY);
    expect(h['Content-Security-Policy']).not.toContain('script-src');
    expect(h[REPORT_ONLY]).toContain("script-src 'self'");
    expect(h[REPORT_ONLY]).not.toContain('object-src');
  });

  test('csp-mode off means off: the script policy is not sent either', () => {
    expect(securityHeaders('off', { mode: 'report-only', nonce: NONCE })).toEqual({});
  });

  test('script-src-mode off sends exactly what it sent before, in every csp-mode', () => {
    for (const mode of ['report-only', 'enforce', 'off'] as const) {
      expect(securityHeaders(mode, { mode: 'off', nonce: NONCE })).toEqual(securityHeaders(mode));
    }
  });

  test('a policy is never enforced for scripts, whatever the modes', () => {
    for (const mode of ['report-only', 'enforce', 'off'] as const) {
      expect(securityHeaders(mode, { mode: 'report-only', nonce: NONCE })['Content-Security-Policy'] ?? '').not.toContain('script-src');
    }
  });

  test('script-src-mode reads off and report-only; an unrecognised value, enforce included, is report-only', () => {
    expect(scriptSrcModeOf('off')).toBe('off');
    expect(scriptSrcModeOf('report-only')).toBe('report-only');
    expect(scriptSrcModeOf('enforce')).toBe('report-only');
    expect(scriptSrcModeOf(undefined)).toBe('report-only');
  });
});

describe('headers read from configuration (#1705)', () => {
  test('the shipped defaults send the base policy and the script policy together', () => {
    const h = securityHeadersFromConfig(config({}), NONCE);
    expect(h[REPORT_ONLY].split(', ')).toHaveLength(2);
  });

  test('before the engine is up (no configuration) the defaults apply', () => {
    expect(securityHeadersFromConfig(undefined, NONCE)[REPORT_ONLY].split(', ')).toHaveLength(2);
  });

  test('ngdpbase.security.headers.csp-mode off silences everything', () => {
    expect(securityHeadersFromConfig(config({ 'ngdpbase.security.headers.csp-mode': 'off' }), NONCE)).toEqual({});
  });

  test('ngdpbase.security.headers.script-src-mode off removes only the script policy', () => {
    const h = securityHeadersFromConfig(config({ 'ngdpbase.security.headers.script-src-mode': 'off' }), NONCE);
    expect(h[REPORT_ONLY]).toBe(CSP_POLICY);
  });
});
