/** #3487: Browse files outside the editor reaches a page with Upload file. */
import ejs from 'ejs';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import vm from 'vm';
import { JSDOM } from 'jsdom';
import request from 'supertest';
import WikiRoutes from '../WikiRoutes';
import { buildTestApp } from './__fixtures__/buildTestApp';
import { createMockWikiContext } from './__fixtures__/createMockWikiContext';

const VIEWS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../views');
const COMMON = { pageName: '', csrfToken: 'csrf', jsonForScript: (v: unknown) => JSON.stringify(v), pageUrl: (n: string) => '/view/' + n, lockedUnless: () => '' };

describe('Browse files and uploads on search (#3487)', () => {
  let user: { username: string; isAuthenticated: boolean; roles: string[] };
  let writable: unknown[];
  let fails: boolean;
  let rendered: { view: string; data: Record<string, unknown> } | null;
  let placesWritableBy: ReturnType<typeof vi.fn>;

  const setup = () => {
    const files = {
      placesWritableBy,
      placesReadableBy: vi.fn(async () => []),
      lockedPlacesFor: vi.fn(async () => []),
      contents: vi.fn(async () => [])
    };
    const managers: Record<string, unknown> = {
      ConfigurationManager: { getProperty: vi.fn((_key: string, def: unknown) => def) },
      FileManager: files
    };
    const engine = {
      getManager: vi.fn((name: string) => managers[name] ?? null),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
    };
    const app = buildTestApp({
      userContext: () => user,
      stubRender: (view, data) => { rendered = { view, data: data as Record<string, unknown> }; return '<html>' + view + '</html>'; }
    });
    const routes = new WikiRoutes(engine);
    const internal = routes as unknown as Record<string, unknown>;
    internal.getCommonTemplateData = async () => ({ currentUser: user });
    internal.getPickerKeywordCatalogs = async () => ({ userKeywords: [], systemKeywords: [], categories: [] });
    internal.getPickerYears = async () => [];
    const createContext = routes.createWikiContext.bind(routes);
    routes.createWikiContext = ((...args: Parameters<typeof routes.createWikiContext>) => {
      const req = args[0] as unknown as { path?: string };
      if (req.path === '/search') {
        return createMockWikiContext({ userContext: user as never }, { engine });
      }
      return createContext(...args);
    }) as typeof routes.createWikiContext;
    routes.registerRoutes(app);
    return app;
  };

  beforeEach(() => {
    user = { username: 'ann', isAuthenticated: true, roles: ['editor'] };
    writable = [{ kind: 'public' }];
    fails = false;
    rendered = null;
    placesWritableBy = vi.fn(async () => { if (fails) throw new Error('unavailable'); return writable; });
  });

  const render = async () => {
    if (!rendered) throw new Error('nothing rendered');
    const r = rendered;
    const html = await ejs.renderFile(path.join(VIEWS, r.view + '.ejs'), { ...COMMON, ...r.data }, { views: [VIEWS] });
    return new JSDOM(html).window.document;
  };

  const browse = (pathname: string) => {
    const header = fs.readFileSync(path.join(VIEWS, 'header.ejs'), 'utf8');
    const extract = (name: string) => {
      const start = header.indexOf('function ' + name + '()');
      const end = header.indexOf('function ', start + 10);
      if (start < 0) throw new Error('missing ' + name);
      let depth = 0;
      for (let i = header.indexOf('{', start); i < header.length; i++) {
        if (header[i] === '{') depth++;
        if (header[i] === '}' && --depth === 0) return header.slice(start, i + 1);
      }
      throw new Error('unterminated ' + name + ' ' + end);
    };
    const picker = vi.fn();
    const window = { location: { pathname, href: pathname }, openAssetPicker: picker, ngdpPageUrls: undefined };
    vm.runInNewContext(extract('ngdpOnEditPage') + String.fromCharCode(10) + extract('openBrowseFiles') + String.fromCharCode(10) + 'openBrowseFiles();', { window });
    return { href: window.location.href, picker };
  };

  test('a signed-in editor browsing files outside the editor lands on /files with the Upload file action', async () => {
    const nav = browse('/view/Main');
    expect(nav.picker).not.toHaveBeenCalled();
    expect(nav.href).toBe('/files');
    const res = await request(setup()).get(nav.href);
    expect(res.status).toBe(200);
    const doc = await render();
    const button = doc.querySelector('[data-testid="files-upload"]');
    expect(button?.textContent).toContain('Upload file');
    expect(button?.getAttribute('data-action')).toBe('showUploadFile');
    const actions = fs.readFileSync(path.join(VIEWS, '../public/js/header-actions.js'), 'utf8');
    const win = new JSDOM('<button data-action="showUploadFile" data-prevent-default>Upload file</button>', { runScripts: 'outside-only' });
    const upload = vi.fn();
    (win.window as unknown as Record<string, unknown>).showUploadFile = upload;
    win.window.eval(actions);
    (win.window.document.querySelector('button') as HTMLButtonElement).click();
    expect(upload).toHaveBeenCalledTimes(1);
    win.window.close();
  });

  test('in the editor Browse files still opens the picker', () => {
    const nav = browse('/edit/Main');
    expect(nav.picker).toHaveBeenCalledTimes(1);
    expect(nav.href).toBe('/edit/Main');
  });

  test('the old /attachments/browse address leads to /files', async () => {
    const app = setup();
    const res = await request(app).get('/attachments/browse').redirects(1);
    expect(res.status).toBe(200);
    expect((rendered as { view: string } | null)?.view).toBe('files');
  });

  test('/search shows the same Upload file action when the person may upload somewhere', async () => {
    const res = await request(setup()).get('/search');
    expect(res.status).toBe(200);
    const button = (await render()).querySelector('[data-testid="search-upload"]');
    expect(button?.textContent).toContain('Upload file');
    expect(button?.getAttribute('data-action')).toBe('showUploadFile');
  });

  test('/search hides Upload file when no upload place is available or the places cannot be read', async () => {
    writable = [];
    const app = setup();
    await request(app).get('/search');
    expect((await render()).querySelector('[data-testid="search-upload"]')).toBeNull();
    fails = true;
    const res = await request(app).get('/search');
    expect(res.status).toBe(200);
    expect((await render()).querySelector('[data-testid="search-upload"]')).toBeNull();
  });

  test('/search hides Upload file from a signed-out visitor without asking for upload places', async () => {
    user = { username: 'Anonymous', isAuthenticated: false, roles: [] };
    await request(setup()).get('/search');
    expect((await render()).querySelector('[data-testid="search-upload"]')).toBeNull();
    expect(placesWritableBy).not.toHaveBeenCalled();
  });
});