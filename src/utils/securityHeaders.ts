/**
 * Browser security headers (#1488).
 *
 * Every response carries:
 *
 * - `X-Content-Type-Options: nosniff` — a browser does not guess a
 *   content type, so an uploaded file served as text is not run as script.
 * - `Referrer-Policy: strict-origin-when-cross-origin` — a page's path and
 *   query (which can name a private page or a search) do not leak to other
 *   sites; they get the origin only.
 * - A Content-Security-Policy limited to what the app can honour today:
 *   `object-src 'none'` (no plugins), `base-uri 'self'` (an injected
 *   `<base>` cannot repoint relative URLs), `frame-ancestors 'self'` (the
 *   site cannot be framed by another, which stops clickjacking) and
 *   `form-action 'self'` (a form cannot post to another origin).
 *
 * The enforced policy deliberately has no `script-src`. The views still rely
 * on inline `<script>` blocks and inline event handlers, so a script policy
 * that did not allow them would break the app, and one that allowed them
 * would not stop script injection. The strict, nonce-based script policy is
 * its own piece of work (#1489). Its first step (#1705) sends one as a
 * second, report-only policy: the browser reports what it would block to
 * `/csp-report` and blocks nothing. `ngdpbase.security.headers.script-src-mode`
 * (`report-only` by default, or `off`) turns it on and off; there is no
 * enforce value yet, and `csp-mode` `off` silences it too.
 *
 * `ngdpbase.security.headers.csp-mode` decides how the policy is sent:
 * `report-only` (the shipped default: the browser reports what the policy
 * would block and blocks nothing), `enforce` (sent as
 * `Content-Security-Policy`, with `X-Frame-Options: SAMEORIGIN` for older
 * browsers), or `off`. The two plain headers are sent in every mode but off.
 */

import { randomBytes } from 'node:crypto';

export type CspMode = 'report-only' | 'enforce' | 'off';

export const CSP_POLICY = "object-src 'none'; base-uri 'self'; frame-ancestors 'self'; form-action 'self'";

export type ScriptSrcMode = 'report-only' | 'off';

/** Where a browser posts what the script policy would have blocked (#1705). */
export const CSP_REPORT_PATH = '/csp-report';

/** The CDN origins the views and add-ons load scripts from today (#1705). */
const SCRIPT_CDNS = 'https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://code.jquery.com';

/** The report-only script policy for one response, allowing its nonce (#1705). */
function scriptPolicy(nonce: string): string {
  return `script-src 'self' 'nonce-${nonce}' ${SCRIPT_CDNS}; report-uri ${CSP_REPORT_PATH}`;
}

/** A configured value read as a mode; anything unrecognised is report-only. */
export function cspModeOf(value: unknown): CspMode {
  return value === 'enforce' || value === 'off' ? value : 'report-only';
}

/** A configured script-src-mode; only `off` turns it off, and nothing reads as enforce (#1705). */
export function scriptSrcModeOf(value: unknown): ScriptSrcMode {
  return value === 'off' ? 'off' : 'report-only';
}

/**
 * The headers a response carries in `mode`. With `script` in report-only the
 * script policy rides in `Content-Security-Policy-Report-Only`: joined with a
 * comma after the base policy when that header is already there (each policy is
 * evaluated alone), by itself when the base policy is enforced. It is never in
 * `Content-Security-Policy`, and `mode` `off` sends nothing.
 */
export function securityHeaders(mode: CspMode, script?: { mode: ScriptSrcMode; nonce: string }): Record<string, string> {
  if (mode === 'off') return {};
  const headers: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin'
  };
  if (mode === 'enforce') {
    headers['Content-Security-Policy'] = CSP_POLICY;
    headers['X-Frame-Options'] = 'SAMEORIGIN';
  } else {
    headers['Content-Security-Policy-Report-Only'] = CSP_POLICY;
  }
  if (script?.mode === 'report-only') {
    const existing = headers['Content-Security-Policy-Report-Only'];
    const policy = scriptPolicy(script.nonce);
    headers['Content-Security-Policy-Report-Only'] = existing ? `${existing}, ${policy}` : policy;
  }
  return headers;
}

/** The headers for one response, with both modes read from configuration (`undefined` before it is up). */
export function securityHeadersFromConfig(
  config: { getProperty(key: string, fallback: unknown): unknown } | undefined,
  nonce: string
): Record<string, string> {
  const mode = cspModeOf(config?.getProperty('ngdpbase.security.headers.csp-mode', 'report-only'));
  const scriptMode = scriptSrcModeOf(config?.getProperty('ngdpbase.security.headers.script-src-mode', 'report-only'));
  return securityHeaders(mode, { mode: scriptMode, nonce });
}

/**
 * Headers for serving a file someone uploaded (#1624). `sandbox` lets the
 * browser display it — an SVG still draws and animates, an HTML file still
 * renders — but no script inside it runs and it gets a unique origin, so it
 * cannot act as the site. PDF is the exception: Chrome refuses to open a PDF
 * in a sandboxed document, and its viewer does not run in the site's origin.
 */
export function untrustedFileHeaders(contentType: string): Record<string, string> {
  return contentType.toLowerCase().startsWith('application/pdf') ? {} : { 'Content-Security-Policy': 'sandbox' };
}

/**
 * #719: Chrome (and most non-Safari browsers) won't decode
 * `video/quicktime` and falls back to download. The vast majority of
 * .mov files from phones/cameras are H.264/AAC inside a QuickTime
 * container — relabeling them as `video/mp4` lets Chrome play them
 * inline. Bitstream is identical; only the MIME differs. Files that
 * are genuinely incompatible (ProRes, etc.) will show a player error
 * rather than download — same end state but a less surprising path.
 */
export function playableContentType(mimeType: string, fileName: string): string {
  return (mimeType === 'video/quicktime' || /\.mov$/i.test(fileName))
    ? 'video/mp4'
    : mimeType;
}

/**
 * How a vault file is served (#2061): inline, so a picture on a private page
 * still shows, unless it is marked a download (an import's kept original):
 * then always `attachment` with `nosniff`, whatever the site's header mode,
 * so a kept file never runs as a page. The name is made safe for the header.
 */
export function vaultFileDisposition(fileName: string, download: boolean): Record<string, string> {
  // A header value Node accepts holds only printable ASCII or Latin-1: the plain `filename` says `_` for a
  // quote, a backslash or any character outside printable ASCII, and a name with one of the latter also gets
  // `filename*` (RFC 6266), which carries the real name percent-encoded. A lone surrogate becomes U+FFFD.
  const name = fileName.replace(/["\\]|[^\x20-\x7e]/gu, '_');
  const exact = /[^\x20-\x7e]/u.test(fileName)
    ? `; filename*=UTF-8''${encodeURIComponent(fileName.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '\ufffd')).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`
    : '';
  return download
    ? { 'Content-Disposition': `attachment; filename="${name}"${exact}`, 'X-Content-Type-Options': 'nosniff' }
    : { 'Content-Disposition': `inline; filename="${name}"${exact}` };
}

/**
 * A fresh nonce for one response's inline scripts (#1703): 128 random bits,
 * base64, as CSP's `'nonce-…'` source expects. Never reused: a nonce an
 * attacker can predict or replay is no nonce.
 */
export function newCspNonce(): string {
  return randomBytes(16).toString('base64');
}

