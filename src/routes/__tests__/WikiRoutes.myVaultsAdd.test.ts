
import ejs from 'ejs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import WikiRoutes from '../WikiRoutes';

const VIEWS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../views');
const USER = { username: 'molly', roles: ['reader', 'vault-owner'], isAuthenticated: true, privateStoreHandle: 'sid' };

const category = (label: string, vault: string) => ({
  enabled: true, label, storageLocation: { defaultstore: 'pages/', privatestore: 'pages/vaults/{user}/' + vault + '/' }
});

function setup(opts: { disabled?: boolean; empty?: boolean; canCreate?: boolean } = {}) {
  const vaults = opts.empty ? [] : [
    { id: 'default', state: 'plain', readable: true, pages: [] },
    { id: 'journal', state: 'plain', readable: true, pages: [] },
    { id: 'notes', state: 'plain', readable: true, pages: [] },
    { id: 'phr', state: 'sealed', readable: false, pages: [] }
  ];
  const cats: Record<string, unknown> = {
    general: category('general', 'default'),
    journal: category('journal', 'journal'),
    notes: category('notes', 'notes'),
    phr: category('phr', 'phr')
  };
  const mapping: Record<string, string> = { general: 'default', journal: 'journal', notes: 'notes', phr: 'phr' };
  const pageManager = {
    listOwnVaults: vi.fn(async () => vaults),
    getPage: vi.fn().mockResolvedValue(null),
    savePage: vi.fn((name: string) => Promise.resolve({ name })),
    getCurrentPageProvider: vi.fn().mockReturnValue({ pageIndex: { pages: {} } }),
    systemCategoryForWrite: vi.fn(async (_ctx: unknown, requested: unknown, _current: unknown, fallback?: string) => {
      const fixed = fallback || 'general';
      return requested === undefined || requested === fixed
        ? { ok: true, category: fixed, admin: false }
        : { ok: false, reason: 'Only an administrator can set the category' };
    })
  };
  const folders = {
    folderNames: () => ['team', 'read only', 'secret'],
    foldersReadableBy: vi.fn(async () => ['team', 'read only']),
    mayInFolder: vi.fn(async (_ctx: unknown, action: string, name: string) =>
      action === 'shared-folder-file' ? name === 'team' : name !== 'secret')
  };
  const canCreate = opts.canCreate !== false;
  const managers: Record<string, unknown> = {
    PageManager: pageManager,
    SharedFolderManager: folders,
    JournalDataManager: {},
    PolicyDecisionPoint: {
      permits: vi.fn().mockResolvedValue(true),
      decide: vi.fn((_s: unknown, { action }: { action: string }) =>
        Promise.resolve({ permit: action !== 'page-create' || canCreate, applicable: true, reason: 'test' }))
    },
    ValidationManager: {
      getVaultId: (c: string) => mapping[c] ?? null,
      canBePrivate: () => true,
      getDefaultPrivate: () => false,
      getDefaultSystemCategory: () => 'general',
      generateValidMetadata: vi.fn((title: string, meta: object) => ({ title, ...meta }))
    },
    TemplateManager: { getTemplates: () => [{ name: 'default', displayName: 'Default' }], applyTemplate: () => '# New' },
    ConfigurationManager: {
      getProperty: vi.fn((key: string, def: unknown) => {
        if (key === 'ngdpbase.system-category') return cats;
        if (key === 'ngdpbase.shared-folders.enabled') return !opts.disabled;
        return def;
      })
    }
  };
  const routes = new WikiRoutes({ getManager: vi.fn((n: string) => managers[n] ?? null) });
  vi.spyOn(routes as never, 'getSystemCategories').mockReturnValue(Object.keys(mapping));
  vi.spyOn(routes as never, 'permitted').mockResolvedValue(true);
  vi.spyOn(routes as never, 'getCommonTemplateData').mockResolvedValue({});
  vi.spyOn(routes as never, 'getUserKeywordsWithDescriptions').mockResolvedValue([] as never);
  const error = vi.spyOn(routes as never, 'renderError').mockImplementation((async (_q: unknown, r: { status: (n: number) => unknown }, code: number) => { r.status(code); }));
  return { routes, pageManager, folders, error };
}

function req(query: Record<string, string> = {}, body: Record<string, unknown> = {}) {
  return { query, body, params: {}, headers: {}, session: { csrfToken: 'tok' }, userContext: USER, originalUrl: '/my/vaults', path: '/my/vaults' } as never;
}
function res() {
  return {
    status: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis(), render: vi.fn().mockReturnThis(),
    redirect: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), setHeader: vi.fn().mockReturnThis()
  };
}
async function html(view: string, locals: Record<string, unknown>) {
  const out = await ejs.renderFile(path.join(VIEWS, view + '.ejs'), {
    pageName: '', csrfToken: 'tok', pageUrl: (n: string) => '/view/' + n,
    jsonForScript: (v: unknown) => JSON.stringify(v), lockedUnless: () => '', shareEnabled: true, ...locals
  });
  return new JSDOM(out).window.document;
}
const card = (doc: Document, id: string) => doc.querySelector('section[data-vault="' + id + '"]');

describe('/my/vaults links and adding entries (#3482)', () => {
  test('each vault links to itself and adds an entry there; the journal adds today\'s entry', async () => {
    const { routes } = setup();
    const r = res();
    await routes.myPrivatePagesPage(req(), r);
    expect(r.render).toHaveBeenCalled();
    const doc = await html('my-list', r.render.mock.calls[0][1]);
    for (const id of ['default', 'journal', 'notes', 'phr']) {
      expect(card(doc, id)?.querySelector('[data-vault-link]')?.getAttribute('href')).toBe('/stores/' + id);
    }
    expect(card(doc, 'default')?.querySelector('[data-vault-add]')?.getAttribute('href')).toBe('/create?vault=default');
    expect(card(doc, 'notes')?.querySelector('[data-vault-add]')?.getAttribute('href')).toBe('/create?vault=notes');
    expect(card(doc, 'journal')?.querySelector('[data-vault-add]')?.getAttribute('href')).toBe('/journal/new');
  });

  test('a locked vault explains unlocking and returns to the new entry afterwards', async () => {
    const { routes, error } = setup();
    const r = res();
    await routes.myPrivatePagesPage(req(), r);
    const doc = await html('my-list', r.render.mock.calls[0][1]);
    const href = card(doc, 'phr')?.querySelector('[data-vault-add]')?.getAttribute('href') ?? '';
    const url = new URL(href, 'http://localhost');
    expect(url.pathname).toBe('/private-store/unlock');
    expect(url.searchParams.get('next')).toBe('/create?vault=phr');
    expect(card(doc, 'phr')?.textContent).toContain('Unlock this vault');

    const direct = res();
    await routes.createPage(req({ vault: 'phr' }), direct);
    expect(direct.status).toHaveBeenCalledWith(409);
    expect(error).toHaveBeenCalledWith(expect.anything(), direct, 409, 'Unlock your vault first', expect.any(String),
      expect.objectContaining({ actions: expect.arrayContaining([expect.objectContaining({ url: href })]) }));
  });

  test('shared folders are only those the person may read, and Add shows only where they may file', async () => {
    const { routes, folders } = setup();
    const r = res();
    await routes.myPrivatePagesPage(req(), r);
    expect(folders.foldersReadableBy).toHaveBeenCalledWith(expect.objectContaining({ username: 'molly' }));
    const doc = await html('my-list', r.render.mock.calls[0][1]);
    const section = doc.querySelector('[data-shared-folders]');
    expect(section?.textContent).toContain('Shared folders');
    expect(section?.textContent).not.toContain('secret');
    expect([...doc.querySelectorAll('[data-shared-folder]')].map(e => e.getAttribute('data-shared-folder'))).toEqual(['team', 'read only']);
    expect(doc.querySelector('[data-shared-folder="team"] [data-shared-folder-add]')?.getAttribute('href')).toBe('/create?folder=team');
    expect(doc.querySelector('[data-shared-folder="read only"] a')?.getAttribute('href')).toBe('/shared/read%20only');
    expect(doc.querySelector('[data-shared-folder="read only"] [data-shared-folder-add]')).toBeNull();
  });

  test('shared folders show for a person without vaults and stay hidden when the site turns them off', async () => {
    const empty = setup({ empty: true });
    const r = res();
    await empty.routes.myPrivatePagesPage(req(), r);
    expect((await html('my-list', r.render.mock.calls[0][1])).querySelector('[data-shared-folders]')).not.toBeNull();

    const off = setup({ disabled: true });
    const r2 = res();
    await off.routes.myPrivatePagesPage(req(), r2);
    expect(off.folders.foldersReadableBy).not.toHaveBeenCalled();
    expect((await html('my-list', r2.render.mock.calls[0][1])).querySelector('[data-shared-folders]')).toBeNull();
  });

  test('the create form opens on the chosen vault and saves a private page there', async () => {
    const { routes, pageManager } = setup();
    const r = res();
    await routes.createPage(req({ vault: 'notes' }), r);
    expect(r.render).toHaveBeenCalledWith('create', expect.objectContaining({
      selectedDestination: 'vault', defaultCategory: 'notes', targetVault: 'notes'
    }));
    const doc = await html('create', r.render.mock.calls[0][1]);
    expect((doc.querySelector('#destination') as HTMLSelectElement).value).toBe('vault');
    expect(doc.querySelector('[name="target-vault"]')?.getAttribute('value')).toBe('notes');

    const posted = res();
    await routes.createPageFromTemplate(req({}, {
      pageName: 'My note', templateName: 'default', destination: 'vault', 'system-category': 'notes', 'target-vault': 'notes'
    }), posted);
    expect(pageManager.savePage).toHaveBeenCalledWith('My note', '# New',
      expect.objectContaining({ private: true, store: 'notes', 'system-category': 'notes' }), expect.anything());
  });

  test('a mismatched vault does not save a page, and public pages still cannot choose another category', async () => {
    const { routes, pageManager } = setup();
    const bad = res();
    await routes.createPageFromTemplate(req({}, {
      pageName: 'My note', templateName: 'default', destination: 'vault', 'system-category': 'general', 'target-vault': 'notes'
    }), bad);
    expect(bad.status).toHaveBeenCalledWith(400);
    const pub = res();
    await routes.createPageFromTemplate(req({}, {
      pageName: 'My note', templateName: 'default', destination: 'public', 'system-category': 'notes', 'target-vault': 'notes'
    }), pub);
    expect(pub.status).toHaveBeenCalledWith(403);
    expect(pageManager.savePage).not.toHaveBeenCalled();

    const unknown = res();
    await routes.createPage(req({ vault: 'missing' }), unknown);
    expect(unknown.status).toHaveBeenCalledWith(400);
  });

  test('my lists and notifications have no Back to Profile button', async () => {
    const list = await html('my-list', { title: 'My pages', icon: 'fa-file', items: [], listKind: 'pages', emptyMessage: 'none' });
    const vaults = await html('my-list', { title: 'My Private Pages', icon: 'fa-file', items: [], listKind: 'vaults', emptyMessage: 'none' });
    const notes = await html('my-notifications', { title: 'Notifications', notificationsHtml: '', notifications: [], items: [] });
    for (const doc of [list, vaults, notes]) expect(doc.body.textContent).not.toContain('Back to Profile');
  });
});
