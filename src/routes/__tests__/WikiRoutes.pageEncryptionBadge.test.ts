/**
 * #3098 (epic #3064) — the page view header and Page Information say whether a
 * vault or shared-folder page is encrypted on disk, in the words /my/vaults
 * uses. GET /api/page-metadata/:page returns the store type and status only
 * after the page door lets the viewer read the page; for a page the viewer
 * cannot read it answers exactly what it answers for a page that does not
 * exist. The views are the real ones, run in jsdom.
 */

import ejs from 'ejs';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM, VirtualConsole } from 'jsdom';
import WikiRoutes from '../WikiRoutes';
import { SHARED_FOLDER_OWNER, resolvePrivateStoreLayout, storeMetaPath } from '../../utils/privateStorePath';

const VIEWS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../views');
const layout = resolvePrivateStoreLayout({});

describe('GET /api/page-metadata/:page store status (#3098)', () => {
  let dir: string;
  let pagesDir: string;
  let readable: Set<string>;
  let admin: boolean;
  let routes: WikiRoutes;

  async function meta(owner: string, store: string, body: unknown): Promise<void> {
    const file = storeMetaPath(pagesDir, owner, store, layout);
    await fs.ensureDir(path.dirname(file));
    await fs.writeFile(file, typeof body === 'string' ? body : JSON.stringify(body));
  }

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'page-enc-badge-'));
    pagesDir = path.join(dir, 'pages');
    readable = new Set();
    admin = false;
    const config = {
      getProperty: vi.fn((_key: string, def: unknown) => def),
      getResolvedDataPath: vi.fn((key: string, def: unknown) => (key === 'ngdpbase.page.provider.filesystem.storagedir' ? pagesDir : def)),
      isBaseUrlExplicit: vi.fn(() => false),
      getBaseURL: vi.fn(() => '')
    };
    const pageManager = {
      readPage: vi.fn(async (name: string) => readable.has(name)
        ? { ok: true, value: { content: 'body', metadata: { title: name, uuid: 'u' }, filePath: `/x/${name}.md`, uuid: 'u' } }
        : { ok: false, refusal: 'not-found' })
    };
    const engine = {
      getManager: vi.fn((name: string) => (name === 'PageManager' ? pageManager : name === 'ConfigurationManager' ? config : null))
    };
    routes = new WikiRoutes(engine);
    vi.spyOn(routes as unknown as { createWikiContext: () => unknown }, 'createWikiContext').mockImplementation(() => ({
      hasPermission: async (p: string) => admin && p === 'admin-system'
    }));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.remove(dir);
  });

  async function ask(page: string, user = { username: 'molly', isAuthenticated: true, roles: ['reader'] }) {
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
    await routes.getPageMetadata({ params: { page: encodeURIComponent(page) }, userContext: user }, res);
    return { res, body: res.json.mock.calls[0][0] as Record<string, unknown> };
  }

  test('a vault page in an encrypted vault reports the store type and Encrypted', async () => {
    await meta('molly', 'journal', { kind: 'journal', encrypt: true });
    readable.add('vaults/molly/journal/2026-12-25-1-journal-molly');
    const { body } = await ask('vaults/molly/journal/2026-12-25-1-journal-molly');
    expect(body.storeEncryption).toEqual({ storeType: 'vault', store: 'journal', status: 'encrypted', label: 'Encrypted', link: null });
  });

  test('a vault page in a plain vault reports Not encrypted', async () => {
    await meta('molly', 'default', { encrypt: false });
    readable.add('vaults/molly/default/Diary');
    expect((await ask('vaults/molly/default/Diary')).body.storeEncryption).toMatchObject({ status: 'not-encrypted' });
  });

  test('a vault whose store.json cannot be read reports Needs attention', async () => {
    await meta('molly', 'default', '{ broken');
    readable.add('vaults/molly/default/Diary');
    expect((await ask('vaults/molly/default/Diary')).body.storeEncryption).toMatchObject({ status: 'needs-attention' });
  });

  test('a shared-folder page reports its type, and links Needs attention only for an admin', async () => {
    await meta(SHARED_FOLDER_OWNER, 'team', '{ broken');
    readable.add('shared/team/Plan');
    expect((await ask('shared/team/Plan')).body.storeEncryption).toEqual({
      storeType: 'shared-folder', store: 'team', status: 'needs-attention', label: 'Needs attention', link: null
    });
    admin = true;
    expect((await ask('shared/team/Plan')).body.storeEncryption).toMatchObject({ link: '/admin/shared-folders' });
  });

  test('an ordinary page reports no store status', async () => {
    readable.add('Main');
    expect((await ask('Main')).body.storeEncryption).toBeNull();
  });

  test('a viewer who may not read the page gets the answer a missing page gets, and no store status', async () => {
    await meta('molly', 'default', { encrypt: true });
    // not in `readable`: the page door refuses this viewer.
    const refused = await ask('vaults/molly/default/Diary', { username: 'eve', isAuthenticated: true, roles: ['reader'] });
    const missing = await ask('vaults/molly/nothing/Here');
    expect(refused.res.status).toHaveBeenCalledWith(404);
    expect(refused.body).toEqual({ error: 'Page not found' });
    expect(refused.body).toEqual(missing.body);
    expect(JSON.stringify(refused.body)).not.toMatch(/encrypt|vault|store/i);
  });
});

const COMMON = {
  pageName: '', csrfToken: 'csrf', jsonForScript: (v: unknown) => JSON.stringify(v), pageUrl: (n: string) => `/view/${n}`,
  lockedUnless: () => '',
  currentUser: { username: 'molly', displayName: 'Molly', roles: ['reader'], isAuthenticated: true }
};

async function header(locals: Record<string, unknown>) {
  const html = await ejs.renderFile(path.join(VIEWS, 'header.ejs'), { ...COMMON, ...locals });
  const dom = new JSDOM(html, { url: 'https://wiki.example.org/vaults/molly/default/Diary', runScripts: 'dangerously', virtualConsole: new VirtualConsole() });
  return dom.window as unknown as { document: Document; DOMParser: typeof DOMParser; generatePageInfoModalContent(n: string, m: unknown, l: boolean, e?: string): string };
}

const VAULT_PAGE = { pageName: 'vaults/molly/default/Diary', title: 'Diary', pageIsPrivate: true };
const status = (over: Record<string, unknown>) => ({ storeType: 'vault', store: 'default', status: 'encrypted', label: 'Encrypted', link: null, ...over });

describe('page view header badge (#3098)', () => {
  test.each([
    ['encrypted', 'Encrypted', 'bg-success'],
    ['not-encrypted', 'Not encrypted', 'bg-secondary'],
    ['needs-attention', 'Needs attention', 'bg-warning']
  ])('a vault page shows the %s badge', async (state, label, cls) => {
    const doc = (await header({ ...VAULT_PAGE, storeEncryption: status({ status: state, label }) })).document;
    const badges = doc.querySelectorAll('.navigation-title [data-store-badge]');
    expect(badges).toHaveLength(1);
    expect(badges[0].getAttribute('data-store-badge')).toBe(state);
    expect(badges[0].textContent?.trim()).toBe(label);
    expect(badges[0].classList.contains(cls)).toBe(true);
  });

  test('an ordinary page shows no store badge', async () => {
    const doc = (await header({ pageName: 'Main', title: 'Main' })).document;
    expect(doc.querySelector('[data-store-badge]')).toBeNull();
  });

  test('Needs attention is a link when the status has one, and plain text when it has none', async () => {
    const linked = (await header({ ...VAULT_PAGE, storeEncryption: status({ status: 'needs-attention', label: 'Needs attention', link: '/stores/default' }) })).document;
    expect(linked.querySelector('a[data-store-badge="needs-attention"]')?.getAttribute('href')).toBe('/stores/default');
    const plain = (await header({ ...VAULT_PAGE, storeEncryption: status({ storeType: 'shared-folder', store: 'team', status: 'needs-attention', label: 'Needs attention', link: null }) })).document;
    expect(plain.querySelector('[data-store-badge="needs-attention"]')?.tagName).toBe('SPAN');
    expect(plain.querySelector('.navigation-title a[href*="shared-folders"]')).toBeNull();
  });

  test('a link or label carrying markup is escaped, not rendered', async () => {
    const doc = (await header({ ...VAULT_PAGE, storeEncryption: status({ status: 'needs-attention', label: '<img src=x onerror=alert(1)>', link: '/stores/x"><script>1</script>' }) })).document;
    expect(doc.querySelector('.navigation-title img')).toBeNull();
    expect(doc.querySelector('.navigation-title script')).toBeNull();
  });
});

describe('Page Information dialog (#3098)', () => {
  const METADATA = {
    title: 'Diary', slug: 'd', uuid: 'u', filesystemName: 'u.md', url: '/vaults/molly/default/Diary', category: 'general', status: 'published',
    keywords: [], created: null, lastModified: null, author: 'molly', editor: 'molly', description: null, version: 'v1 of 1',
    stats: { wordCount: 1, characterCount: 1, lineCount: 1, fileSize: 1 }, custom: {}
  };
  const rowsOf = async (storeEncryption: unknown) => {
    const win = await header({});
    const dialog = new win.DOMParser().parseFromString(win.generatePageInfoModalContent('vaults/molly/default/Diary', { ...METADATA, storeEncryption }, false), 'text/html');
    return { dialog, rows: new Map([...dialog.querySelectorAll('tr')].map((tr) => [tr.cells[0]?.textContent?.replace(/:$/, '').trim(), tr.cells[1]])) };
  };

  test('shows the store type and the status for a vault page', async () => {
    const { rows } = await rowsOf(status({}));
    expect(rows.get('Store')?.textContent?.trim()).toBe('Vault');
    expect(rows.get('Encryption')?.textContent?.trim()).toBe('Encrypted');
  });

  test('shows Shared folder, and Needs attention as a link only when the status has one', async () => {
    const { rows } = await rowsOf(status({ storeType: 'shared-folder', status: 'needs-attention', label: 'Needs attention', link: '/admin/shared-folders' }));
    expect(rows.get('Store')?.textContent?.trim()).toBe('Shared folder');
    expect(rows.get('Encryption')?.querySelector('a')?.getAttribute('href')).toBe('/admin/shared-folders');
    const plain = await rowsOf(status({ storeType: 'shared-folder', status: 'needs-attention', label: 'Needs attention', link: null }));
    expect(plain.rows.get('Encryption')?.querySelector('a')).toBeNull();
    expect(plain.rows.get('Encryption')?.textContent?.trim()).toBe('Needs attention');
  });

  test('an ordinary page has no Store or Encryption row', async () => {
    const { rows } = await rowsOf(null);
    expect(rows.has('Store')).toBe(false);
    expect(rows.has('Encryption')).toBe(false);
  });

  test('a value carrying markup is escaped', async () => {
    const { dialog } = await rowsOf(status({ status: 'needs-attention', label: '<img src=x onerror=alert(1)>', link: '"><script>1</script>' }));
    expect(dialog.querySelector('img')).toBeNull();
    expect(dialog.querySelector('script')).toBeNull();
  });
});
