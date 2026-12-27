/**
 * #1969: the administrator's "How documents are delivered" card on the user edit
 * page depends only on delivery, not on proxy access, and the page's ?error /
 * ?success message shows once. Renders the real view, which route tests stub.
 */

import ejs from 'ejs';
import path from 'path';
import { describe, expect, test } from 'vitest';

const VIEW = path.join(process.cwd(), 'views', 'admin-user-edit.ejs');

const delivery = { chosen: ['email'], email: 'pat@example.org', postalAddress: null };

const base = {
  title: 'Edit User: pat',
  editUser: { username: 'pat', email: 'pat@example.org', displayName: 'Pat', isActive: true, roles: [] },
  roles: [],
  roleGrants: {},
  extendedFields: {},
  csrfToken: 'tok',
  user: { username: 'admin', roles: ['admin'] },
  delivery,
  pageName: '',
  jsonForScript: (v: unknown) => JSON.stringify(v),
  pageUrl: (n: string) => `/view/${n}`,
  lockedUnless: () => ''
};

const render = (extra: Record<string, unknown> = {}): Promise<string> =>
  ejs.renderFile(VIEW, { ...base, ...extra }) as Promise<string>;

const occurrences = (html: string, text: string): number => html.split(text).length - 1;

describe('the administrator delivery card on the user edit page (#1969)', () => {
  test('shows when proxy access is off (proxyAccess undefined)', async () => {
    const html = await render();
    expect(html).toContain('id="delivery"');
    expect(html).toContain('action="/admin/users/pat/delivery"');
    expect(html).not.toContain('id="proxy-access"');
  });

  test('shows when the proxy grant list cannot be read (given null)', async () => {
    const html = await render({ proxyAccess: { given: null, options: null } });
    expect(html).toContain('id="delivery"');
    expect(html).not.toContain('id="proxy-access"');
  });

  test('is absent when there is no delivery data', async () => {
    const html = await render({ delivery: null });
    expect(html).not.toContain('id="delivery"');
  });

  test('shows beside the proxy access card when proxy access is on', async () => {
    const html = await render({ proxyAccess: { given: [], options: null } });
    expect(html).toContain('id="delivery"');
    expect(html).toContain('id="proxy-access"');
  });

  test('the result message shows once when both cards show', async () => {
    const html = await render({ proxyAccess: { given: [], options: null }, proxyAccessNotice: { error: null, success: 'Saved it.' } });
    expect(occurrences(html, 'Saved it.')).toBe(1);
  });

  test('the result message shows once when only the delivery card shows', async () => {
    const html = await render({ proxyAccessNotice: { error: 'Nope.', success: null } });
    expect(occurrences(html, 'Nope.')).toBe(1);
  });
});

describe('the recovery panel and the password field on the user edit page (#1698)', () => {
  const panel = (link: { available: boolean; reason?: string }, credentials: unknown[] = []) => ({ credentials, link });

  test('another person\'s account has no New Password field', async () => {
    const html = await render({ recovery: panel({ available: true }) });
    expect(html).not.toContain('id="editPassword"');
    expect(html).not.toContain('id="editConfirmPassword"');
  });

  test('the administrator\'s own account keeps its New Password field', async () => {
    const html = await render({ user: { username: 'pat', roles: ['admin'] } });
    expect(html).toContain('id="editPassword"');
  });

  test('a working email path offers the link, end-sessions and each credential, and shows no link', async () => {
    const html = await render({ recovery: panel({ available: true }, [{ id: 'c1', kind: 'passkey', label: 'Old phone' }]) });
    expect(html).toContain('action="/admin/users/pat/recovery/send-link"');
    expect(html).toContain('action="/admin/users/pat/recovery/end-sessions"');
    expect(html).toContain('action="/admin/users/pat/recovery/credentials/c1/remove"');
    expect(html).not.toMatch(/invitation\?t=/);
  });

  test('no working email path: no send-link form, the reason and the fallback instead, the other two still offered', async () => {
    const html = await render({ recovery: panel({ available: false, reason: 'The account has no email address to send a link to.' }, [{ id: 'c1', kind: 'passkey', label: '' }]) });
    expect(html).not.toContain('/recovery/send-link');
    expect(html).toContain('The account has no email address to send a link to.');
    expect(html).toContain('12 recovery words');
    expect(html).toContain('action="/admin/users/pat/recovery/end-sessions"');
    expect(html).toContain('/recovery/credentials/c1/remove');
  });

  test('a refused account (own, or above the role) shows the reason and no action', async () => {
    const html = await render({ recovery: { refused: 'Only an administrator can do this for an administrator\'s account.', credentials: [], link: { available: false } } });
    expect(html).toContain('Only an administrator can do this');
    expect(html).not.toContain('/recovery/end-sessions');
  });

  test('no panel for a viewer who may only read', async () => {
    const html = await render({ recovery: null });
    expect(html).not.toContain('id="recovery"');
  });
});

describe('the set-password page after a recovery link (#1698)', () => {
  const SETUP = path.join(process.cwd(), 'views', 'account-setup.ejs');
  const setup = (extra: Record<string, unknown>): Promise<string> => ejs.renderFile(SETUP, {
    ...base, title: 'Set up', username: 'pat', displayName: 'Pat', isExternal: false, hasPassword: true, hasPasskey: false, passkeys: false,
    sealedStores: [], termsPending: false, minPasswordLength: 6, success: null, error: null, csrfToken: 'tok', ...extra
  }) as Promise<string>;

  test('a person with a password who came by a recovery link is asked for a new one, and told what happens to the vault', async () => {
    const html = await setup({ recovery: true });
    expect(html).toContain('action="/account/setup/password"');
    expect(html).toContain('12 recovery words');
    expect(html).toContain('passkey');
  });

  test('without a recovery link, a person with a password is not offered a new one', async () => {
    const html = await setup({ recovery: false });
    expect(html).not.toContain('action="/account/setup/password"');
  });
});
