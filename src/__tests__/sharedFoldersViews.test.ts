/**
 * #3075: every place that lists a shared folder says whether it is encrypted,
 * in the words /my/vaults uses ("Encrypted", "Not encrypted"), and the
 * signed-in menu links to /shared only when the route says the reader has a
 * folder to open. Renders the real views, as Express does.
 */
import ejs from 'ejs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIEWS = path.join(__dirname, '../../views');

const ann = { username: 'ann', displayName: 'Ann', roles: ['reader'], isAuthenticated: true };
const COMMON = {
  pageName: 'Main', csrfToken: 't', jsonForScript: (v: unknown) => JSON.stringify(v), pageUrl: (n: string) => `/view/${n}`,
  lockedUnless: () => '', can: () => true, canViewAdmin: true, currentUser: ann, user: ann, userContext: ann
};

const render = async (view: string, data: Record<string, unknown>): Promise<Document> =>
  new JSDOM(await ejs.renderFile(path.join(VIEWS, `${view}.ejs`), { ...COMMON, ...data })).window.document;

const text = (el: { textContent: string | null } | null | undefined): string => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

describe('the /shared list (#3075)', () => {
  test('says Encrypted or Not encrypted beside each folder', async () => {
    const doc = await render('shared-folder', { title: 'Shared folders', folder: null, folders: ['default', 'legacy'], pages: [], mayFile: false, off: false, encrypted: { default: true, legacy: false } });
    const rows = Array.from(doc.querySelectorAll('[data-testid="shared-folders-list"] li')).map(text);
    expect(rows).toEqual(['default Encrypted', 'legacy Not encrypted']);
  });

  test('a folder missing from the answer is Not encrypted', async () => {
    const doc = await render('shared-folder', { title: 'Shared folders', folder: null, folders: ['default'], pages: [], mayFile: false, off: false });
    expect(text(doc.querySelector('[data-testid="shared-folders-list"] li'))).toBe('default Not encrypted');
  });
});

describe('one shared folder (#3075)', () => {
  test('says Encrypted beside its name', async () => {
    const doc = await render('shared-folder', { title: 'Shared folder: finance', folder: 'finance', folders: [], pages: [], mayFile: false, encrypted: true });
    expect(text(doc.querySelector('h1'))).toContain('finance');
    expect(doc.querySelector('[data-folder-badge="encrypted"]')).not.toBeNull();
    expect(text(doc.querySelector('[data-folder-badge]'))).toBe('Encrypted');
  });

  test('says Not encrypted when it is not', async () => {
    const doc = await render('shared-folder', { title: 'Shared folder: finance', folder: 'finance', folders: [], pages: [], mayFile: false, encrypted: false });
    expect(text(doc.querySelector('[data-folder-badge]'))).toBe('Not encrypted');
    expect(doc.querySelector('[data-folder-badge="not-encrypted"]')).not.toBeNull();
  });
});

describe('the Shared folders screen under /admin (#3075)', () => {
  const folder = (name: string) => ({ name, read: [], file: [], others: [] });

  test('says Encrypted or Not encrypted in each folder card', async () => {
    const doc = await render('admin-shared-folders', {
      title: 'Shared folders', folders: [folder('finance'), folder('legacy')], roles: ['admin'], unavailable: null, wordsConfirmed: true, off: false,
      success: '', error: '', encrypted: { finance: true, legacy: false }
    });
    expect(text(doc.querySelector('#shared-folder-finance [data-folder-badge]'))).toBe('Encrypted');
    expect(text(doc.querySelector('#shared-folder-legacy [data-folder-badge]'))).toBe('Not encrypted');
  });
});

describe('the menu link to /shared (#3075)', () => {
  const links = async (data: Record<string, unknown>): Promise<string[]> => {
    const doc = await render('header', data);
    return Array.from(doc.querySelectorAll('a[href="/shared"]')).map(text);
  };

  test('is in the signed-in menu when the reader has a folder to open', async () => {
    expect((await links({ hasSharedFolders: true })).length).toBeGreaterThan(0);
    expect((await links({ hasSharedFolders: true })).every((t) => t === 'Shared folders')).toBe(true);
  });

  test('is not there when the reader has none, or the answer is missing', async () => {
    expect(await links({ hasSharedFolders: false })).toEqual([]);
    expect(await links({})).toEqual([]);
  });
});
