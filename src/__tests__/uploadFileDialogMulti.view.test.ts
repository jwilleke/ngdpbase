/**
 * #1855 — the Upload file dialog takes several files, a folder and a zip.
 * Renders the real header view and runs its script in jsdom, as the browser
 * does. One plain file still goes to POST /files/upload; anything else goes
 * to the import door with each file's relative path, and the dialog shows
 * each file's own status.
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

interface Sent { url: string; body: FormData }
interface DialogWindow {
  document: Document;
  File: typeof File;
  FormData: typeof FormData;
  eval(code: string): void;
  [name: string]: unknown;
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

async function open(runFiles: Array<{ name: string; status: string; message?: string }> = []): Promise<{ win: DialogWindow; sent: Sent[] }> {
  const html = await ejs.renderFile(path.join(VIEWS, 'header.ejs'), { ...COMMON });
  const dom = new JSDOM(html, { url: 'https://wiki.example.org/view/Main', runScripts: 'dangerously', virtualConsole: new VirtualConsole() });
  const win = dom.window as unknown as DialogWindow;
  const sent: Sent[] = [];
  win.bootstrap = { Modal: class { show(): void { /* no-op */ } hide(): void { /* no-op */ } } };
  win.fetch = async (url: string) => {
    if (String(url).startsWith('/files/places')) {
      return { json: async () => ({ success: true, places: [{ key: 'public', label: 'Public files' }, { key: 'vault:vault', label: 'Private: vault' }], defaultKey: 'vault:vault' }) };
    }
    if (String(url).startsWith('/import/runs/')) {
      return { ok: true, status: 200, json: async () => ({ success: true, run: { state: 'done', files: runFiles } }) };
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  win.csrfFetch = async (url: string, init: { body: FormData }) => {
    sent.push({ url, body: init.body });
    return url === '/import'
      ? { ok: true, status: 202, json: async () => ({ success: true, runId: 'run-1' }) }
      : { ok: true, status: 200, json: async () => ({ success: true, name: 'one.txt', url: '/attachments/x', encodingFormat: 'text/plain', cleaned: [] }) };
  };
  (win.showUploadFile as () => void)();
  await flush();
  return { win, sent };
}

/** Choose `files` in an input the way a browser does; `relative` sets each one's `webkitRelativePath`. */
function choose(win: DialogWindow, inputId: string, files: Array<{ name: string; relative?: string; type?: string }>): void {
  const input = win.document.getElementById(inputId) as HTMLInputElement;
  const list = files.map((f) => {
    const file = new win.File(['x'], f.name, { type: f.type ?? 'text/plain' });
    Object.defineProperty(file, 'webkitRelativePath', { value: f.relative ?? '' });
    return file;
  });
  Object.defineProperty(input, 'files', { value: list, configurable: true });
  input.dispatchEvent(new (win as unknown as { Event: typeof Event }).Event('change'));
}

const submit = async (win: DialogWindow): Promise<void> => {
  (win.document.getElementById('uploadFileSubmit') as HTMLButtonElement).click();
  await flush();
};

describe('#1855 the Upload file dialog', () => {
  test('takes several files and a folder pick', async () => {
    const { win } = await open();
    expect((win.document.getElementById('uploadFileInput') as HTMLInputElement).multiple).toBe(true);
    expect(win.document.getElementById('uploadFolderInput')?.hasAttribute('webkitdirectory')).toBe(true);
  });

  test('one plain file still goes to POST /files/upload, unchanged', async () => {
    const { win, sent } = await open();
    choose(win, 'uploadFileInput', [{ name: 'one.txt' }]);
    await submit(win);

    expect(sent.map((s) => s.url)).toEqual(['/files/upload']);
    expect((sent[0].body.get('file') as File).name).toBe('one.txt');
    expect(sent[0].body.get('place')).toBe('vault:vault');
    expect(sent[0].body.has('paths')).toBe(false);
  });

  test('several files go to the import door with the chosen place and each name as its path', async () => {
    const { win, sent } = await open();
    choose(win, 'uploadFileInput', [{ name: 'a.txt' }, { name: 'b.txt' }]);
    await submit(win);

    expect(sent.map((s) => s.url)).toEqual(['/import']);
    expect(sent[0].body.get('receiver')).toBe('core.files-in-place');
    expect(sent[0].body.get('target')).toBe('vault:vault');
    expect(sent[0].body.getAll('paths')).toEqual(['a.txt', 'b.txt']);
    expect(sent[0].body.getAll('files').map((f) => (f as File).name)).toEqual(['a.txt', 'b.txt']);
  });

  test('a folder pick sends each file under its relative path', async () => {
    const { win, sent } = await open();
    choose(win, 'uploadFolderInput', [{ name: 'a.txt', relative: 'photos/2026/a.txt' }, { name: 'b.txt', relative: 'photos/b.txt' }]);
    await submit(win);

    expect(sent.map((s) => s.url)).toEqual(['/import']);
    expect(sent[0].body.getAll('paths')).toEqual(['photos/2026/a.txt', 'photos/b.txt']);
  });

  test('a zip alone goes to the import door, which unpacks it', async () => {
    const { win, sent } = await open();
    choose(win, 'uploadFileInput', [{ name: 'bundle.zip', type: 'application/zip' }]);
    await submit(win);

    expect(sent.map((s) => s.url)).toEqual(['/import']);
    expect(sent[0].body.getAll('paths')).toEqual(['bundle.zip']);
  });

  test('shows each file\'s own status, as text', async () => {
    const { win } = await open([
      { name: 'photos/a.txt', status: 'imported' },
      { name: 'photos/<b>.txt', status: 'refused', message: 'not allowed' }
    ]);
    choose(win, 'uploadFolderInput', [{ name: 'a.txt', relative: 'photos/a.txt' }, { name: '<b>.txt', relative: 'photos/<b>.txt' }]);
    await submit(win);

    const rows = [...win.document.querySelectorAll('#uploadFileStatus li')].map((li) => li.textContent);
    expect(rows).toEqual(['photos/a.txt: imported', 'photos/<b>.txt: refused (not allowed)']);
    expect(win.document.querySelector('#uploadFileStatus b')).toBeNull();
  });
});
