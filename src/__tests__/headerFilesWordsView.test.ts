/**
 * #1858 first step: the header says "Files", not "Attachments" / "Browse Assets",
 * and the old script name `openBrowseAttachments` keeps working for cached
 * pages and the editor. Renders the real header view and reads the DOM.
 */
import ejs from 'ejs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIEWS = path.join(__dirname, '../../views');

const COMMON = {
  title: 'Search', csrfToken: 'csrf-value', jsonForScript: (v: unknown) => JSON.stringify(v), pageUrl: (n: string) => `/view/${n}`,
  lockedUnless: () => ''
};
const ADMIN = { username: 'root', displayName: 'Root', roles: ['admin'], isAuthenticated: true };
const EDITOR = { username: 'ann', displayName: 'Ann', roles: ['editor'], isAuthenticated: true };

async function renderHeader(locals: Record<string, unknown>): Promise<string> {
  return ejs.renderFile(path.join(VIEWS, 'header.ejs'), { ...COMMON, ...locals });
}

function text(el: Element): string {
  return (el.textContent ?? '').replace(/\s+/g, ' ').trim();
}

describe('header.ejs Files wording (#1858)', () => {
  test('the admin Management group has "Manage files" linking to /admin/files and no "Attachments" item', async () => {
    const html = await renderHeader({ currentUser: ADMIN, canViewAdmin: true });
    const doc = new JSDOM(html).window.document;
    const items = Array.from(doc.querySelectorAll('#userDropdown ~ .dropdown-menu a.dropdown-item'));
    const labels = items.map(text);
    expect(labels).toContain('Manage files');
    expect(labels).not.toContain('Attachments');
    const manage = items.find(a => text(a) === 'Manage files');
    expect(manage?.getAttribute('href')).toBe('/admin/files');
  });

  test('an editor who can create pages sees "Browse files" in the More menu and the mobile menu, never "Browse Assets"', async () => {
    const can = (perm: string): boolean => perm === 'page-create';
    const html = await renderHeader({ currentUser: EDITOR, can, canCreatePage: true, pageName: 'Main' });
    const doc = new JSDOM(html).window.document;
    const browse = Array.from(doc.querySelectorAll('a')).filter(a => (a.getAttribute('onclick') ?? '').includes('openBrowseFiles'));
    expect(browse.length).toBeGreaterThanOrEqual(1);
    for (const a of browse) expect(text(a)).toBe('Browse files');
    expect(html).not.toContain('Browse Assets');
  });
});

describe('header.ejs script aliases (#1858)', () => {
  async function headerWindow(): Promise<Record<string, unknown>> {
    const html = await renderHeader({ currentUser: EDITOR });
    // Runs the header's inline scripts as a browser would; one that throws on a
    // missing browser global leaves the hoisted function declarations in place.
    const dom = new JSDOM(html, { runScripts: 'dangerously', url: 'http://localhost/edit/Main' });
    return dom.window;
  }

  test('openBrowseFiles opens the picker on an edit page', async () => {
    const win = await headerWindow();
    const open = vi.fn();
    win.openAssetPicker = open;
    (win.openBrowseFiles as () => void)();
    expect(open).toHaveBeenCalledTimes(1);
  });

  test('the old name openBrowseAttachments still opens the picker (cached pages, _basicEditor.ejs)', async () => {
    const win = await headerWindow();
    const open = vi.fn();
    win.openAssetPicker = open;
    (win.openBrowseAttachments as () => void)();
    expect(open).toHaveBeenCalledTimes(1);
  });
});
