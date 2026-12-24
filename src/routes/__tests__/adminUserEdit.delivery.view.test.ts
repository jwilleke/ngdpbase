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
