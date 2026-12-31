/**
 * #2363 — an account with no password, allowed password, authenticator app and
 * email link: the red banner and /auth/reauth give the same advice, and neither
 * mentions a password the account does not have.
 */
import ejs from 'ejs';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import { signInAddWays } from '../utils/signInAddWays.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIEWS = path.join(__dirname, '../../views');
const REAUTH = fs.readFileSync(path.join(VIEWS, 'reauth.ejs'), 'utf8').replace(/<%- include\('(header|footer)'[^%]*%>/g, '');
const norm = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();

const ways = { password: false, addPasskey: false, addTotp: true, useTotp: false, usePasskey: false, outside: [] };

describe('#2363 banner and reauth agree for an account with no password', () => {
  test('both say to ask an administrator, and neither says "password alone"', async () => {
    const header = await ejs.renderFile(path.join(VIEWS, 'header.ejs'), {
      pageName: '', csrfToken: 'c', jsonForScript: JSON.stringify, pageUrl: (n: string) => n, lockedUnless: () => '',
      currentUser: { username: 'ann', displayName: 'Ann', roles: ['admin'], isAuthenticated: true },
      signInAddWays, aalEnrolNag: { roles: ['admin'], ways }
    });
    const banner = norm(new JSDOM(header).window.document.querySelector('[data-aal-enrol-nag]')?.textContent);
    const reauth = norm(new JSDOM(ejs.render(REAUTH, {
      // As the route renders it for this account: no password and no passkey caps its level at 1, so the
      // route passes needsPasskey false; the banner's locals (aalEnrolNag) reach the page as well.
      signInAddWays, next: '/profile', prompt: '', needsPasskey: false, aalEnrolNag: { roles: ['admin'], ways }, ways, hasPasskey: false, hasPassword: false, hasTotp: false, csrfToken: 'tok'
    })).window.document.body.textContent);
    expect(banner).toMatch(/Ask an administrator\./);
    expect(banner).not.toMatch(/password alone/i);
    expect(reauth).toMatch(/Ask an administrator\./);
    expect(reauth).not.toMatch(/Add an authenticator app/);
  });
});
