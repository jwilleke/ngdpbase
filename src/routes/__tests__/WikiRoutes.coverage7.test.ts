/**
 * WikiRoutes coverage batch 7 — high-value handlers:
 *   GET  /view/:page        (viewPage)
 *   GET  /edit/:page        (editPage)
 *   POST /register          (processRegister)
 *   POST /profile           (updateProfile)
 *   POST /preferences       (updatePreferences)
 *   GET  /admin/backup      (adminBackupPage)
 *   POST /admin/backup/config (adminBackupConfig)
 */
import express from 'express';
import { ANONYMOUS_SUBJECT } from '../../managers/UserManager';
import request from 'supertest';
import path from 'path';
import WikiRoutes, { signupRateLimiter } from '../WikiRoutes';
import { UserCreateError } from '../../utils/userCreateError';
import { readDoor } from './__fixtures__/pageReadDoor';
import { PageWriteRefusedError } from '../../managers/PageManager';
import { BackupFolderError } from '../../utils/backupFolder';

vi.mock('../../utils/LocaleUtils', () => {
  const methods = {
    getDateFormatOptions: vi.fn().mockReturnValue(['MM/dd/yyyy']),
    getDateFormatFromLocale: vi.fn().mockReturnValue('MM/dd/yyyy')
  };
  return { default: methods, ...methods };
});

let mockUserContext: {
  username: string;
  displayName: string;
  email: string;
  isAuthenticated: boolean;
  isExternal?: boolean;
  roles: string[];
  preferences?: Record<string, unknown>;
} | null = null;

vi.mock('../../context/WikiContext', async () => {
  const { createMockWikiContext, MOCK_WIKI_CONTEXT_CONSTANTS } = await import('./__fixtures__/createMockWikiContext');
  const MockWikiContext = vi.fn().mockImplementation(function (engine: unknown, options = {}) {
    return createMockWikiContext(options, {
      engine,
      fallbackUserContext: mockUserContext,
      mockPolicyDecisionPoint,
      renderMarkdownReturn: '<p>ok</p>',
      toParseOptionsReturn: {}
    });
  });
  (MockWikiContext as unknown as { CONTEXT: typeof MOCK_WIKI_CONTEXT_CONSTANTS }).CONTEXT = MOCK_WIKI_CONTEXT_CONSTANTS;
  return { default: MockWikiContext };
});

vi.mock('../../context/ApiContext', async () => ({
  default: {
    from: vi.fn().mockReturnValue({
      requireAuthenticated: vi.fn(),
      requirePermission: vi.fn(),
      hasPermission: vi.fn().mockReturnValue(true)
    })
  },
  sendApiError: (await vi.importActual<typeof import('../../context/ApiContext')>('../../context/ApiContext')).sendApiError,
  ApiError: (await vi.importActual<typeof import('../../context/ApiContext')>('../../context/ApiContext')).ApiError
}));

// ── mock manager objects ──────────────────────────────────────────────────────

const mockPageManager = {
  getPage: vi.fn(),
  getPageContent: vi.fn(),
  getPageMetadata: vi.fn(),
  getAllPages: vi.fn(),
  getPageNames: vi.fn(),
  getAllPageNames: vi.fn(),
  savePage: vi.fn(),
  deletePage: vi.fn(),
  pageExists: vi.fn(),
  getCurrentPageProvider: vi.fn(),
  getPageUUID: vi.fn(),
  isSharedIndexable: vi.fn(),
  provider: null as null | { getVersionHistory?: unknown; compareVersions?: unknown; pageIndex?: unknown }
};

const mockCacheManager = {
  isInitialized: vi.fn(),
  get: vi.fn(),
  set: vi.fn(),
  del: vi.fn(),
  clear: vi.fn(),
  stats: vi.fn()
};

const mockUserManager = {
  getUser: vi.fn(),
  getUsers: vi.fn(),
  // #2073: shared emails.
  usernamesSharingAnEmail: vi.fn(() => Promise.resolve(new Set<string>())),
  isEmailShared: vi.fn(() => Promise.resolve(false)),
  searchUsers: vi.fn(),
  createSession: vi.fn(),
  authenticateUser: vi.fn(),
  updateUser: vi.fn(),
  destroySession: vi.fn(),
  getSession: vi.fn(),
  createUser: vi.fn()
};

// #1431 step 14: decisions are the PDP's.
const mockPolicyDecisionPoint = {
  permits: vi.fn(),
  getUserPermissions: vi.fn()
};

const mockPolicyInformationPoint = {
  // #1431 step 13: the request subject is the PIP's.
  currentSubject: vi.fn(),
  checkPagePermission: vi.fn(),
  checkPagePermissionWithContext: vi.fn(),
  pageAffordance: vi.fn(),
  removeACLMarkup: vi.fn(),
  parseACL: vi.fn()
};

const mockRenderingManager = {
  textToHTML: vi.fn(),
  getReferringPages: vi.fn(),
  updatePageInLinkGraph: vi.fn(),
  addPageToCache: vi.fn(),
  removePageFromLinkGraph: vi.fn(),
  renderMarkdown: vi.fn()
};

const mockSearchManager = {
  search: vi.fn(),
  advancedSearch: vi.fn(),
  advancedSearchWithContext: vi.fn(),
  getSuggestions: vi.fn(),
  getAllDocuments: vi.fn(),
  getStats: vi.fn(),
  getAllSystemKeywords: vi.fn(),
  removePageFromIndex: vi.fn(),
  getPageSystemKeywords: vi.fn()
};

const mockExportManager = {
  getExports: vi.fn(),
  deleteExport: vi.fn()
};

// #1938: what the instance .env holds, byte for byte (no real secret).
const ENV_FILE = 'NGDPBASE_SESSION_SECRET=not-a-secret\nNGDPBASE_BACKUP_KEY=not-a-key\n# a comment, kept\n';
// #2134: what BackupManager hands the route; the route sends it as it is.
const KEY_FILE = '# ngdpbase backup key\nNGDPBASE_BACKUP_KEY=not-a-key\n';

const mockBackupManager = {
  getAutoBackupStatus: vi.fn(),
  getBackupHealth: vi.fn().mockResolvedValue(null), // #1563
  listBackups: vi.fn(),
  updateAutoBackupConfig: vi.fn(),
  createBackup: vi.fn(),
  backupArchive: vi.fn(), // #2492
  // #1723
  listStoredBackups: vi.fn(),
  isRestoreRunning: vi.fn(),
  findStoredBackup: vi.fn(),
  startRestore: vi.fn(),
  // #1876
  backupKeyInfo: vi.fn(),
  envKeysInfo: vi.fn(),
  sharedFoldersKeyInfo: vi.fn().mockReturnValue({ set: false, fingerprint: null, saved: false }), // #2124
  revealBackupKey: vi.fn(),
  confirmBackupKeySaved: vi.fn(),
  // #1938
  revealInstanceEnv: vi.fn(),
  // #2134
  revealBackupKeyFile: vi.fn(),
  // #1945
  getStagedSiteRestore: vi.fn(),
  siteRestoreScope: vi.fn(),
  cancelStagedRestore: vi.fn()
};

const mockDatabaseManager = {
  isEnabled: vi.fn(),
  getStagedRestore: vi.fn(),
  cancelStagedRestore: vi.fn()
};

const mockConfigManager = {
  getProperty: vi.fn((key: string, defaultValue: unknown) => {
    const map: Record<string, unknown> = {
      'ngdpbase.front-page': 'Welcome',
      'ngdpbase.theme.active': 'default',
      'ngdpbase.application-name': 'ngdpbase',
      'ngdpbase.cache.rendered-pages.enabled': false,
      'ngdpbase.tab.pagetabs': false,
      'ngdpbase.logging.debug.login': false,
      'ngdpbase.page.nofooter': [],
      'ngdpbase.page.notabs': [],
      'ngdpbase.system-category': {
        general: { label: 'general', storageLocation: { defaultstore: 'pages/' }, enabled: true }
      },
      'ngdpbase.roles.definitions': {},
      'ngdpbase.maximum.user-keywords': 5,
      'ngdpbase.timezones': []
    };
    return key in map ? map[key] : defaultValue;
  }),
  getCustomProperty: vi.fn().mockReturnValue(null),
  getAllProperties: vi.fn().mockReturnValue({}),
  getResolvedDataPath: vi.fn((_k: string, def: string) => def)
};

const mockNotificationManager = {
  getNotifications: vi.fn().mockReturnValue([]),
  getAllNotifications: vi.fn().mockReturnValue([]),
  getStats: vi.fn().mockReturnValue({ total: 0, active: 0, expired: 0, byType: {}, byLevel: {} }),
  dismissNotification: vi.fn(),
  clearAllActive: vi.fn()
};

// #1622: the page-read door, answering from the mocks above.
Object.assign(mockPageManager, readDoor(mockPageManager, { getManager: (n: string) => (n === 'PolicyInformationPoint' ? mockPolicyInformationPoint : null) }));

vi.mock('../../WikiEngine', () => {
  const MockEngine = vi.fn().mockImplementation(function () {
    return {
      getManager: vi.fn((name: string) => {
        const managers: Record<string, unknown> = {
          ConfigurationManager: mockConfigManager,
          PageManager: mockPageManager,
          RenderingManager: mockRenderingManager,
          SearchManager: mockSearchManager,
          PolicyInformationPoint: mockPolicyInformationPoint,
          CacheManager: mockCacheManager,
          UserManager: mockUserManager,
          PolicyDecisionPoint: mockPolicyDecisionPoint,
          // Who holds which role is RoleManager's (#1431 step 12).
          RoleManager: { resolveUserRoles: vi.fn().mockResolvedValue([]) },
          NotificationManager: mockNotificationManager,
          ExportManager: mockExportManager,
          BackupManager: mockBackupManager,
          DatabaseManager: mockDatabaseManager,
          FootnoteManager: { isEnabled: vi.fn().mockReturnValue(false) },
          MarkupParser: { invalidateHandlerCache: vi.fn().mockResolvedValue(undefined) },
          ValidationManager: {
            validateContent: vi.fn().mockResolvedValue({ isValid: true }),
            validateMetadata: vi.fn().mockResolvedValue({ isValid: true }),
            generateValidMetadata: vi.fn().mockImplementation((title: string) => ({
              title, uuid: 'test-uuid-1', 'system-category': 'general', 'user-keywords': [],
              author: 'testuser', created: new Date().toISOString(), modified: new Date().toISOString()
            }))
          },
          TemplateManager: { getTemplates: vi.fn().mockResolvedValue([]) },
          VariableManager: { expandVariables: vi.fn().mockReturnValue('') },
          SchemaManager: { getPerson: vi.fn().mockResolvedValue(null), getOrganization: vi.fn().mockResolvedValue(null) },
          // #1815: whose profile page it is — a stored author names the user by username here.
          IdentityManager: { refersTo: vi.fn(async (_ctx: unknown, stored: unknown, username: string) => stored === username) }
        };
        return managers[name] ?? null;
      }),
      getApplicationName: vi.fn().mockReturnValue('ngdpbase'),
      getCapabilities: vi.fn().mockReturnValue({}),
      config: { features: { maintenance: { enabled: false, allowAdmins: true } } }
    };
  });
  return { default: MockEngine };
});

// ── helpers ───────────────────────────────────────────────────────────────────

const existingPage = {
  content: '# Page content',
  metadata: { title: 'TestPage', 'system-category': 'general', uuid: 'test-uuid-1', 'user-keywords': [], 'system-keywords': [] },
  filePath: null
};

const adminUser = {
  username: 'adminuser',
  displayName: 'Admin User',
  email: 'admin@example.com',
  isAuthenticated: true,
  isExternal: false,
  roles: ['admin', 'authenticated'],
  preferences: { 'nav.pinnedPages': [] }
};

function resetMocks() {
  mockPageManager.provider = null;
  mockPageManager.getPage.mockImplementation((name: string) => {
    if (['LeftMenu', 'Footer', 'left-menu-content', 'footer-content'].includes(name)) return Promise.resolve(null);
    return Promise.resolve(existingPage);
  });
  mockPageManager.getPageContent.mockResolvedValue('# Page content');
  mockPageManager.getPageMetadata.mockResolvedValue({ title: 'TestPage', uuid: 'test-uuid-1', 'user-keywords': [], 'system-keywords': [] });
  mockPageManager.getAllPages.mockResolvedValue(['Welcome', 'TestPage']);
  mockPageManager.getPageNames.mockResolvedValue(['Welcome', 'TestPage']);
  mockPageManager.getAllPageNames.mockResolvedValue(['Welcome', 'TestPage']);
  mockPageManager.savePage.mockResolvedValue(true);
  mockPageManager.deletePage.mockResolvedValue(true);
  mockPageManager.pageExists.mockReturnValue(false);
  mockPageManager.getCurrentPageProvider.mockReturnValue(null);
  mockPageManager.getPageUUID.mockReturnValue(null);
  mockPageManager.isSharedIndexable.mockReturnValue(true);
  
  mockPolicyInformationPoint.checkPagePermission.mockResolvedValue(true);
  mockPolicyInformationPoint.checkPagePermissionWithContext.mockResolvedValue(true);
  mockPolicyInformationPoint.pageAffordance.mockResolvedValue(true);
  mockPolicyInformationPoint.removeACLMarkup.mockImplementation((c: string) => c);
  mockPolicyInformationPoint.parseACL.mockReturnValue({ permissions: [] });

  mockCacheManager.isInitialized.mockReturnValue(false);
  mockCacheManager.get.mockResolvedValue(null);
  mockCacheManager.set.mockResolvedValue(true);
  mockCacheManager.del.mockResolvedValue(true);
  mockCacheManager.clear.mockResolvedValue(true);
  mockCacheManager.stats.mockResolvedValue({ hits: 10, misses: 5, size: 100 });

  mockRenderingManager.textToHTML.mockResolvedValue('<p>Rendered HTML</p>');
  mockRenderingManager.renderMarkdown.mockResolvedValue('<p>Rendered</p>');
  mockRenderingManager.getReferringPages.mockReturnValue([]);
  mockRenderingManager.updatePageInLinkGraph.mockImplementation(() => {});
  mockRenderingManager.addPageToCache.mockImplementation(() => {});
  mockRenderingManager.removePageFromLinkGraph.mockImplementation(() => {});

  mockSearchManager.search.mockResolvedValue([]);
  mockSearchManager.advancedSearch.mockResolvedValue([]);
  mockSearchManager.advancedSearchWithContext.mockResolvedValue([]);
  mockSearchManager.getSuggestions.mockResolvedValue([]);
  mockSearchManager.getAllDocuments.mockResolvedValue([]);
  mockSearchManager.getStats.mockReturnValue({ totalDocs: 0, providerName: 'mock' });
  mockSearchManager.getAllSystemKeywords.mockResolvedValue([]);
  mockSearchManager.removePageFromIndex.mockResolvedValue(undefined);
  mockSearchManager.getPageSystemKeywords.mockResolvedValue([]);

  mockExportManager.getExports.mockResolvedValue([]);
  mockExportManager.deleteExport.mockResolvedValue(undefined);

  mockBackupManager.getAutoBackupStatus.mockResolvedValue({ enabled: false, time: '02:00', days: 'daily' });
  mockBackupManager.listBackups.mockResolvedValue([]);
  mockBackupManager.updateAutoBackupConfig.mockResolvedValue(undefined);
  mockBackupManager.listStoredBackups.mockResolvedValue([]);
  mockBackupManager.isRestoreRunning.mockReturnValue(false);
  mockBackupManager.findStoredBackup.mockResolvedValue(null);
  mockBackupManager.startRestore.mockResolvedValue({ done: Promise.resolve(null) });
  mockBackupManager.backupKeyInfo.mockReturnValue({ set: true, fingerprint: 'abcdef0123456789', saved: false });
  mockBackupManager.envKeysInfo.mockReturnValue({ names: ['NGDPBASE_BACKUP_KEY', 'SMTP_PASSWORD'], fingerprint: '0123456789abcdef', recorded: true, added: ['SMTP_PASSWORD'], removed: [], holdsBackupKey: true });
  mockBackupManager.revealBackupKey.mockReturnValue('the-backup-key-value');
  mockBackupManager.confirmBackupKeySaved.mockResolvedValue(undefined);
  mockBackupManager.revealInstanceEnv.mockResolvedValue(Buffer.from(ENV_FILE));
  mockBackupManager.revealBackupKeyFile.mockResolvedValue({ fingerprint: 'abcdef0123456789', text: KEY_FILE });
  mockBackupManager.getStagedSiteRestore.mockReturnValue(null);
  mockBackupManager.siteRestoreScope.mockReturnValue({ restored: ['the databases'], notRestored: ['sign-in sessions'] });
  mockBackupManager.cancelStagedRestore.mockResolvedValue({ scope: 'databases', source: 'b.json.gz' });
  mockDatabaseManager.isEnabled.mockReturnValue(true);
  mockDatabaseManager.getStagedRestore.mockReturnValue(null);
  mockDatabaseManager.cancelStagedRestore.mockResolvedValue({ source: 'b.json.gz', backup: '' });

  mockPolicyInformationPoint.currentSubject.mockResolvedValue(adminUser);
  mockPolicyDecisionPoint.permits.mockResolvedValue(true);
  mockUserManager.getUser.mockResolvedValue({ username: 'testuser', email: 'test@example.com', displayName: 'Test User', preferences: {} });
  mockUserManager.getUsers.mockResolvedValue([]);
  mockPolicyDecisionPoint.getUserPermissions.mockReturnValue(['read', 'write']);
  mockUserManager.searchUsers.mockResolvedValue([]);
  mockUserManager.createSession.mockResolvedValue('sid');
  mockUserManager.authenticateUser.mockResolvedValue({ username: 'testuser', isAuthenticated: true });
  mockUserManager.updateUser.mockResolvedValue(true);
  mockUserManager.destroySession.mockResolvedValue(true);
  mockUserManager.getSession.mockResolvedValue(null);
  mockUserManager.createUser.mockResolvedValue({ username: 'newuser' });

  mockNotificationManager.getNotifications.mockReturnValue([]);
  mockNotificationManager.getAllNotifications.mockReturnValue([]);
  mockNotificationManager.getStats.mockReturnValue({ total: 0, active: 0, expired: 0, byType: {}, byLevel: {} });
}

function buildApp() {
  const appInstance = express();
  appInstance.use(express.json());
  appInstance.use(express.urlencoded({ extended: true }));
  appInstance.set('view engine', 'ejs');
  appInstance.set('views', path.join(__dirname, '../views'));

  appInstance.use((_req: express.Request, res: express.Response, next: express.NextFunction) => {
    res.render = (_view: string, _data: unknown, cb?: (err: Error | null, str?: string) => void) => {
      if (cb) cb(null, '<html>stub</html>');
      else res.send('<html>stub</html>');
    };
    (res as unknown as Record<string, unknown>).download = (
      _filePath: string, _filename: string,
      cb?: (err?: Error) => void
    ) => {
      res.status(200).send('file-download');
      if (cb) cb();
      return res;
    };
    next();
  });

  appInstance.use((req: express.Request, _res: express.Response, next: express.NextFunction) => {
    const sess: Record<string, unknown> = {
      csrfToken: 'test-csrf-token',
      user: mockUserContext ? { username: mockUserContext.username } : null,
      destroy: (cb: () => void) => cb?.(),
      save: (cb: (err?: unknown) => void) => cb?.()
    };
    (req as unknown as Record<string, unknown>).session = sess;
    (req as unknown as Record<string, unknown>).userContext = mockUserContext;
    (req as unknown as Record<string, unknown>).sessionID = 'test-session-id';
    next();
  });

  appInstance.use((req: express.Request, res: express.Response, next: express.NextFunction) => {
    const token = (req.body as Record<string, unknown>)?._csrf ||
      (req.headers as Record<string, unknown>)?.['x-csrf-token'];
    if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method)) {
      if (token !== 'test-csrf-token') {
        return res.status(403).json({ error: 'Invalid CSRF token' });
      }
    }
    (req as unknown as Record<string, unknown>).csrfToken = () => 'test-csrf-token';
    next();
  });

  return appInstance;
}

// ── tests ─────────────────────────────────────────────────────────────────────

describe('WikiRoutes — coverage batch 7', () => {
  let app: express.Application;

  beforeEach(async () => {
    mockUserContext = { ...adminUser };
    resetMocks();
    app = buildApp();
    const { default: WikiEngine } = await import('../../WikiEngine');
    const engine = new WikiEngine();
    const routes = new WikiRoutes(engine);
    routes.registerRoutes(app);
  });

  afterEach(() => {
    vi.clearAllMocks();
    mockUserContext = ANONYMOUS_SUBJECT; // #1399: an anonymous caller is a real principal
    mockPolicyDecisionPoint.permits.mockResolvedValue(false); // ...refused by POLICY, not by a missing user
  });

  // ── GET /view/:page (viewPage) ───────────────────────────────────────────────

  describe('GET /view/:page (viewPage)', () => {
    test('renders 200 for existing page with ACL allowed', async () => {
      const res = await request(app).get('/view/TestPage');
      expect(res.status).toBe(200);
    });

    test('returns 404 when page content throws "not found"', async () => {
      mockPageManager.getPageContent.mockRejectedValue(new Error('Page not found'));
      const res = await request(app).get('/view/MissingPage');
      expect(res.status).toBe(404);
    });

    test('returns 403 when ACL denies view', async () => {
      mockPolicyInformationPoint.checkPagePermissionWithContext.mockResolvedValue(false);
      const res = await request(app).get('/view/TestPage');
      expect(res.status).toBe(403);
    });

    // #1751: one page cache. The view route renders through the parser's
    // read-through (keyed by viewer and roles, following its data); there is
    // no outer rendered-pages entry to read or write — a sealed page included,
    // which the parser never caches (MarkupParser.sealedCache.test.ts).
    test('a view renders through the parser and never reads or writes a rendered-pages entry (#1751)', async () => {
      mockCacheManager.isInitialized.mockReturnValue(true);
      mockCacheManager.get.mockResolvedValue({ html: '<p>stale</p>', tabSectionHtml: '' });
      const res = await request(app).get('/view/TestPage');
      expect(res.status).toBe(200);
      expect(res.text).not.toContain('<p>stale</p>');
      const touched = [...mockCacheManager.get.mock.calls, ...mockCacheManager.set.mock.calls].filter(([key]) => String(key).startsWith('rendered-pages:'));
      expect(touched).toHaveLength(0);
    });

    test('returns 200 with unauthenticated user when ACL allows', async () => {
      mockUserContext = ANONYMOUS_SUBJECT; // #1399: an anonymous caller is a real principal
      mockPolicyDecisionPoint.permits.mockResolvedValue(false); // ...refused by POLICY, not by a missing user
      const res = await request(app).get('/view/TestPage');
      expect(res.status).toBe(200);
    });

    test('returns 500 when textToHTML throws', async () => {
      mockRenderingManager.textToHTML.mockRejectedValue(new Error('render error'));
      const res = await request(app).get('/view/TestPage');
      expect(res.status).toBe(500);
    });

    // #1668: the Edit control is an affordance. The view asks pageAffordance,
    // which records nothing; it never asks the recording door about `edit`,
    // which wrote an authorization-deny for every anonymous view.
    test('an anonymous view asks the edit affordance, never the recording edit door (#1668)', async () => {
      mockPolicyInformationPoint.pageAffordance.mockResolvedValue(false);
      const res = await request(app).get('/view/TestPage');
      expect(res.status).toBe(200);
      expect(mockPolicyInformationPoint.pageAffordance).toHaveBeenCalledWith(expect.anything(), 'edit');
      const editDoor = mockPolicyInformationPoint.checkPagePermissionWithContext.mock.calls.filter(([, action]) => action === 'edit');
      expect(editDoor).toHaveLength(0);
    });
  });

  // ── GET /edit/:page (editPage) ───────────────────────────────────────────────

  describe('GET /edit/:page (editPage)', () => {
    test('redirects unauthenticated user to login', async () => {
      mockUserContext = ANONYMOUS_SUBJECT; // #1399: an anonymous caller is a real principal
      mockPolicyDecisionPoint.permits.mockResolvedValue(false); // ...refused by POLICY, not by a missing user
      const res = await request(app).get('/edit/TestPage');
      expect(res.status).toBe(302);
      expect(res.headers.location).toContain('/login');
    });

    test('renders 200 for authenticated user with edit permission', async () => {
      const res = await request(app).get('/edit/TestPage');
      expect(res.status).toBe(200);
    });

    test('returns 403 when ACL denies edit', async () => {
      mockPolicyInformationPoint.checkPagePermissionWithContext.mockResolvedValue(false);
      const res = await request(app).get('/edit/TestPage');
      expect(res.status).toBe(403);
      // #1668: opening the editor is an action — it asks the recording door,
      // never the affordance, so the refusal is audited.
      expect(mockPolicyInformationPoint.checkPagePermissionWithContext).toHaveBeenCalledWith(expect.anything(), 'edit');
      expect(mockPolicyInformationPoint.pageAffordance).not.toHaveBeenCalledWith(expect.anything(), 'edit');
    });

    test('renders 200 for new page (getPage returns null)', async () => {
      mockPageManager.getPage.mockImplementation((name: string) => {
        if (['LeftMenu', 'Footer', 'left-menu-content'].includes(name)) return Promise.resolve(null);
        if (name === 'NewPage') return Promise.resolve(null);
        return Promise.resolve(existingPage);
      });
      mockPolicyDecisionPoint.permits.mockResolvedValue(true);
      const res = await request(app).get('/edit/NewPage');
      expect(res.status).toBe(200);
    });

    test('returns 403 when no permission to create new page', async () => {
      mockPageManager.getPage.mockImplementation((name: string) => {
        if (['LeftMenu', 'Footer', 'left-menu-content'].includes(name)) return Promise.resolve(null);
        if (name === 'BrandNewPage') return Promise.resolve(null);
        return Promise.resolve(existingPage);
      });
      mockPolicyDecisionPoint.permits.mockResolvedValue(false);
      const res = await request(app).get('/edit/BrandNewPage');
      expect(res.status).toBe(403);
    });
  });

  // ── POST /register (processRegister) ────────────────────────────────────────

  describe('POST /register (processRegister)', () => {
    test('redirects with error when required fields are missing', async () => {
      const res = await request(app)
        .post('/register')
        .set('x-csrf-token', 'test-csrf-token')
        .send({ username: 'newuser' });
      expect(res.status).toBe(302);
      expect(res.headers.location).toContain('/register');
      expect(res.headers.location).toContain('error');
    });

    test('redirects with error when passwords do not match', async () => {
      const res = await request(app)
        .post('/register')
        .set('x-csrf-token', 'test-csrf-token')
        .send({ username: 'newuser', email: 'new@example.com', password: 'abc123', confirmPassword: 'xyz789' });
      expect(res.status).toBe(302);
      expect(res.headers.location).toContain('Passwords');
    });

    test('redirects with error when password is too short', async () => {
      const res = await request(app)
        .post('/register')
        .set('x-csrf-token', 'test-csrf-token')
        .send({ username: 'newuser', email: 'new@example.com', password: 'abc', confirmPassword: 'abc' });
      expect(res.status).toBe(302);
      expect(decodeURIComponent(res.headers.location)).toContain('6 characters');
    });

    test('redirects to login on successful registration', async () => {
      const res = await request(app)
        .post('/register')
        .set('x-csrf-token', 'test-csrf-token')
        .send({ username: 'newuser', email: 'new@example.com', password: 'securepass', confirmPassword: 'securepass' });
      expect(res.status).toBe(302);
      expect(res.headers.location).toContain('/login');
    });

    // #1086: POST /register disclosed every username on the instance to an
    // unauthenticated visitor. `createUser` joined `getAllUsernames()` into its
    // error and the route forwarded `getErrorMessage(err)` straight into the
    // redirect the register page renders. Reproduced on jimstest as:
    //   /register?error=Username already exists: "admin".
    //             Existing users: admin, jim, molly
    describe('error messages never leak internal detail (#1086)', () => {
      // The signup limiter is module-level and allows 5 per 15 minutes per IP.
      // This block posts four times on top of the tests above it, which
      // exhausts the budget and turns later responses into 429s with no
      // Location header — the assertions then pass vacuously against
      // `undefined`. Reset per test so each one exercises the real path.
      beforeEach(() => signupRateLimiter.reset());

      const post = () => request(app)
        .post('/register')
        .set('x-csrf-token', 'test-csrf-token')
        .send({ username: 'admin', email: 'x@example.com', password: 'securepass', confirmPassword: 'securepass' });

      test('a username list in the thrown message never reaches the visitor', async () => {
        mockUserManager.createUser.mockRejectedValue(
          new UserCreateError('username-taken', 'Username already exists: "admin". Existing users: admin, jim, molly')
        );

        const location = decodeURIComponent((await post()).headers.location);

        expect(location).not.toContain('jim');
        expect(location).not.toContain('molly');
        expect(location).not.toContain('Existing users');
      });

      test('the visitor is still told the username is unavailable', async () => {
        // Registration cannot hide THIS fact — the visitor has to pick another
        // name. It can hide everything else.
        mockUserManager.createUser.mockRejectedValue(
          new UserCreateError('username-taken', 'internal detail')
        );

        const location = decodeURIComponent((await post()).headers.location);

        expect(location).toContain('That username is not available');
      });

      test('a display-name conflict does not reveal that a page exists', async () => {
        // The internal cause names the colliding page, which would tell an
        // anonymous visitor whether it exists — including a private one.
        mockUserManager.createUser.mockRejectedValue(
          new UserCreateError('display-name-conflict', 'Display name "Secret Project" conflicts with an existing page')
        );

        const location = decodeURIComponent((await post()).headers.location);

        expect(location).not.toContain('Secret Project');
        expect(location).not.toContain('page');
        expect(location).toContain('That display name is not available');
      });

      test('an arbitrary internal error becomes the generic failure', async () => {
        // The structural half: the route must not treat exception text as
        // user-facing copy, or the next internal throw re-creates this bug.
        mockUserManager.createUser.mockRejectedValue(
          new Error('ENOSPC: no space left on device, open /Volumes/hd2/secret/path')
        );

        const location = decodeURIComponent((await post()).headers.location);

        expect(location).not.toContain('ENOSPC');
        expect(location).not.toContain('/Volumes');
        expect(location).toContain('Registration failed');
      });
    });

    test('redirects with error when createUser throws', async () => {
      mockUserManager.createUser.mockRejectedValue(new Error('Username already taken'));
      const res = await request(app)
        .post('/register')
        .set('x-csrf-token', 'test-csrf-token')
        .send({ username: 'existing', email: 'ex@example.com', password: 'securepass', confirmPassword: 'securepass' });
      expect(res.status).toBe(302);
      expect(res.headers.location).toContain('/register');
    });
  });

  // ── POST /profile (updateProfile) ───────────────────────────────────────────

  describe('POST /profile (updateProfile)', () => {
    test('redirects to login when unauthenticated', async () => {
      mockUserContext = ANONYMOUS_SUBJECT; // #1399: an anonymous caller is a real principal
      mockPolicyDecisionPoint.permits.mockResolvedValue(false); // ...refused by POLICY, not by a missing user
      const res = await request(app)
        .post('/profile')
        .set('x-csrf-token', 'test-csrf-token')
        .send({ displayName: 'New Name' });
      expect(res.status).toBe(302);
      expect(res.headers.location).toContain('/login');
    });

    test('redirects to profile on successful update (no password change)', async () => {
      const res = await request(app)
        .post('/profile')
        .set('x-csrf-token', 'test-csrf-token')
        .send({ displayName: 'Updated Name' }); // #2073: a new email goes by its link, tested in WikiRoutes.emailChange
      expect(res.status).toBe(302);
      expect(res.headers.location).toContain('/profile');
      expect(res.headers.location).toContain('success');
    });

    test('redirects with error when current password missing for password change', async () => {
      const res = await request(app)
        .post('/profile')
        .set('x-csrf-token', 'test-csrf-token')
        .send({ newPassword: 'newpass123', confirmPassword: 'newpass123' });
      expect(res.status).toBe(302);
      expect(decodeURIComponent(res.headers.location)).toContain('Current password required');
    });

    test('redirects with error when new passwords do not match', async () => {
      const res = await request(app)
        .post('/profile')
        .set('x-csrf-token', 'test-csrf-token')
        .send({ currentPassword: 'old123', newPassword: 'newpass123', confirmPassword: 'different' });
      expect(res.status).toBe(302);
      expect(decodeURIComponent(res.headers.location)).toContain('do not match');
    });

    test('redirects with error when new password too short', async () => {
      const res = await request(app)
        .post('/profile')
        .set('x-csrf-token', 'test-csrf-token')
        .send({ currentPassword: 'old123', newPassword: 'abc', confirmPassword: 'abc' });
      expect(res.status).toBe(302);
      expect(decodeURIComponent(res.headers.location)).toContain('6 characters');
    });

    test('redirects with error when current password is incorrect', async () => {
      mockUserManager.authenticateUser.mockResolvedValue(null);
      const res = await request(app)
        .post('/profile')
        .set('x-csrf-token', 'test-csrf-token')
        .send({ currentPassword: 'wrongpass', newPassword: 'newpass123', confirmPassword: 'newpass123' });
      expect(res.status).toBe(302);
      expect(res.headers.location).toContain('incorrect');
    });

    test('redirects with error for external OAuth user trying to change password', async () => {
      mockUserContext = { ...adminUser, isExternal: true };
      const res = await request(app)
        .post('/profile')
        .set('x-csrf-token', 'test-csrf-token')
        .send({ newPassword: 'newpass123', confirmPassword: 'newpass123' });
      expect(res.status).toBe(302);
      expect(res.headers.location).toContain('OAuth');
    });

    // #662 follow-up: profile-page rename demotes old page to general rather
    // than deleting it. Preserves the user's prior content as a regular page
    // they can later edit or delete themselves. (Test mock nests fields
    // under `metadata`; real WikiPage has `uuid`/`title` flat — UUID-
    // preservation behavior is exercised against the provider, not asserted
    // at this layer.)
    test('rename profile page: demotes old page to system-category=general instead of deleting', async () => {
      const oldProfilePage = {
        title: 'OldName',
        uuid: 'old-profile-uuid',
        content: '# My old profile content',
        metadata: {
          title: 'OldName',
          uuid: 'old-profile-uuid',
          slug: 'oldname',
          'system-category': 'user-profile',
          'author-lock': true,
          description: "Admin User's profile page",
          badge: 'Profile Admin User',
          author: 'adminuser'
        },
        filePath: '/data/pages/old-profile-uuid.md'
      };
      mockPageManager.getPage.mockImplementation((name: string) => {
        if (name === 'OldName') return Promise.resolve(oldProfilePage);
        return Promise.resolve(null);
      });
      mockPageManager.pageExists.mockReturnValue(false);

      const res = await request(app)
        .post('/profile')
        .set('x-csrf-token', 'test-csrf-token')
        .send({
          profilePage: 'NewName',
          originalProfilePage: 'OldName',
          renameProfilePage: 'on'
        });
      expect(res.status).toBe(302);
      expect(res.headers.location).toContain('success');

      // savePage called twice: new page (NewName) + demoted old page (OldName)
      expect(mockPageManager.savePage).toHaveBeenCalledTimes(2);
      const calls = mockPageManager.savePage.mock.calls;
      const newSave = calls.find(c => c[0] === 'NewName');
      const oldSave = calls.find(c => c[0] === 'OldName');
      expect(newSave).toBeDefined();
      expect(oldSave).toBeDefined();

      // New page: full profile metadata; uuid/slug stripped so the provider
      // mints fresh ones (avoids UUID collision with the still-present old).
      expect(newSave?.[2]['system-category']).toBe('user-profile');
      expect(newSave?.[2]['author-lock']).toBe(true);
      expect(newSave?.[2].description).toBe("Admin User's profile page");
      expect(newSave?.[2].badge).toBe('Profile Admin User');
      expect(newSave?.[2].uuid).toBeUndefined();
      expect(newSave?.[2].slug).toBeUndefined();

      // Old page: demoted to general; profile-only fields stripped;
      // author-lock preserved so write access stays with original author.
      expect(oldSave?.[2]['system-category']).toBe('general');
      expect(oldSave?.[2]['author-lock']).toBe(true);
      expect(oldSave?.[2].description).toBeUndefined();
      expect(oldSave?.[2].badge).toBeUndefined();

      // Old page is NOT deleted — the whole point of the demote.
      expect(mockPageManager.deletePage).not.toHaveBeenCalled();

      // #1815 (decision 4): both saves are a system job through the door; the new page is the user's.
      expect(newSave?.[3]).toMatchObject({ origin: 'boot' });
      expect(newSave?.[3].username).not.toBe('adminuser');
      expect(newSave?.[4]).toEqual({ createdFor: 'adminuser' });
      expect(oldSave?.[3]).toBe(newSave?.[3]);
    });

    // Security review M2: the route's pageExists runs as the user, who may
    // not see a page under the new name. The door refuses the system job's
    // createdFor save of a page that exists (PageManager.writeDecision); here,
    // that refusal ends the rename: an error, and the old page not demoted.
    test('rename profile page: a new name taken by a page the user cannot see is refused, and nothing else is saved (#1815)', async () => {
      const ownProfile = {
        title: 'OldName',
        uuid: 'old-profile-uuid',
        content: '# Mine',
        metadata: { title: 'OldName', uuid: 'old-profile-uuid', 'system-category': 'user-profile', author: 'adminuser' }
      };
      mockPageManager.getPage.mockImplementation((name: string) => Promise.resolve(name === 'OldName' ? ownProfile : null));
      mockPageManager.pageExists.mockReturnValue(false);
      const refusal: Error = new PageWriteRefusedError('Hidden Page', 'page-create');
      mockPageManager.savePage.mockImplementation((name: string) =>
        name === 'Hidden Page' ? Promise.reject(refusal) : Promise.resolve({ name }));

      const res = await request(app)
        .post('/profile')
        .set('x-csrf-token', 'test-csrf-token')
        .send({ profilePage: 'Hidden Page', originalProfilePage: 'OldName', renameProfilePage: 'on' });

      expect(res.status).toBe(302);
      expect(decodeURIComponent(res.headers.location)).toContain('page rename failed');
      expect(mockPageManager.savePage).toHaveBeenCalledTimes(1);
      expect(mockPageManager.savePage.mock.calls[0][4]).toEqual({ createdFor: 'adminuser' });
    });

    test('rename profile page: a page that is not the user\'s own profile is not renamed (#1815)', async () => {
      const someoneElses = {
        title: 'OldName',
        uuid: 'other-uuid',
        content: '# Not mine',
        metadata: { title: 'OldName', uuid: 'other-uuid', 'system-category': 'user-profile', author: 'someoneelse' }
      };
      mockPageManager.getPage.mockImplementation((name: string) => Promise.resolve(name === 'OldName' ? someoneElses : null));
      mockPageManager.pageExists.mockReturnValue(false);

      const res = await request(app)
        .post('/profile')
        .set('x-csrf-token', 'test-csrf-token')
        .send({ profilePage: 'NewName', originalProfilePage: 'OldName', renameProfilePage: 'on' });

      expect(res.status).toBe(302);
      expect(decodeURIComponent(res.headers.location)).toContain('not your profile page');
      expect(mockPageManager.savePage).not.toHaveBeenCalled();
    });

    test('rename profile page: a page of the user\'s that is not a profile is not renamed (#1815)', async () => {
      const ordinary = {
        title: 'OldName',
        uuid: 'ordinary-uuid',
        content: '# Mine, but not a profile',
        metadata: { title: 'OldName', uuid: 'ordinary-uuid', 'system-category': 'general', author: 'adminuser' }
      };
      mockPageManager.getPage.mockImplementation((name: string) => Promise.resolve(name === 'OldName' ? ordinary : null));
      mockPageManager.pageExists.mockReturnValue(false);

      await request(app)
        .post('/profile')
        .set('x-csrf-token', 'test-csrf-token')
        .send({ profilePage: 'NewName', originalProfilePage: 'OldName', renameProfilePage: 'on' });

      expect(mockPageManager.savePage).not.toHaveBeenCalled();
    });
  });

  // ── POST /preferences (updatePreferences) ───────────────────────────────────

  describe('POST /preferences (updatePreferences)', () => {
    test('redirects to login when unauthenticated', async () => {
      mockUserContext = ANONYMOUS_SUBJECT; // #1399: an anonymous caller is a real principal
      mockPolicyDecisionPoint.permits.mockResolvedValue(false); // ...refused by POLICY, not by a missing user
      const res = await request(app)
        .post('/preferences')
        .set('x-csrf-token', 'test-csrf-token')
        .send({});
      expect(res.status).toBe(302);
      expect(res.headers.location).toContain('/login');
    });

    test('redirects to profile with success on save', async () => {
      const res = await request(app)
        .post('/preferences')
        .set('x-csrf-token', 'test-csrf-token')
        .send({
          'editor.plain.smartpairs': 'on',
          'display.theme': 'dark',
          'display.pagesize': '50'
        });
      expect(res.status).toBe(302);
      expect(res.headers.location).toContain('/profile');
      expect(res.headers.location).toContain('success');
    });

    test('saves locale-based dateFormat when preferences.dateFormat is "auto"', async () => {
      const res = await request(app)
        .post('/preferences')
        .set('x-csrf-token', 'test-csrf-token')
        .send({
          'preferences.locale': 'en-US',
          'preferences.dateFormat': 'auto'
        });
      expect(res.status).toBe(302);
      expect(res.headers.location).toContain('success');
    });
  });

  // ── GET /admin/backup (adminBackupPage) ─────────────────────────────────────

  describe('GET /admin/backup (adminBackupPage)', () => {
    test('renders 200 for admin with BackupManager', async () => {
      const res = await request(app).get('/admin/backup');
      expect(res.status).toBe(200);
    });

    test('#1945: still renders when the site restore record cannot be read', async () => {
      mockBackupManager.getStagedSiteRestore.mockImplementation(() => { throw new Error('site-restore.json is not a site restore manifest'); });
      const res = await request(app).get('/admin/backup');
      expect(res.status).toBe(200);
      expect(mockBackupManager.siteRestoreScope).toHaveBeenCalled();
    });

    test('returns 403 when user lacks admin-system permission', async () => {
      mockPolicyDecisionPoint.permits.mockResolvedValue(false);
      const res = await request(app).get('/admin/backup');
      expect(res.status).toBe(403);
    });
  });

  // ── POST /admin/backup/config (adminBackupConfig) ────────────────────────────

  describe('POST /admin/backup/config (adminBackupConfig)', () => {
    test('redirects with success after saving config', async () => {
      const res = await request(app)
        .post('/admin/backup/config')
        .set('x-csrf-token', 'test-csrf-token')
        .send({ autoBackup: 'on', autoBackupTime: '03:00', autoBackupDays: 'daily', maxBackups: '7' });
      expect(res.status).toBe(302);
      expect(res.headers.location).toContain('/admin/backup');
      expect(res.headers.location).toContain('success');
    });

    test('returns 403 when user lacks admin-system permission', async () => {
      mockPolicyDecisionPoint.permits.mockResolvedValue(false);
      const res = await request(app)
        .post('/admin/backup/config')
        .set('x-csrf-token', 'test-csrf-token')
        .send({ autoBackup: 'on' });
      expect(res.status).toBe(403);
    });
  });

  // ── #2492: an admin never sees a raw Node error from backups ────────────────

  describe('no Node error text reaches the browser from the backup routes (#2492)', () => {
    const RAW = /ENOENT|EACCES|EPERM|ENOTDIR|scandir|mkdir|no such file or directory|permission denied/i;
    const rawError = () => Object.assign(new Error("ENOENT: no such file or directory, scandir '/Volumes/jims/data/backups'"), { code: 'ENOENT' });

    test('Create and Download: a backup that fails sends the admin back to the Backup page with a plain message', async () => {
      mockBackupManager.createBackup.mockRejectedValue(rawError());
      const res = await request(app).post('/admin/backup/create').set('x-csrf-token', 'test-csrf-token');
      expect(res.status).toBe(302);
      const said = decodeURIComponent(res.headers.location);
      expect(said).toMatch(/^\/admin\/backup\?error=\S/);
      expect(said).not.toMatch(RAW);
      expect(said).not.toContain('/Volumes/jims');
      // What stays as it was.
      expect(said).toMatch(/No backup was made/);
      expect(said).toMatch(/earlier backups and the backup folder are unchanged/);
    });

    test('Save Configuration: a save that fails sends the admin back with a plain message', async () => {
      mockBackupManager.updateAutoBackupConfig.mockRejectedValue(rawError());
      const res = await request(app)
        .post('/admin/backup/config')
        .set('x-csrf-token', 'test-csrf-token')
        .send({ autoBackup: 'on', directory: '/Volumes/jims/data/backups' });
      expect(res.status).toBe(302);
      expect(res.headers.location).toContain('error=');
      expect(decodeURIComponent(res.headers.location)).not.toMatch(RAW);
    });

    test('a folder the site can reach is said as the backup code worded it, in both routes', async () => {
      const plain = "The backup folder can't be reached by the site: /Volumes/jims/data/backups. Nothing was saved.";
      mockBackupManager.createBackup.mockRejectedValue(new BackupFolderError(plain));
      const created = await request(app).post('/admin/backup/create').set('x-csrf-token', 'test-csrf-token');
      expect(created.status).toBe(302);
      expect(decodeURIComponent(created.headers.location)).toBe(`/admin/backup?error=${plain} No backup was made. Your earlier backups and the backup folder are unchanged.`);
      mockBackupManager.updateAutoBackupConfig.mockRejectedValue(new BackupFolderError(plain));
      const saved = await request(app).post('/admin/backup/config').set('x-csrf-token', 'test-csrf-token').send({ section: 'folder', directory: '/Volumes/jims/data/backups' });
      expect(decodeURIComponent(saved.headers.location)).toBe(`/admin/backup?error=${plain}`);
    });

    test('Create and Download: a backup that is made but cannot be sent says it was made, not that none was', async () => {
      mockBackupManager.createBackup.mockResolvedValue('/b/2026-11-23T00-00-00-000Z-ngdpbase-backup.json.gz');
      mockBackupManager.backupArchive.mockRejectedValue(Object.assign(new Error("ENOENT: no such file, open '/Volumes/jims/x'"), { code: 'ENOENT' }));
      const res = await request(app).post('/admin/backup/create').set('x-csrf-token', 'test-csrf-token');
      expect(res.status).toBe(302);
      const said = decodeURIComponent(res.headers.location);
      expect(said).toMatch(/The backup was made and kept in the backup folder, but the download could not be started/);
      expect(said).not.toMatch(/No backup was made|ENOENT|\/Volumes\/jims/);
    });

    test('Create and Download: the message travels in the address, so the page escapes it and a folder path is never read as markup', async () => {
      const path = '/mnt/<img src=x onerror=alert(1)>/backups';
      mockBackupManager.createBackup.mockRejectedValue(new BackupFolderError(`The backup folder can't be reached by the site: ${path}.`));
      const res = await request(app).post('/admin/backup/create').set('x-csrf-token', 'test-csrf-token');
      expect(res.status).toBe(302);
      expect(res.headers.location).not.toContain('<');
      expect(decodeURIComponent(res.headers.location)).toContain(path);
    });

    test('Restore: a Node error from the restore is said in plain words, a refusal the manager wrote is kept', async () => {
      mockBackupManager.startRestore.mockRejectedValue(rawError());
      const raw = await request(app).post('/admin/backup/restore').set('x-csrf-token', 'test-csrf-token').send({ backup: 'b.json.gz', confirm: 'ngdpbase' });
      expect(decodeURIComponent(raw.headers.location)).toMatch(/error=\S/);
      expect(decodeURIComponent(raw.headers.location)).not.toMatch(RAW);
      expect(decodeURIComponent(raw.headers.location)).not.toContain('/Volumes/jims');
    });

    test('Cancel restore: a Node error is said in plain words', async () => {
      mockBackupManager.cancelStagedRestore.mockRejectedValue(rawError());
      const res = await request(app).post('/admin/backup/restore/cancel').set('x-csrf-token', 'test-csrf-token').send({});
      expect(decodeURIComponent(res.headers.location)).toMatch(/error=\S/);
      expect(decodeURIComponent(res.headers.location)).not.toMatch(RAW);
      expect(decodeURIComponent(res.headers.location)).not.toContain('/Volumes/jims');
    });

    test('the folder form says the folder is in use when backups are on, and that a restart is needed when they are not', async () => {
      mockBackupManager.updateAutoBackupConfig.mockResolvedValue({ backupsLive: true });
      const on = await request(app).post('/admin/backup/config').set('x-csrf-token', 'test-csrf-token').send({ section: 'folder', directory: '/app/data/backups' });
      expect(decodeURIComponent(on.headers.location)).toBe('/admin/backup?success=Backup folder saved. Backups now go to it.');
      mockBackupManager.updateAutoBackupConfig.mockResolvedValue({ backupsLive: false });
      const off = await request(app).post('/admin/backup/config').set('x-csrf-token', 'test-csrf-token').send({ section: 'folder', directory: '/app/data/backups' });
      const said = decodeURIComponent(off.headers.location);
      expect(said).toMatch(/Backup folder saved\. Backups are switched off until the site is restarted/);
      expect(said).not.toMatch(/Backups now go to it/);
    });

    test('the folder form saves only the folder', async () => {
      await request(app).post('/admin/backup/config').set('x-csrf-token', 'test-csrf-token').send({ section: 'folder', directory: '/app/data/backups' });
      expect(mockBackupManager.updateAutoBackupConfig).toHaveBeenCalledWith({ directory: '/app/data/backups' }, expect.anything());
    });
  });

  // ── #1723: restore, cancel and download ─────────────────────────────────────

  describe('POST /admin/backup/restore (adminBackupRestore, #1723)', () => {
    test('a confirmation that is not the site name restores nothing', async () => {
      const res = await request(app).post('/admin/backup/restore').set('x-csrf-token', 'test-csrf-token').send({ backup: 'b.json.gz', confirm: 'not-the-name' });
      expect(res.status).toBe(302);
      expect(decodeURIComponent(res.headers.location)).toMatch(/error=Nothing was restored: type the site name/);
      expect(mockBackupManager.startRestore).not.toHaveBeenCalled();
    });

    test('the site name starts the restore with the caller\'s context, and the page says to restart', async () => {
      const res = await request(app).post('/admin/backup/restore').set('x-csrf-token', 'test-csrf-token').send({ backup: 'b.json.gz', confirm: 'ngdpbase' });
      expect(res.status).toBe(302);
      expect(decodeURIComponent(res.headers.location)).toMatch(/success=Restore started.*Restart the site to apply it/);
      expect(mockBackupManager.startRestore).toHaveBeenCalledWith(expect.objectContaining({ username: expect.any(String) }), 'b.json.gz', { replace: false, scope: 'databases' });
    });

    test('#1945: scope=site starts a whole-site restore, and the page says the site is staged', async () => {
      const res = await request(app).post('/admin/backup/restore').set('x-csrf-token', 'test-csrf-token').send({ backup: 'b.json.gz', confirm: 'ngdpbase', scope: 'site' });
      expect(decodeURIComponent(res.headers.location)).toMatch(/success=Restore started: .*then the whole site is staged.*Restart the site to apply it/);
      expect(mockBackupManager.startRestore).toHaveBeenCalledWith(expect.objectContaining({ username: expect.any(String) }), 'b.json.gz', { replace: false, scope: 'site' });
    });

    test('#1945: any other scope is the databases-only restore, never a wider one', async () => {
      await request(app).post('/admin/backup/restore').set('x-csrf-token', 'test-csrf-token').send({ backup: 'b.json.gz', confirm: 'ngdpbase', scope: 'everything' });
      expect(mockBackupManager.startRestore).toHaveBeenCalledWith(expect.anything(), 'b.json.gz', { replace: false, scope: 'databases' });
    });

    test('#1945: a whole-site restore also needs the site name typed', async () => {
      const res = await request(app).post('/admin/backup/restore').set('x-csrf-token', 'test-csrf-token').send({ backup: 'b.json.gz', confirm: '', scope: 'site' });
      expect(decodeURIComponent(res.headers.location)).toMatch(/error=Nothing was restored: type the site name/);
      expect(mockBackupManager.startRestore).not.toHaveBeenCalled();
    });

    test('#1945: a whole-site restore is refused without config-manage', async () => {
      mockPolicyDecisionPoint.permits.mockResolvedValue(false);
      const res = await request(app).post('/admin/backup/restore').set('x-csrf-token', 'test-csrf-token').send({ backup: 'b.json.gz', confirm: 'ngdpbase', scope: 'site' });
      expect(res.status).toBe(403);
      expect(mockBackupManager.startRestore).not.toHaveBeenCalled();
    });

    test('replace is passed only when the form says so', async () => {
      await request(app).post('/admin/backup/restore').set('x-csrf-token', 'test-csrf-token').send({ backup: 'b.json.gz', confirm: 'ngdpbase', replace: 'true' });
      expect(mockBackupManager.startRestore).toHaveBeenCalledWith(expect.anything(), 'b.json.gz', { replace: true, scope: 'databases' });
    });

    test('a refusal from the manager is shown, not swallowed', async () => {
      mockBackupManager.startRestore.mockRejectedValue(new Error('A restore from a.json.gz is already staged; cancel it or replace it'));
      const res = await request(app).post('/admin/backup/restore').set('x-csrf-token', 'test-csrf-token').send({ backup: 'b.json.gz', confirm: 'ngdpbase' });
      expect(decodeURIComponent(res.headers.location)).toMatch(/error=A restore from a.json.gz is already staged/);
    });

    describe('POST /admin/backup/key-change (#3431)', () => {
      const post = (body: Record<string, unknown>) => request(app).post('/admin/backup/key-change').set('x-csrf-token', 'test-csrf-token').send(body);

      test('stages a key change for the databases with the caller\'s context', async () => {
        const res = await post({ backup: 'b.json.gz', confirm: 'ngdpbase' });
        expect(decodeURIComponent(res.headers.location)).toMatch(/success=Database key change started/);
        expect(mockBackupManager.startRestore).toHaveBeenCalledWith(expect.objectContaining({ username: expect.any(String) }), 'b.json.gz', { replace: false, scope: 'databases', keyChange: true });
      });

      test('a wrong confirmation stages nothing', async () => {
        const res = await post({ backup: 'b.json.gz', confirm: 'not-the-name' });
        expect(decodeURIComponent(res.headers.location)).toMatch(/error=Nothing was staged: type the site name/);
        expect(mockBackupManager.startRestore).not.toHaveBeenCalled();
      });

      test('refused without config-manage (a non-admin)', async () => {
        mockPolicyDecisionPoint.permits.mockResolvedValue(false);
        const res = await post({ backup: 'b.json.gz', confirm: 'ngdpbase' });
        expect(res.status).toBe(403);
        expect(mockBackupManager.startRestore).not.toHaveBeenCalled();
      });

      test.each(['viaProxy', 'viaToken', 'viaShare'])('a delegated credential (%s) stages nothing', async (kind) => {
        const saved = mockUserContext;
        mockUserContext = { ...mockUserContext!, [kind]: { grantId: 'g1' } } as typeof mockUserContext;
        try {
          const res = await post({ backup: 'b.json.gz', confirm: 'ngdpbase' });
          expect(decodeURIComponent(res.headers.location)).toMatch(/error=Nothing was staged: the database key is changed by the admin/);
          expect(mockBackupManager.startRestore).not.toHaveBeenCalled();
        } finally { mockUserContext = saved; }
      });

      test('the new key is never read from the request: a key in the body or query is not passed on', async () => {
        await request(app).post('/admin/backup/key-change?key=query-key').set('x-csrf-token', 'test-csrf-token').send({ backup: 'b.json.gz', confirm: 'ngdpbase', key: 'body-key', newKey: 'body-key' });
        expect(JSON.stringify(mockBackupManager.startRestore.mock.calls)).not.toMatch(/body-key|query-key/);
      });
    });

    test('refused without config-manage', async () => {
      mockPolicyDecisionPoint.permits.mockResolvedValue(false);
      const res = await request(app).post('/admin/backup/restore').set('x-csrf-token', 'test-csrf-token').send({ backup: 'b.json.gz', confirm: 'ngdpbase' });
      expect(res.status).toBe(403);
      expect(mockBackupManager.startRestore).not.toHaveBeenCalled();
    });
  });

  describe('POST /admin/backup/restore/cancel (#1723)', () => {
    test('cancels the staged restore with the caller\'s context', async () => {
      const res = await request(app).post('/admin/backup/restore/cancel').set('x-csrf-token', 'test-csrf-token').send({});
      expect(decodeURIComponent(res.headers.location)).toMatch(/success=Staged restore from b.json.gz cancelled; the current databases stay as they are/);
      expect(mockBackupManager.cancelStagedRestore).toHaveBeenCalledWith(expect.objectContaining({ username: expect.any(String) }));
    });

    test('#1945: a staged whole-site restore is cancelled the same way; BackupManager decides which it is', async () => {
      mockBackupManager.cancelStagedRestore.mockResolvedValue({ scope: 'site', source: 's.json.gz.enc' });
      const res = await request(app).post('/admin/backup/restore/cancel').set('x-csrf-token', 'test-csrf-token').send({});
      expect(decodeURIComponent(res.headers.location)).toMatch(/success=Staged restore from s.json.gz.enc cancelled; the site's data stays as it is/);
      expect(mockDatabaseManager.cancelStagedRestore).not.toHaveBeenCalled();
    });

    test('#1945: nothing staged is said, not swallowed', async () => {
      mockBackupManager.cancelStagedRestore.mockRejectedValue(new Error('No restore is staged'));
      const res = await request(app).post('/admin/backup/restore/cancel').set('x-csrf-token', 'test-csrf-token').send({});
      expect(decodeURIComponent(res.headers.location)).toMatch(/error=No restore is staged/);
    });

    test('refused without config-manage', async () => {
      mockPolicyDecisionPoint.permits.mockResolvedValue(false);
      const res = await request(app).post('/admin/backup/restore/cancel').set('x-csrf-token', 'test-csrf-token').send({});
      expect(res.status).toBe(403);
      expect(mockBackupManager.cancelStagedRestore).not.toHaveBeenCalled();
    });
  });

  describe('the backup key (#1876)', () => {
    test('the page that shows the key needs config-manage; it is never cached', async () => {
      const res = await request(app).get('/admin/backup/key');
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(mockBackupManager.revealBackupKey).toHaveBeenCalled();
    });

    test('refused without config-manage (or its fresh sign-in): the key is never read', async () => {
      mockPolicyDecisionPoint.permits.mockResolvedValue(false);
      const res = await request(app).get('/admin/backup/key');
      expect(res.status).not.toBe(200);
      expect(mockBackupManager.revealBackupKey).not.toHaveBeenCalled();
    });

    test('confirming it is saved passes the fingerprint and the caller\'s context', async () => {
      const res = await request(app).post('/admin/backup/key/saved').set('x-csrf-token', 'test-csrf-token').send({ fingerprint: 'abcdef0123456789' });
      expect(decodeURIComponent(res.headers.location)).toMatch(/success=.*saved off the server/);
      expect(mockBackupManager.confirmBackupKeySaved).toHaveBeenCalledWith(expect.objectContaining({ username: expect.any(String) }), 'abcdef0123456789', undefined);
    });

    test('#1976: confirming .env is saved passes the .env names fingerprint through the same route', async () => {
      const res = await request(app).post('/admin/backup/key/saved').set('x-csrf-token', 'test-csrf-token').send({ fingerprint: 'abcdef0123456789', envFingerprint: '0123456789abcdef' });
      expect(decodeURIComponent(res.headers.location)).toMatch(/success=.*\.env is recorded as saved/);
      expect(mockBackupManager.confirmBackupKeySaved).toHaveBeenCalledWith(expect.objectContaining({ username: expect.any(String) }), 'abcdef0123456789', '0123456789abcdef');
    });

    test('confirming is refused without config-manage', async () => {
      mockPolicyDecisionPoint.permits.mockResolvedValue(false);
      const res = await request(app).post('/admin/backup/key/saved').set('x-csrf-token', 'test-csrf-token').send({ fingerprint: 'abcdef0123456789' });
      expect(res.status).toBe(403);
      expect(mockBackupManager.confirmBackupKeySaved).not.toHaveBeenCalled();
    });
  });

  describe('GET /admin/backup/env — download the instance .env (#1938)', () => {
    test('sends the file exactly as it is, as an attachment named after the site, never cached', async () => {
      // Sabotage (2026-10-21): dropping the Cache-Control header, or sending a
      // copy without the backup key line, turns this red.
      const res = await request(app).get('/admin/backup/env').buffer(true).parse((r, cb) => { const chunks: Buffer[] = []; r.on('data', (c: Buffer) => chunks.push(c)); r.on('end', () => cb(null, Buffer.concat(chunks))); });
      expect(res.status).toBe(200);
      expect((res.body as Buffer).toString('utf8')).toBe(ENV_FILE);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['content-disposition']).toBe('attachment; filename="ngdpbase.env"');
      expect(mockBackupManager.revealInstanceEnv).toHaveBeenCalledWith(expect.objectContaining({ username: expect.any(String) }));
    });

    test('refused without config-manage (or its fresh sign-in): the file is never read', async () => {
      mockPolicyDecisionPoint.permits.mockResolvedValue(false);
      const res = await request(app).get('/admin/backup/env');
      expect(res.status).not.toBe(200);
      expect(res.text).not.toContain('NGDPBASE_BACKUP_KEY');
      expect(mockBackupManager.revealInstanceEnv).not.toHaveBeenCalled();
    });

    test('a site with no .env says so on Admin → Backup', async () => {
      mockBackupManager.revealInstanceEnv.mockResolvedValue(null);
      const res = await request(app).get('/admin/backup/env');
      expect(res.status).toBe(302);
      expect(decodeURIComponent(res.headers.location)).toMatch(/error=This site has no \.env file to download/);
    });
  });

  describe('GET /admin/backup/key/file — download the backup key file (#2134)', () => {
    test('sends the key file as a text attachment named after the site and the fingerprint, never cached', async () => {
      // Sabotage (2026-10-30): dropping the Cache-Control header, or the attachment disposition, turns this red.
      const res = await request(app).get('/admin/backup/key/file');
      expect(res.status).toBe(200);
      expect(res.text).toBe(KEY_FILE);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
      expect(res.headers['content-disposition']).toBe('attachment; filename="ngdpbase-backup-key-abcdef0123456789.txt"');
      expect(mockBackupManager.revealBackupKeyFile).toHaveBeenCalledWith(expect.objectContaining({ username: expect.any(String) }));
    });

    test('refused without config-manage (or its fresh sign-in): the key is never read', async () => {
      mockPolicyDecisionPoint.permits.mockResolvedValue(false);
      const res = await request(app).get('/admin/backup/key/file');
      expect(res.status).not.toBe(200);
      expect(res.text).not.toContain('NGDPBASE_BACKUP_KEY=');
      expect(mockBackupManager.revealBackupKeyFile).not.toHaveBeenCalled();
    });

    test('a site with no backup key: 404', async () => {
      mockBackupManager.revealBackupKeyFile.mockResolvedValue(null);
      const res = await request(app).get('/admin/backup/key/file');
      expect(res.status).toBe(404);
      expect(res.headers['content-disposition']).toBeUndefined();
    });

    test('a record that cannot be written sends nothing', async () => {
      mockBackupManager.revealBackupKeyFile.mockRejectedValue(new Error('audit disk full'));
      const res = await request(app).get('/admin/backup/key/file');
      expect(res.status).toBe(500);
      expect(res.headers['content-disposition']).toBeUndefined();
    });
  });

  describe('GET /admin/backup/download/:filename (#1723)', () => {
    test('a name that is not a stored backup is 404', async () => {
      const res = await request(app).get('/admin/backup/download/..%2F..%2Fetc%2Fpasswd');
      expect(res.status).toBe(404);
    });
  });
});
