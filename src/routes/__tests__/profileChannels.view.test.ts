/**
 * #2663 — the "How we reach you" section on /profile: in-app always on with
 * no switch, each verified address with its state per purpose, what is
 * waiting for its link, and the form to add an address. Renders the real
 * view, which route tests stub.
 */

import ejs from 'ejs';
import fs from 'fs';
import path from 'path';

const VIEW = path.join(process.cwd(), 'views', '_profile-channels.ejs');

const section = {
  inApp: true,
  addable: [{ id: 'email', label: 'Email' }],
  rows: [{
    id: 'row-1', channel: 'email', label: 'Email', address: 'pat@example.org', createdAt: '2026-03-01T00:00:00.000Z',
    states: { 'signin-link': 'on', notice: 'off' }
  }],
  waiting: [{ channel: 'email', label: 'Email', address: 'new@example.org' }],
  account: null,
  signInConsent: { id: 'channel-signin-link-consent', version: '2', title: 'Sign-in links by email or text' },
  noticeConsent: { id: 'channel-notice-consent', version: '4', title: 'Notices by email or text' }
};

/** The on/off form of a row's purpose. */
const switchForm = (html: string, which: string, purpose: string): string =>
  (html.match(/<form[^>]*action="\/profile\/channels\/consent"[\s\S]*?<\/form>/g) ?? [])
    .find((f) => f.includes(`name="which" value="${which}"`) && f.includes(`name="purpose" value="${purpose}"`)) ?? '';

const carriedRow = {
  id: 'row-old', channel: 'email', label: 'Email', address: 'old@example.org', createdAt: '2025-05-04T10:00:00.000Z',
  states: { 'signin-link': 'on-carried-over', notice: 'off' }
};

/** The Confirm form of a carried-over entry, by what it confirms. */
const confirmForm = (html: string, which: string): string =>
  (html.match(/<form[^>]*action="\/profile\/channels\/confirm"[\s\S]*?<\/form>/g) ?? []).find((f) => f.includes(`name="which" value="${which}"`)) ?? '';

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
    const row = html.split('data-channel-row').find((r) => r.includes('pat@example.org'));
    expect(row).toContain('data-verified');
    expect(row).toMatch(/Sign-in links[\s\S]*On/);
    expect(row).toMatch(/Notices[\s\S]*Off/);
  });

  test('an address waiting for its link says so, and has no token', async () => {
    const html = await render();
    const row = html.split('data-channel-row').find((r) => r.includes('new@example.org'));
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

  describe('carried over (R20, D4)', () => {
    test('an enrolled address from before the upgrade shows on, carried over, with its date and a Confirm', async () => {
      const html = await render({ channelSection: { ...section, rows: [carriedRow] } });
      const row = html.split('data-channel-row').find((r) => r.includes('old@example.org'));
      expect(row).toContain('data-carried-over');
      expect(row).toMatch(/Sign-in links[\s\S]*On, carried over since 2025-05-04/);
      const form = confirmForm(html, 'row-old');
      expect(form).toMatch(/method="POST"/i);
      expect(form).toContain('name="_csrf" value="tok"');
      expect(form).toContain('name="document" value="channel-signin-link-consent"');
      expect(form).toContain('name="version" value="2"');
      expect(form).toContain('Sign-in links by email or text');
      expect(form).toMatch(/<button[^>]*>\s*Confirm/);
    });

    test('the account email of an account that signs in by email link shows carried over, with a Confirm', async () => {
      const html = await render({ channelSection: { ...section, rows: [], account: { address: 'lin@example.org', states: { 'signin-link': 'on-carried-over', notice: 'off' } } } });
      const row = html.split('data-channel-row').find((r) => r.includes('lin@example.org'));
      expect(row).toContain('data-carried-over');
      expect(row).toMatch(/Account email/);
      expect(confirmForm(html, 'account')).toContain('name="version" value="2"');
    });

    test('with no wording to accept there is no Confirm, and it still shows on', async () => {
      const html = await render({ channelSection: { ...section, rows: [carriedRow], signInConsent: null } });
      expect(confirmForm(html, 'row-old')).toBe('');
      expect(html).toMatch(/On, carried over/);
    });

    test('a confirmed address has no Confirm', async () => {
      const html = await render();
      expect(html).not.toContain('/profile/channels/confirm');
    });
  });

  describe('on and off (R4, R7)', () => {
    test('an off purpose offers Turn on with its wording and an agreement that is not pre-ticked', async () => {
      const form = switchForm(await render(), 'row-1', 'notice');
      expect(form).toContain('name="action" value="on"');
      expect(form).toContain('name="_csrf" value="tok"');
      expect(form).toContain('name="document" value="channel-notice-consent"');
      expect(form).toContain('name="version" value="4"');
      expect(form).toContain('Notices by email or text');
      const box = /<input[^>]*type="checkbox"[^>]*>/.exec(form)?.[0] ?? '';
      expect(box).toContain('name="agree"');
      expect(box).toContain('required');
      expect(box).not.toContain('checked');
    });

    test('an on purpose offers Turn off', async () => {
      const form = switchForm(await render(), 'row-1', 'signin-link');
      expect(form).toContain('name="action" value="off"');
      expect(form).toMatch(/<button[^>]*>\s*Turn off/);
    });

    test('a carried-over sign-in can be turned off too', async () => {
      const html = await render({ channelSection: { ...section, rows: [carriedRow] } });
      expect(switchForm(html, 'row-old', 'signin-link')).toContain('name="action" value="off"');
    });

    test('with no wording for a purpose it cannot be turned on', async () => {
      const html = await render({ channelSection: { ...section, noticeConsent: null } });
      expect(switchForm(html, 'row-1', 'notice')).toBe('');
    });
  });

  describe('the preferred sign-in address (D2)', () => {
    const second = {
      id: 'row-2', channel: 'email', label: 'Email', address: 'work@example.org', createdAt: '2026-04-01T00:00:00.000Z',
      states: { 'signin-link': 'on', notice: 'off' }
    };
    const preferForm = (html: string): string => /<form[^>]*action="\/profile\/channels\/prefer"[\s\S]*?<\/form>/.exec(html)?.[0] ?? '';

    test('with two addresses on for sign-in links, asks which to prefer, the current one selected', async () => {
      const form = preferForm(await render({ channelSection: { ...section, rows: [section.rows[0], second], signInChannel: 'row-2' } }));
      expect(form).toMatch(/method="POST"/i);
      expect(form).toContain('name="_csrf" value="tok"');
      expect(form).toMatch(/<option value="row-1"\s*>pat@example.org/);
      expect(form).toMatch(/<option value="row-2" selected>work@example.org/);
    });

    test('a carried-over sign-in address is offered too; one that is off is not', async () => {
      const off = { ...second, id: 'row-3', address: 'off@example.org', states: { 'signin-link': 'off', notice: 'on' } };
      const form = preferForm(await render({ channelSection: { ...section, rows: [section.rows[0], carriedRow, off], signInChannel: null } }));
      expect(form).toContain('value="row-old"');
      expect(form).not.toContain('value="row-3"');
    });

    test('with one address on for sign-in links there is nothing to choose', async () => {
      expect(preferForm(await render({ channelSection: { ...section, signInChannel: null } }))).toBe('');
    });
  });

  describe('what a confirmed address can do today (#2702)', () => {
    test('with an email address, the section says it can approve a password sign-in, whatever its sign-in setting', async () => {
      expect(await render()).toMatch(/data-approves-sign-ins[^>]*>[^<]*can also approve a password sign-in/);
    });

    test('with no address there is no such note', async () => {
      expect(await render({ channelSection: { ...section, rows: [] } })).not.toContain('data-approves-sign-ins');
    });

    test('the confirm page does not say nothing is sent to it for sign-in', () => {
      const page = fs.readFileSync(path.join(process.cwd(), 'views', 'profile-channel-verify.ejs'), 'utf8');
      expect(page).not.toMatch(/Nothing is sent to it for sign-in links/);
      expect(page).toMatch(/can also approve a password sign-in/);
    });
  });
});

describe('how a document is delivered (#1969)', () => {
  const delivery = (chosen: string[], email: string | null, postalAddress: string | null) =>
    ({ ...section, delivery: { chosen, email, postalAddress } });
  const form = (html: string): string => (html.match(/<form[^>]*action="\/profile\/channels\/delivery"[\s\S]*?<\/form>/) ?? [''])[0];
  const box = (f: string, method: string): string => (f.match(new RegExp(`<input[^>]*name="method" value="${method}"[^>]*>`)) ?? [''])[0];

  test('posts to the delivery route with the CSRF token', async () => {
    const f = form(await render({ channelSection: delivery([], 'pat@example.org', null) }));
    expect(f).toContain('name="_csrf" value="tok"');
  });

  test('shows the saved choice ticked', async () => {
    const f = form(await render({ channelSection: delivery(['mail'], 'pat@example.org', '1 Elm St, Springfield') }));
    expect(box(f, 'mail')).toContain('checked');
    expect(box(f, 'email')).not.toContain('checked');
  });

  test('a method with no address on file is disabled and says what to add', async () => {
    const f = form(await render({ channelSection: delivery([], 'pat@example.org', null) }));
    expect(box(f, 'mail')).toContain('disabled');
    expect(box(f, 'email')).not.toContain('disabled');
    expect(f).toContain('Add a postal address');
  });

  test('shows where each method goes', async () => {
    const f = form(await render({ channelSection: delivery([], 'pat@example.org', '1 Elm St, Springfield') }));
    expect(f).toContain('pat@example.org');
    expect(f).toContain('1 Elm St, Springfield');
  });

  test('a saved method whose address is gone is still shown, ticked, with what is missing', async () => {
    const f = form(await render({ channelSection: delivery(['mail'], 'pat@example.org', null) }));
    expect(box(f, 'mail')).toContain('checked');
    expect(f).toContain('Add a postal address');
  });

  test('a page whose section has no delivery data shows no delivery form', async () => {
    expect(form(await render())).toBe('');
  });
});

describe('the delivery form on the admin edit page (#1969)', () => {
  const PARTIAL = path.join(process.cwd(), 'views', '_delivery-form.ejs');
  const draw = (): Promise<string> =>
    ejs.renderFile(PARTIAL, { dl: { chosen: ['email'], email: 'ann@example.org', postalAddress: null }, action: '/admin/users/ann/delivery', csrfToken: 'tok' });

  test('posts to the action it is given, with the CSRF token, and shows the saved choice', async () => {
    const html = await draw();
    expect(html).toContain('action="/admin/users/ann/delivery"');
    expect(html).toContain('name="_csrf" value="tok"');
    expect((html.match(/<input[^>]*value="email"[^>]*>/) ?? [''])[0]).toContain('checked');
  });

  test('says whose address is missing in words about that person, not about the reader', async () => {
    const html = await draw();
    expect(html).toContain('Postal mail');
    expect(html).toMatch(/no postal address/i);
  });
});
