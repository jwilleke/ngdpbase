/**
 * The saved tab is restored and saved by one static file, public/js/tabs-persist.js (#1733).
 *
 * TabsPlugin used to write an inline script per tab set, with the page's key
 * pasted into its text, which a strict script-src (#1705) blocks and a nonce
 * cannot cover because the HTML is cached. The file is the same for every page:
 * it reads `data-tab-uid` and `data-tab-storage-key` off each `.ngdp-tabs`
 * wrapper. These run the file against the plugin's real output in jsdom, with a
 * stand-in for Bootstrap's tab click handler.
 *
 * Order matters. views/footer.ejs loads Bootstrap after the page body, so when
 * the file runs, the click handler is not bound yet. A restore that clicks at
 * once does nothing; the file waits for DOMContentLoaded.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import TabsPlugin from '../plugins/TabsPlugin';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '../..');
const SCRIPT = fs.readFileSync(path.join(ROOT, 'public/js/tabs-persist.js'), 'utf8');

const engine = (persist: boolean) => ({
  getManager: (name: string) => name === 'ConfigurationManager'
    ? { getProperty: (key: string, def: unknown) => key === 'ngdpbase.tab.persist' ? persist : def }
    : null
});

async function tabSet(names: string[], pageName = 'P'): Promise<string> {
  const body = names.map(n => `[{Tab name='${n}'}]${n} text[{/Tab}]`).join('');
  return TabsPlugin.execute({ bodyContent: body, engine: engine(true), pageName }, {}) as Promise<string>;
}

/** What Bootstrap's data-api does on a click of a tab button, enough for these tests. */
function bootstrapTabs(dom: JSDOM): void {
  const { document, Event } = dom.window;
  document.addEventListener('click', event => {
    const btn = (event.target as Element).closest('[data-bs-toggle="tab"]');
    if (!btn) return;
    const list = btn.closest('.ngdp-tabs') as Element;
    list.querySelectorAll('.nav-link').forEach(b => b.classList.remove('active'));
    list.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('show', 'active'));
    btn.classList.add('active');
    list.querySelector(btn.getAttribute('data-bs-target') as string)?.classList.add('show', 'active');
    btn.dispatchEvent(new Event('shown.bs.tab', { bubbles: true }));
  });
}

const loaded = (dom: JSDOM) => new Promise<void>(resolve => {
  if (dom.window.document.readyState === 'complete') resolve();
  else dom.window.addEventListener('load', () => resolve());
});

/**
 * A page as the browser sees it while it loads: the body is parsed, the file
 * runs at the point its tag is (readyState still "loading"), then Bootstrap
 * binds at the end of the body, then DOMContentLoaded. `storage` seeds
 * localStorage before the page runs; `runs` is how many tags load the file.
 */
async function openPage(html: string, storage: Record<string, string> = {}, runs = 1) {
  const dom = new JSDOM(`<!doctype html><body>${html}</body>`, { runScripts: 'outside-only', url: 'http://localhost/' });
  const { document } = dom.window;
  Object.entries(storage).forEach(([k, v]) => dom.window.localStorage.setItem(k, v));
  Object.defineProperty(document, 'readyState', { configurable: true, get: () => 'loading' });
  for (let i = 0; i < runs; i++) dom.window.eval(SCRIPT);
  bootstrapTabs(dom);
  delete (document as { readyState?: string }).readyState;
  document.dispatchEvent(new dom.window.Event('DOMContentLoaded', { bubbles: true }));
  await loaded(dom);
  return dom;
}

const activeTab = (dom: JSDOM, wrapper = 0) =>
  dom.window.document.querySelectorAll('.ngdp-tabs')[wrapper].querySelector('.nav-link.active')?.textContent;
const keyOf = (dom: JSDOM, wrapper = 0) =>
  dom.window.document.querySelectorAll('.ngdp-tabs')[wrapper].getAttribute('data-tab-storage-key') as string;
const slugOf = (name: string) => name.toLowerCase();

describe('tabs-persist.js (#1733)', () => {
  test('restores the saved tab, though Bootstrap binds after the file runs', async () => {
    const html = await tabSet(['One', 'Two', 'Three']);
    const key = /data-tab-storage-key="([^"]+)"/.exec(html)?.[1] as string;
    const dom = await openPage(html, { [key]: slugOf('Three') });
    expect(activeTab(dom)).toBe('Three');
    expect(dom.window.document.querySelector('.tab-pane.active')?.textContent).toContain('Three text');
  });

  test('restores too when the file runs after the page has loaded', async () => {
    const html = await tabSet(['One', 'Two']);
    const key = /data-tab-storage-key="([^"]+)"/.exec(html)?.[1] as string;
    const dom = new JSDOM(`<!doctype html><body>${html}</body>`, { runScripts: 'outside-only', url: 'http://localhost/' });
    await loaded(dom);
    bootstrapTabs(dom);
    dom.window.localStorage.setItem(key, 'two');
    dom.window.eval(SCRIPT);
    expect(activeTab(dom)).toBe('Two');
  });

  test('shows the first tab when nothing is saved', async () => {
    const dom = await openPage(await tabSet(['One', 'Two']));
    expect(activeTab(dom)).toBe('One');
  });

  test('shows the first tab when the saved one is no longer on the page', async () => {
    const html = await tabSet(['One', 'Two']);
    const key = /data-tab-storage-key="([^"]+)"/.exec(html)?.[1] as string;
    const dom = await openPage(html, { [key]: 'gone' });
    expect(activeTab(dom)).toBe('One');
  });

  test('saves the tab that was shown, under the wrapper\'s key', async () => {
    const dom = await openPage(await tabSet(['One', 'Two']));
    (dom.window.document.querySelectorAll('.nav-link')[1] as HTMLElement).click();
    expect(dom.window.localStorage.getItem(keyOf(dom))).toBe('two');
  });

  test('what it saved is what a reload restores', async () => {
    const html = await tabSet(['One', 'Two']);
    const first = await openPage(html);
    (first.window.document.querySelectorAll('.nav-link')[1] as HTMLElement).click();
    const saved = first.window.localStorage.getItem(keyOf(first)) as string;
    const reload = await openPage(html, { [keyOf(first)]: saved });
    expect(activeTab(reload)).toBe('Two');
  });

  test('two tab sets on a page each keep their own tab, and the file may be loaded twice', async () => {
    const html = `${await tabSet(['A1', 'A2'])}${await tabSet(['B1', 'B2'])}`;
    const keys = [...html.matchAll(/data-tab-storage-key="([^"]+)"/g)].map(m => m[1]);
    const dom = await openPage(html, { [keys[0]]: 'a2', [keys[1]]: 'b2' }, 2);
    expect(activeTab(dom, 0)).toBe('A2');
    expect(activeTab(dom, 1)).toBe('B2');
    // Run twice, a tab shown is still saved once, not twice per wrapper.
    const setItem = vi.spyOn(dom.window.Storage.prototype, 'setItem');
    (dom.window.document.querySelectorAll('.ngdp-tabs')[0].querySelectorAll('.nav-link')[0] as HTMLElement).click();
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(dom.window.localStorage.getItem(keys[0])).toBe('a1');
    expect(dom.window.localStorage.getItem(keys[1])).toBe('b2');
  });

  test('a wrapper with no key (persist off) is left alone', async () => {
    const html = (await tabSet(['One', 'Two'])).replace(/ data-tab-storage-key="[^"]+"/, '');
    const dom = await openPage(html);
    (dom.window.document.querySelectorAll('.nav-link')[1] as HTMLElement).click();
    expect(dom.window.localStorage.length).toBe(0);
  });

  test('storage that throws does not stop the page', async () => {
    const dom = new JSDOM(`<!doctype html><body>${await tabSet(['One', 'Two'])}</body>`, { runScripts: 'outside-only', url: 'http://localhost/' });
    vi.spyOn(dom.window.Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    expect(() => dom.window.eval(SCRIPT)).not.toThrow();
    bootstrapTabs(dom);
    await loaded(dom);
    expect(activeTab(dom)).toBe('One');
  });
});
