/**
 * #1704 step 4: the editor, files and media screens run their buttons and
 * selects through public/js/header-actions.js, not inline `on*=` handlers,
 * which a strict script-src blocks (#1489).
 *
 * Each case renders the real view, loads only the script files the page asks
 * for (header-actions.js), clicks the control and reads what it called.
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

const COMMON = {
  user: null,
  csrfToken: 't',
  locals: { cspNonce: 'n' },
  pageName: 'Main',
  title: 'Page',
  jsonForScript: (v: unknown) => JSON.stringify(v ?? null).replace(/</g, '\\u003c'),
  pageUrl: (n: string) => '/view/' + encodeURIComponent(n),
  lockedUnless: () => '',
  can: () => true,
  currentUser: { username: 'ann', displayName: 'Ann', roles: ['editor'], isAuthenticated: true }
};

const render = (view: string, data: Record<string, unknown> = {}): Promise<string> =>
  ejs.renderFile(path.join(VIEWS, `${view}.ejs`), { ...COMMON, ...data, locals: { cspNonce: 'n', ...data } }, { views: [VIEWS] });

interface W {
  document: Document;
  Event: typeof Event;
  MouseEvent: typeof MouseEvent;
  eval(code: string): unknown;
  [name: string]: unknown;
}

interface Opened {
  w: W;
  calls: Array<[string, unknown[]]>;
  navigations: unknown[];
  errors: unknown[];
}

const FUNCTIONS = ['showUploadFile', 'openBrowseFiles', 'openEmojiPicker', 'copyText'];

/** The page as a browser has it: the same-origin script the page names runs, and the page's own functions record calls. */
function open(html: string, url = 'https://wiki.example.org/page'): Opened {
  const navigations: unknown[] = [];
  const errors: unknown[] = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e: { message?: string }) => {
    if (/navigation/i.test(String(e.message))) navigations.push(e);
    else errors.push(e);
  });
  const dom = new JSDOM(html, { url, runScripts: 'outside-only', virtualConsole: vc });
  const w = dom.window as unknown as W;
  const calls: Opened['calls'] = [];
  for (const name of FUNCTIONS) w[name] = (...args: unknown[]) => { calls.push([name, args]); };
  if (w.document.querySelector('script[src="/js/header-actions.js"]')) {
    w.eval(fs.readFileSync(path.join(ROOT, 'public/js/header-actions.js'), 'utf8'));
  }
  return { w, calls, navigations, errors };
}

function click(w: W, el: Element | null): MouseEvent {
  expect(el).not.toBeNull();
  const event = new w.MouseEvent('click', { bubbles: true, cancelable: true });
  (el as Element).dispatchEvent(event);
  return event;
}

const sel = (w: W, selector: string) => w.document.querySelector(selector);

// ---------------------------------------------------------------------------

const EDITOR_DATA = {
  content: 'x', metadata: {}, pageAttachments: [], selectedUserKeywords: [], userKeywords: [], selectedCategories: [],
  systemCategories: [], keywordPool: [], availableRoles: [], pageData: { metadata: {} }, defaultCategory: 'general',
  isPageAuthor: false, audienceLabels: {}, userKeywordSuggestions: [], keywordSetSuggestions: []
};

describe('the editor: Upload, Browse files and the emoji button (#1704 step 4)', () => {
  test('Upload calls showUploadFile with no argument and is found by data-testid="editor-upload"', async () => {
    const { w, calls } = open(await render('_basicEditor', EDITOR_DATA));
    const upload = sel(w, '[data-testid="editor-upload"]');
    expect(upload?.getAttribute('data-action')).toBe('showUploadFile');
    click(w, upload);
    expect(calls).toEqual([['showUploadFile', []]]);
  });

  test('Browse files calls openBrowseFiles and does not navigate or submit', async () => {
    const { w, calls } = open(await render('_basicEditor', EDITOR_DATA));
    const upload = sel(w, '[data-testid="editor-upload"]') as Element;
    const browse = upload.parentElement?.querySelector('[data-action="openBrowseFiles"]') ?? null;
    const event = click(w, browse);
    expect(calls).toEqual([['openBrowseFiles', []]]);
    expect(event.defaultPrevented).toBe(true);
  });

  test('the emoji button calls openEmojiPicker', async () => {
    const { w, calls } = open(await render('_basicEditor', EDITOR_DATA));
    click(w, sel(w, 'button[data-action="openEmojiPicker"]'));
    expect(calls).toEqual([['openEmojiPicker', []]]);
  });

  test('outside its scripts the editor holds no inline handler', async () => {
    const html = await render('_basicEditor', EDITOR_DATA);
    const doc = new JSDOM(html).window.document;
    doc.querySelectorAll('script').forEach((s) => s.remove());
    expect(inlineHandlers(doc.documentElement.outerHTML)).toEqual([]);
  });
});

describe('Upload file on the Files and shared folder pages (#1704 step 4)', () => {
  test('Files: the Upload file button calls showUploadFile and stops the click', async () => {
    const { w, calls } = open(await render('files', { places: [], place: null, entries: [], filter: { type: '', name: '' } }));
    const event = click(w, sel(w, '[data-testid="files-upload"]'));
    expect(calls).toEqual([['showUploadFile', []]]);
    expect(event.defaultPrevented).toBe(true);
  });

  test('shared folder: the Upload file button calls showUploadFile and stops the click', async () => {
    const html = await render('shared-folder', { folder: 'finance', folders: [], pages: [], encrypted: false, mayFile: true, mayUpload: true });
    const { w, calls } = open(html);
    const event = click(w, sel(w, '[data-testid="shared-folder-upload"]'));
    expect(calls).toEqual([['showUploadFile', []]]);
    expect(event.defaultPrevented).toBe(true);
  });
});

// ---------------------------------------------------------------------------

const BAD = 'x"\'><img src=x onerror=alert(1)>';

const MEDIA_ITEM = {
  unplayableVideo: false, prevItem: null, nextItem: null, albumKeyword: null, returnTo: null, sortParam: '',
  keywordPageExists: {}, canEdit: false, userKeywords: [], keywordPool: [], keywordSetSuggestions: []
};

async function mediaItemPage(item: Record<string, unknown>) {
  const html = await render('media-item', { ...MEDIA_ITEM, item });
  const opened = open(html, `https://wiki.example.org/media/item/${String(item.id)}`);
  const copyButtons = Array.from(opened.w.document.querySelectorAll('button[data-action="copyText"]'))
    .filter((b) => !b.closest('.modal'));
  return { ...opened, copyButtons };
}

describe('the media item page: the Copy buttons (#1704 step 4)', () => {
  test('ID, URL, plugin syntax per keyword and path copy exactly their value', async () => {
    const item = { id: 'abc123', filename: 'a.png', mimeType: 'image/png', filePath: '/m/a.png', metadata: { keywords: ['dog', "it's"] } };
    const { w, calls, copyButtons } = await mediaItemPage(item);
    expect(copyButtons).toHaveLength(5);
    for (const b of copyButtons) click(w, b);
    expect(calls.map(([, args]) => args[0])).toEqual([
      'abc123',
      'https://wiki.example.org/media/item/abc123',
      '[{MediaPlugin format=\'list\' keyword=\'dog\'}]',
      '[{MediaPlugin format=\'list\' keyword="it\'s"}]',
      '/m/a.png'
    ]);
  });

  test('with no keywords the sample plugin line is copied as it reads', async () => {
    const item = { id: 'abc123', filename: 'a.png', mimeType: 'image/png', metadata: {} };
    const { w, calls, copyButtons } = await mediaItemPage(item);
    expect(copyButtons).toHaveLength(3);
    click(w, copyButtons[2]);
    expect(calls).toEqual([['copyText', ['[{MediaPlugin format=\'list\' keyword=\'current\'}]']]]);
  });

  test('a value with quotes and markup is copied unchanged and adds no attribute or element to a button', async () => {
    const item = { id: `7${BAD}`, filename: 'a.png', mimeType: 'image/png', filePath: `/m/${BAD}`, metadata: { keywords: [`k${BAD}`] } };
    const { w, calls, copyButtons } = await mediaItemPage(item);
    expect(copyButtons).toHaveLength(4);
    for (const b of copyButtons) {
      expect(b.getAttributeNames().filter((n) => n.startsWith('on'))).toEqual([]);
      expect(b.querySelector('img')).toBeNull();
      click(w, b);
    }
    expect(w.document.querySelector('img[onerror]')).toBeNull();
    expect(calls.map(([, args]) => args[0])).toEqual([
      item.id,
      `https://wiki.example.org/media/item/${item.id}`,
      `[{MediaPlugin format='list' keyword="k${BAD}"}]`,
      item.filePath
    ]);
  });
});

// ---------------------------------------------------------------------------

const mediaItems = [
  { id: 'img1', filename: 'dog.jpg', mimeType: 'image/jpeg', year: 2001, metadata: { title: 'Dog photo' } },
  { id: 'vid1', filename: 'clip.mov', mimeType: 'video/quicktime', year: 2002, metadata: {} }
];
const assetRecords = [
  { id: 'img1', filename: 'dog.jpg', encodingFormat: 'image/jpeg', name: 'Dog photo', thumbnailUrl: '/media/thumb/img1?size=150x150', url: '/media/file/img1', keywords: [] },
  { id: 'vid1', filename: 'clip.mov', encodingFormat: 'video/quicktime', thumbnailUrl: '/media/thumb/vid1?size=150x150', url: '/media/file/vid1', keywords: [] }
];

const LISTS: Array<[string, Record<string, unknown>]> = [
  ['media-year', { year: 2001, items: mediaItems, sort: 'date', order: 'asc', canEditMedia: false }],
  ['media-keyword', { keyword: 'dog', items: mediaItems, sort: 'date', order: 'asc', canEditMedia: false }],
  ['media-search', { query: 'dog', items: assetRecords, sort: 'date', order: 'asc', canEditMedia: false }]
];

describe.each(LISTS)('%s: the sort select and the image fallback (#1704 step 4)', (view, data) => {
  test('choosing a sort goes to its relative ?sort= address', async () => {
    const { w, navigations, errors } = open(await render(view, data), 'https://wiki.example.org/media/x');
    const select = sel(w, 'select[data-change-action="navigateToValue"]') as HTMLSelectElement;
    expect(select).not.toBeNull();
    expect(select.options.length).toBeGreaterThan(1);
    select.value = select.options[1].value;
    select.dispatchEvent(new w.Event('change', { bubbles: true }));
    expect(navigations).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test('every card image falls back to its icon when it fails, and none carries onerror', async () => {
    const { w } = open(await render(view, data));
    const imgs = Array.from(w.document.querySelectorAll<HTMLImageElement>('.media-card img'));
    expect(imgs.length).toBeGreaterThan(0);
    for (const img of imgs) {
      expect(img.hasAttribute('onerror')).toBe(false);
      expect(img.hasAttribute('data-img-fallback')).toBe(true);
      img.dispatchEvent(new w.Event('error'));
      expect(img.style.display).toBe('none');
      expect((img.nextElementSibling as HTMLElement).style.display).toBe('flex');
    }
  });
});

describe('the shared album page, which has no header (#1704 step 4)', () => {
  const album = {
    token: 'tok', shareLabel: 'Trip', pages: [], title: 'Shared',
    media: [
      { id: 'i1', filename: 'a.jpg', mimeType: 'image/jpeg', metadata: {} },
      { id: 'v1', filename: 'b.mov', mimeType: 'video/quicktime', metadata: {} }
    ]
  };

  test('loads header-actions.js from the same origin, deferred, and carries no inline handler', async () => {
    const html = await render('share-album', album);
    expect(html).toMatch(/<script src="\/js\/header-actions\.js" defer><\/script>/);
    expect(inlineHandlers(html)).toEqual([]);
  });

  test('a thumbnail that fails shows the icon next to it', async () => {
    const { w } = open(await render('share-album', album));
    const img = sel(w, 'img[data-img-fallback]') as HTMLImageElement;
    expect(img).not.toBeNull();
    img.dispatchEvent(new w.Event('error'));
    expect(img.style.display).toBe('none');
    expect((img.nextElementSibling as HTMLElement).style.display).toBe('flex');
  });
});
