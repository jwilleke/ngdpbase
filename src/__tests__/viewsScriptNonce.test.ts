/**
 * Every inline script in the views carries the response's nonce (#1703).
 *
 * A strict script-src (#1705) allows an inline script only when it carries
 * the nonce of the response it came in, so one without it stops running the
 * day the policy is enforced. This fails such a script now, in core `views/`
 * and every bundled add-on's `views/`. A script loaded from a file (`src=`)
 * and a data block (`type="application/json"`, `application/ld+json`) are
 * not run as inline code and need no nonce.
 *
 * Add-on views follow the whole contract (#1706): besides the nonce, no
 * inline event handler and no `javascript:` URL, which no nonce can allow.
 * Core views get those two checks when #1704 has moved their handlers to
 * listeners; until then each view it has moved is listed in MIGRATED_CORE_VIEWS
 * and held to them, and the rest are held to the nonce only.
 */

import fs from 'fs';
import path from 'path';
import { newCspNonce } from '../utils/securityHeaders';
import { NONCE, scriptsWithoutNonce, inlineHandlers, javascriptUrls } from './__fixtures__/viewCspContract';

const ROOT = path.resolve(__dirname, '../..');

function templatesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : templatesUnder(full);
    return entry.name.endsWith('.ejs') ? [full] : [];
  });
}

const addonViewDirs = fs.readdirSync(path.join(ROOT, 'addons'), { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => path.join(ROOT, 'addons', d.name, 'views'));

const addonTemplates = addonViewDirs.flatMap(templatesUnder);
const templates = [...templatesUnder(path.join(ROOT, 'views')), ...addonTemplates];

/**
 * Core views whose inline handlers #1704 has moved to delegated listeners.
 * Each slice adds its views here; when every core view is on the list, core
 * views are checked like add-on views and this list goes.
 */
const MIGRATED_CORE_VIEWS = [
  // slice 1: confirm before submit, now public/js/confirm-submit.js
  '_approved-apps', '_delegations', '_proxy-grants', '_shared-link-actions', 'admin-interwiki', 'admin-addons', 'my-shares',
  // slice 2: the header's buttons and menu items, now public/js/header-actions.js
  'header',
  // slice 3: the admin dashboard, audit log and required-pages screens (public/js/admin-actions.js), and the
  // reset, shared-folder and my-list confirms (confirm-submit.js)
  'admin-required-pages', 'admin-dashboard', 'admin-audit', 'admin-configuration', 'admin-shared-folders', 'my-list',
  // slice 4: the editor and media screens (header-actions.js), and the asset picker's result buttons
  '_basicEditor', '_asset-picker', 'media-item', 'files', 'shared-folder', 'media-keyword', 'media-search', 'media-year',
  '_media-card', 'share-album',
  // step 5: the admin screens (organizations, users, calendar, convert, diff, attachments, logs)
  'admin-organizations', 'admin-users', 'admin-calendar', 'admin-convert', 'admin-diff', 'admin-attachments', 'admin-logs'
].map((name) => path.join(ROOT, 'views', `${name}.ejs`));

describe('inline scripts carry the response nonce (#1703)', () => {
  test('the guard finds a script without it, and passes one with it or a data block', () => {
    expect(scriptsWithoutNonce('<script>run()</script>')).toEqual(['<script>']);
    expect(scriptsWithoutNonce('<script type="module">run()</script>')).toEqual(['<script type="module">']);
    expect(scriptsWithoutNonce(`<script ${NONCE}>run()</script>`)).toEqual([]);
    expect(scriptsWithoutNonce('<script src="/js/a.js"></script>')).toEqual([]);
    expect(scriptsWithoutNonce('<script type="application/json" id="d">{}</script>')).toEqual([]);
  });

  test('there are templates with inline scripts to check', () => {
    const withInline = templates.filter((f) => fs.readFileSync(f, 'utf8').includes(NONCE));
    expect(withInline.length).toBeGreaterThan(30);
  });

  test.each(templates.map((f) => [path.relative(ROOT, f), f]))('%s', (_name, file) => {
    expect(scriptsWithoutNonce(fs.readFileSync(file, 'utf8'))).toEqual([]);
  });

  test('each response gets its own unpredictable nonce', () => {
    const seen = new Set(Array.from({ length: 50 }, () => newCspNonce()));
    expect(seen.size).toBe(50);
    for (const nonce of seen) expect(Buffer.from(nonce, 'base64')).toHaveLength(16);
  });
});

describe('add-on views have no inline handler or javascript: URL (#1706)', () => {
  test('the guard finds a handler in markup or in a script-built string, and a javascript: URL', () => {
    expect(inlineHandlers('<button onclick="go()">')).toEqual(['onclick=']);
    expect(inlineHandlers('<form method="post" onsubmit = "return confirm(1)">')).toEqual(['onsubmit=']);
    expect(inlineHandlers('html += \'<input oninput="set(\' + i + \')">\';')).toEqual(['oninput=']);
    expect(javascriptUrls('<a href="javascript:void(0)">')).toEqual(['href="javascript:']);
  });

  test('and passes delegated listeners and data attributes', () => {
    const compliant = `<button data-action="remove" data-confirm="Sure?">x</button>
<script ${NONCE}>
  document.addEventListener('click', (e) => { if (e.target.closest('[data-action]')) run(); });
  window.onload = init;
</script>`;
    expect(inlineHandlers(compliant)).toEqual([]);
    expect(javascriptUrls(compliant)).toEqual([]);
    expect(scriptsWithoutNonce(compliant)).toEqual([]);
  });

  test('a script variable or property named on…, set to a value, is not a handler; a quoted or templated one still is', () => {
    expect(inlineHandlers('var one = chosen;')).toEqual([]);
    expect(inlineHandlers('  onProgress = null;')).toEqual([]);
    expect(inlineHandlers('<button onclick="go()">')).toEqual(['onclick=']);
    expect(inlineHandlers("<button onclick='go()'>")).toEqual(['onclick=']);
    expect(inlineHandlers('<button onclick=<%= action %>>')).toEqual(['onclick=']);
    expect(inlineHandlers('html += \'<input oninput=\\"set(1)\\">\';')).toEqual(['oninput=']);
  });

  test('there are add-on views to check', () => {
    expect(addonTemplates.length).toBeGreaterThan(10);
  });

  test.each(addonTemplates.map((f) => [path.relative(ROOT, f), f]))('%s', (_name, file) => {
    const source = fs.readFileSync(file, 'utf8');
    expect(inlineHandlers(source)).toEqual([]);
    expect(javascriptUrls(source)).toEqual([]);
  });
});

describe('core views moved off inline handlers keep none (#1704)', () => {
  test.each(MIGRATED_CORE_VIEWS.map((f) => [path.relative(ROOT, f), f]))('%s', (_name, file) => {
    const source = fs.readFileSync(file, 'utf8');
    expect(inlineHandlers(source)).toEqual([]);
    expect(javascriptUrls(source)).toEqual([]);
  });
});
