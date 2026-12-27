/**
 * @vitest-environment jsdom
 *
 * #2302 — `WikiSearchBar`, the /search query bar (and #3105's /media/search).
 *
 * Runs the shipped `public/js/wiki-search-bar.js` in jsdom against the markup
 * `views/_search-bar.ejs` renders from the /search menus, so the markup is the
 * contract, as with `wiki-stat-filters.js`. Typed filters and menus stay in
 * sync both ways, and every control but density writes the web address.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import vm from 'vm';
import ejs from 'ejs';
import { JSDOM } from 'jsdom';
import { fileURLToPath } from 'url';
import { searchPageBar } from '../utils/searchBarMenus';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CODE = readFileSync(path.resolve(__dirname, '../../public/js/wiki-search-bar.js'), 'utf8');
const PARTIAL = path.resolve(__dirname, '../../views/_search-bar.ejs');

interface Bar {
  parse(text: string, root: Element): { filters: Record<string, string>; text: string };
  format(filters: Record<string, string>, text: string, root: Element): string;
  params(root: Element): string;
  setResult(root: Element, data: unknown): void;
}

interface Page {
  window: Window;
  document: Document;
  root: Element;
  bar: Bar;
  input: HTMLInputElement;
  select(key: string): HTMLSelectElement;
  replaced: string[];
  changes: number;
  saved: Array<{ url: string; body: string }>;
  type(text: string): void;
  choose(key: string, value: string): void;
}

async function load(opts: { url?: string; q?: string; fulltext?: boolean; phone?: boolean; signedIn?: boolean; density?: string } = {}): Promise<Page> {
  const searchBar = searchPageBar({
    keywords: ['budget', 'board minutes'],
    q: opts.q ?? '',
    fulltext: opts.fulltext ?? false,
    density: opts.density ?? 'comfortable',
    signedIn: opts.signedIn ?? true
  });
  const html = await ejs.renderFile(PARTIAL, { searchBar, results: '#results' });
  const dom = new JSDOM(`<!doctype html><html><body>${html}<div id="results"></div></body></html>`, {
    runScripts: 'outside-only',
    url: 'https://site.test' + (opts.url ?? '/search')
  });
  // External scripts are not wanted in the page under test: drop them through the parsed document, not a regex.
  dom.window.document.querySelectorAll('script[src]').forEach((el) => el.remove());
  const w = dom.window;
  const replaced: string[] = [];
  const saved: Array<{ url: string; body: string }> = [];
  const page = { replaced, saved, changes: 0 } as unknown as Page;
  w.history.replaceState = (_s: unknown, _t: string, url: string) => { replaced.push(url); };
  w.matchMedia = (q: string) => ({ matches: Boolean(opts.phone) && q.includes('575'), addEventListener: () => {}, media: q });
  w.csrfFetch = async (url: string, init: { body: string }) => { saved.push({ url, body: init.body }); return { ok: true, json: async () => ({ ok: true }) }; };
  const root = dom.window.document.querySelector('[data-search-bar]')!;
  root.addEventListener('search-bar:change', () => { page.changes += 1; });
  vm.runInNewContext(CODE, { window: w, globalThis: w, document: dom.window.document, CustomEvent: dom.window.CustomEvent, URLSearchParams: dom.window.URLSearchParams, setTimeout, clearTimeout });
  page.window = w;
  page.document = dom.window.document;
  page.root = root;
  page.bar = w.WikiSearchBar;
  page.input = root.querySelector('[data-sb-input]') as HTMLInputElement;
  page.select = (key: string) => root.querySelector(`select[data-sb-key="${key}"]`) as HTMLSelectElement;
  page.type = (text: string) => {
    page.input.value = text;
    page.input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  };
  page.choose = (key: string, value: string) => {
    const el = page.select(key);
    el.value = value;
    el.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  };
  return page;
}

/** The menus a search answer fills, as the server sends them. */
const FACETS = {
  total: 3,
  facets: {
    authors: [{ value: 'Jim Willeke', label: 'Jim Willeke' }],
    editors: [{ value: 'Molly Reader', label: 'Molly Reader' }],
    categories: [{ value: 'general', label: 'general' }]
  }
};

const lastQuery = (p: Page): URLSearchParams => new URLSearchParams((p.replaced.at(-1) ?? '').split('?')[1] ?? '');

describe('#2302 WikiSearchBar: typed filters', () => {
  it('author:jim report parses to author jim plus the text "report", and writing it back gives the same text', async () => {
    const p = await load();
    const parsed = p.bar.parse('author:jim report', p.root);
    expect(parsed).toEqual({ filters: { author: 'jim' }, text: 'report' });
    expect(p.bar.format(parsed.filters, parsed.text, p.root)).toBe('author:jim report');
  });

  it('a quoted value with a space round-trips', async () => {
    const p = await load();
    const parsed = p.bar.parse('author:"Jim Willeke" category:general annual report', p.root);
    expect(parsed).toEqual({ filters: { author: 'Jim Willeke', category: 'general' }, text: 'annual report' });
    expect(p.bar.format(parsed.filters, parsed.text, p.root)).toBe('author:"Jim Willeke" category:general annual report');
  });

  it('an unknown key stays as text, and so does a Source or sort value the menu does not have', async () => {
    const p = await load();
    expect(p.bar.parse('colour:red report', p.root)).toEqual({ filters: {}, text: 'colour:red report' });
    expect(p.bar.parse('source:everything sort:best', p.root)).toEqual({ filters: {}, text: 'source:everything sort:best' });
  });
});

describe('#2302 WikiSearchBar: menus and the box stay in sync', () => {
  it('choosing a menu item writes its typed form, and choosing the menu name again takes it out', async () => {
    const p = await load({ q: 'report' });
    p.bar.setResult(p.root, FACETS);
    p.choose('author', 'Jim Willeke');
    expect(p.input.value).toBe('author:"Jim Willeke" report');
    p.choose('source', 'pages');
    expect(p.input.value).toBe('source:pages author:"Jim Willeke" report');
    p.choose('author', '');
    expect(p.input.value).toBe('source:pages report');
  });

  it('typing a filter selects its menu item, and deleting it from the box clears the menu', async () => {
    const p = await load();
    p.type('keyword:budget sort:oldest source:all minutes');
    expect(p.select('keyword').value).toBe('budget');
    expect(p.select('sort').value).toBe('oldest');
    expect(p.select('source').value).toBe('all');
    p.type('minutes');
    expect(p.select('keyword').value).toBe('');
    expect(p.select('sort').value).toBe('newest');
    expect(p.select('source').value).toBe('files');
  });

  it('a typed author the menu does not list yet is shown as chosen', async () => {
    const p = await load();
    p.type('author:"Sam Smith"');
    expect(p.select('author').value).toBe('Sam Smith');
  });

  it('every sort the menu offers has a typed form', async () => {
    const p = await load();
    const values = Array.from(p.select('sort').options).map((o) => o.value);
    expect(values).toEqual(['newest', 'oldest', 'name', 'name-desc']);
    for (const v of values) {
      p.type(`sort:${v}`);
      expect(p.select('sort').value).toBe(v);
    }
  });

  it('the API parameters follow the menus: Files by default, newest first', async () => {
    const p = await load();
    expect(Object.fromEntries(new URLSearchParams(p.bar.params(p.root)))).toEqual({ types: 'all', type: 'file', sort: 'date', order: 'desc' });
    p.type('source:pages author:"Jim Willeke" editor:molly keyword:budget category:general sort:name-desc annual');
    const fullText = p.root.querySelector('[data-sb-fulltext]') as HTMLInputElement;
    fullText.checked = true;
    fullText.dispatchEvent(new p.window.Event('change', { bubbles: true }));
    expect(Object.fromEntries(new URLSearchParams(p.bar.params(p.root)))).toEqual({
      q: 'annual', types: 'page', author: 'Jim Willeke', editor: 'molly', keywords: 'budget', category: 'general',
      sort: 'caption', order: 'desc', searchIn: 'all'
    });
  });
});

describe('#2302 WikiSearchBar: the web address', () => {
  it('each control calls replaceState with the new address, and density does not', async () => {
    const p = await load();
    p.bar.setResult(p.root, FACETS);
    p.type('report');
    expect(lastQuery(p).get('q')).toBe('report');
    p.choose('editor', 'Molly Reader');
    expect(lastQuery(p).get('q')).toBe('editor:"Molly Reader" report');
    p.choose('sort', 'oldest');
    expect(lastQuery(p).get('q')).toBe('editor:"Molly Reader" sort:oldest report');
    const fullText = p.root.querySelector('[data-sb-fulltext]') as HTMLInputElement;
    fullText.checked = true;
    fullText.dispatchEvent(new p.window.Event('change', { bubbles: true }));
    expect(lastQuery(p).get('searchIn')).toBe('all');
    const before = p.replaced.length;
    (p.root.querySelector('[data-sb-density="compact"]') as HTMLElement).click();
    expect(p.replaced.length).toBe(before);
    (p.root.querySelector('[data-sb-clear]') as HTMLElement).click();
    expect(p.input.value).toBe('');
    expect(p.replaced.at(-1)).toBe('/search?searchIn=all');
  });

  it('opening an address restores the box and the menus', async () => {
    const p = await load({ url: '/search?q=source%3Apages+author%3A%22Jim+Willeke%22+report&searchIn=all' });
    expect(p.input.value).toBe('source:pages author:"Jim Willeke" report');
    expect(p.select('source').value).toBe('pages');
    expect(p.select('author').value).toBe('Jim Willeke');
    expect((p.root.querySelector('[data-sb-fulltext]') as HTMLInputElement).checked).toBe(true);
  });

  it('a legacy types=page&searchIn=all address loads as source:pages with Full text on', async () => {
    const p = await load({ url: '/search?types=page&searchIn=all&q=report' });
    expect(p.input.value).toBe('source:pages report');
    expect(p.select('source').value).toBe('pages');
    expect((p.root.querySelector('[data-sb-fulltext]') as HTMLInputElement).checked).toBe(true);
    expect(p.replaced.at(-1)).toBe('/search?q=source%3Apages+report&searchIn=all');
  });

  it.each([
    ['/search?tab=attachments', 'source:files'],
    ['/search?types=media', 'source:files'],
    ['/search?tab=pages&category=general&keywords=budget', 'source:pages keyword:budget category:general'],
    ['/search?types=all', 'source:all']
  ])('a legacy address %s loads as %s', async (url, typed) => {
    const p = await load({ url });
    expect(p.input.value).toBe(typed);
  });
});

describe('#2302 WikiSearchBar: Count, menus from results, density and the phone layout', () => {
  it('shows Count and fills Author, Editor and Category from the facets, keeping the chosen value', async () => {
    const p = await load({ url: '/search?q=author%3A%22Sam+Smith%22' });
    p.bar.setResult(p.root, {
      total: 1234,
      facets: {
        authors: [{ value: 'Jim Willeke', label: 'Jim Willeke' }],
        editors: [{ value: 'Molly Reader', label: 'Molly Reader' }],
        categories: [{ value: 'general', label: 'general' }]
      }
    });
    expect(p.root.querySelector('[data-sb-count]')!.textContent).toBe('Count: 1,234');
    expect(Array.from(p.select('author').options).map((o) => o.textContent)).toEqual(['Author', 'Jim Willeke', 'Sam Smith']);
    expect(p.select('author').value).toBe('Sam Smith');
    expect(Array.from(p.select('category').options).map((o) => o.value)).toEqual(['', 'general']);
    p.bar.setResult(p.root, null);
    expect(p.root.querySelector('[data-sb-count]')!.textContent).toBe('Count: 0');
  });

  it('a signed-in person\'s density is saved to their preferences, and the results switch to one line each', async () => {
    const p = await load({ signedIn: true, density: 'comfortable' });
    (p.root.querySelector('[data-sb-density="compact"]') as HTMLElement).click();
    expect(p.saved).toEqual([{ url: '/api/user/search-density', body: JSON.stringify({ density: 'compact' }) }]);
    expect(p.document.getElementById('results')!.classList.contains('search-compact')).toBe(true);
    expect(p.root.querySelector('[data-sb-density="compact"]')!.getAttribute('aria-pressed')).toBe('true');
  });

  it('starts in the density the server says the person chose', async () => {
    const p = await load({ signedIn: true, density: 'compact' });
    expect(p.document.getElementById('results')!.classList.contains('search-compact')).toBe(true);
  });

  it('applies the density to results drawn after the bar, as /search draws them below it', async () => {
    const p = await load({ signedIn: true, density: 'compact' });
    p.document.getElementById('results')!.remove();
    const later = p.document.createElement('div');
    later.id = 'results';
    p.document.body.appendChild(later);
    p.bar.setResult(p.root, FACETS);
    expect(later.classList.contains('search-compact')).toBe(true);
  });

  it('a visitor\'s density stays in the browser and is not sent', async () => {
    const p = await load({ signedIn: false });
    (p.root.querySelector('[data-sb-density="compact"]') as HTMLElement).click();
    expect(p.saved).toEqual([]);
    expect(p.window.localStorage.getItem('search-density')).toBe('compact');
  });

  it('below 576 px the strip collapses into one Filters button that opens every control', async () => {
    const wide = await load();
    expect((wide.root.querySelector('[data-sb-filters-btn]') as HTMLElement).hidden).toBe(true);
    expect((wide.root.querySelector('[data-sb-menus]') as HTMLElement).hidden).toBe(false);

    const phone = await load({ phone: true });
    const button = phone.root.querySelector('[data-sb-filters-btn]') as HTMLElement;
    const menus = phone.root.querySelector('[data-sb-menus]') as HTMLElement;
    expect(button.hidden).toBe(false);
    expect(menus.hidden).toBe(true);
    button.click();
    expect(menus.hidden).toBe(false);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    for (const key of ['source', 'author', 'editor', 'keyword', 'category', 'sort']) {
      expect(menus.contains(phone.select(key))).toBe(true);
    }
    expect(menus.querySelectorAll('[data-sb-density]').length).toBe(2);
  });

  it('typing searches after a pause, and Enter or the Search button search at once', async () => {
    vi.useFakeTimers();
    try {
      const p = await load();
      p.type('rep');
      p.type('report');
      expect(p.changes).toBe(0);
      vi.advanceTimersByTime(400);
      expect(p.changes).toBe(1);
      (p.root.querySelector('[data-sb-submit]') as HTMLElement).click();
      expect(p.changes).toBe(2);
      p.input.dispatchEvent(new p.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      expect(p.changes).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
