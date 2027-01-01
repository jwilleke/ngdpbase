/**
 * #2251 — the Upload file dialog: one press of Upload sends the chosen file
 * to the place selected and does not clear the file input or say "Choose a
 * file first". Renders the real header view and runs its own script in jsdom.
 */
import ejs from 'ejs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM, VirtualConsole } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIEWS = path.join(__dirname, '../../views');

const COMMON = {
  pageName: '', csrfToken: 'csrf-value', jsonForScript: (v: unknown) => JSON.stringify(v), pageUrl: (n: string) => `/view/${n}`,
  lockedUnless: () => '',
  currentUser: { username: 'ann', displayName: 'Ann', roles: ['reader'], isAuthenticated: true }
};

const PLACES = [
  { key: 'vault:default', label: 'Your private files' },
  { key: 'public', label: 'Public files' }
];

interface Posted { place: string; file: string }

async function openDialog(place: string, reply: Record<string, unknown> = {}): Promise<{ document: Document; posted: Posted[]; press: () => Promise<void> }> {
  const html = await ejs.renderFile(path.join(VIEWS, 'header.ejs'), { ...COMMON });
  const dom = new JSDOM(html, { url: 'https://wiki.example.org/', runScripts: 'dangerously', virtualConsole: new VirtualConsole() });
  const win = dom.window as unknown as Record<string, unknown> & { document: Document; Event: typeof Event; File: typeof File };
  const posted: Posted[] = [];
  const json = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
  win.bootstrap = { Modal: class { show() { /* no-op */ } hide() { /* no-op */ } } };
  win.fetch = () => json({ success: true, places: PLACES, defaultKey: 'vault:default' });
  win.csrfFetch = (_url: string, init: { body: FormData }) => {
    posted.push({ place: String(init.body.get('place')), file: (init.body.get('file') as File).name });
    return json({ success: true, name: 'a.txt', url: '/attach/a.txt', cleaned: [], ...reply });
  };
  (win as unknown as { showUploadFile(): void }).showUploadFile();
  await new Promise(r => setTimeout(r, 10));
  const document = win.document;
  const select = document.getElementById('uploadFilePlace') as HTMLSelectElement;
  select.value = place;
  select.dispatchEvent(new win.Event('change', { bubbles: true }));
  const input = document.getElementById('uploadFileInput') as HTMLInputElement;
  const file = new win.File(['hello'], 'a.txt', { type: 'text/plain' });
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  // #2918: Upload comes on when a file is chosen, so the pick fires its change event as a browser does.
  input.dispatchEvent(new win.Event('change', { bubbles: true }));
  const press = async () => {
    (document.getElementById('uploadFileSubmit') as HTMLButtonElement).click();
    await new Promise(r => setTimeout(r, 20));
  };
  return { document, posted, press };
}

describe('Upload file dialog (#2251)', () => {
  for (const place of ['public', 'vault:default']) {
    test(`pressing Upload once with a file chosen uploads it to ${place}`, async () => {
      const { document, posted, press } = await openDialog(place);
      await press();
      expect(posted).toEqual([{ place, file: 'a.txt' }]);
      const status = document.getElementById('uploadFileStatus') as HTMLElement;
      expect(status.textContent).not.toContain('Choose a file first');
      expect(status.textContent).toContain('Uploaded a.txt');
    });
  }

  // #2166: a file the cleaner could not check is kept, and the uploader reads why, in the dialog.
  test('a warning in the answer is shown under the upload, in the words the server gave', async () => {
    const note = 'Its formulas were not checked: it is password-protected, so it could not be opened. The file was kept as it is.';
    const { document, press } = await openDialog('public', { warnings: [note] });
    await press();
    const status = document.getElementById('uploadFileStatus') as HTMLElement;
    expect(status.textContent).toContain('Uploaded a.txt');
    expect(status.textContent).toContain('Please note:');
    expect(Array.from(status.querySelectorAll('li')).map(li => li.textContent)).toEqual([note]);
  });

  test('when the original was kept beside the cleaned copy, the dialog says where, and that it still has its formulas (#2166)', async () => {
    const { document, press } = await openDialog('public', { originalKept: 'a (original).xlsx' });
    await press();
    const text = (document.getElementById('uploadFileStatus') as HTMLElement).textContent ?? '';
    expect(text).toContain('a (original).xlsx');
    expect(text).toMatch(/original.*formulas/i);
  });

  test('with no warning in the answer there is no note', async () => {
    const { document, press } = await openDialog('public');
    await press();
    expect((document.getElementById('uploadFileStatus') as HTMLElement).textContent).not.toContain('Please note:');
  });

  test('does not clear the file input after uploading', async () => {
    const { document, press } = await openDialog('public');
    const input = document.getElementById('uploadFileInput') as HTMLInputElement;
    let cleared = false;
    Object.defineProperty(input, 'value', { set() { cleared = true; }, get() { return ''; }, configurable: true });
    await press();
    expect(cleared).toBe(false);
  });

  // #2918: with no file chosen Upload is off, so a press sends nothing.
  test('with no file chosen Upload is off and uploads nothing', async () => {
    const { document, posted, press } = await openDialog('public');
    const input = document.getElementById('uploadFileInput') as HTMLInputElement;
    Object.defineProperty(input, 'files', { value: [], configurable: true });
    input.dispatchEvent(new (document.defaultView as unknown as { Event: typeof Event }).Event('change', { bubbles: true }));
    expect((document.getElementById('uploadFileSubmit') as HTMLButtonElement).disabled).toBe(true);
    await press();
    expect(posted).toEqual([]);
  });

  // #2621: a second press re-sent the same file and redrew the same banner, which read as the dialog reloading.
  test('a second press after an upload sends nothing until another file is chosen', async () => {
    const { document, posted, press } = await openDialog('public');
    await press();
    await press();
    expect(posted).toEqual([{ place: 'public', file: 'a.txt' }]);
    expect((document.getElementById('uploadFileStatus') as HTMLElement).textContent).toContain('Uploaded a.txt');

    const input = document.getElementById('uploadFileInput') as HTMLInputElement;
    const view = document.defaultView as unknown as { File: typeof File; Event: typeof Event };
    Object.defineProperty(input, 'files', { value: [new view.File(['other'], 'b.txt', { type: 'text/plain' })], configurable: true });
    input.dispatchEvent(new view.Event('change', { bubbles: true }));
    await press();
    expect(posted).toEqual([{ place: 'public', file: 'a.txt' }, { place: 'public', file: 'b.txt' }]);
  });
});
