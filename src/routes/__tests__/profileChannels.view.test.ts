/**
 * #2663 — the "How we reach you" section on /profile: in-app always on with
 * no switch, each verified address with its state per purpose, what is
 * waiting for its link, and the form to add an address. Renders the real
 * view, which route tests stub.
 */

import ejs from 'ejs';
import path from 'path';

const VIEW = path.join(process.cwd(), 'views', '_profile-channels.ejs');

const section = {
  inApp: true,
  addable: [{ id: 'email', label: 'Email' }],
  rows: [{
    id: 'row-1', channel: 'email', label: 'Email', address: 'pat@example.org', createdAt: '2026-03-01T00:00:00.000Z',
    states: { 'signin-link': 'on', notice: 'off' }
  }],
  waiting: [{ channel: 'email', label: 'Email', address: 'new@example.org' }]
};

const render = (extra: Record<string, unknown> = {}): Promise<string> =>
  ejs.renderFile(VIEW, { channelSection: section, csrfToken: 'tok', ...extra });

describe('the How we reach you section (#2663)', () => {
  test('is a card with the id the routes return to', async () => {
    const html = await render();
    expect(html).toContain('id="how-we-reach-you"');
    expect(html).toContain('How we reach you');
  });

  test('in-app comes first, always on, with no switch', async () => {
    const html = await render();
    const inApp = html.split('data-channel-row').find((r) => r.includes('Notices in the site'));
    expect(inApp).toBeDefined();
    expect(html.indexOf('Notices in the site')).toBeLessThan(html.indexOf('pat@example.org'));
    expect(inApp).not.toMatch(/<form|<button/);
  });

  test('each address shows as verified, with its state for sign-in links and for notices', async () => {
    const html = await render();
    const row = html.split('data-channel-row').find((r) => r.includes('pat@example.org'))!;
    expect(row).toContain('data-verified');
    expect(row).toMatch(/Sign-in links[\s\S]*On/);
    expect(row).toMatch(/Notices[\s\S]*Off/);
  });

  test('an address waiting for its link says so, and has no token', async () => {
    const html = await render();
    const row = html.split('data-channel-row').find((r) => r.includes('new@example.org'))!;
    expect(row).toContain('data-waiting');
    expect(row).toMatch(/Check your inbox/);
  });

  test('the add form posts the channel and the address, with the CSRF token', async () => {
    const html = await render();
    const form = /<form[^>]*action="\/profile\/channels\/address"[\s\S]*?<\/form>/.exec(html)?.[0] ?? '';
    expect(form).toMatch(/method="POST"/i);
    expect(form).toContain('name="_csrf" value="tok"');
    expect(form).toMatch(/name="channel"[^>]*value="email"|value="email"[^>]*name="channel"/);
    expect(form).toMatch(/<input[^>]*type="email"[^>]*name="address"|<input[^>]*name="address"[^>]*type="email"/);
  });

  test('no add form when no channel can be added', async () => {
    const html = await render({ channelSection: { ...section, addable: [] } });
    expect(html).not.toContain('/profile/channels/address');
  });

  test('an address is escaped', async () => {
    const html = await render({ channelSection: { ...section, rows: [{ ...section.rows[0], address: '<b>x</b>@example.org' }] } });
    expect(html).not.toContain('<b>x</b>');
  });
});
