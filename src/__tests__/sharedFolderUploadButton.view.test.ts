/**
 * #2164: a shared folder's page (`/shared/<folder>`) has an Upload file
 * button when the route says the viewer may upload to that folder
 * (`mayUpload`), and not otherwise. The button follows `mayUpload` alone:
 * `mayFile` (the permission to file a page) neither adds it nor removes it.
 * Renders the real view, as Express does.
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

const folderPage = async (data: Record<string, unknown>): Promise<Document> => {
  const html = await ejs.renderFile(path.join(VIEWS, 'shared-folder.ejs'), {
    ...COMMON, title: 'Shared folder: finance', folder: 'finance', folders: [], pages: [], encrypted: false, ...data
  });
  return new JSDOM(html).window.document;
};

const button = (doc: Document) => doc.querySelector('[data-testid="shared-folder-upload"]');

describe('the Upload file button on a shared folder page (#2164)', () => {
  test('is there, and opens the Upload file dialog, when the viewer may upload to the folder', async () => {
    const doc = await folderPage({ mayFile: true, mayUpload: true });
    const el = button(doc);
    expect(el).not.toBeNull();
    expect((el?.textContent ?? '').replace(/\s+/g, ' ').trim()).toBe('Upload file');
    expect(el?.getAttribute('data-action')).toBe('showUploadFile');
    expect(el?.hasAttribute('onclick')).toBe(false);
  });

  test('is not there when the viewer may not upload to the folder', async () => {
    expect(button(await folderPage({ mayFile: false, mayUpload: false }))).toBeNull();
  });

  test('is not there when the route says nothing about it', async () => {
    expect(button(await folderPage({ mayFile: true }))).toBeNull();
  });

  test('does not depend on mayFile: a viewer who can file a page but not upload gets no button', async () => {
    const doc = await folderPage({ mayFile: true, mayUpload: false });
    expect(button(doc)).toBeNull();
    expect(doc.querySelector('[data-testid="shared-folder-new"]')).not.toBeNull();
  });

  test('does not depend on mayFile: a viewer who can upload but not file a page gets the button and no New page', async () => {
    const doc = await folderPage({ mayFile: false, mayUpload: true });
    expect(button(doc)).not.toBeNull();
    expect(doc.querySelector('[data-testid="shared-folder-new"]')).toBeNull();
  });

  test('the /shared list has no Upload file button', async () => {
    const doc = await folderPage({ folder: null, folders: ['finance'], mayFile: false, mayUpload: true, off: false });
    expect(button(doc)).toBeNull();
  });
});
