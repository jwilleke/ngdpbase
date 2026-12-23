/**
 * CSRF token helpers for client-side fetch (#663).
 *
 * The token is rendered into <meta name="csrf-token" content="..."> by
 * views/header.ejs. State-changing requests (POST/PUT/DELETE/PATCH) must
 * present it as the X-CSRF-Token header or as `_csrf` in the request body.
 *
 * Use `csrfFetch()` instead of `fetch()` for any state-changing same-origin
 * call — it auto-injects the header. Read-only calls (GET/HEAD) can keep
 * using plain `fetch()`.
 *
 * A page sent to a visitor with no session cookie has an empty meta tag
 * (#2993), so the first write asks GET /csrf-token for one.
 */
(function () {
  'use strict';

  function getCsrfToken() {
    const meta = document.querySelector('meta[name="csrf-token"]');
    return (meta && meta.getAttribute('content')) || '';
  }

  var tokenRequest = null;

  /** The page's token, or one asked from the server and kept in the meta tag. */
  function ensureCsrfToken() {
    const known = getCsrfToken();
    if (known) return Promise.resolve(known);
    if (!tokenRequest) {
      tokenRequest = fetch('/csrf-token', { credentials: 'same-origin', headers: { Accept: 'application/json' } })
        .then(function (r) { return r.json(); })
        .then(function (data) {
          const token = (data && data.token) || '';
          const meta = document.querySelector('meta[name="csrf-token"]');
          if (token && meta) meta.setAttribute('content', token);
          return token;
        })
        .catch(function () { return ''; })
        .then(function (token) { if (!token) tokenRequest = null; return token; });
    }
    return tokenRequest;
  }

  /**
   * fetch() wrapper that injects the X-CSRF-Token header for non-safe
   * methods. Safe-method calls pass straight through. Existing headers in
   * the caller's options are preserved.
   *
   * @param {RequestInfo} input - same as fetch()
   * @param {RequestInit} [init] - same as fetch()
   * @returns {Promise<Response>}
   */
  function csrfFetch(input, init) {
    const opts = init || {};
    const method = (opts.method || 'GET').toUpperCase();
    const safe = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
    if (safe) {
      return fetch(input, opts);
    }
    const headers = new Headers(opts.headers || {});
    return (headers.has('X-CSRF-Token') ? Promise.resolve('') : ensureCsrfToken()).then(function (token) {
      if (!headers.has('X-CSRF-Token')) {
        headers.set('X-CSRF-Token', token);
      }
      return fetch(input, Object.assign({}, opts, { headers: headers }));
    });
  }

  /**
   * Step-up (#1525): a route that needs a fresh sign-in answers JSON with
   * `reauth`, the way to the prompt (which returns to the page after). Call
   * this on every parsed JSON answer from a step-up-gated route; when it
   * returns true the page is already on its way to the prompt, so stop.
   * Only a same-site path is followed.
   *
   * `beforeLeaving`, when given, runs just before the page goes, and only then:
   * where a page keeps what was typed (reauth-draft.js, #2445).
   *
   * @param {{reauth?: unknown}|null|undefined} data - the parsed JSON answer
   * @param {() => void} [beforeLeaving] - runs when the page is about to leave
   * @returns {boolean} true when the page is being sent to the prompt
   */
  function followReauth(data, beforeLeaving) {
    const to = data && data.reauth;
    if (typeof to !== 'string' || /[\t\n\r]/.test(to) || !/^\/(?![\/\\\t\n\r])/.test(to)) return false;
    if (typeof beforeLeaving === 'function') beforeLeaving();
    window.location.href = to;
    return true;
  }

  window.followReauth = followReauth;
  window.getCsrfToken = getCsrfToken;
  window.csrfFetch = csrfFetch;
})();
