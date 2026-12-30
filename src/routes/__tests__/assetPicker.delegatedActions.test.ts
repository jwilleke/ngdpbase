/**
 * #1704 step 4: the asset picker's Insert, Copy and Delete buttons are drawn
 * by script into the results container, so they carry `data-ap-action` and
 * `data-ap-idx` and one delegated listener on that container runs them, not
 * `onclick=` strings that a strict script-src blocks (#1489).
 *
 * Renders the real _asset-picker.ejs and runs its script in jsdom with a
 * stubbed search response, as assetPicker.mediaLinks.render.test.ts does.
 */
import { describe, it, expect } from 'vitest';
import ejs from 'ejs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PARTIAL = path.join(__dirname, '../../../views/_asset-picker.ejs');

const BAD = 'x"\'><img src=x onerror=alert(1)>';

const results = [
  { id: 'att-1', providerId: 'local', filename: 'notes.pdf', encodingFormat: 'application/pdf', url: '/attachments/att-1', canDelete: true, insertSnippet: "[{ATTACH src='notes.pdf'}]" },
  { id: 'page-1', providerId: 'page', name: 'Dog Care', filename: 'Dog Care', url: '/view/Dog%20Care', insertSnippet: '[Dog Care](Dog Care)' },
  { id: 'att-2', providerId: 'local', filename: 'b.pdf', description: BAD, encodingFormat: 'application/pdf', url: '/attachments/att-2', canDelete: true, insertSnippet: `[{ATTACH src='${BAD}'}]` }
];

interface Picker {
  dom: JSDOM;
  w: Record<string, any>;
  doc: Document;
  script: string;
  results: HTMLElement;
  textarea: HTMLTextAreaElement;
  fetched: Array<{ url: string; method: string }>;
  copied: string[];
  dialogs: Array<Record<string, unknown>>;
  settle: () => Promise<void>;
  run: () => Promise<void>;
}

const settle = () => new Promise<void>(r => setTimeout(r, 40));

async function openPicker(opts: { mode?: 'page' | 'modal'; insert?: boolean; view?: 'list' | 'grid'; confirm?: boolean } = {}): Promise<Picker> {
  const { mode = 'page', insert = true, view = 'list', confirm = true } = opts;
  const html = await ejs.renderFile(PARTIAL, {
    assetPickerMode: mode,
    assetPickerInsert: insert,
    locals: { cspNonce: 'n' },
    jsonForScript: (v: unknown) => JSON.stringify(v ?? '').replace(/</g, '\\u003c')
  });
  const dom = new JSDOM('<!doctype html><body><textarea id="content"></textarea>' + html + '</body>', {
    runScripts: 'outside-only',
    url: 'https://wiki.test/search?q=dog'
  });
  const w = dom.window as unknown as Record<string, any>;
  w.localStorage.setItem('ap-view', view);
  const fetched: Picker['fetched'] = [];
  const copied: string[] = [];
  const dialogs: Picker['dialogs'] = [];
  const ok = { ok: true, json: async () => ({ success: true, results, total: results.length }) };
  w.csrfFetch = async (url: string, init?: { method?: string }) => {
    fetched.push({ url, method: init?.method ?? 'GET' });
    return ok;
  };
  w.fetch = async () => ok;
  w.WikiPagination = new Proxy({}, { get: () => () => {} });
  w.bootstrap = { Modal: { getInstance: () => ({ hide: () => {} }) }, Toast: class { show() {} } };
  Object.defineProperty(w.navigator, 'clipboard', { value: { writeText: async (t: string) => { copied.push(t); } }, configurable: true });
  w.AssetDelete = { confirmText: () => 'sure?', failureText: (s: number) => 'failed ' + s };
  w.AssetDeleteDialog = { confirmDelete: async (arg: Record<string, unknown>) => { dialogs.push(arg); return confirm; } };
  w.alert = () => {};
  const script = Array.from(dom.window.document.querySelectorAll('script'))
    .map(s => s.textContent ?? '')
    .find(t => t.includes('_apRow')) as string;
  const run = async () => { dom.window.eval(script); await settle(); };
  await run();
  const doc = dom.window.document;
  return {
    dom, w, doc, script, fetched, copied, dialogs, settle, run,
    results: doc.getElementById('ap-results') as HTMLElement,
    textarea: doc.getElementById('content') as HTMLTextAreaElement
  };
}

const click = (p: Picker, el: Element | null) => {
  expect(el).not.toBeNull();
  (el as HTMLElement).dispatchEvent(new (p.w.MouseEvent as typeof MouseEvent)('click', { bubbles: true, cancelable: true }));
};

const deletes = (p: Picker) => p.fetched.filter(f => f.method === 'DELETE');

describe('asset picker buttons are delegated (#1704 step 4)', () => {
  for (const view of ['list', 'grid'] as const) {
    it(`${view} view: no result carries an inline handler, and the buttons name their action and index`, async () => {
      const p = await openPicker({ view });
      expect(Array.from(p.results.querySelectorAll('*')).filter(el => el.getAttributeNames().some(n => /^on/i.test(n)))).toEqual([]);
      expect(p.results.querySelector('img[onerror]')).toBeNull();
      const acts = Array.from(p.results.querySelectorAll('[data-ap-action="act"]')).map(b => b.getAttribute('data-ap-idx'));
      const dels = Array.from(p.results.querySelectorAll('[data-ap-action="delete"]')).map(b => b.getAttribute('data-ap-idx'));
      expect(acts).toEqual(['0', '1', '2']);
      expect(dels).toEqual(['0', '2']);
    });

    it(`${view} view: Insert puts the snippet in the editor once`, async () => {
      const p = await openPicker({ view });
      click(p, p.results.querySelector('[data-ap-action="act"][data-ap-idx="1"]'));
      expect(p.textarea.value).toBe('[Dog Care](Dog Care)');
    });

    it(`${view} view: Copy sends the snippet to the clipboard`, async () => {
      const p = await openPicker({ view, insert: false });
      click(p, p.results.querySelector('[data-ap-action="act"][data-ap-idx="0"]'));
      await p.settle();
      expect(p.copied).toEqual(["[{ATTACH src='notes.pdf'}]"]);
    });

    it(`${view} view: Delete opens the dialog for that file, sends nothing when it is cancelled and DELETE when confirmed`, async () => {
      const cancelled = await openPicker({ view, confirm: false });
      click(cancelled, cancelled.results.querySelector('[data-ap-action="delete"][data-ap-idx="0"]'));
      await cancelled.settle();
      expect(cancelled.dialogs).toHaveLength(1);
      expect(cancelled.dialogs[0]).toMatchObject({ type: 'file', id: 'att-1' });
      expect(deletes(cancelled)).toEqual([]);

      const confirmed = await openPicker({ view, confirm: true });
      click(confirmed, confirmed.results.querySelector('[data-ap-action="delete"][data-ap-idx="0"]'));
      await confirmed.settle();
      expect(deletes(confirmed)).toEqual([{ url: '/attachments/att-1', method: 'DELETE' }]);
    });
  }

  it('modal mode (the editor dialog): Insert puts the snippet at the cursor', async () => {
    const p = await openPicker({ mode: 'modal' });
    p.textarea.value = 'ab';
    p.textarea.setSelectionRange(1, 1);
    click(p, p.results.querySelector('[data-ap-action="act"][data-ap-idx="1"]'));
    expect(p.textarea.value).toBe('a[Dog Care](Dog Care)b');
  });

  it('a click on the icon inside a button runs the button', async () => {
    const p = await openPicker();
    click(p, p.results.querySelector('[data-ap-action="act"][data-ap-idx="1"] i'));
    expect(p.textarea.value).toBe('[Dog Care](Dog Care)');
  });

  it('a result added after load works, and an index with no item, or not a whole number, does nothing', async () => {
    const p = await openPicker();
    for (const idx of ['99', '-1', '1.5', 'abc', '', '1e1', '0x1']) {
      p.results.insertAdjacentHTML('beforeend', `<button class="late" data-ap-action="act" data-ap-idx="${idx}">x</button>`);
    }
    for (const b of Array.from(p.results.querySelectorAll('.late'))) click(p, b);
    p.results.insertAdjacentHTML('beforeend', '<button id="late-ok" data-ap-action="act" data-ap-idx="1">x</button>');
    expect(p.textarea.value).toBe('');
    click(p, p.doc.getElementById('late-ok'));
    expect(p.textarea.value).toBe('[Dog Care](Dog Care)');
    expect(deletes(p)).toEqual([]);
  });

  it('an unknown data-ap-action does nothing', async () => {
    const p = await openPicker();
    p.results.insertAdjacentHTML('beforeend', '<button id="x" data-ap-action="evil" data-ap-idx="1">x</button>');
    click(p, p.doc.getElementById('x'));
    expect(p.textarea.value).toBe('');
  });

  it('a delete on an index of a page result sends nothing', async () => {
    const p = await openPicker();
    p.results.insertAdjacentHTML('beforeend', '<button id="x" data-ap-action="delete" data-ap-idx="1">x</button>');
    click(p, p.doc.getElementById('x'));
    await p.settle();
    expect(p.dialogs).toEqual([]);
    expect(deletes(p)).toEqual([]);
  });

  it('a name with quotes and markup adds no attribute or element to a button', async () => {
    const p = await openPicker({ view: 'grid' });
    expect(p.results.querySelector('img[onerror]')).toBeNull();
    for (const b of Array.from(p.results.querySelectorAll('button'))) {
      expect(b.getAttributeNames().filter(n => n.startsWith('on'))).toEqual([]);
    }
    const del = p.results.querySelector('[data-ap-action="delete"][data-ap-idx="2"]') as HTMLElement;
    expect(del.getAttribute('aria-label')).toBe('Delete ' + BAD);
  });

  it('the picker opened twice on one page: one click on Insert inserts once', async () => {
    const p = await openPicker();
    await p.run();
    expect(p.results.querySelectorAll('[data-ap-action="act"]').length).toBeGreaterThan(0);
    click(p, p.results.querySelector('[data-ap-action="act"][data-ap-idx="1"]'));
    expect(p.textarea.value).toBe('[Dog Care](Dog Care)');
  });
});
