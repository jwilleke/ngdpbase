/**
 * #2007 slice 1 — the "Delete account" card on /profile. Renders the real
 * partial, which route tests stub.
 *
 * What the person is told is Jim's, 2026-12-22: pages they wrote stay without
 * their account name, security records are kept for a limited time, it cannot
 * be undone; a takeout is offered, never required.
 */
import ejs from 'ejs';
import path from 'path';

const VIEW = path.join(process.cwd(), 'views', '_profile-delete-account.ejs');
const render = (extra: Record<string, unknown> = {}): Promise<string> =>
  ejs.renderFile(VIEW, { csrfToken: 'tok-123', user: { username: 'ann' }, ...extra });

describe('the Delete account card (#2007)', () => {
  test('is the card the route returns to, and posts to the delete route with the form token', async () => {
    const html = await render();
    expect(html).toContain('id="delete-account"');
    const form = html.match(/<form[^>]*action="\/profile\/delete-account"[\s\S]*?<\/form>/)?.[0] ?? '';
    expect(form).toMatch(/method="POST"/i);
    expect(form).toContain('name="_csrf" value="tok-123"');
    expect(form).toContain('name="confirmUsername"');
  });

  test('says what is deleted, what stays and that it cannot be undone', async () => {
    const text = (await render()).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    expect(text).toContain('Your account and personal data will be deleted.');
    expect(text).toContain('Pages you wrote stay, without your account name.');
    expect(text).toContain('Security records are kept for a limited time.');
    expect(text).toContain('This cannot be undone.');
  });

  test('offers the takeout first, without making it a step of the form', async () => {
    const html = await render();
    expect(html).toMatch(/<a[^>]*href="\/my\/takeout"/);
    const form = html.match(/<form[^>]*action="\/profile\/delete-account"[\s\S]*?<\/form>/)?.[0] ?? '';
    expect(form).not.toContain('/my/takeout');
  });

  test('asks for the person\'s own username, shown as text so it is escaped', async () => {
    const html = await render({ user: { username: '<b>x</b>' } });
    expect(html).not.toContain('<b>x</b>');
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
  });
});
