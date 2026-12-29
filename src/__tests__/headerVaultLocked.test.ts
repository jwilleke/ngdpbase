/**
 * #3343 — a signed-in owner whose encrypted store is locked sees a "Vault locked"
 * indicator in the header bar (phone and desktop clusters), a link to the password
 * unlock that returns to the page they were on. Renders the real views, as Express does.
 */
import ejs from 'ejs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import { safeRedirect } from '../utils/safeRedirect.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIEWS = path.join(__dirname, '../../views');

const COMMON = {
  title: 'Main', csrfToken: 'csrf-value', jsonForScript: (v: unknown) => JSON.stringify(v), pageUrl: (n: string) => `/view/${n}`,
  lockedUnless: () => ''
};
const SIGNED_IN = { username: 'ann', displayName: 'Ann', roles: ['reader'], isAuthenticated: true };
const NAME = 'Vault locked. Select to unlock with your password.';

async function headerDoc(locals: Record<string, unknown>): Promise<Document> {
  const html = await ejs.renderFile(path.join(VIEWS, 'header.ejs'), { ...COMMON, ...locals });
  return new JSDOM(html).window.document;
}

function indicators(doc: Document): HTMLAnchorElement[] {
  return Array.from(doc.querySelectorAll<HTMLAnchorElement>('a[data-vault-locked-indicator]'));
}

describe('the header Vault locked indicator (#3343)', () => {
  const locked = { currentUser: SIGNED_IN, privateStoreLocked: true, currentUrl: '/view/Main' };

  test('shows once in the phone cluster and once in the desktop cluster while locked', async () => {
    const found = indicators(await headerDoc(locked));
    expect(found).toHaveLength(2);
    expect(found.filter(a => a.closest('.d-md-none'))).toHaveLength(1);
    expect(found.filter(a => a.closest('.d-md-flex'))).toHaveLength(1);
  });

  test('is a plain link with the accessible name and tooltip, and a decorative icon', async () => {
    for (const a of indicators(await headerDoc(locked))) {
      expect(a.getAttribute('aria-label')).toBe(NAME);
      expect(a.getAttribute('title')).toBe(NAME);
      expect(a.getAttribute('href')).toBe('/private-store/unlock?next=%2Fview%2FMain');
      expect(a.querySelector('i[aria-hidden="true"]')).not.toBeNull();
    }
  });

  test('the desktop button also shows the words, so the state is not the icon alone', async () => {
    const desktop = indicators(await headerDoc(locked)).find(a => a.closest('.d-md-flex'));
    expect(desktop?.textContent?.trim()).toBe('Vault locked');
  });

  test('keeps a query string and fragment inside the one next parameter', async () => {
    const url = '/search?q=a&b=c#top';
    const [a] = indicators(await headerDoc({ ...locked, currentUrl: url }));
    const href = new URL(a.getAttribute('href') ?? '', 'http://wiki.test');
    expect([...href.searchParams.keys()]).toEqual(['next']);
    expect(href.searchParams.get('next')).toBe(url);
    expect(safeRedirect(href.searchParams.get('next'))).toBe(url);
  });

  test.each([
    ['protocol-relative host', '//evil.example/x'],
    ['absolute URL', 'https://evil.example/'],
    ['backslash host', '/\\evil.example'],
    ['encoded line break', '/view/Main%0d%0aSet-Cookie:x=1'],
    ['script scheme', 'javascript:alert(1)']
  ])('a hostile current URL (%s) cannot send the user off site', async (_label, hostile) => {
    const found = indicators(await headerDoc({ ...locked, currentUrl: hostile }));
    expect(found.length).toBeGreaterThan(0);
    for (const a of found) {
      const href = a.getAttribute('href') ?? '';
      expect(href.startsWith('/private-store/unlock?next=')).toBe(true);
      expect(href).not.toMatch(/["'<>\s]/);
      const next = new URL(href, 'http://wiki.test').searchParams.get('next');
      const landing = safeRedirect(next);
      expect(landing.startsWith('/') && !landing.startsWith('//') && !landing.startsWith('/\\')).toBe(true);
      expect(landing).not.toMatch(/evil\.example|javascript:/);
    }
  });

  test('falls back to the home page when the current URL is empty', async () => {
    const [a] = indicators(await headerDoc({ currentUser: SIGNED_IN, privateStoreLocked: true, currentUrl: '' }));
    expect(a.getAttribute('href')).toBe('/private-store/unlock?next=%2F');
  });

  test.each([
    ['unlocked (also the state while acting for someone else)', { currentUser: SIGNED_IN, privateStoreLocked: false }],
    ['no lock state given (an account with no keys)', { currentUser: SIGNED_IN }],
    ['anonymous', { privateStoreLocked: true, currentUrl: '/view/Main' }],
    ['on the unlock page itself', { currentUser: SIGNED_IN, privateStoreLocked: true, currentUrl: '/private-store/unlock?next=%2F' }]
  ])('is absent when %s', async (_label, locals) => {
    expect(indicators(await headerDoc(locals))).toHaveLength(0);
  });
});

describe('the unlock page (#3343)', () => {
  async function unlockDoc(extra: Record<string, unknown> = {}): Promise<Document> {
    const html = await ejs.renderFile(path.join(VIEWS, 'private-store-unlock.ejs'), { ...COMMON, currentUser: SIGNED_IN, next: '/view/Main', ...extra });
    return new JSDOM(html).window.document;
  }

  test('opens by saying the vault is locked and asking for the password', async () => {
    const doc = await unlockDoc();
    const first = doc.querySelector('.card-body p');
    expect(first?.textContent?.replace(/\s+/g, ' ').trim()).toMatch(/^Your vault is locked\. Enter your password to unlock it\./);
    expect(first?.textContent).not.toMatch(/restart/i);
  });

  test('focuses the password field and keeps the recovery words as the second option', async () => {
    const doc = await unlockDoc();
    expect(doc.querySelector('#unlockPassword')?.hasAttribute('autofocus')).toBe(true);
    expect(doc.querySelector('details textarea[name="words"]')).not.toBeNull();
  });
});
