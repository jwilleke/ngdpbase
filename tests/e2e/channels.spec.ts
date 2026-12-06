import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomUUID } from 'crypto';
import fs from 'fs';
import { openProfileCards, signInWithPassword } from './fixtures/helpers';

/**
 * #2663 — How we reach you, the email half (design: Tests, e2e/channels.spec.ts).
 * A user adds an email address, opens the link sent to it, presses Confirm,
 * and the address shows verified with every purpose off. They turn notices
 * on, ticking the agreement, and off again.
 *
 * The email is read from the server log: the instance runs with
 * `ngdpbase.mail.enabled: true` and the `console` mail provider, which writes
 * each message to the log, and `ngdpbase.application.base-url` set. Set
 * `E2E_MAIL_LOG` to that log file; without it the spec is skipped, because
 * there is no other way to receive the link. The channel consent wording
 * pages must be there (Required Pages Sync) for the switches to show.
 *
 * Everything this spec makes is its own: one test account (flagged isTest),
 * deleted at the end, which removes its address row.
 */

test.use({ storageState: './tests/e2e/.auth/user.json' });

const MAIL_LOG = process.env.E2E_MAIL_LOG;
const RUN = randomUUID().slice(0, 8);

async function csrfFrom(page: Page): Promise<string> {
  if (!(await page.locator('meta[name="csrf-token"]').count())) await page.goto('/');
  const token = await page.locator('meta[name="csrf-token"]').getAttribute('content');
  if (!token) throw new Error('no csrf token on the page');
  return token;
}

const logSize = (): number => (fs.existsSync(MAIL_LOG) ? fs.statSync(MAIL_LOG).size : 0);

/** The first verification link written to the log after `from` bytes, waiting a little for it. */
async function verificationLinkAfter(from: number): Promise<string> {
  for (let i = 0; i < 40; i++) {
    const log = fs.existsSync(MAIL_LOG) ? fs.readFileSync(MAIL_LOG).subarray(from).toString('utf8') : '';
    const link = /(https?:\/\/[^\s"\\]+\/profile\/channels\/verify\?t=[\w-]+)/.exec(log);
    if (link) return link[1];
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`no verification link in ${MAIL_LOG}`);
}

test.describe('How we reach you: email (#2663)', () => {
  test.skip(!MAIL_LOG, 'needs E2E_MAIL_LOG: the log of an instance with mail on and the console mail provider');

  test('add an address, open the link, Confirm; it shows verified; notices turn on and off', async ({ page, browser }) => {
    const username = `e2ech${RUN}`;
    const password = `pw-${randomUUID()}`;
    const address = `${username}-alt@example.test`;
    try {
      const made = await page.request.post('/admin/users', {
        form: { _csrf: await csrfFrom(page), username, email: `${username}@example.test`, displayName: username, password, roles: 'reader', isTest: 'true' }
      });
      expect(made.ok()).toBe(true);

      const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
      const user = await context.newPage();
      try {
        // Just signed in, so the step-up these routes ask for is already met.
        await signInWithPassword(user, username, password);
        await user.goto('/profile');
        await openProfileCards(user);
        const section = user.locator('#how-we-reach-you');
        await section.getByLabel(/Add an address/).fill(address);
        const from = logSize();
        await section.getByRole('button', { name: 'Send a confirmation link' }).click();
        await expect(user.locator('body')).toContainText('Check your inbox and open the link to confirm the address.');
        expect(user.url()).not.toContain('example.test');
        await openProfileCards(user);
        await expect(user.locator('#how-we-reach-you [data-waiting]')).toContainText(address);

        // The link opens a page that changes nothing until Confirm is pressed.
        const link = await verificationLinkAfter(from);
        await user.goto(new URL(link).pathname + new URL(link).search);
        await expect(user.locator('body')).toContainText(address);
        await user.getByRole('button', { name: 'Confirm' }).click();
        await expect(user.locator('body')).toContainText('The address is confirmed.');

        await openProfileCards(user);
        const row = user.locator('#how-we-reach-you [data-verified]', { hasText: address });
        await expect(row).toContainText('Verified');
        await expect(row).toContainText('Sign-in links: Off');
        await expect(row).toContainText('Notices: Off');

        // Notices on, with the agreement ticked; then off.
        const noticeOn = row.locator('form', { has: user.locator('input[name="purpose"][value="notice"]') });
        await noticeOn.locator('input[name="agree"]').check();
        await noticeOn.getByRole('button', { name: 'Turn on' }).click();
        await expect(user.locator('body')).toContainText('Turned on.');
        await openProfileCards(user);
        await expect(user.locator('#how-we-reach-you [data-verified]', { hasText: address })).toContainText('Notices: On');
        const noticeOff = user.locator('#how-we-reach-you [data-verified]', { hasText: address })
          .locator('form', { has: user.locator('input[name="purpose"][value="notice"]') });
        await noticeOff.getByRole('button', { name: 'Turn off' }).click();
        await expect(user.locator('body')).toContainText('Turned off.');
        await openProfileCards(user);
        await expect(user.locator('#how-we-reach-you [data-verified]', { hasText: address })).toContainText('Notices: Off');

        // A second open of the link is refused.
        await user.goto(new URL(link).pathname + new URL(link).search);
        await expect(user.locator('body')).toContainText('This link has expired or was already used.');
        await expect(user.getByRole('button', { name: 'Confirm' })).toHaveCount(0);
      } finally {
        await context.close();
      }
    } finally {
      await page.request.delete(`/admin/users/${encodeURIComponent(username)}`, {
        headers: { 'X-CSRF-Token': await csrfFrom(page), Accept: 'application/json' }
      });
    }
  });
});
