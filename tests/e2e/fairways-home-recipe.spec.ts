import { test, expect } from '@playwright/test';
import type { APIRequestContext, Browser } from '@playwright/test';
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { TEST_PAGE_PREFIX, deletePage, markTestArtifact, signInWithPassword, waitForServerReady } from './fixtures/helpers';

/**
 * #2570 — The Fairways Home recipe (slice 12 of #2391), built from the page
 * bodies in docs/demo/the-fairways-home-recipe.md, so what is tested is what
 * the doc tells an administrator to paste.
 *
 * Three pages, each its own (marked test-artifact) and named for this run:
 * the Home, its visitors section and its residents section. To the residents
 * section the test adds one canary line standing in for what its plugins show
 * a resident (a notice, an event, an owner's name and a unit number), so the
 * signed-out check does not depend on the association, accommodation and
 * calendar add-ons being on the instance. Four test accounts: owner only,
 * occupant only, both roles absent, and the E2E admin, who holds the Admin role
 * and no unit. Each of the first three holds `reader` too, as every account on
 * The Fairways does: `owner` and `occupant` grant no page reading on their own.
 *
 * - Signed out: the visitors section, and nothing of the residents section.
 * - Owner only, occupant only: the residents section in item 2's order (this
 *   week, notices, the discussion button), and no visitors section.
 * - Admin with no unit: the residents section without the unit panel.
 * - Neither role nor Admin: header and menu only (Jim, #2391 question 2,
 *   2026-12-06).
 */

test.use({ storageState: './tests/e2e/.auth/user.json' });

const RECIPE = path.resolve('docs/demo/the-fairways-home-recipe.md');
const PHOTO_DIR = path.resolve('docs/demo/the-fairways-home');
const PHOTOS = ['fairways-home-1.png', 'fairways-home-2.png', 'fairways-home-3.png'];
const RUN = randomUUID().slice(0, 8);
const TITLES = {
  home: `${TEST_PAGE_PREFIX}-FairwaysHome-${RUN}`,
  visitors: `${TEST_PAGE_PREFIX}-FairwaysHomeVisitors-${RUN}`,
  residents: `${TEST_PAGE_PREFIX}-FairwaysHomeResidents-${RUN}`
};
const ACCOUNTS = {
  owner: { username: `e2e-fw-owner-${RUN}`, password: `pw-${randomUUID()}`, roles: ['reader', 'owner'] },
  occupant: { username: `e2e-fw-occupant-${RUN}`, password: `pw-${randomUUID()}`, roles: ['reader', 'occupant'] },
  neither: { username: `e2e-fw-reader-${RUN}`, password: `pw-${randomUUID()}`, roles: ['reader'] }
};
const CANARY = {
  notice: `fwnotice${RUN}`,
  event: `fwevent${RUN}`,
  name: ACCOUNTS.owner.username,
  unit: `Unit 9${RUN.replace(/\D/g, '').slice(0, 3)}7`
};
/** Item 2 of the approved list: the order of the residents section. */
const RESIDENT_ORDER = ['On this week', 'Notices', 'Join the discussion'];

/** The fenced block after `<!-- recipe: <name> -->` in the recipe doc. */
function recipeBlock(doc: string, name: string): string {
  const m = new RegExp(`<!-- recipe: ${name} -->\\s*\`\`\`text\\n([\\s\\S]*?)\\n\`\`\``).exec(doc);
  if (!m) throw new Error(`the recipe has no "${name}" block`);
  return m[1];
}

function recipe(): { home: string; visitors: string; residents: string; visitorsHeadline: string } {
  const doc = fs.readFileSync(RECIPE, 'utf8');
  const visitors = recipeBlock(doc, 'Home Visitors');
  const headline = /class="fw-home-title">([^<]+)</.exec(visitors);
  if (!headline) throw new Error('the visitors block has no fw-home-title headline');
  return {
    home: recipeBlock(doc, 'Home')
      .replace(/'Home Visitors'/g, `'${TITLES.visitors}'`)
      .replace(/'Home Residents'/g, `'${TITLES.residents}'`),
    visitors,
    residents: `${recipeBlock(doc, 'Home Residents')}\n\nCanary: ${CANARY.notice} ${CANARY.event} ${CANARY.name} ${CANARY.unit}\n`,
    visitorsHeadline: headline[1]
  };
}

async function csrfFrom(request: APIRequestContext): Promise<string> {
  const html = await (await request.get('/login')).text();
  const token = (html.match(/<meta name="csrf-token" content="([^"]+)"/) ?? [])[1];
  if (!token) throw new Error('no csrf token');
  return token;
}

async function savePage(request: APIRequestContext, title: string, content: string, audience: string[] = []): Promise<void> {
  const form = new URLSearchParams({ _csrf: await csrfFrom(request), title, content, 'system-category': 'general' });
  for (const a of audience) form.append('audience', a);
  const saved = await request.post(`/save/${encodeURIComponent(title)}`, {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    data: form.toString(),
    maxRedirects: 0
  });
  expect(saved.status(), await saved.text()).toBeLessThan(400);
  await markTestArtifact(request, title);
}

/** Attaches the recipe's sample photos to `title`, as an administrator does; returns their attachment ids. */
async function attachPhotos(request: APIRequestContext, title: string): Promise<string[]> {
  const ids: string[] = [];
  for (const name of PHOTOS) {
    const up = await request.post(`/attachments/upload/${encodeURIComponent(title)}`, {
      headers: { 'X-CSRF-Token': await csrfFrom(request) },
      multipart: { file: { name, mimeType: 'image/png', buffer: fs.readFileSync(path.join(PHOTO_DIR, name)) } }
    });
    expect(up.ok(), `uploading ${name} answered ${up.status()}`).toBe(true);
    ids.push(((await up.json()) as { attachmentId: string }).attachmentId);
  }
  return ids;
}

/** The Home's HTML as `who` gets it: null signed out, else a test account. */
async function homeAs(browser: Browser, who: keyof typeof ACCOUNTS | null): Promise<string> {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  try {
    const page = await context.newPage();
    if (who) await signInWithPassword(page, ACCOUNTS[who].username, ACCOUNTS[who].password);
    const res = await page.request.get(`/view/${encodeURIComponent(TITLES.home)}`);
    expect(res.status()).toBe(200);
    return await res.text();
  } finally {
    await context.close();
  }
}

/** The page's own content: what `<main>` holds, without the scripts the layout puts there. */
function mainOf(html: string): string {
  const m = /<main\b[^>]*>([\s\S]*?)<\/main>/.exec(html);
  if (!m) throw new Error('no <main> in the page');
  return m[1].replace(/<script\b[\s\S]*?<\/script>/g, '');
}

function expectResidentsInOrder(html: string, visitorsHeadline: string): void {
  const main = mainOf(html);
  const at = RESIDENT_ORDER.map((t) => main.indexOf(t));
  for (const [i, t] of RESIDENT_ORDER.entries()) expect(at[i], `"${t}" is on the page`).toBeGreaterThan(-1);
  expect([...at].sort((a, b) => a - b)).toEqual(at);
  const unit = main.indexOf('class="my-unit"');
  if (unit > -1) expect(unit).toBeGreaterThan(at[at.length - 1]);
  expect(main).toContain(CANARY.notice);
  expect(main).not.toContain(visitorsHeadline);
}

test.describe('The Fairways Home recipe (#2570)', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(90000);
  let built: ReturnType<typeof recipe>;
  let photoIds: string[] = [];

  test.beforeAll(async ({ browser }) => {
    built = recipe();
    const context = await browser.newContext({ storageState: './tests/e2e/.auth/user.json' });
    const request = context.request;
    await waitForServerReady(await context.newPage());
    await savePage(request, TITLES.visitors, built.visitors);
    photoIds = await attachPhotos(request, TITLES.visitors);
    await savePage(request, TITLES.residents, built.residents, ['owner', 'occupant']);
    await savePage(request, TITLES.home, built.home);
    for (const a of Object.values(ACCOUNTS)) {
      const form = new URLSearchParams({ _csrf: await csrfFrom(request), username: a.username, email: `${a.username}@example.test`, displayName: a.username, password: a.password, isTest: 'true' });
      for (const r of a.roles) form.append('roles', r);
      const made = await request.post('/admin/users', {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        data: form.toString()
      });
      expect(made.ok()).toBe(true);
      expect(made.url(), a.username).not.toContain('error=');
    }
    await context.close();
  });

  test.afterAll(async ({ browser }) => {
    const context = await browser.newContext({ storageState: './tests/e2e/.auth/user.json' });
    const page = await context.newPage();
    for (const id of photoIds) {
      await context.request
        .delete(`/attachments/${encodeURIComponent(id)}`, {
          headers: { 'X-CSRF-Token': await csrfFrom(context.request), Accept: 'application/json' }
        })
        .catch(() => undefined);
    }
    for (const title of Object.values(TITLES)) await deletePage(page, title).catch(() => undefined);
    for (const a of Object.values(ACCOUNTS)) {
      await context.request.delete(`/admin/users/${encodeURIComponent(a.username)}`, {
        headers: { 'X-CSRF-Token': await csrfFrom(context.request), Accept: 'application/json' }
      });
    }
    await context.close();
  });

  test('signed out: the visitors section, and no residents section, notice, event, name or unit number', async ({ browser }) => {
    const html = await homeAs(browser, null);
    expect(mainOf(html)).toContain(built.visitorsHeadline);
    // The photo grid's cells are its direct children: one wrapper per photo, no paragraph around them.
    expect(mainOf(html)).toMatch(/<div class="fw-home-photos">(\s*<div><img [^>]*class="fw-home-photo"[^>]*><\/div>){3}\s*<\/div>/);
    for (const t of RESIDENT_ORDER) expect(mainOf(html)).not.toContain(t);
    for (const [what, canary] of Object.entries(CANARY)) expect(html, what).not.toContain(canary);
    expect(html).not.toContain(ACCOUNTS.occupant.username);
    expect(html).not.toContain('class="my-unit"');
    expect(html).not.toContain(TITLES.residents);
    expect(html).not.toContain('page not visible');
  });

  for (const who of ['owner', 'occupant'] as const) {
    test(`${who} only: the residents section in item 2's order, and no visitors section`, async ({ browser }) => {
      expectResidentsInOrder(await homeAs(browser, who), built.visitorsHeadline);
    });
  }

  test('Admin with no unit: the residents section without the unit panel', async ({ page }) => {
    const res = await page.request.get(`/view/${encodeURIComponent(TITLES.home)}`);
    expect(res.status()).toBe(200);
    const html = await res.text();
    expectResidentsInOrder(html, built.visitorsHeadline);
    expect(html).not.toContain('class="my-unit"');
  });

  test('neither role nor Admin: header and menu only', async ({ browser }) => {
    const html = await homeAs(browser, 'neither');
    expect(html).toContain('id="headerNavCollapse"');
    const main = mainOf(html);
    expect(main).not.toContain(built.visitorsHeadline);
    for (const t of RESIDENT_ORDER) expect(main).not.toContain(t);
    expect(main).not.toContain(CANARY.notice);
    expect(main).not.toContain('page not visible');
  });
});
