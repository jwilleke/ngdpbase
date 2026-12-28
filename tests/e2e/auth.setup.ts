import { test as setup, type Page } from '@playwright/test';
import { waitForServerReady, TEST_PAGE_PREFIX, acceptTermsIfAsked, openProfileCards, instanceOrigin, E2E_PASSKEY_LABEL, removeE2EPasskeys, saveCarriedPasskeys, loadCarriedPasskeys } from './fixtures/helpers';

const STORAGE_STATE = './tests/e2e/.auth/user.json';

/**
 * Authentication Setup
 *
 * This setup runs before the main tests to authenticate and save session state.
 * The saved state is reused by authenticated tests to avoid logging in repeatedly.
 */
setup('authenticate', async ({ page }, testInfo) => {
  // #3268: the `setup-fresh-*` projects sign in again after the first setup enrolled
  // the run's passkey; removing it is step-up gated and their fresh password
  // sign-in is refused. Only they tolerate that. The first setup still throws.
  const laterSignIn = testInfo.project.name.startsWith('setup-fresh-');

  // Wait for server to finish initializing (may show maintenance page during engine startup)
  await waitForServerReady(page);

  // Test credentials from env or defaults
  const adminUser = process.env.E2E_ADMIN_USER || 'admin';
  // playwright.config.ts resolves E2E_ADMIN_PASS (E2E_ADMIN_PASS, else
  // NGDPBASE_ADMIN_PASSWORD). With neither set, the instance's admin is on the
  // shipped bootstrap password, admin123. See testing-developer-guide.md (#1895).
  const adminPass = process.env.E2E_ADMIN_PASS || 'admin123';

  // Navigate to admin login page (always shows password form regardless of OAuth config)
  await page.goto('/admin/login');
  await page.waitForSelector('form');

  // Fill in credentials - target inputs inside the login form specifically
  const loginForm = page.locator('form:has(input[type="password"])');
  const usernameInput = loginForm.locator('input:not([type="hidden"]):not([type="checkbox"]):not([type="password"])').first();
  const passwordInput = loginForm.locator('input[type="password"]');

  await usernameInput.fill(adminUser);
  await passwordInput.fill(adminPass);

  // Submit login form and wait for the answer: a refused sign-in redirects to
  // /login?error=…, an accepted one away from the login pages.
  await page.getByRole('button', { name: /login/i }).click();
  await page.waitForURL((url) => url.pathname !== '/admin/login', { timeout: 15000 }).catch(() => undefined);
  // Use domcontentloaded — networkidle never fires because admin dashboard
  // keeps persistent polling connections open (#460)
  await page.waitForLoadState('domcontentloaded');
  // #1603: an admin who has not accepted the site's terms at their current version is asked first.
  await acceptTermsIfAsked(page);

  // #1895: the URL is not the signal. `/login?error=…` slipped past a
  // `/login$` check, and every signed-in spec then failed with a 401.
  await assertSignedIn(page, adminUser, 'password sign-in');

  try {
    // #448: admin requires AAL2, so a password session acts without admin.
    // Upgrade it with a passkey from a virtual authenticator, then save that.
    await upgradeToPasskeySession(page, adminUser, { tolerateStepUp: laterSignIn });

    // Whatever the passkey step did, the session saved for every spec must act
    // as admin: the admin dashboard answers 200 only to admin-read.
    const admin = await page.request.get(new URL('/admin', new URL(page.url()).origin).toString(), { maxRedirects: 0 });
    if (admin.status() !== 200) {
      throw new Error(
        `[auth.setup] signed in as '${adminUser}', but GET /admin answered ${admin.status()}, not 200: ` +
        'the session does not act as admin. Is the account an admin, and did the passkey upgrade (AAL2) complete?'
      );
    }
  } catch (err) {
    // #3210: a setup that fails after enrolling must not leave the passkey
    // behind. The session here signed in with it a moment ago, so removing it
    // is not step-up refused; the teardown cannot do it, with no saved session.
    await removeLeftoverE2EPasskeys(page, { tolerateStepUp: laterSignIn }).catch((cleanupErr) =>
      console.warn(`[auth.setup] could not remove the '${E2E_PASSKEY_LABEL}' passkey after a failed setup: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`));
    throw err;
  }

  // Save authentication state
  await page.context().storageState({ path: STORAGE_STATE });

  // #947: sweep away soft-deleted test pages left by earlier runs.
  //
  // deletePage() purges each page it deletes, so a current run cleans up after
  // itself. This catches the back-catalogue: runs from before that landed, and
  // any run where the purge step failed. Without it those tombstones and their
  // version directories sit in storage for the whole retention window — the
  // same slow accumulation as #724, one level down where nobody looks.
  //
  // Scoped strictly to the NGDPBASE-test prefix. It must never purge anything
  // else: the suite runs against real instances, and a blanket trash-empty
  // would destroy genuinely deleted pages an operator was still holding.
  //
  // #970: delete LIVE leftovers first, then purge tombstones — in that order,
  // so pages deleted a moment ago are purged in the same run rather than
  // waiting for the next one.
  await deleteStaleLiveTestPages(page);
  await purgeStaleTestPages(page);
});

/**
 * #1895: fail the setup, naming the likely cause, unless the browser session
 * is signed in. Asks the server (`/profile` answers 200 to a signed-in user
 * and redirects anyone else to /login) rather than trusting the URL.
 */
async function assertSignedIn(page: Page, adminUser: string, step: string): Promise<void> {
  // Ask the origin the browser actually landed on: an instance whose base URL
  // is https redirects plain-http requests (308), which says nothing about
  // whether this session is signed in.
  const landed = new URL(page.url());
  const profile = await page.request.get(new URL('/profile', landed.origin).toString(), { maxRedirects: 0 });
  if (profile.status() === 200) return;

  const refusal = landed.searchParams.get('error');
  if (!landed.pathname.startsWith('/login') && !refusal) {
    throw new Error(
      `[auth.setup] ${step} as '${adminUser}': landed on ${landed.pathname}, but GET ${landed.origin}/profile ` +
      `answered ${profile.status()} (${profile.headers()['location'] ?? 'no Location'}), not 200 — the sign-in may have worked; ` +
      'check the instance\'s base URL and redirects rather than the password.'
    );
  }
  const target = process.env.E2E_BASE_URL ?? `port ${process.env.PORT ?? '3000'}`;
  throw new Error(
    `[auth.setup] ${step} as '${adminUser}' did not sign in: landed on ${landed.pathname}` +
    (refusal ? ` with "${refusal}"` : '') +
    `, and GET /profile answered ${profile.status()}, not 200. ` +
    `Likely cause: E2E_ADMIN_PASS does not match the admin password of the instance under test (${target}). ` +
    'E2E_ADMIN_PASS defaults to NGDPBASE_ADMIN_PASSWORD, else admin123; a seeded instance\'s admin gets ' +
    'NGDPBASE_ADMIN_PASSWORD only when it was set at seed time. ' +
    'See docs/guides/testing-developer-guide.md, "Run E2E on a throwaway instance".'
  );
}

/**
 * Remove every passkey this suite enrolled that a crashed run, or a teardown
 * that could not, left behind. Every run enrolling one more would pass
 * WebAuthn's 64-entry excludeCredentials limit, and enrolment would fail.
 */
async function removeLeftoverE2EPasskeys(page: Page, opts: { tolerateStepUp?: boolean } = {}): Promise<void> {
  const { removed, refused, skipped } = await removeE2EPasskeys(page.request, await instanceOrigin(page), opts);
  if (removed > 0) console.log(`[auth.setup] Removed ${removed} '${E2E_PASSKEY_LABEL}' passkey(s) left by an earlier setup.`);
  if (skipped > 0) console.warn(`[auth.setup] Skipped ${skipped} '${E2E_PASSKEY_LABEL}' passkey(s): removal is step-up gated (302 /auth/reauth) and this later sign-in is fresh. global-teardown.ts removes the run's passkey (#3268).`);
  if (refused.length > 0) throw new Error(`[auth.setup] could not remove a leftover '${E2E_PASSKEY_LABEL}' passkey: ${refused.join('; ')}`);
}

/** Sign in on /login with the passkey the virtual authenticator holds, and fail unless it took (#1895). */
async function signInWithRunPasskey(page: Page, adminUser: string): Promise<void> {
  await page.goto('/login');
  await page.locator('[data-passkey-signin]').click();
  await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 15000 }).catch(() => undefined);
  await page.waitForLoadState('domcontentloaded');
  await acceptTermsIfAsked(page); // #1603
  await assertSignedIn(page, adminUser, 'passkey sign-in');
}

/**
 * #448: admin and user-admin require AAL2, and a password sign-in is AAL1, so
 * the admin acts without those roles until they sign in with a passkey. Where
 * the instance offers passkeys, enrol one on a Chromium virtual authenticator,
 * sign out and sign back in with it. The passkey stays enrolled until the run
 * ends, and `global-teardown.ts` removes it, so nothing stays in the
 * instance's credentials store — the suite also runs against real instances.
 * It used to be removed here, on the grounds that the session keeps its AAL2
 * sign-in record; but `subject:aal` is capped at what the account can reach
 * now (#2261, #1690), and without a passkey that is AAL1, so a policy that
 * asks for AAL2 (`shared-folder-admin`) refused the run's admin (#3204).
 * Where passkeys are off, the admin's AAL2 default is unreachable and acts at
 * AAL1, so the password session stands.
 *
 * Skipping is the one optional path, taken only when the signed-in profile
 * page has no enrol control. Once the step signs out it must sign back in: a
 * passkey sign-in that did not take fails the setup (#1895).
 */
async function upgradeToPasskeySession(page: Page, adminUser: string, opts: { tolerateStepUp?: boolean } = {}): Promise<void> {
  await page.goto('/profile');
  await openProfileCards(page); // #2248
  await assertSignedIn(page, adminUser, 'password sign-in (before the passkey upgrade)');
  const enrol = page.locator('[data-passkey-enrol]');
  if ((await enrol.count()) === 0) {
    console.log('[auth.setup] Passkeys are off on this instance: keeping the password session (admin acts at AAL1).');
    return;
  }

  // #3268: a later sign-in cannot enrol or remove a passkey (both step-up gated),
  // but the first setup saved the run's passkey: sign in with it.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true }
  });
  try {
    if (opts.tolerateStepUp && (await loadCarriedPasskeys(cdp, authenticatorId)) > 0) {
      await page.goto('/logout');
      await page.getByRole('button', { name: 'Sign out' }).click();
      await signInWithRunPasskey(page, adminUser);
      await saveCarriedPasskeys(cdp, authenticatorId);
      console.log(`[auth.setup] Signed in again with the run's '${E2E_PASSKEY_LABEL}' passkey, carried over from the first setup (#3268).`);
      return;
    }

    await removeLeftoverE2EPasskeys(page, opts);
    await page.goto('/profile');
    await openProfileCards(page); // #2248
    await page.fill('#passkey-label', E2E_PASSKEY_LABEL);
    await page.locator('[data-passkey-enrol]').click();
    await page.waitForURL(/\/profile\?success=Passkey/);

    await page.goto('/logout');
    await page.getByRole('button', { name: 'Sign out' }).click(); // #1631: GET asks, POST signs out
    await signInWithRunPasskey(page, adminUser);
    // #3268: the later setups sign in with this credential; the counter has moved, so save it now.
    await saveCarriedPasskeys(cdp, authenticatorId);
    console.log(`[auth.setup] Signed in with the '${E2E_PASSKEY_LABEL}' passkey; it stays enrolled until global-teardown.ts removes it (#3204).`);
  } finally {
    await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId }).catch(() => undefined);
  }
}

/**
 * Delete live pages left behind by a run that crashed before its cleanup (#970).
 *
 * The existing tombstone sweep below only ever saw pages a run had *already*
 * deleted. A run that died earlier — a thrown assertion, a timeout, a killed
 * process — left its pages fully live in the index, visible in listings and
 * search and indistinguishable from real content, with nothing to remove them
 * ever. Four `NGDPBASE-test-LocationTest-*` pages from weeks earlier were found
 * that way on 2026-07-26, alongside two from a failed run the same day.
 *
 * This is #724's failure mode in the one form neither existing protection
 * reached: #724 hardened `deletePage()` to fail loudly, which only helps when
 * the test gets as far as `afterAll`.
 *
 * Runs at SETUP rather than teardown deliberately — it cleans the *previous*
 * run's mess, so it still works when the current run is the one that crashes.
 *
 * Deleting is cheap and reversible now that delete is a soft delete (#947): a
 * mistake sits in the trash for the retention window, and the tombstone sweep
 * that follows clears the storage. Strictly prefix-scoped, and best-effort —
 * storage hygiene must never fail the suite.
 *
 * @param {import('@playwright/test').Page} page - Authenticated page
 */
async function deleteStaleLiveTestPages(page) {
  try {
    // `/api/page-suggestions` matches on substring, so filter to a real prefix
    // match below — never trust it to have scoped this for us.
    const res = await page.request.get(
      `/api/page-suggestions?q=${encodeURIComponent(TEST_PAGE_PREFIX)}&limit=500`
    );
    if (res.status() !== 200) return;

    const body = await res.json();
    const stale = (body.suggestions || [])
      .map((s) => String(s.name ?? s.title ?? ''))
      .filter((name) => name.startsWith(TEST_PAGE_PREFIX));
    if (stale.length === 0) return;

    const tokenRes = await page.request.get('/login');
    const match = (await tokenRes.text()).match(/<meta name="csrf-token" content="([^"]+)"/);
    if (!match) return;

    for (const name of stale) {
      await page.request.post(`/delete/${encodeURIComponent(name)}`, {
        headers: { Accept: 'application/json', 'X-CSRF-Token': match[1] }
      });
    }
    console.log(`[auth.setup] Deleted ${stale.length} stale live ${TEST_PAGE_PREFIX}-* page(s)`);
  } catch {
    // Never fail the suite over cleanup of prior runs.
  }
}

/**
 * Purge soft-deleted pages matching the E2E test prefix (#947).
 *
 * Best-effort: a provider without soft delete answers 501, and a failure here
 * is storage hygiene, not correctness — it must never block the suite.
 *
 * @param {import('@playwright/test').Page} page - Authenticated page
 */
async function purgeStaleTestPages(page) {
  try {
    const listRes = await page.request.get('/api/admin/deleted-pages');
    if (listRes.status() !== 200) return;

    const body = await listRes.json();
    const stale = (body.pages || []).filter((p) => String(p.title).startsWith(TEST_PAGE_PREFIX));
    if (stale.length === 0) return;

    const tokenRes = await page.request.get('/login');
    const match = (await tokenRes.text()).match(/<meta name="csrf-token" content="([^"]+)"/);
    if (!match) return;

    for (const entry of stale) {
      await page.request.delete(`/api/admin/deleted-pages/${encodeURIComponent(entry.uuid)}`, {
        headers: { Accept: 'application/json', 'X-CSRF-Token': match[1] }
      });
    }
    console.log(`[auth.setup] Purged ${stale.length} stale ${TEST_PAGE_PREFIX}-* tombstone(s)`);
  } catch {
    // Never fail the suite over cleanup of prior runs.
  }
}
