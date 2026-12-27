/**
 * #3075: the routes that show shared folders hand each view whether each
 * folder is encrypted, and the common template data says whether the menu
 * links to /shared. The manager is a stand-in that answers `isEncrypted`
 * (its own file reading is tested in SharedFolderManager.encrypted.test.ts).
 */
import WikiRoutes from '../WikiRoutes';

const ann = { username: 'ann', roles: ['admin'], isAuthenticated: true };

const newRes = () => ({ render: vi.fn(), redirect: vi.fn(), setHeader: vi.fn(), set: vi.fn(), status: vi.fn().mockReturnThis(), send: vi.fn(), json: vi.fn() });

describe('shared folder routes pass the encrypted status (#3075)', () => {
  let routes: WikiRoutes;
  const manager = {
    folderNames: () => ['finance', 'legacy'],
    foldersReadableBy: vi.fn(async () => ['finance', 'legacy']),
    mayInFolder: vi.fn(async () => true),
    isEncrypted: vi.fn(async (n: string) => n === 'finance'),
    folderEncryption: vi.fn(async (n: string) => ({ state: n === 'finance' ? 'encrypted' : 'not-encrypted', plaintextFiles: 0, unreadable: false })),
    folderAccess: vi.fn(async () => ({ read: [], file: [], others: [] })),
    grantableRoles: () => ['admin'],
    unavailableReason: () => null,
    recoveryWordsConfirmed: async () => true
  };
  const req = (params: Record<string, string> = {}) => ({
    method: 'GET', originalUrl: '/shared', params, query: {}, userContext: ann, session: { csrfToken: 't' }, headers: {}, get: () => undefined
  }) as never;

  beforeEach(() => {
    const managers: Record<string, unknown> = {
      ConfigurationManager: { getProperty: (_k: string, d: unknown) => d },
      SharedFolderManager: manager,
      PageManager: { listVaultPages: vi.fn(async () => []) }
    };
    routes = new WikiRoutes({ getManager: (n: string) => managers[n] ?? null });
    vi.spyOn(routes, 'getCommonTemplateData').mockResolvedValue({ csrfToken: 't' });
    vi.spyOn(routes, 'createWikiContext').mockImplementation(() => ({ userContext: ann, hasPermission: async () => true, holdsPermission: async () => true }) as never);
  });

  test('/shared: one answer per listed folder', async () => {
    const res = newRes();
    await routes.sharedFoldersPage(req(), res);
    expect(res.render).toHaveBeenCalledWith('shared-folder', expect.objectContaining({ folders: ['finance', 'legacy'], encrypted: { finance: true, legacy: false } }));
  });

  test('/shared/<name>: the folder\'s own answer', async () => {
    const res = newRes();
    await routes.sharedFolderPage(req({ folder: 'finance' }), res);
    expect(res.render).toHaveBeenCalledWith('shared-folder', expect.objectContaining({ folder: 'finance', encrypted: true }));
    const other = newRes();
    await routes.sharedFolderPage(req({ folder: 'legacy' }), other);
    expect(other.render).toHaveBeenCalledWith('shared-folder', expect.objectContaining({ folder: 'legacy', encrypted: false }));
  });

  test('/admin/shared-folders: one answer per folder', async () => {
    const res = newRes();
    await routes.adminSharedFolders(req(), res);
    expect(res.render).toHaveBeenCalledWith('admin-shared-folders', expect.objectContaining({ encrypted: { finance: true, legacy: false } }));
  });
});
