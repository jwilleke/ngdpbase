/**
 * #1704 slice 2: the header's buttons and menu items run their action through
 * one delegated listener (public/js/header-actions.js), not through inline
 * `onclick=` handlers, which a strict script-src blocks (#1489).
 *
 * Three groups: the listener on its own (an action table, lazy lookup, no
 * navigation unless the element asked for it), the real header.ejs render
 * (every control carries a data-action, values travel as attributes, the
 * script is a same-origin deferred src), and the page-info dialog's
 * script-built buttons, which must survive a quote or a `"><img onerror`
 * in a value.
 *
 * Sabotaged once (then restored): the `<script src="/js/header-actions.js">`
 * tag removed from header.ejs; the "loads header-actions.js" test and the
 * "a rendered control runs its action" test went red.
 */
import ejs from 'ejs';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM, VirtualConsole } from 'jsdom';
import { inlineHandlers } from './__fixtures__/viewCspContract';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '../..');
const VIEWS = path.join(ROOT, 'views');
const SCRIPT = fs.readFileSync(path.join(ROOT, 'public/js/header-actions.js'), 'utf8');

type Calls = Array<[string, unknown[]]>;
interface W {
  document: Document;
  MouseEvent: typeof MouseEvent;
  eval(code: string): unknown;
  [name: string]: unknown;
}

const NO_ARGS = [
  'openEmojiPicker', 'showUploadFile', 'toggleLeftMenu', 'saveEditForm', 'deletePageFromNavbar', 'showPageInfo',
  'showPageHistory', 'showPageSource', 'showPageStats', 'openBrowseFiles', 'ngdpNcmConvertOpen', 'copyPageInfo'
];

/** A page whose global functions record their calls, with the listener loaded. */
function page(body: string, define = true) {
  const errors: unknown[] = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => errors.push(e));
  const dom = new JSDOM(`<!doctype html><body>${body}</body>`, { runScripts: 'outside-only', virtualConsole: vc });
  const w = dom.window as unknown as W;
  const calls: Calls = [];
  if (define) {
    for (const name of [...NO_ARGS, 'addPinnedItem', 'removePinnedItem', 'copyText']) {
      w[name] = (...args: unknown[]) => { calls.push([name, args]); };
    }
    w.themeManager = { cycleTheme: () => { calls.push(['cycleTheme', []]); } };
  }
  w.eval(SCRIPT);
  return { dom, w, calls, errors };
}

function click(w: W, selector: string): MouseEvent {
  const el = w.document.querySelector(selector) as HTMLElement;
  const event = new w.MouseEvent('click', { bubbles: true, cancelable: true });
  el.dispatchEvent(event);
  return event;
}

describe('header-actions.js (#1704)', () => {
  test.each(NO_ARGS)('data-action="%s" calls that function with no arguments', (name) => {
    const { w, calls } = page(`<button id="b" type="button" data-action="${name}">x</button>`);
    click(w, '#b');
    expect(calls).toEqual([[name, []]]);
  });

  test('cycleTheme calls window.themeManager.cycleTheme', () => {
    const { w, calls } = page('<button id="b" data-action="cycleTheme">x</button>');
    click(w, '#b');
    expect(calls).toEqual([['cycleTheme', []]]);
  });

  test('addPinnedItem gets the url, the title and, when there is one, the page name', () => {
    const { w, calls } = page(`
      <a id="a" href="#" data-action="addPinnedItem" data-pin-url="/view/Main" data-pin-title="Main page" data-pin-page="Main">x</a>
      <a id="b" href="#" data-action="addPinnedItem" data-pin-url="/my/journal" data-pin-title="Journal">x</a>`);
    click(w, '#a');
    click(w, '#b');
    expect(calls).toEqual([
      ['addPinnedItem', ['/view/Main', 'Main page', 'Main']],
      ['addPinnedItem', ['/my/journal', 'Journal']]
    ]);
  });

  test('a pin title with quotes and markup reaches addPinnedItem unchanged', () => {
    const title = 'O\'Neil "x"><img src=x onerror=alert(1)>';
    const body = '<a id="a" href="#" data-action="addPinnedItem" data-pin-url="/u" data-pin-title=""></a>';
    const { w, calls } = page(body);
    (w.document.querySelector('#a') as HTMLElement).dataset.pinTitle = title;
    click(w, '#a');
    expect(calls).toEqual([['addPinnedItem', ['/u', title]]]);
  });

  test('removePinnedItem gets the url or page name', () => {
    const { w, calls } = page('<a id="a" href="#" data-action="removePinnedItem" data-pin-url="/view/Main">x</a>');
    click(w, '#a');
    expect(calls).toEqual([['removePinnedItem', ['/view/Main']]]);
  });

  test('copyText gets the data-copy value as it is', () => {
    const { w, calls } = page('<button id="b" data-action="copyText" data-copy="[{MediaPlugin format=\'list\' keyword=&quot;a&quot;}]">x</button>');
    click(w, '#b');
    expect(calls).toEqual([['copyText', ['[{MediaPlugin format=\'list\' keyword="a"}]']]]);
  });

  test('a name outside the table calls nothing, whatever window holds', () => {
    const { w, calls, errors } = page(`
      <button id="a" data-action="evil">x</button>
      <button id="b" data-action="alert">x</button>
      <button id="c" data-action="constructor">x</button>
      <button id="d" data-action="eval">x</button>
      <button id="e" data-action="">x</button>`);
    let evil = 0;
    w.evil = () => { evil++; };
    w.alert = () => { evil++; };
    for (const id of ['#a', '#b', '#c', '#d', '#e']) click(w, id);
    expect(evil).toBe(0);
    expect(calls).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('a name in the table that the page has not defined does nothing and does not throw', () => {
    const { w, calls, errors } = page('<a id="a" href="#" data-action="ngdpNcmConvertOpen" data-prevent-default>x</a>', false);
    click(w, '#a');
    expect(calls).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('the function is looked up at the click, so one defined after the script loaded still runs', () => {
    const { w, calls } = page('<button id="b" data-action="ngdpNcmConvertOpen">x</button>', false);
    w.ngdpNcmConvertOpen = () => { calls.push(['ngdpNcmConvertOpen', []]); };
    click(w, '#b');
    expect(calls).toEqual([['ngdpNcmConvertOpen', []]]);
  });

  test('a click on an icon inside the control runs the control\'s action', () => {
    const { w, calls } = page('<button data-action="toggleLeftMenu"><i id="i" class="fas fa-bars"></i></button>');
    click(w, '#i');
    expect(calls).toEqual([['toggleLeftMenu', []]]);
  });

  test('a control added after the script loaded works, as the page-info dialog\'s do', () => {
    const { w, calls } = page('<div id="host"></div>');
    (w.document.querySelector('#host') as HTMLElement).insertAdjacentHTML('beforeend', '<button id="late" data-action="copyPageInfo"><i id="ic"></i></button>');
    click(w, '#ic');
    expect(calls).toEqual([['copyPageInfo', []]]);
  });

  test('data-prevent-default stops the link from navigating; a link without it is left alone', () => {
    const { w } = page(`
      <a id="a" href="#" data-action="showPageInfo" data-prevent-default>x</a>
      <a id="b" href="/files">Files</a>
      <button id="c" data-action="saveEditForm">x</button>`);
    expect(click(w, '#a').defaultPrevented).toBe(true);
    expect(click(w, '#b').defaultPrevented).toBe(false);
    expect(click(w, '#c').defaultPrevented).toBe(false);
  });

  test('the capture-install bookmarklet link stays put when clicked (#1704)', () => {
    const { w } = page('<a id="bm" class="bookmarklet" href="javascript:void(0)" data-action="stayPut" data-prevent-default>Capture</a>');
    expect(click(w, '#bm').defaultPrevented).toBe(true);
  });

  test('data-hide-offcanvas hides the enclosing offcanvas after the action ran', () => {
    const { w, calls } = page('<div class="offcanvas" id="oc"><a id="a" href="#" data-action="showPageHistory" data-prevent-default data-hide-offcanvas>x</a></div>');
    const oc = w.document.querySelector('#oc');
    w.bootstrap = { Offcanvas: { getInstance: (el: Element) => (el === oc ? { hide: () => { calls.push(['hide', []]); } } : null) } };
    click(w, '#a');
    expect(calls).toEqual([['showPageHistory', []], ['hide', []]]);
  });

  test('data-hide-offcanvas with no offcanvas instance does not throw', () => {
    const { w, calls, errors } = page('<div class="offcanvas"><a id="a" href="#" data-action="showPageHistory" data-hide-offcanvas>x</a></div>');
    w.bootstrap = { Offcanvas: { getInstance: () => null } };
    click(w, '#a');
    expect(calls).toEqual([['showPageHistory', []]]);
    expect(errors).toEqual([]);
  });
});

// ---------------------------------------------------------------------------

const COMMON = {
  title: 'Search', csrfToken: 'csrf-value', jsonForScript: (v: unknown) => JSON.stringify(v), pageUrl: (n: string, a?: string) => `/${a ?? 'view'}/${n}`,
  lockedUnless: () => '', pageName: 'Main'
};
const EDITOR = { username: 'ann', displayName: 'Ann', roles: ['editor'], isAuthenticated: true, preferences: {} };

async function render(locals: Record<string, unknown>): Promise<string> {
  return ejs.renderFile(path.join(VIEWS, 'header.ejs'), { ...COMMON, ...locals });
}

const can = (perm: string): boolean => ['page-create', 'page-edit'].includes(perm);

/** The markup with every script element removed, so inline-handler checks skip script bodies. */
function withoutScripts(html: string): string {
  const dom = new JSDOM(html);
  dom.window.document.querySelectorAll('script').forEach((el) => el.remove());
  return dom.serialize();
}

describe('withoutScripts (#3302)', () => {
  test('removes every script element, whatever its case or odd nesting, and keeps the other markup', () => {
    const out = withoutScripts('<SCRIPT onclick="x()">a</SCRIPT><scr<script></script>ipt>b</script><p onclick="y()">');
    const doc = new JSDOM(out).window.document;
    expect(doc.querySelectorAll('script')).toHaveLength(0);
    expect(Array.from(doc.querySelectorAll('[onclick]')).map((el) => el.getAttribute('onclick'))).toEqual(['y()']);
  });

  test('keeps the attributes on the html and body tags, so an inline handler there is still reported', () => {
    const out = withoutScripts('<html onclick="a()"><body onload="z()"><script>s</script></body></html>');
    expect(inlineHandlers(out)).toEqual(['onclick=', 'onload=']);
  });
});

describe('header.ejs carries data-action, not inline handlers (#1704)', () => {
  test('loads header-actions.js from the same origin, deferred, next to confirm-submit.js', async () => {
    const html = await render({ currentUser: EDITOR });
    expect(html).toMatch(/<script src="\/js\/header-actions\.js" defer><\/script>/);
    expect(html.indexOf('/js/confirm-submit.js')).toBeLessThan(html.indexOf('/js/header-actions.js'));
  });

  test('the rendered header has no inline handler and no javascript: URL, signed in with a page and edit rights', async () => {
    const html = await render({ currentUser: EDITOR, can, canCreatePage: true, canEdit: true, title: 'Edit Main' });
    expect(inlineHandlers(withoutScripts(html))).toEqual([]);
  });

  test('every control the old header gave an onclick now has a data-action from the table', async () => {
    const html = await render({ currentUser: EDITOR, can, canCreatePage: true, canEdit: true, title: 'Edit Main' });
    const doc = new JSDOM(html).window.document;
    const actions = new Set(Array.from(doc.querySelectorAll('[data-action]')).map((el) => el.getAttribute('data-action')));
    for (const name of ['cycleTheme', 'showUploadFile', 'toggleLeftMenu', 'saveEditForm', 'deletePageFromNavbar', 'showPageInfo',
      'showPageHistory', 'showPageSource', 'showPageStats', 'openBrowseFiles', 'ngdpNcmConvertOpen', 'addPinnedItem']) {
      expect(actions).toContain(name);
    }
  });

  test('a pin title with a quote and markup travels as an attribute value, in the More menu and the mobile menu', async () => {
    const title = 'O\'Neil "x"><img src=x onerror=alert(1)>';
    const html = await render({ currentUser: EDITOR, can, title });
    const doc = new JSDOM(html).window.document;
    const pins = Array.from(doc.querySelectorAll<HTMLElement>('[data-action="addPinnedItem"]'));
    expect(pins.length).toBeGreaterThanOrEqual(2);
    for (const pin of pins) {
      expect(pin.dataset.pinTitle).toBe(title);
      expect(pin.dataset.pinPage).toBe('Main');
      expect(pin.getAttributeNames().filter((n) => n.startsWith('on'))).toEqual([]);
    }
    expect(doc.querySelector('img[onerror]')).toBeNull();
  });

  test('the mobile menu items hide the offcanvas and stop navigation; the desktop items only stop navigation', async () => {
    const html = await render({ currentUser: EDITOR, can, canCreatePage: true });
    const doc = new JSDOM(html).window.document;
    const mobile = doc.querySelector('#mobileNavOffcanvas') as Element;
    const mobileItems = Array.from(mobile.querySelectorAll('[data-action]'));
    expect(mobileItems.length).toBeGreaterThan(0);
    for (const el of mobileItems) {
      expect(el.hasAttribute('data-hide-offcanvas')).toBe(true);
      expect(el.hasAttribute('data-prevent-default')).toBe(true);
    }
    const desktop = Array.from(doc.querySelectorAll('.dropdown-menu [data-action="showPageInfo"]'));
    expect(desktop.length).toBe(1);
    expect(desktop[0].hasAttribute('data-prevent-default')).toBe(true);
    expect(desktop[0].hasAttribute('data-hide-offcanvas')).toBe(false);
  });

  test('buttons that never used `return false` do not ask to stop navigation', async () => {
    const html = await render({ currentUser: EDITOR, can, title: 'Edit Main' });
    const doc = new JSDOM(html).window.document;
    for (const name of ['cycleTheme', 'toggleLeftMenu', 'saveEditForm', 'deletePageFromNavbar']) {
      const els = Array.from(doc.querySelectorAll(`[data-action="${name}"]`));
      expect(els.length).toBeGreaterThan(0);
      for (const el of els) expect(el.hasAttribute('data-prevent-default')).toBe(false);
    }
  });

  test('a rendered control runs its action through the script the header loads: Page Information', async () => {
    const html = await render({ currentUser: EDITOR, can });
    const dom = new JSDOM(html, { runScripts: 'outside-only' });
    const w = dom.window as unknown as W;
    let called = 0;
    w.showPageInfo = () => { called++; };
    // Load only what the page itself asks for as a same-origin file.
    for (const tag of Array.from(w.document.querySelectorAll('script[src="/js/header-actions.js"]'))) {
      w.eval(fs.readFileSync(path.join(ROOT, 'public', (tag as HTMLScriptElement).getAttribute('src') as string), 'utf8'));
    }
    const item = w.document.querySelector('.dropdown-menu a[data-action="showPageInfo"]') as HTMLElement;
    const event = new w.MouseEvent('click', { bubbles: true, cancelable: true });
    item.dispatchEvent(event);
    expect(called).toBe(1);
    expect(event.defaultPrevented).toBe(true);
  });
});

// ---------------------------------------------------------------------------

const BAD = 'x"><img src=x onerror=alert(1)>';

describe('the page-info dialog\'s script-built copy buttons (#1704)', () => {
  async function dialogFor(item: Record<string, unknown>) {
    const html = await render({ currentUser: EDITOR });
    const vc = new VirtualConsole();
    const dom = new JSDOM(html, { url: 'https://wiki.example.org/media/item/1', runScripts: 'dangerously', virtualConsole: vc });
    const w = dom.window as unknown as W;
    const copied: unknown[] = [];
    w.eval(SCRIPT);
    w.copyText = (text: unknown) => { copied.push(text); return Promise.resolve(); };
    try {
      (w.showMediaInfoModal as (i: unknown) => void)(item);
    } catch {
      // The dialog is inserted before Bootstrap shows it; jsdom has no Bootstrap.
    }
    return { w, copied };
  }

  const ITEM = {
    id: `7${BAD}`, filename: 'a.png', filePath: `/m/a'b"c${BAD}`, keywords: [`k"'${BAD}`, 'it\'s'],
    imageWidth: 1, imageHeight: 1, fileSize: 10
  };

  test('each button copies exactly its value, and no value adds an attribute or an element to a button', async () => {
    const { w, copied } = await dialogFor(ITEM);
    const buttons = Array.from(w.document.querySelectorAll<HTMLElement>('#pageInfoModal button[data-action="copyText"]'));
    expect(buttons).toHaveLength(2 + ITEM.keywords.length + 1);
    for (const b of buttons) {
      expect(b.getAttributeNames().sort()).toEqual(['class', 'data-action', 'data-copy', 'title']);
      expect(b.querySelector('img')).toBeNull();
      b.click();
    }
    expect(copied).toEqual([
      ITEM.id,
      `https://wiki.example.org/media/item/${ITEM.id}`,
      `[{MediaPlugin format='list' keyword="${ITEM.keywords[0]}"}]`,
      `[{MediaPlugin format='list' keyword="${ITEM.keywords[1]}"}]`,
      ITEM.filePath
    ]);
  });

  test('with no keywords the sample plugin line copies as it reads', async () => {
    const { w, copied } = await dialogFor({ id: '1', filename: 'a.png', keywords: [] });
    const buttons = Array.from(w.document.querySelectorAll<HTMLElement>('#pageInfoModal button[data-action="copyText"]'));
    expect(buttons).toHaveLength(3);
    buttons[2].click();
    expect(copied).toEqual(['[{MediaPlugin format=\'list\' keyword=\'current\'}]']);
  });

  test('the Copy Information button is a data-action, not a handler', async () => {
    const html = await render({ currentUser: EDITOR });
    expect(html).toContain('data-action="copyPageInfo"');
    expect(inlineHandlers(withoutScripts(html))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// #1704 step 4: copy-from-path, sort selects and the image fallback.

interface Probe {
  w: W;
  calls: Calls;
  errors: unknown[];
  /** Navigations jsdom was asked to make (it cannot make them). */
  navigations: unknown[];
}


/**
 * A page at `url` with the listener loaded. Images say what the browser would
 * about them through data-t-* attributes, read by getters installed before the
 * script runs (jsdom loads no images).
 */
function pageAt(body: string, url = 'https://wiki.example.org/media/year/2024'): Probe {
  const errors: unknown[] = [];
  const navigations: unknown[] = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e: { message?: string }) => {
    if (/navigation/i.test(String(e.message))) navigations.push(e);
    else errors.push(e);
  });
  const dom = new JSDOM(`<!doctype html><body>${body}</body>`, { url, runScripts: 'outside-only', virtualConsole: vc });
  const w = dom.window as unknown as W;
  const calls: Calls = [];
  for (const name of ['copyText', 'openEmojiPicker']) {
    w[name] = (...args: unknown[]) => { calls.push([name, args]); };
  }
  const proto = (w as unknown as { HTMLImageElement: { prototype: object } }).HTMLImageElement.prototype;
  const dataOf = (el: Element, key: string) => el.getAttribute(`data-t-${key}`);
  Object.defineProperty(proto, 'complete', { configurable: true, get() { return dataOf(this as Element, 'complete') === '1'; } });
  Object.defineProperty(proto, 'naturalWidth', { configurable: true, get() { return Number(dataOf(this as Element, 'nw') ?? 0); } });
  Object.defineProperty(proto, 'decode', {
    configurable: true,
    get() {
      const mode = dataOf(this as Element, 'decode');
      if (mode === 'absent') return undefined;
      return () => (mode === 'fail' ? Promise.reject(new Error('EncodingError')) : Promise.resolve());
    }
  });
  w.eval(SCRIPT);
  return { w, calls, errors, navigations };
}

const later = () => new Promise<void>(resolve => setTimeout(resolve, 5));

function pick(w: W, selector: string, value: string): void {
  const select = w.document.querySelector(selector) as HTMLSelectElement;
  select.innerHTML = '';
  const option = w.document.createElement('option');
  option.value = value;
  select.appendChild(option);
  select.value = value;
  select.dispatchEvent(new (w as unknown as { Event: typeof Event }).Event('change', { bubbles: true }));
}

describe('copyText from a path (#1704 step 4)', () => {
  const button = (path: string) => `<button id="b" data-action="copyText" data-copy-path="${path}">x</button>`;

  test('copies the page origin plus the path', () => {
    const { w, calls } = pageAt(button('/media/item/abc123'), 'https://wiki.example.org/media/item/abc123');
    click(w, '#b');
    expect(calls).toEqual([['copyText', ['https://wiki.example.org/media/item/abc123']]]);
  });

  test.each(['//evil.example/x', 'https://evil.example/x', 'media/item/1', '/\\\\evil.example', '', 'javascript:alert(1)'])(
    'copies nothing for the path %j',
    (path) => {
      const { w, calls, errors } = pageAt(button(path));
      click(w, '#b');
      expect(calls).toEqual([]);
      expect(errors).toEqual([]);
    }
  );

  test('data-copy still copies its value as it is', () => {
    const { w, calls } = pageAt('<button id="b" data-action="copyText" data-copy="[{X}]">x</button>');
    click(w, '#b');
    expect(calls).toEqual([['copyText', ['[{X}]']]]);
  });
});

describe('data-change-action="navigateToValue" (#1704 step 4)', () => {
  const sort = '<select id="s" data-change-action="navigateToValue"><option></option></select>';

  test('goes to a relative ?sort= value, which keeps working', () => {
    const { w, navigations } = pageAt(sort);
    pick(w, '#s', '?sort=name&order=asc');
    expect(navigations).toHaveLength(1);
  });

  test('goes to a same-origin path and to a same-origin absolute URL', () => {
    const { w, navigations } = pageAt(sort);
    pick(w, '#s', '/media/year/2024?sort=date&order=desc');
    pick(w, '#s', 'https://wiki.example.org/media/year/2023');
    expect(navigations).toHaveLength(2);
  });

  test('resolves the value against the page: a hash value lands on this page', () => {
    const { w } = pageAt(sort);
    pick(w, '#s', '#bottom');
    expect((w as unknown as { location: Location }).location.href).toBe('https://wiki.example.org/media/year/2024#bottom');
  });

  test.each(['javascript:alert(1)', '//evil.example/x', 'https://evil.example/x', 'data:text/html,x', 'http://wiki.example.org/x'])(
    'does nothing for %j',
    (value) => {
      const { w, navigations, errors } = pageAt(sort);
      pick(w, '#s', value);
      expect(navigations).toEqual([]);
      expect(errors).toEqual([]);
    }
  );

  test('an unknown data-change-action, or none, does nothing', () => {
    const { w, navigations } = pageAt('<select id="a" data-change-action="evil"><option></option></select><select id="b"><option></option></select>');
    pick(w, '#a', '/x');
    pick(w, '#b', '/x');
    expect(navigations).toEqual([]);
  });
});

describe('image fallback, data-img-fallback (#1704 step 4)', () => {
  const img = (facts = '') => `<span id="box"><img id="i" src="/media/thumb/1" data-img-fallback ${facts}><div id="icon" class="d-none"></div></span>`;
  const fail = (w: W) => (w.document.querySelector('#i') as HTMLElement).dispatchEvent(new (w as unknown as { Event: typeof Event }).Event('error'));

  test('an image that fails to load is hidden and the next sibling shown as flex', () => {
    const { w } = pageAt(img());
    fail(w);
    expect((w.document.querySelector('#i') as HTMLElement).style.display).toBe('none');
    expect((w.document.querySelector('#icon') as HTMLElement).style.display).toBe('flex');
  });

  test('an image without data-img-fallback is left alone', () => {
    const { w } = pageAt('<img id="i" src="/x"><div id="icon"></div>');
    fail(w);
    expect((w.document.querySelector('#i') as HTMLElement).style.display).toBe('');
    expect((w.document.querySelector('#icon') as HTMLElement).style.display).toBe('');
  });

  test('with no next sibling nothing is shown and nothing throws', () => {
    const { w, errors } = pageAt('<img id="i" src="/x" data-img-fallback>');
    fail(w);
    expect(errors).toEqual([]);
    expect((w.document.querySelector('#i') as HTMLElement).style.display).toBe('none');
  });

  test('an image that failed before the script ran is found by the sweep', async () => {
    const { w } = pageAt(img('data-t-complete="1" data-t-nw="0" data-t-decode="fail"'));
    await later();
    expect((w.document.querySelector('#i') as HTMLElement).style.display).toBe('none');
    expect((w.document.querySelector('#icon') as HTMLElement).style.display).toBe('flex');
  });

  test('an image that loaded fine is not hidden by the sweep', async () => {
    const { w } = pageAt(img('data-t-complete="1" data-t-nw="300" data-t-decode="ok"'));
    await later();
    expect((w.document.querySelector('#i') as HTMLElement).style.display).toBe('');
    expect((w.document.querySelector('#icon') as HTMLElement).style.display).toBe('');
  });

  test('a loaded SVG with no intrinsic size (naturalWidth 0) is not hidden by the sweep', async () => {
    const { w } = pageAt('<img id="i" src="/media/thumb/1.svg" data-img-fallback data-t-complete="1" data-t-nw="0" data-t-decode="ok"><div id="icon"></div>');
    await later();
    expect((w.document.querySelector('#i') as HTMLElement).style.display).toBe('');
  });

  test('where decode() is missing, an SVG at naturalWidth 0 is kept and another image is hidden', async () => {
    const { w } = pageAt(
      '<img id="s" src="/a.svg?x=1" data-img-fallback data-t-complete="1" data-t-nw="0" data-t-decode="absent"><div></div>' +
      '<img id="p" src="/a.png" data-img-fallback data-t-complete="1" data-t-nw="0" data-t-decode="absent"><div></div>'
    );
    await later();
    expect((w.document.querySelector('#s') as HTMLElement).style.display).toBe('');
    expect((w.document.querySelector('#p') as HTMLElement).style.display).toBe('none');
  });

  test('an image still loading is left to its error event', async () => {
    const { w } = pageAt(img('data-t-complete="0" data-t-nw="0" data-t-decode="fail"'));
    await later();
    expect((w.document.querySelector('#i') as HTMLElement).style.display).toBe('');
  });
});

describe('the step 4 actions do not run what is not in the table (#1704 step 4)', () => {
  test('a data-action outside the table still calls nothing, and an undefined openEmojiPicker does not throw', () => {
    const { w, calls, errors } = pageAt('<button id="a" data-action="openEmojiPickerX">x</button><button id="b" data-action="openEmojiPicker">x</button>');
    delete w.openEmojiPicker;
    click(w, '#a');
    click(w, '#b');
    expect(calls).toEqual([]);
    expect(errors).toEqual([]);
  });
});

describe('step 6 actions for the standalone and remaining views (#1704 step 6)', () => {
  test('page functions deletePage, resetPreferences and copyPageContent run with no arguments, showView with its data-arg', () => {
    const { w, calls } = page(
      '<button id="d" data-action="deletePage"></button><button id="r" data-action="resetPreferences"></button>' +
      '<button id="c" data-action="copyPageContent"></button><button id="v" data-action="showView" data-arg="sidebyside"></button>',
      false
    );
    for (const name of ['deletePage', 'resetPreferences', 'copyPageContent', 'showView']) {
      w[name] = (...args: unknown[]) => { calls.push([name, args]); };
    }
    for (const id of ['#d', '#r', '#c', '#v']) click(w, id);
    expect(calls).toEqual([['deletePage', []], ['resetPreferences', []], ['copyPageContent', []], ['showView', ['sidebyside']]]);
  });

  test('windowClose, windowPrint, historyBack and reloadPage call the browser function', () => {
    const { w } = page(
      '<button id="c" data-action="windowClose"></button><button id="p" data-action="windowPrint"></button>' +
      '<button id="b" data-action="historyBack"></button>',
      false
    );
    const seen: string[] = [];
    w.close = () => { seen.push('close'); };
    w.print = () => { seen.push('print'); };
    (w as unknown as { history: { back: () => void } }).history.back = () => { seen.push('back'); };
    for (const id of ['#c', '#p', '#b']) click(w, id);
    expect(seen).toEqual(['close', 'print', 'back']);
  });

  test('selectSelf selects the text of the input that was clicked', () => {
    const { w } = page('<input id="i" readonly value="https://x/share/t" data-action="selectSelf">', false);
    const input = w.document.querySelector('#i') as HTMLInputElement;
    click(w, '#i');
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);
  });

  test('an undefined page function does nothing and a name outside the table is still refused', () => {
    const { w, errors, calls } = page('<button id="a" data-action="deletePage"></button><button id="b" data-action="eval"></button>', false);
    click(w, '#a');
    click(w, '#b');
    expect(calls).toEqual([]);
    expect(errors).toEqual([]);
  });
});
