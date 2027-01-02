/**
 * One Create Page dialog with a "Where does it go" list (#3076, requirement 12 of #3064).
 *
 * The list holds the public option for a reader who may create a public page,
 * the reader's vault, and the shared folders the reader may file in
 * (`shared-folder-file`), each marked Encrypted or Not encrypted. POST /create
 * asks again for the destination it is given and never trusts the form.
 */

import WikiRoutes from '../WikiRoutes';
import { SealedVaultRefusedError } from '../../utils/privateStoreMeta';

const READER = { username: 'molly', roles: ['reader'], isAuthenticated: true };

interface Setup {
  /** Capabilities asked with no resource (page-create). */
  global?: string[];
  /** Capabilities asked about a page in the reader's own vault. */
  inVault?: string[];
  /** Shared folders that exist. */
  folders?: string[];
  /** Folders the reader may file in. */
  fileable?: string[];
  /** ngdpbase.shared-folders.enabled */
  enabled?: boolean;
  /** Pages that exist, by exact name. */
  existing?: string[];
}

function makeEngine(s: Setup = {}) {
  const global = s.global ?? [];
  const inVault = s.inVault ?? [];
  const folders = s.folders ?? ['default', 'executive'];
  const fileable = s.fileable ?? [];
  const existing = s.existing ?? [];
  const pageManager = {
    getPage: vi.fn((name: string) => Promise.resolve(existing.includes(name) ? { name } : null)),
    savePage: vi.fn((name: string) => Promise.resolve({ name })),
    systemCategoryForWrite: vi.fn((_ctx: unknown, requested: unknown) => Promise.resolve({ ok: true, category: typeof requested === 'string' && requested ? requested : 'general', admin: false })),
    getCurrentPageProvider: vi.fn().mockReturnValue({ pageIndex: { pages: {} } })
  };
  const sharedFolders = {
    folderNames: vi.fn(() => folders),
    mayInFolder: vi.fn((_ctx: unknown, action: string, folder: string) =>
      Promise.resolve(action === 'shared-folder-file' && folders.includes(folder) && fileable.includes(folder)))
  };
  const managers: Record<string, unknown> = {
    PageManager: pageManager,
    SharedFolderManager: sharedFolders,
    ShareManager: { isEncryptedVault: vi.fn().mockResolvedValue(false) },
    PolicyDecisionPoint: {
      permits: vi.fn((_s: unknown, action: string) => Promise.resolve(global.includes(action))),
      decide: vi.fn((_s: unknown, { action, attributes }: { action: string; attributes?: { vault?: string } }) =>
        Promise.resolve({ permit: (attributes?.vault ? inVault : global).includes(action), applicable: true, reason: 'test' }))
    },
    ValidationManager: {
      getVaultId: (category: string) => (category === 'general' ? 'default' : null),
      canBePrivate: () => true,
      getDefaultPrivate: () => false,
      getDefaultSystemCategory: () => 'general',
      generateValidMetadata: vi.fn((title: string, meta: object) => ({ title, ...meta }))
    },
    TemplateManager: { getTemplates: () => [], applyTemplate: () => '# New' },
    ConfigurationManager: {
      getProperty: vi.fn((key: string, def: unknown) => {
        if (key === 'ngdpbase.shared-folders.enabled') return s.enabled ?? true;
        if (key === 'ngdpbase.system-category') return { general: { enabled: true, label: 'general' } };
        return def;
      })
    }
  };
  const routes = new WikiRoutes({ getManager: vi.fn((n: string) => managers[n] ?? null) });
  vi.spyOn(routes as never, 'getSystemCategories').mockReturnValue(['general'] as never);
  vi.spyOn(routes as never, 'getCommonTemplateData').mockResolvedValue({});
  vi.spyOn(routes as never, 'getUserKeywordsWithDescriptions').mockResolvedValue([] as never);
  vi.spyOn(routes as never, 'renderError').mockImplementation((async (_q: unknown, r: { status: (n: number) => unknown }, code: number) => { r.status(code); }));
  return { routes, pageManager, sharedFolders };
}

const res = () => ({ status: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis(), render: vi.fn().mockReturnThis(), redirect: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() });
const getReq = (query: Record<string, string> = {}) => ({ query, params: {}, body: {}, headers: {}, session: {}, userContext: READER, originalUrl: '/create' });
const postReq = (destination: string | undefined, extra: Record<string, unknown> = {}) => ({
  query: {}, params: {}, headers: {}, session: {}, userContext: READER, originalUrl: '/create',
  body: { pageName: 'Minutes', templateName: 'default', 'system-category': 'general', ...(destination ? { destination } : {}), ...extra }
});

interface Destination { value: string; label: string; encrypted: boolean }
const rendered = (r: ReturnType<typeof res>) => r.render.mock.calls.find((c) => c[0] === 'create')?.[1] as
  { destinations: Destination[]; selectedDestination: string } | undefined;
const values = (r: ReturnType<typeof res>) => (rendered(r)?.destinations ?? []).map((d) => d.value);

describe('GET /create: the Where does it go list (#3076)', () => {
  test('holds a shared folder only for a reader who may file in it', async () => {
    const { routes } = makeEngine({ global: ['page-create'], fileable: ['default'] });
    const r = res();
    await routes.createPage(getReq(), r);
    expect(values(r)).toContain('shared:default');
    expect(values(r)).not.toContain('shared:executive');
  });

  test('keeps the public option, marked Not encrypted, for a reader who may create a public page', async () => {
    const { routes } = makeEngine({ global: ['page-create'], fileable: ['default'] });
    const r = res();
    await routes.createPage(getReq(), r);
    expect(rendered(r)?.destinations).toContainEqual(expect.objectContaining({ value: 'public', encrypted: false }));
  });

  test('says Encrypted for a shared folder and for an encrypted vault, Not encrypted for a plain one', async () => {
    const { routes } = makeEngine({ global: ['page-create'], inVault: ['page-create'], fileable: ['default'] });
    const r = res();
    await routes.createPage(getReq(), r);
    const list = rendered(r)?.destinations ?? [];
    expect(list.find((d) => d.value === 'shared:default')).toEqual(expect.objectContaining({ encrypted: true }));
    expect(list.find((d) => d.value === 'vault')).toEqual(expect.objectContaining({ encrypted: false }));
  });

  test('opens for a reader who may only file in a shared folder', async () => {
    const { routes } = makeEngine({ global: ['page-read'], fileable: ['default'] });
    const r = res();
    await routes.createPage(getReq(), r);
    expect(values(r)).toEqual(['shared:default']);
    expect(r.status).not.toHaveBeenCalledWith(403);
  });

  test('is refused for a reader who may create nowhere, shared folders included', async () => {
    const { routes } = makeEngine({ global: ['page-read'], fileable: [] });
    const r = res();
    await routes.createPage(getReq(), r);
    expect(rendered(r)).toBeUndefined();
    expect(r.status).toHaveBeenCalledWith(403);
  });

  test('lists no shared folder when the site has shared folders turned off', async () => {
    const { routes } = makeEngine({ global: ['page-create'], fileable: ['default'], enabled: false });
    const r = res();
    await routes.createPage(getReq(), r);
    expect(values(r).filter((v) => v.startsWith('shared:'))).toEqual([]);
  });

  test('?folder= preselects a folder the reader may file in', async () => {
    const { routes } = makeEngine({ global: ['page-create'], fileable: ['default'] });
    const r = res();
    await routes.createPage(getReq({ folder: 'default' }), r);
    expect(rendered(r)?.selectedDestination).toBe('shared:default');
  });

  test('?folder= naming a folder the reader may not file in, or that does not exist, is ignored the same way', async () => {
    const { routes } = makeEngine({ global: ['page-create'], fileable: ['default'] });
    const known = res();
    const unknown = res();
    await routes.createPage(getReq({ folder: 'executive' }), known);
    await routes.createPage(getReq({ folder: 'no-such-folder' }), unknown);
    expect(rendered(known)?.selectedDestination).toBe(rendered(unknown)?.selectedDestination);
    expect(rendered(known)?.selectedDestination).not.toMatch(/^shared:/);
    expect(values(known)).not.toContain('shared:executive');
  });
});

describe('POST /create with a destination (#3076)', () => {
  test('a shared folder saves the page under shared/<folder>', async () => {
    const { routes, pageManager } = makeEngine({ global: ['page-read'], fileable: ['default'] });
    const r = res();
    await routes.createPageFromTemplate(postReq('shared:default'), r);
    expect(pageManager.savePage).toHaveBeenCalledWith('shared/default/Minutes', expect.any(String), expect.any(Object), READER);
    expect(r.redirect).toHaveBeenCalledWith('/shared/default/Minutes/edit');
  });

  test('a shared folder is not blocked by the system-category check and carries no vault or private flag', async () => {
    const { routes, pageManager } = makeEngine({ global: ['page-read'], fileable: ['default'] });
    pageManager.systemCategoryForWrite.mockResolvedValue({ ok: false, reason: 'Only an administrator sets the system-category' } as never);
    await routes.createPageFromTemplate(postReq('shared:default', { 'system-category': 'anything' }), res());
    expect(pageManager.systemCategoryForWrite).not.toHaveBeenCalled();
    expect(pageManager.savePage).toHaveBeenCalled();
    const metadata = pageManager.savePage.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(metadata.private).toBeUndefined();
    expect(metadata.store).toBeUndefined();
  });

  test('refuses a shared folder the reader may not file in, and saves nothing', async () => {
    const { routes, pageManager } = makeEngine({ global: ['page-create'], fileable: ['default'] });
    const r = res();
    await routes.createPageFromTemplate(postReq('shared:executive'), r);
    expect(pageManager.savePage).not.toHaveBeenCalled();
    expect(r.status).toHaveBeenCalledWith(403);
  });

  test('refuses a shared folder when the site has shared folders turned off', async () => {
    const { routes, pageManager } = makeEngine({ global: ['page-create'], fileable: ['default'], enabled: false });
    const r = res();
    await routes.createPageFromTemplate(postReq('shared:default'), r);
    expect(pageManager.savePage).not.toHaveBeenCalled();
    expect(r.status).toHaveBeenCalledWith(403);
  });

  test('probes the shared name: a public page of the same title is no collision', async () => {
    const { routes, pageManager } = makeEngine({ global: ['page-read'], fileable: ['default'], existing: ['Minutes'] });
    const r = res();
    await routes.createPageFromTemplate(postReq('shared:default'), r);
    expect(pageManager.savePage).toHaveBeenCalled();
    expect(r.status).not.toHaveBeenCalledWith(409);
  });

  test('a real collision inside the shared folder is a 409', async () => {
    const { routes, pageManager } = makeEngine({ global: ['page-read'], fileable: ['default'], existing: ['shared/default/Minutes'] });
    const r = res();
    await routes.createPageFromTemplate(postReq('shared:default'), r);
    expect(pageManager.savePage).not.toHaveBeenCalled();
    expect(r.status).toHaveBeenCalledWith(409);
  });

  test('the vault option saves a private page in the reader’s vault, as before', async () => {
    const { routes, pageManager } = makeEngine({ global: ['page-read'], inVault: ['page-create'] });
    await routes.createPageFromTemplate(postReq('vault'), res());
    expect(pageManager.savePage).toHaveBeenCalledWith('Minutes', expect.any(String), expect.objectContaining({ private: true, store: 'default' }), READER);
  });

  test('the public option saves a public page, as before', async () => {
    const { routes, pageManager } = makeEngine({ global: ['page-create'] });
    await routes.createPageFromTemplate(postReq('public'), res());
    const metadata = pageManager.savePage.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(pageManager.savePage.mock.calls[0]?.[0]).toBe('Minutes');
    expect(metadata.private).toBeUndefined();
  });

  test('a form with no destination still means what it meant: the Private box', async () => {
    const { routes, pageManager } = makeEngine({ global: ['page-read'], inVault: ['page-create'] });
    await routes.createPageFromTemplate(postReq(undefined, { private: 'true' }), res());
    expect(pageManager.savePage).toHaveBeenCalledWith('Minutes', expect.any(String), expect.objectContaining({ private: true }), READER);
  });

  test('a destination that is none of the three is a 400', async () => {
    const { routes, pageManager } = makeEngine({ global: ['page-create'] });
    const r = res();
    await routes.createPageFromTemplate(postReq('somewhere-else'), r);
    expect(pageManager.savePage).not.toHaveBeenCalled();
    expect(r.status).toHaveBeenCalledWith(400);
  });
});

describe('POST /create into an encrypted vault that is not set up (#3566)', () => {
  test('answers 409 with a plain sentence and a link to the setup page, and saves nothing', async () => {
    const { routes, pageManager } = makeEngine({ global: ['page-create'], inVault: ['page-create'] });
    pageManager.savePage.mockRejectedValueOnce(new SealedVaultRefusedError('molly', 'default', 'unopened'));
    const r = res();
    await routes.createPageFromTemplate(postReq('vault'), r);
    const [, , status, , message, extra] = (routes as unknown as { renderError: { mock: { calls: unknown[][] } } }).renderError.mock.calls[0] as [unknown, unknown, number, string, string, { fixUrl: string }];
    expect(status).toBe(409);
    expect(message).toContain('not set up yet');
    expect(message).toContain('/stores/default');
    expect(message).not.toMatch(/#\d/);
    expect(extra.fixUrl).toBe('/stores/default');
    expect(r.send).not.toHaveBeenCalledWith('Error creating page');
  });
});
