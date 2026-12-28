import { expect } from '@playwright/test';
import fs from 'fs';
import path from 'path';

/**
 * Common test helpers for E2E tests
 */

/**
 * Prefix applied to every wiki page created by E2E tests.
 * Makes test-created pages easy to identify and bulk-delete.
 */
const TEST_PAGE_PREFIX = 'NGDPBASE-test';

/**
 * Delete a wiki page via the HTTP delete route (requires admin auth).
 *
 * Hardened for #724: a cleanup failure MUST fail loudly, never be silently
 * swallowed. The old `console.warn` path let test pages accumulate unnoticed
 * in live storage for weeks (187 stale `NGDPBASE-test-*` pages were found in
 * jimstest on 2026-05-16, from pre-fix runs whose 403s were swallowed).
 *
 * Throws if the CSRF token can't be obtained, the delete returns an
 * unexpected status, or the page still resolves afterward.
 * @param {import('@playwright/test').Page} page
 * @param {string} pageName
 */
async function deletePage(page, pageName) {
  // CSRF middleware (#663) requires the X-CSRF-Token header on state-changing
  // requests. Fetch /login (a stable page with the meta tag) to grab the
  // session token via page.request — this preserves the cookie jar that
  // page.request.post will use a moment later. We don't navigate the page
  // itself because afterAll cleanup helpers often run on freshly-opened
  // pages still at about:blank.
  let csrfToken = '';
  try {
    const tokenRes = await page.request.get('/login');
    const html = await tokenRes.text();
    const match = html.match(/<meta name="csrf-token" content="([^"]+)"/);
    if (match) csrfToken = match[1];
  } catch {
    // fall through — empty token is treated as a hard failure below
  }
  // An empty token guarantees a 403 the route rejects; that exact path
  // (token silently absent) was the original #724 root cause. Fail now
  // instead of POSTing a request that will be swallowed as "acceptable".
  if (!csrfToken) {
    throw new Error(`[helpers] deletePage("${pageName}"): could not obtain CSRF token from /login`);
  }

  const response = await page.request.post(`/delete/${encodeURIComponent(pageName)}`, {
    headers: { Accept: 'application/json', 'X-CSRF-Token': csrfToken }
  });
  const status = response.status();
  // 200 = deleted, 404 = already gone. Anything else (403/500/…) is a real
  // failure — escalate instead of the old console.warn that hid it.
  if (status !== 200 && status !== 404) {
    throw new Error(`[helpers] deletePage("${pageName}"): unexpected delete status ${status}`);
  }

  // Source of truth: the page must actually be gone. A non-existent page
  // returns 404 from /view/<name> (verified); anything else means the
  // delete did not take effect and the page would silently linger.
  const verify = await page.request.get(`/view/${encodeURIComponent(pageName)}`);
  if (verify.status() !== 404) {
    throw new Error(
      `[helpers] deletePage("${pageName}"): page still resolves after delete ` +
        `(delete status ${status}, /view status ${verify.status()})`
    );
  }

  // #947: a delete is now a soft delete — the page file and its full version
  // history are retained for the retention window (30 days by default). That
  // is right for real content and wrong for test fixtures: without this step
  // every E2E run would leave tombstones and version directories behind for a
  // month, which is #724's "187 stale NGDPBASE-test-* pages" all over again,
  // just one level down where nobody would look for it.
  //
  // Purge only what THIS helper just deleted, matched by exact title. Never a
  // blanket "purge everything in the trash" — that would destroy real deleted
  // pages on whatever instance the suite happens to run against.
  await purgeDeletedPage(page, pageName, csrfToken);
}

/**
 * Permanently remove a soft-deleted test page and its versions (#947).
 *
 * Best-effort by design: the page is already gone from every user-visible
 * surface by the time this runs, so a purge failure is a storage-hygiene
 * problem, not a correctness one, and must not fail an otherwise-passing test.
 * A provider without soft delete answers 501 and this is a no-op.
 *
 * @param {import('@playwright/test').Page} page
 * @param {string} pageName - Exact title of the page just deleted
 * @param {string} csrfToken - Token already obtained by the caller
 */
async function purgeDeletedPage(page, pageName, csrfToken) {
  try {
    const listRes = await page.request.get('/api/admin/deleted-pages');
    if (listRes.status() !== 200) return;

    const body = await listRes.json();
    const match = (body.pages || []).find((p) => p.title === pageName);
    if (!match) return;

    await page.request.delete(`/api/admin/deleted-pages/${encodeURIComponent(match.uuid)}`, {
      headers: { Accept: 'application/json', 'X-CSRF-Token': csrfToken }
    });
  } catch {
    // Storage hygiene only — never break a test run over it.
  }
}

/**
 * Delete many pages, attempting every one before surfacing failures.
 * Use in afterAll cleanup so a single failure can't suppress the rest of
 * the batch (which would leave even more pages lingering).
 * @param {import('@playwright/test').Page} page
 * @param {string[]} pageNames
 */
async function deletePages(page, pageNames) {
  const failures = [];
  for (const name of pageNames) {
    try {
      await deletePage(page, name);
    } catch (err) {
      failures.push(err instanceof Error ? err.message : String(err));
    }
  }
  if (failures.length > 0) {
    throw new Error(
      `[helpers] deletePages: ${failures.length}/${pageNames.length} cleanup(s) failed:\n` +
        failures.join('\n')
    );
  }
}

/**
 * Wait for the server to finish initialization (stop returning 503 maintenance page).
 * Call this once before running tests (e.g., in auth.setup.js).
 * @param {import('@playwright/test').Page} page
 * @param {object} [options]
 * @param {number} [options.timeout=120000] - Max time to wait in ms
 * @param {number} [options.interval=2000] - Poll interval in ms
 */
async function waitForServerReady(page, { timeout = 120000, interval = 2000 } = {}) {
  const baseURL = page.context()._options?.baseURL || 'http://localhost:3000';
  const start = Date.now();

  while (Date.now() - start < timeout) {
    const response = await page.goto('/login', { waitUntil: 'domcontentloaded' });
    if (response && response.status() !== 503) {
      return;
    }
    await page.waitForTimeout(interval);
  }

  throw new Error(`Server did not become ready within ${timeout}ms (still returning 503)`);
}

/**
 * Wait for page to be fully loaded
 * @param {import('@playwright/test').Page} page
 */
async function waitForPageReady(page) {
  // networkidle never fires when persistent polling connections are open (#460)
  await page.waitForLoadState('domcontentloaded');
}

/**
 * Create a new wiki page
 * @param {import('@playwright/test').Page} page
 * @param {string} title - Page title
 * @param {string} content - Page content in markdown
 */
async function createPage(page, title, content) {
  await page.goto('/edit?new=true');
  await page.fill('input[name="title"], #title', title);
  await page.fill('textarea[name="content"], #content, .editor-content', content);
  await page.click('button[type="submit"], button:has-text("Save")');
  await waitForPageReady(page);
  await markTestArtifact(page, title);
}

/**
 * #1355: mark a page this test created as `test-artifact` — "made by a test,
 * safe to delete". System keywords are server-owned (no form or ingest body can
 * set them), so tests stamp the marker through the admin-only
 * POST /api/page/:identifier/test-artifact right after creating a page. A
 * leftover from a failed teardown can then be found and cleared by keyword.
 *
 * Accepts a Page or an APIRequestContext signed in as an admin. Throws on
 * anything but success: an unmarked test page is the thing this prevents.
 * @param {import('@playwright/test').Page | import('@playwright/test').APIRequestContext} target
 * @param {string} pageName - Title, uuid or slug
 */
async function markTestArtifact(target, pageName) {
  const request = 'request' in target ? target.request : target;
  const html = await (await request.get('/login')).text();
  const csrfToken = (html.match(/<meta name="csrf-token" content="([^"]+)"/) ?? [])[1];
  if (!csrfToken) {
    throw new Error(`[helpers] markTestArtifact("${pageName}"): could not obtain CSRF token from /login`);
  }
  const res = await request.post(`/api/page/${encodeURIComponent(pageName)}/test-artifact`, {
    headers: { Accept: 'application/json', 'X-CSRF-Token': csrfToken }
  });
  if (res.status() !== 200) {
    throw new Error(`[helpers] markTestArtifact("${pageName}"): status ${res.status()} ${await res.text()}`);
  }
}

/**
 * Navigate to a wiki page by name
 * @param {import('@playwright/test').Page} page
 * @param {string} pageName
 */
async function navigateToPage(page, pageName) {
  await page.goto(`/view/${encodeURIComponent(pageName)}`);
  await waitForPageReady(page);
}

/**
 * Perform a search
 * @param {import('@playwright/test').Page} page
 * @param {string} query
 */
async function performSearch(page, query) {
  // Find search input - could be in header or dedicated search page
  const searchInput = page.locator('input[type="search"], input[name="q"], #search-input, .search-input');

  if (await searchInput.count() === 0) {
    // Navigate to search page if no search input visible
    await page.goto('/search');
  }

  await searchInput.first().fill(query);
  await searchInput.first().press('Enter');
  await waitForPageReady(page);
}

/**
 * Get flash/notification messages from page
 * @param {import('@playwright/test').Page} page
 */
async function getNotifications(page) {
  const notifications = page.locator('.flash, .notification, .alert, .message');
  const texts = [];
  const count = await notifications.count();
  for (let i = 0; i < count; i++) {
    texts.push(await notifications.nth(i).textContent());
  }
  return texts;
}

/**
 * Check if element with text exists
 * @param {import('@playwright/test').Page} page
 * @param {string} text
 */
async function hasText(page, text) {
  const element = page.locator(`text=${text}`);
  return (await element.count()) > 0;
}

/**
 * Create a page carrying plugin markup.
 *
 * Not `helpers.createPage`: that one posts to `/edit?new=true` and fills
 * `#title`, neither of which the create flow uses any more — `pages.spec.ts`
 * hand-rolls `/create` with `#pageName` for the same reason.
 */
async function createPluginPage(page, name: string, content: string): Promise<void> {
  await page.goto('/create');
  await page.waitForLoadState('domcontentloaded');

  const nameInput = page.locator('#pageName, input[name="pageName"]').first();
  await nameInput.waitFor({ state: 'visible', timeout: 10000 });
  await nameInput.fill(name);

  const createButton = page
    .locator('button:has-text("Create Page"), form[action="/create"] button[type="submit"]')
    .first();
  await createButton.click();
  await page.waitForLoadState('domcontentloaded');

  // Land in the editor. Reached directly rather than by asserting where create
  // redirected, so this also works when the page already exists from an earlier
  // run that failed before its cleanup.
  await page.goto(`/edit/${encodeURIComponent(name)}`);
  await page.waitForLoadState('domcontentloaded');
  const editor = page.locator('textarea[name="content"], #content, textarea').first();
  await editor.waitFor({ state: 'visible', timeout: 10000 });
  await editor.fill(content);

  // Save posts to /save/{name} and redirects on to /view/{name}. Waiting for
  // the /view/ URL races that redirect, so wait for the navigation to settle
  // and then go to the view explicitly.
  const save = page.locator('button[type="submit"]:has-text("Save"), button:has-text("Save")').first();
  await save.click();
  await page.waitForLoadState('domcontentloaded');
  await page.goto(`/view/${encodeURIComponent(name)}`);
  await markTestArtifact(page, name);
}

/**
 * The origin the instance actually serves (after its redirects). An instance
 * whose base URL is https answers plain-http requests with 308, so a request
 * sent with `maxRedirects: 0` to the configured baseURL reads that redirect
 * instead of the answer. Prefix such requests with this origin.
 */
async function instanceOrigin(page: import('@playwright/test').Page): Promise<string> {
  const res = await page.request.get('/health/liveness');
  return new URL(res.url()).origin;
}

/** The name `auth.setup.ts` gives the passkey it enrols on a virtual authenticator (#448). */
const E2E_PASSKEY_LABEL = 'e2e-virtual';

/**
 * Remove every passkey named {@link E2E_PASSKEY_LABEL} from the signed-in
 * account, with the Remove form of each row on /profile. `auth.setup.ts`
 * clears a crashed run's leftovers with it before it enrols; the global
 * teardown removes this run's at the end (#3204). Matched on the label
 * input's value, not the cell text, since passkeys can be renamed (#1591).
 * Returns how many were removed, and the status and Location of each removal
 * the server did not make (a stale sign-in is sent to step-up first).
 *
 * #3268: with `tolerateStepUp`, a removal answered 302 to the `/auth/reauth`
 * path is counted in `skipped`, not `refused`. Only a later setup in the run
 * (`setup-fresh-*`) sets it: its fresh password sign-in cannot step up, and the
 * first setup, which has nothing stale to remove on a clean instance, must
 * still fail on a refusal so leftovers never pile up unseen. Any other status,
 * or a 302 to another path, is refused as before.
 */
async function removeE2EPasskeys(
  request: import('@playwright/test').APIRequestContext,
  origin: string,
  opts: { tolerateStepUp?: boolean } = {}
): Promise<{ removed: number; refused: string[]; skipped: number }> {
  const html = await (await request.get(`${origin}/profile`)).text();
  const csrfToken = (html.match(/<meta name="csrf-token" content="([^"]+)"/) ?? [])[1];
  if (!csrfToken) throw new Error('[helpers] removeE2EPasskeys: could not obtain a CSRF token from /profile');
  const ids = html.split('<tr')
    .filter((row) => new RegExp(`<input[^>]*name="label"[^>]*value="${E2E_PASSKEY_LABEL}"`).test(row))
    .map((row) => (row.match(/action="\/profile\/credentials\/([^"]+)\/remove"/) ?? [])[1])
    .filter((id): id is string => Boolean(id));
  let removed = 0;
  let skipped = 0;
  const refused: string[] = [];
  for (const id of ids) {
    const res = await request.post(`${origin}/profile/credentials/${id}/remove`, {
      headers: { 'X-CSRF-Token': csrfToken },
      form: { _csrf: csrfToken },
      maxRedirects: 0
    });
    const location = res.headers()['location'] ?? '';
    if (location.startsWith('/profile?success=')) removed++;
    else if (opts.tolerateStepUp && res.status() === 302 && locationPath(location, origin) === '/auth/reauth') skipped++;
    else refused.push(`${res.status()} ${location || '(no Location)'}`);
  }
  return { removed, refused, skipped };
}

/** The path of a redirect's Location (relative or absolute), or undefined when it is not a URL. */
function locationPath(location: string, origin: string): string | undefined {
  try {
    return new URL(location, origin).pathname;
  } catch {
    return undefined;
  }
}

/**
 * #1603: a sign-in by an account that has not accepted the site's terms at
 * their current version lands on the consent prompt (`/consent`) and goes
 * nowhere else until it accepts. Accept there and continue to where the
 * sign-in was going. Returns whether it was asked.
 */
async function acceptTermsIfAsked(page: import('@playwright/test').Page): Promise<boolean> {
  if (new URL(page.url()).pathname !== '/consent') return false;
  await page.locator('#consent-accept').check();
  await Promise.all([
    page.waitForURL((url) => url.pathname !== '/consent', { timeout: 15000 }),
    page.getByRole('button', { name: 'Accept and continue' }).click()
  ]);
  await page.waitForLoadState('domcontentloaded');
  return true;
}

/**
 * Sign `page` in with a password at `/admin/login` (always the password form,
 * whatever else the instance offers), accepting the site's terms when asked
 * (#1603) unless `acceptTerms: false` (a spec about the prompt itself). The
 * one sign-in step for specs that sign in an account of their own.
 */
async function signInWithPassword(
  page: import('@playwright/test').Page,
  username: string,
  password: string,
  opts: { acceptTerms?: boolean } = {}
): Promise<void> {
  await page.goto('/admin/login');
  const form = page.locator('form:has(input[type="password"])');
  await form.locator('input:not([type="hidden"]):not([type="checkbox"]):not([type="password"])').first().fill(username);
  await form.locator('input[type="password"]').fill(password);
  await page.getByRole('button', { name: /login/i }).click();
  await page.waitForURL((url) => !url.pathname.endsWith('/login'), { timeout: 15000 });
  if (opts.acceptTerms !== false) await acceptTermsIfAsked(page);
}

/**
 * Create a private page through the create form, in the owner's default vault,
 * and save `body`; returns its private name (`vaults/{owner}/{vault}/{title}`).
 * The caller deletes it.
 */
async function createPrivatePage(page: import('@playwright/test').Page, title: string, body: string): Promise<string> {
  await page.goto('/create');
  await page.locator('#pageName, input[name="pageName"]').first().fill(title);
  // #3076: the Where does it go list replaces the Private box.
  await page.locator('#destination').selectOption('vault');
  // A private page opens at its vault address: /vaults/{owner}/{vault}/{title}/edit.
  await Promise.all([
    page.waitForURL(/\/vaults\/[^/]+\/[^/]+\/[^/]+\/edit$/, { timeout: 30000 }),
    page.locator('button:has-text("Create Page"), form[action="/create"] button[type="submit"]').first().click()
  ]);
  const name = new URL(page.url()).pathname.replace(/\/edit$/, '').slice(1).split('/').map(decodeURIComponent).join('/');
  expect(name).toMatch(/^vaults\//);
  const editor = page.locator('textarea#editorContent, textarea[name="content"], .CodeMirror textarea');
  await editor.first().waitFor({ state: 'visible', timeout: 15000 });
  await editor.first().fill(body);
  await Promise.all([
    page.waitForURL((u) => u.pathname.startsWith('/vaults/') && !u.pathname.endsWith('/edit'), { timeout: 30000 }),
    page.locator('button[type="submit"]:has-text("Save"), #saveButton').first().click()
  ]);
  return name;
}

/** The throwaway virtual credential of the run's passkey, kept for the later setups (#3268). Gitignored (`tests/e2e/.gitignore`). */
const PASSKEY_CARRY_FILE = './tests/e2e/.auth/passkey.json';

/** The part of a CDP session the passkey carry-over uses. */
interface CdpSender { send: (method: string, params: Record<string, unknown>) => Promise<unknown> }

/**
 * #3268: save what a virtual authenticator holds, so a later setup can sign in
 * with the run's passkey. Its private key lives only in that authenticator, and
 * a later password sign-in cannot enrol another passkey (step-up gated). Call it
 * after each passkey sign-in: the signature counter has moved. Returns how many
 * credentials were saved; none writes no file.
 */
async function saveCarriedPasskeys(cdp: CdpSender, authenticatorId: string, file: string = PASSKEY_CARRY_FILE): Promise<number> {
  const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId }) as { credentials: unknown[] };
  if (credentials.length === 0) return 0;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(credentials), { mode: 0o600 });
  return credentials.length;
}

/**
 * #3268: add the saved credentials to a virtual authenticator. Returns how many
 * were added; 0 when no file was saved (a run whose first setup did not enrol).
 */
async function loadCarriedPasskeys(cdp: CdpSender, authenticatorId: string, file: string = PASSKEY_CARRY_FILE): Promise<number> {
  if (!fs.existsSync(file)) return 0;
  let credentials: unknown;
  try {
    credentials = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    credentials = undefined;
  }
  if (!Array.isArray(credentials)) {
    throw new Error(`[helpers] ${file} is not a list of saved passkey credentials (a leftover of another run?). Delete it and run the E2E suite again from the first setup.`);
  }
  for (const credential of credentials) await cdp.send('WebAuthn.addCredential', { authenticatorId, credential });
  return credentials.length;
}

/** #3268: delete the saved credentials; quiet when there are none. */
function dropCarriedPasskeys(file: string = PASSKEY_CARRY_FILE): void {
  fs.rmSync(file, { force: true });
}

export {
  PASSKEY_CARRY_FILE,
  saveCarriedPasskeys,
  loadCarriedPasskeys,
  dropCarriedPasskeys,
  openProfileCards,
  openStatusCards,
  TEST_PAGE_PREFIX,
  acceptTermsIfAsked,
  signInWithPassword,
  instanceOrigin,
  E2E_PASSKEY_LABEL,
  removeE2EPasskeys,
  createPluginPage,
  waitForServerReady,
  waitForPageReady,
  createPage,
  createPrivatePage,
  deletePage,
  markTestArtifact,
  purgeDeletedPage,
  deletePages,
  navigateToPage,
  performSearch,
  getNotifications,
  hasText
};

/**
 * #2248: /profile cards start collapsed (only Account Information is open), and
 * a closed `<details>` neither shows nor lets Playwright fill or click what is
 * inside it. @param {import('@playwright/test').Page} page. Call this after `page.goto('/profile')` in a spec that works with
 * a card's content.
 */
async function openProfileCards(page) {
  await page.locator('details[id^="profile-"]').evaluateAll((els) => els.forEach((d) => { d.open = true; }));
}

/**
 * #2470: a status card on a page such as /admin/backup starts collapsed when it is done or on,
 * and a closed `<details>` neither shows nor lets Playwright fill or click what is inside it.
 * @param {import('@playwright/test').Page} page. Call this after `page.goto('/admin/backup')` in a spec that
 * works with a card's content.
 */
async function openStatusCards(page) {
  await page.locator('.status-card details').evaluateAll((els) => els.forEach((d) => { d.open = true; }));
}
