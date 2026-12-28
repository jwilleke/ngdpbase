/**
 * Template:PageTabs remembers the picked tab with a static file, not an inline
 * script (#3267, step 7 of #3250).
 *
 * `buildPageTabsHtml` used to write an inline `<script>` that pasted the page's
 * key into its own text, which a strict script-src (#1705) blocks and a nonce
 * cannot cover because the HTML is cached. It now marks the wrapper with
 * `data-tab-uid` and `data-tab-storage-key` and loads public/js/tabs-persist.js,
 * the file `[{Tab}]` sets already use (#1733). These run the real method for the
 * markup and the real file in jsdom, with a stand-in for Bootstrap's tab click
 * handler.
 *
 * @jest-environment node
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import WikiRoutes from '../WikiRoutes';
import TabsPlugin from '../../plugins/TabsPlugin';
import type { WikiEngine } from '../../types/WikiEngine';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '../../..');
const SCRIPT = fs.readFileSync(path.join(ROOT, 'public/js/tabs-persist.js'), 'utf8');

const TEMPLATE = [
  "[{Tab name='Referring Pages'}]",
  'refs',
  '[{/Tab}]',
  "[{Tab name='Comments'}]",
  'talk',
  '[{/Tab}]'
].join('\n');

const engine = { getManager: vi.fn((): unknown => null) } as unknown as WikiEngine;
const renderingManager = { textToHTML: vi.fn(async (_ctx: unknown, content: string) => `<div>${content}</div>`) };
const configManager = (persist: boolean) => ({
  getProperty: (key: string, def: unknown) => key === 'ngdpbase.tab.persist' ? persist : def
});

const routes = new WikiRoutes(engine);
const build = (pageName: string, persist = true): Promise<string> =>
  (routes as unknown as {
    buildPageTabsHtml(t: string, ctx: unknown, r: unknown, c: unknown): Promise<string>;
  }).buildPageTabsHtml(TEMPLATE, { pageName, pageMetadata: {}, userContext: { username: 'reader', isAuthenticated: true, roles: [] } }, renderingManager, configManager(persist));

/** Every `<script>` the browser would find in the markup: its `src` and its text. */
const scripts = (html: string) => [...new JSDOM(`<!doctype html><body>${html}</body>`).window.document.querySelectorAll('script')]
  .map(el => ({ src: el.getAttribute('src'), body: el.textContent ?? '' }));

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
 * A page as the browser sees it while it loads: the body is parsed, the static
 * file runs where its tag is (readyState still "loading"), Bootstrap binds at
 * the end of the body, then DOMContentLoaded. `storage` seeds localStorage.
 */
async function openPage(html: string, storage: Record<string, string> = {}) {
  const dom = new JSDOM(`<!doctype html><body>${html}</body>`, { runScripts: 'outside-only', url: 'http://localhost/' });
  const { document } = dom.window;
  Object.entries(storage).forEach(([k, v]) => dom.window.localStorage.setItem(k, v));
  Object.defineProperty(document, 'readyState', { configurable: true, get: () => 'loading' });
  // One run per `<script src="/js/tabs-persist.js">` tag, as the browser would fetch it.
  scripts(html).filter(s => s.src === '/js/tabs-persist.js').forEach(() => dom.window.eval(SCRIPT));
  bootstrapTabs(dom);
  delete (document as { readyState?: string }).readyState;
  document.dispatchEvent(new dom.window.Event('DOMContentLoaded', { bubbles: true }));
  await loaded(dom);
  return dom;
}

const wrappers = (dom: JSDOM) => [...dom.window.document.querySelectorAll('.ngdp-tabs')];
const activeTab = (dom: JSDOM, i = 0) => wrappers(dom)[i].querySelector('.nav-link.active')?.textContent;

describe('Template:PageTabs loads the static tab file (#3267)', () => {
  test('with persist on: no inline script body, one tabs-persist.js tag, the key on the wrapper', async () => {
    const html = await build('My Page');
    const found = scripts(html);
    expect(found).toHaveLength(1);
    expect(found[0].src).toBe('/js/tabs-persist.js');
    expect(found[0].body.trim()).toBe('');
    expect(html).toContain('data-tab-uid="my-page"');
    expect(html).toContain('data-tab-storage-key="ngdp-tab-my-page"');
  });

  test('with persist off: no script tag and no key attribute', async () => {
    const html = await build('My Page', false);
    expect(html).not.toContain('<script');
    expect(html).not.toContain('data-tab-storage-key');
    expect(html).toContain('class="ngdp-tabs"');
  });

  test('the markup no longer reads the unused sessionStorage restore key', async () => {
    expect(await build('My Page')).not.toContain('ngdp-restore-tab');
  });
});

describe('tabs-persist.js against Template:PageTabs markup (#3267)', () => {
  test('restores the tab saved under ngdp-tab-<uid>, the key the old inline script used', async () => {
    const dom = await openPage(await build('My Page'), { 'ngdp-tab-my-page': 'comments' });
    expect(activeTab(dom)).toBe('Comments');
    expect(dom.window.document.querySelector('.tab-pane.active')?.textContent).toContain('talk');
  });

  test('shows the first tab when nothing is saved or the saved one is gone', async () => {
    expect(activeTab(await openPage(await build('My Page')))).toBe('Referring Pages');
    expect(activeTab(await openPage(await build('My Page'), { 'ngdp-tab-my-page': 'gone' }))).toBe('Referring Pages');
  });

  test('saves a newly shown tab under the same key', async () => {
    const dom = await openPage(await build('My Page'));
    (dom.window.document.querySelectorAll('.nav-link')[1] as HTMLElement).click();
    expect(dom.window.localStorage.getItem('ngdp-tab-my-page')).toBe('comments');
  });

  test('with persist off nothing is saved', async () => {
    const dom = await openPage(await build('My Page', false));
    (dom.window.document.querySelectorAll('.nav-link')[1] as HTMLElement).click();
    expect(dom.window.localStorage.length).toBe(0);
  });

  test('a page with a [{Tab}] set and Template:PageTabs binds each wrapper once', async () => {
    const tabSet = await TabsPlugin.execute({
      bodyContent: "[{Tab name='A1'}]a1[{/Tab}][{Tab name='A2'}]a2[{/Tab}]",
      engine: { getManager: () => ({ getProperty: (_k: string, d: unknown) => d }) },
      pageName: 'My Page'
    }, {}) as string;
    const pageTabs = await build('My Page');
    const setKey = /data-tab-storage-key="([^"]+)"/.exec(tabSet)?.[1];
    const dom = await openPage(`${tabSet}${pageTabs}`, { [setKey]: 'a2', 'ngdp-tab-my-page': 'comments' });
    expect(activeTab(dom, 0)).toBe('A2');
    expect(activeTab(dom, 1)).toBe('Comments');
    const setItem = vi.spyOn(dom.window.Storage.prototype, 'setItem');
    (wrappers(dom)[1].querySelectorAll('.nav-link')[0] as HTMLElement).click();
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(dom.window.localStorage.getItem('ngdp-tab-my-page')).toBe('referring-pages');
    expect(dom.window.localStorage.getItem(setKey)).toBe('a2');
  });
});
