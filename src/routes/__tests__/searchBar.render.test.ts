/**
 * #2302: the search bar on /search, and the editor's insert dialog without it.
 *
 * Renders the real _asset-picker.ejs as browse-attachments.ejs and
 * _basicEditor.ejs include it, runs its scripts in jsdom with a stubbed
 * search response, and reads what a person sees.
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect } from 'vitest';
import ejs from 'ejs';
import path from 'path';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import { searchPageBar } from '../../utils/searchBarMenus';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PICKER = path.join(__dirname, '../../../views/_asset-picker.ejs');
const BAR_JS = readFileSync(path.join(__dirname, '../../../public/js/wiki-search-bar.js'), 'utf8');

const results = [
  { id: 'Budget', providerId: 'page', name: 'Budget', description: 'The yearly budget', url: '/view/Budget', metadata: { lastModified: '2026-03-01' } },
  { id: 'f1', providerId: 'local', filename: 'minutes.pdf', encodingFormat: 'application/pdf', url: '/attachments/f1' }
];
const facets = {
  authors: [{ value: 'Jim Willeke', label: 'Jim Willeke' }],
  editors: [{ value: 'Molly Reader', label: 'Molly Reader' }],
  categories: [{ value: 'general', label: 'general' }]
};

async function render(locals: Record<string, unknown>, url = '/search') {
  const html = await ejs.renderFile(PICKER, {
    locals: { cspNonce: 'n' },
    jsonForScript: (v: unknown) => JSON.stringify(v ?? '').replace(/</g, '\\u003c'),
    ...locals
  });
  const dom = new JSDOM('<!doctype html><body>' + html + '</body>', { runScripts: 'outside-only', url: 'https://site.test' + url });
  const w = dom.window as unknown as Record<string, any>;
  const asked: string[] = [];
  const ok = { ok: true, json: async () => ({ success: true, results, total: 2, facets }) };
  w.csrfFetch = async (u: string) => { asked.push(u); return ok; };
  w.fetch = async () => ok;
  w.WikiPagination = new Proxy({}, { get: () => () => {} });
  w.history.replaceState = () => {};
  w.matchMedia = () => ({ matches: false, addEventListener: () => {} });
  if (dom.window.document.querySelector('[data-search-bar]')) dom.window.eval(BAR_JS);
  for (const s of Array.from(dom.window.document.querySelectorAll('script'))) {
    if (s.textContent && s.textContent.includes('_apRow')) dom.window.eval(s.textContent);
  }
  await new Promise(r => setTimeout(r, 50));
  return { doc: dom.window.document, asked };
}

const bar = (density = 'comfortable') => searchPageBar({ keywords: ['budget'], q: '', fulltext: false, density, signedIn: true });

describe('#2302 the search bar in the picker on /search', () => {
  it('shows the approved bar: the box with clear, Search and the gear, then Count and the menus in order', async () => {
    const { doc } = await render({ assetPickerMode: 'page', assetPickerBar: bar() });
    const root = doc.querySelector('[data-search-bar]')!;
    expect(root.querySelector('[data-sb-input]')).not.toBeNull();
    expect(root.querySelector('[data-sb-clear]')?.getAttribute('aria-label')).toBe('Clear the search');
    expect(root.querySelector('[data-sb-submit]')?.textContent).toContain('Search');
    expect(root.querySelector('[data-sb-gear]')?.getAttribute('aria-label')).toBe('Search settings');
    expect(root.querySelector('[data-sb-fulltext]')).not.toBeNull();
    expect(root.querySelector('[data-sb-count]')?.textContent).toBe('Count: 2');
    const order = Array.from(root.querySelectorAll('[data-sb-menus] select')).map(s => s.getAttribute('aria-label'));
    expect(order).toEqual(['Source', 'Author', 'Editor', 'Keyword', 'Category', 'Sort']);
    const source = root.querySelector('select[data-sb-key="source"]') as HTMLSelectElement;
    expect(source.selectedOptions[0].textContent).toBe('Source: Files');
    const sort = root.querySelector('select[data-sb-key="sort"]') as HTMLSelectElement;
    expect(sort.selectedOptions[0].textContent).toBe('Newest');
    expect(root.querySelectorAll('[data-sb-density]').length).toBe(2);
    // Plain words only (Jim, 2026-11-07).
    expect(root.textContent).not.toMatch(/asset|provider|searchIn/i);
  });

  it('replaces the picker\'s own filter row, sort menu and view toggle', async () => {
    const { doc } = await render({ assetPickerMode: 'page', assetPickerBar: bar() });
    for (const id of ['ap-query', 'ap-source', 'ap-sort', 'ap-sort-btn', 'ap-view-list', 'ap-fulltext']) {
      expect(doc.getElementById(id)).toBeNull();
    }
  });

  it('searches with the bar\'s parameters and fills the menus from the answer', async () => {
    const { doc, asked } = await render({ assetPickerMode: 'page', assetPickerBar: bar() });
    const params = new URLSearchParams(asked[0].split('?')[1]);
    expect(params.get('types')).toBe('all');
    expect(params.get('type')).toBe('file');
    expect(params.get('sort')).toBe('date');
    expect(params.get('order')).toBe('desc');
    expect(params.get('pageSize')).toBe('48');
    const author = doc.querySelector('select[data-sb-key="author"]') as HTMLSelectElement;
    expect(Array.from(author.options).map(o => o.textContent)).toEqual(['Author', 'Jim Willeke']);
    expect(doc.getElementById('ap-results')!.textContent).toContain('Budget');
  });

  it('an older search that answers late does not overwrite a newer one', async () => {
    const html = await ejs.renderFile(PICKER, {
      locals: { cspNonce: 'n' },
      jsonForScript: (v: unknown) => JSON.stringify(v ?? '').replace(/</g, '\\u003c'),
      assetPickerMode: 'page', assetPickerBar: bar()
    });
    const dom = new JSDOM('<!doctype html><body>' + html + '</body>', { runScripts: 'outside-only', url: 'https://site.test/search' });
    const w = dom.window as unknown as Record<string, any>;
    const pending: Array<(total: number) => void> = [];
    w.csrfFetch = () => new Promise((resolve) => {
      pending.push((total: number) => resolve({ ok: true, json: async () => ({ success: true, results, total, facets }) }));
    });
    w.fetch = w.csrfFetch;
    w.WikiPagination = new Proxy({}, { get: () => () => {} });
    w.history.replaceState = () => {};
    w.matchMedia = () => ({ matches: false, addEventListener: () => {} });
    dom.window.eval(BAR_JS);
    for (const s of Array.from(dom.window.document.querySelectorAll('script'))) {
      if (s.textContent && s.textContent.includes('_apRow')) dom.window.eval(s.textContent);
    }
    const doc = dom.window.document;
    const source = doc.querySelector('select[data-sb-key="source"]');
    source.value = 'pages';
    source.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    expect(pending.length).toBe(2);
    pending[1](5);
    await new Promise(r => setTimeout(r, 20));
    pending[0](152);
    await new Promise(r => setTimeout(r, 20));
    expect(doc.querySelector('[data-sb-count]').textContent).toBe('Count: 5');
  });

  it('a person who chose Compact sees one line per result', async () => {
    const { doc } = await render({ assetPickerMode: 'page', assetPickerBar: bar('compact') });
    expect(doc.getElementById('ap-results-wrap')!.classList.contains('search-compact')).toBe(true);
  });
});

describe('#2302 the editor\'s insert dialog keeps the picker unchanged', () => {
  it('renders without the bar, with its own filter row, sort menu and view toggle', async () => {
    const { doc, asked } = await render({ assetPickerMode: 'modal', assetPickerInsert: true, assetPickerPageName: 'Some Page' });
    expect(doc.querySelector('[data-search-bar]')).toBeNull();
    for (const id of ['ap-query', 'ap-source', 'ap-sort', 'ap-sort-btn', 'ap-view-list']) {
      expect(doc.getElementById(id)).not.toBeNull();
    }
    expect(new URLSearchParams(asked[0].split('?')[1]).get('type')).toBeNull();
  });

  it('stays without the bar in the dialog even if a bar is passed', async () => {
    const { doc } = await render({ assetPickerMode: 'modal', assetPickerInsert: true, assetPickerBar: bar() });
    expect(doc.querySelector('[data-search-bar]')).toBeNull();
    expect(doc.getElementById('ap-query')).not.toBeNull();
  });
});
