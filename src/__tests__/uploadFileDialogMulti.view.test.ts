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

type Answer = () => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

async function open(runFiles: Array<{ name: string; status: string; message?: string }> = [], importAnswer?: Answer): Promise<{ win: DialogWindow; sent: Sent[] }> {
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
    if (url === '/import' && importAnswer) return importAnswer();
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
    expect(rows[0]).toBe('photos/a.txt: imported');
    expect(rows[1]).toMatch(/^photos\/<b>\.txt: refused \(not allowed\)\. /);
    expect(win.document.querySelector('#uploadFileStatus b')).toBeNull();
  });

  const text = (win: DialogWindow, selector: string): string => win.document.querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim() ?? '';

  test('is titled Upload files, and the description says it applies to every file', async () => {
    const { win } = await open();
    expect(text(win, '#uploadFileTitle')).toBe('Upload files');
    expect(text(win, 'label[for="uploadFileDescription"]')).toBe('Description (applies to every file)');
  });

  test('the native inputs are hidden behind labelled buttons that open them', async () => {
    const { win } = await open();
    expect(text(win, '#uploadFileChoose')).toBe('Choose files');
    expect(text(win, '#uploadFolderChoose')).toBe('Choose a folder');
    for (const id of ['uploadFileInput', 'uploadFolderInput']) {
      expect(win.document.getElementById(id)?.classList.contains('d-none')).toBe(true);
    }
    let opened = '';
    for (const id of ['uploadFileInput', 'uploadFolderInput']) {
      win.document.getElementById(id)?.addEventListener('click', () => { opened += id + ' '; });
    }
    (win.document.getElementById('uploadFileChoose') as HTMLButtonElement).click();
    (win.document.getElementById('uploadFolderChoose') as HTMLButtonElement).click();
    expect(opened).toBe('uploadFileInput uploadFolderInput ');
  });

  test('#2918 the help line says a chosen zip is unpacked, in one sentence', async () => {
    const { win } = await open();
    const help = text(win, '#uploadFileInput ~ .form-text');
    expect(help).toMatch(/zip/i);
    expect(help).toMatch(/unpack/i);
    expect(help.split('.').filter((part) => part.trim()).length).toBe(1);
    expect(win.document.body.textContent).not.toContain('Choose files or a zip');
  });

  test('#2918 Upload stays off after the places load with nothing chosen, and comes on with one plain file', async () => {
    const { win } = await open();
    const upload = win.document.getElementById('uploadFileSubmit') as HTMLButtonElement;
    expect((win.document.getElementById('uploadFilePlace') as HTMLSelectElement).disabled).toBe(false);
    expect(upload.disabled).toBe(true);
    choose(win, 'uploadFileInput', [{ name: 'one.txt' }]);
    expect(upload.disabled).toBe(false);
  });

  test('#2918 changing the place with nothing chosen leaves Upload off; with a file chosen it stays on', async () => {
    const { win } = await open();
    const upload = win.document.getElementById('uploadFileSubmit') as HTMLButtonElement;
    const place = win.document.getElementById('uploadFilePlace') as HTMLSelectElement;
    const changed = (): void => { place.dispatchEvent(new (win as unknown as { Event: typeof Event }).Event('change')); };
    place.value = 'public';
    changed();
    expect(upload.disabled).toBe(true);
    choose(win, 'uploadFolderInput', [{ name: 'a.txt', relative: 'photos/a.txt' }]);
    expect(upload.disabled).toBe(false);
    place.value = 'vault:vault';
    changed();
    expect(upload.disabled).toBe(false);
  });

  test('the files picker is the one full-width control; the folder pick is a link button on the same row', async () => {
    const { win } = await open();
    const files = win.document.getElementById('uploadFileChoose') as HTMLElement;
    const folder = win.document.getElementById('uploadFolderChoose') as HTMLElement;
    expect(files.classList.contains('btn-outline-secondary')).toBe(true);
    expect(files.classList.contains('flex-grow-1')).toBe(true);
    expect(folder.classList.contains('btn-link')).toBe(true);
    expect(files.closest('.upload-pick-row')).not.toBeNull();
    expect(files.closest('.upload-pick-row')).toBe(folder.closest('.upload-pick-row'));
  });

  test('shows the count of what was chosen beside each button', async () => {
    const { win } = await open();
    expect(text(win, '#uploadFileCount')).toBe('');
    choose(win, 'uploadFileInput', [{ name: 'a.txt' }, { name: 'b.txt' }]);
    expect(text(win, '#uploadFileCount')).toBe('2 files');
    choose(win, 'uploadFolderInput', [{ name: 'a.txt', relative: 'photos/a.txt' }, { name: 'b.txt', relative: 'photos/b.txt' }, { name: 'c.txt', relative: 'photos/c.txt' }]);
    expect(text(win, '#uploadFolderCount')).toBe('3 files');
    choose(win, 'uploadFolderInput', [{ name: 'a.txt', relative: 'photos/a.txt' }]);
    expect(text(win, '#uploadFolderCount')).toBe('1 file');
  });

  test('every button and field is at least 44 px tall', async () => {
    const { win } = await open();
    for (const id of ['uploadFileChoose', 'uploadFolderChoose', 'uploadFilePlace', 'uploadFileSubmit', 'uploadFileClose']) {
      expect((win.document.getElementById(id) as HTMLElement).style.minHeight, id).toBe('44px');
    }
  });

  test('says in one line what sealed means for a private vault', async () => {
    const { win } = await open();
    expect(text(win, '#uploadFilePlaceHint')).toMatch(/sealed.*encrypted.*unlock/i);
  });

  test('while uploading, says how many files, and Upload stays off', async () => {
    const { win } = await open([], () => new Promise(() => { /* never answers */ }));
    choose(win, 'uploadFileInput', [{ name: 'a.txt' }, { name: 'b.txt' }, { name: 'c.txt' }]);
    await submit(win);
    expect(text(win, '#uploadFileStatus')).toContain('Uploading 3 files');
    expect((win.document.getElementById('uploadFileSubmit') as HTMLButtonElement).disabled).toBe(true);
  });

  test('a mixed result says how many were not stored and what to do about each', async () => {
    const { win } = await open([
      { name: 'photos/a.txt', status: 'imported' },
      { name: 'photos/a-very-long-folder-name/with/many/levels/b.txt', status: 'failed', message: 'could not be read' }
    ]);
    choose(win, 'uploadFolderInput', [{ name: 'a.txt', relative: 'photos/a.txt' }, { name: 'b.txt', relative: 'photos/a-very-long-folder-name/with/many/levels/b.txt' }]);
    await submit(win);
    expect(text(win, '#uploadFileStatus')).toContain('1 of 2 files were not stored');
    const rows = [...win.document.querySelectorAll('#uploadFileStatus li')];
    expect(rows[1].textContent).toMatch(/failed \(could not be read\)\. Not stored: check the file and upload it again\./);
    expect(rows.every((li) => li.classList.contains('text-break'))).toBe(true);
  });

  test('a whole-request error stays in the dialog, says nothing was stored and what to do', async () => {
    const { win } = await open([], async () => ({ ok: false, status: 400, json: async () => ({ success: false, error: 'The vault is locked' }) }));
    choose(win, 'uploadFileInput', [{ name: 'a.txt' }, { name: 'b.txt' }]);
    await submit(win);
    const status = text(win, '#uploadFileStatus');
    expect(status).toContain('The vault is locked');
    expect(status).toMatch(/Nothing was stored\. .*try again/);
    expect((win.document.getElementById('uploadFileSubmit') as HTMLButtonElement).disabled).toBe(false);
  });

  test('after a result Close is the primary button and Upload steps back', async () => {
    const { win } = await open([{ name: 'a.txt', status: 'imported' }, { name: 'b.txt', status: 'imported' }]);
    const closeBtn = win.document.getElementById('uploadFileClose') as HTMLElement;
    const upload = win.document.getElementById('uploadFileSubmit') as HTMLElement;
    expect(closeBtn.classList.contains('btn-secondary')).toBe(true);
    choose(win, 'uploadFileInput', [{ name: 'a.txt' }, { name: 'b.txt' }]);
    await submit(win);
    expect(closeBtn.classList.contains('btn-primary')).toBe(true);
    expect(upload.classList.contains('btn-primary')).toBe(false);
  });
});
