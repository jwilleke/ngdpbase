import express from 'express';
import { ANONYMOUS_SUBJECT } from '../../managers/UserManager';
import request from 'supertest';
import path from 'path';
import WikiRoutes from '../WikiRoutes';
import { doorSaveResult } from './__fixtures__/pageDoor';
import { readDoor } from './__fixtures__/pageReadDoor';
import { type MockInstance } from 'vitest';
import { TEST_PLUGIN_MANAGER } from '../../test-support/plugins';
import { PageTitleConflictError } from '../../utils/pageTitleConflict';
import logger from '../../utils/logger';
import { keyedProvider } from './__fixtures__/keyedProvider';

// Mock LocaleUtils
vi.mock('../../utils/LocaleUtils', () => {
  const methods = {
    getDateFormatOptions: vi.fn().mockReturnValue(['MM/dd/yyyy', 'dd/MM/yyyy', 'yyyy-MM-dd']),
    getDateFormatFromLocale: vi.fn().mockReturnValue('MM/dd/yyyy')
  };
  return { default: methods, ...methods };
});

// Mock WikiContext - the central context object for all wiki operations
// This allows tests to control userContext, pageName, and other context properties
// Note: mockUserContext is accessed by the mock factory function
let mockUserContext = ANONYMOUS_SUBJECT; // #1399: an anonymous caller is a real principal

const mockHolder = vi.hoisted(() => ({ policyDecisionPoint: null }));

vi.mock('../../context/WikiContext', () => {
  const MockWikiContext = vi.fn().mockImplementation(function (engine, options = {}) {
    const userContext = (options.userContext as { roles?: string[]; username?: string } | null | undefined) || mockUserContext;
    return {
      engine: engine,
      context: options.context || 'none',
      pageName: options.pageName || null,
      content: options.content || null,
      userContext: options.userContext || mockUserContext,
      request: options.request || null,
      response: options.response || null,
      pageManager: engine?.getManager?.('PageManager'),
      renderingManager: engine?.getManager?.('RenderingManager'),
      pluginManager: engine?.getManager?.('PluginManager'),
      variableManager: engine?.getManager?.('VariableManager'),
      policyInformationPoint: engine?.getManager?.('PolicyInformationPoint'),
      getContext: vi.fn().mockReturnValue(options.context || 'none'),
      renderMarkdown: vi.fn().mockResolvedValue('<p>Rendered content</p>'),
      toParseOptions: vi.fn().mockReturnValue({
        pageContext: {
          pageName: options.pageName,
          userContext: options.userContext || mockUserContext
        },
        engine: engine
      }),
      // #625 — mirror the four methods on the real WikiContext.
      hasRole: vi.fn((...names: string[]) => {
        const roles = ((options.userContext as { roles?: string[] } | null | undefined)?.roles) ?? mockUserContext?.roles ?? [];
        return names.some(n => roles.includes(n));
      }),
      // The factory is hoisted above the describe-scoped mocks, so a direct
      // reference here threw ReferenceError and the catch returned true — the
      // context's hasPermission has always said yes in this file (#1198). The
      // holder is filled in beforeEach once the manager exists.
      // #1431 step 14: decisions are the PDP's.
      hasPermission: vi.fn(async (action: string) => {
        const pdp = mockHolder.policyDecisionPoint;
        if (!pdp) return true;
        return await pdp.permits(userContext, action);
      }),
      // #1539: the capability asked about a named page; no vaults modelled here.
      hasPermissionOn: vi.fn(async (action: string) => {
        const pdp = mockHolder.policyDecisionPoint;
        if (!pdp) return true;
        return await pdp.permits(userContext, action);
      }),
      // #1635: holding a permission (affordances); no step-up modelled here.
      holdsPermission: vi.fn(async (action: string) => {
        const pdp = mockHolder.policyDecisionPoint;
        if (!pdp) return true;
        return await pdp.permits(userContext, action);
      }),
      canAccess: vi.fn().mockResolvedValue(true),
      getPrincipals: vi.fn(() => {
        const uc = (options.userContext as { roles?: string[]; username?: string } | null | undefined) || mockUserContext;
        const roles = uc?.roles ?? [];
        return uc?.username ? [...roles, uc.username] : [...roles];
      })
    };
  });
  // Add static CONTEXT enum used by WikiRoutes
  (MockWikiContext as MockInstance & { CONTEXT: unknown }).CONTEXT = {
    VIEW: 'view',
    EDIT: 'edit',
    PREVIEW: 'preview',
    DIFF: 'diff',
    INFO: 'info',
    NONE: 'none'
  };
  return { default: MockWikiContext };
});

// Mock the WikiEngine and its managers
vi.mock('../../WikiEngine', () => {
  // Create mock managers once
  const mockUserManager = {
    destroySession: vi.fn().mockResolvedValue(true),
    // #2073: shared emails.
    usernamesSharingAnEmail: vi.fn(() => Promise.resolve(new Set<string>())),
    isEmailShared: vi.fn(() => Promise.resolve(false)),
    getUsers: vi.fn().mockResolvedValue([
      { 
        username: 'admin', 
        displayName: 'Admin User',
        email: 'admin@example.com',
        isExternal: false,
        createdAt: new Date('2023-01-01'),
        lastLogin: new Date('2024-01-01'),
        roles: ['admin'] 
      },
      { 
        username: 'testuser', 
        displayName: 'Test User',
        email: 'test@example.com',
        isExternal: false,
        createdAt: new Date('2023-01-01'),
        lastLogin: new Date('2024-01-01'),
        roles: ['authenticated'] 
      }
    ]),
    createUser: vi.fn().mockResolvedValue(true),
    updateUser: vi.fn().mockResolvedValue(true),
    deleteUser: vi.fn().mockResolvedValue(true),
    authenticateUser: vi.fn().mockResolvedValue({
      username: 'testuser',
      displayName: 'Test User',
      email: 'test@example.com',
      isExternal: false,
      isAuthenticated: true,
      createdAt: new Date('2023-01-01'),
      lastLogin: new Date('2024-01-01'),
      roles: ['authenticated']
    }),
    registerUser: vi.fn().mockResolvedValue(true),
    updateProfile: vi.fn().mockResolvedValue(true),
    updatePreferences: vi.fn().mockResolvedValue(true),
    getUser: vi.fn().mockResolvedValue({
      username: 'testuser',
      displayName: 'Test User',
      email: 'test@example.com',
      isExternal: false,
      createdAt: new Date('2023-01-01'),
      lastLogin: new Date('2024-01-01'),
      preferences: {}
    }),
    createSession: vi.fn().mockResolvedValue('session-id-123'),
    isUserInRole: vi.fn().mockReturnValue(true)
  };

  // #1431 step 14: decisions are the PDP's.
  const mockPolicyDecisionPoint = {
    permits: vi.fn().mockReturnValue(true),
    rolePermissionLists: vi.fn(() => ({})),
    getUserPermissions: vi.fn().mockResolvedValue(['read', 'write']),
    getUserGrants: vi.fn().mockResolvedValue([{ action: 'read', limited: false, where: [] }, { action: 'write', limited: false, where: [] }])
  };

  const mockPageManager = {
    // #1503: the system-categories required-pages/ ships, from its frontmatter
    shippedSystemCategories: vi.fn().mockResolvedValue(new Set(['system', 'documentation'])),
    getPageNames: vi.fn().mockResolvedValue(['Welcome', 'TestPage']),
    getAllPages: vi.fn().mockResolvedValue([]),
    getPage: vi.fn().mockImplementation((pageName) => {
      if (pageName === 'Footer' || pageName === 'LeftMenu' || pageName === 'NonExistentPage') {
        return Promise.resolve(null); // These pages don't exist
      }
      return Promise.resolve({
        content: '# Test Page\nThis is a test page.',
        metadata: { title: 'TestPage' }
      });
    }),
    savePage: vi.fn().mockImplementation(async (name: string, content: string, metadata?: Record<string, unknown>) => doorSaveResult(name, content, metadata)),
    deletePage: vi.fn().mockResolvedValue(true),
    // #1622: site chrome (menu, footer, page tabs) is read by PageManager.readChromePage.
    readChromePage: vi.fn().mockResolvedValue(null),
    getPageContent: vi.fn().mockImplementation((pageName) => {
      if (pageName === 'Footer' || pageName === 'LeftMenu' || pageName === 'NonExistentPage') {
        return Promise.reject(new Error(`Page "${pageName}" not found`));
      }
      return Promise.resolve('# Test Page\nThis is a test page.');
    }),
    getPageMetadata: vi.fn().mockResolvedValue({ title: 'TestPage', author: 'testuser' }),
    isRequiredPage: vi.fn().mockReturnValue(false),
    getCurrentPageProvider: keyedProvider({
      getVersionHistory: vi.fn().mockResolvedValue([])
    })
  };

  const mockRenderingManager = {
    renderContent: vi.fn().mockReturnValue('<p>This is rendered content</p>'),
    renderMarkdown: vi.fn().mockReturnValue('<p>This is rendered markdown</p>'),
    textToHTML: vi.fn().mockResolvedValue('<p>This is rendered content</p>'),
    getReferringPages: vi.fn().mockReturnValue([]),
    rebuildLinkGraph: vi.fn().mockResolvedValue(true),
    updatePageInLinkGraph: vi.fn(),
    addPageToCache: vi.fn(),
    removePageFromLinkGraph: vi.fn()
  };

  const mockSearchManager = {
    search: vi.fn().mockResolvedValue([]),
    advancedSearch: vi.fn().mockResolvedValue([]),
    advancedSearchWithContext: vi.fn().mockResolvedValue([]),
    searchByCategories: vi.fn().mockReturnValue([]),
    searchByCategory: vi.fn().mockReturnValue([]),
    searchByUserKeywordsList: vi.fn().mockReturnValue([]),
    searchByUserKeywords: vi.fn().mockReturnValue([]),
    rebuildIndex: vi.fn().mockResolvedValue(true),
    updatePageInIndex: vi.fn().mockResolvedValue(true),
    removePageFromIndex: vi.fn().mockResolvedValue(true)
  };

  const mockTemplateManager = {
    render: vi.fn().mockImplementation((template, data, callback) => {
      if (callback) callback(null, '<html>Test Template</html>');
      return '<html>Test Template</html>';
    }),
    getTemplates: vi.fn().mockResolvedValue(['basic', 'template1', 'template2']),
    getTemplate: vi.fn().mockResolvedValue({
      name: 'basic',
      content: '# {{title}}\nTemplate content here'
    }),
    applyTemplate: vi.fn().mockResolvedValue('# New Page\nTemplate content here')
  };

  const mockCacheManager = {
    isInitialized: vi.fn().mockReturnValue(true),
    clear: vi.fn().mockResolvedValue(true),
    del: vi.fn().mockResolvedValue(true),
    get: vi.fn().mockReturnValue(null),
    set: vi.fn().mockResolvedValue(true)
  };

  const mockPolicyInformationPoint = {
  // #1431 step 13: the request subject is the PIP's.
    currentSubject: vi.fn().mockResolvedValue({
      username: 'testuser',
      displayName: 'Test User',
      email: 'test@example.com',
      isExternal: false,
      isAuthenticated: true,
      createdAt: new Date('2023-01-01'),
      lastLogin: new Date('2024-01-01'),
      roles: ['authenticated']
    }),
    checkPagePermission: vi.fn().mockResolvedValue(true),
    checkPagePermissionWithContext: vi.fn().mockResolvedValue(true),
    pageAffordance: vi.fn().mockResolvedValue(true),
    removeACLMarkup: vi.fn().mockReturnValue('Content without ACL markup'),
    parseACL: vi.fn().mockReturnValue({ permissions: [] })
  };

  const mockNotificationManager = {
    dismissNotification: vi.fn().mockResolvedValue(true),
    clearAllNotifications: vi.fn().mockResolvedValue(true),
    getNotifications: vi.fn().mockReturnValue([]),
    createMaintenanceNotification: vi.fn().mockResolvedValue(true),
    getAllNotifications: vi.fn().mockReturnValue([]),
    getStats: vi.fn().mockReturnValue({ total: 0, active: 0, expired: 0, byType: {}, byLevel: {} })
  };

  const mockSchemaManager = {
    getPerson: vi.fn().mockResolvedValue(null),
    getOrganization: vi.fn().mockResolvedValue(null) // legacy; OrganizationManager owns org records since #617
  };

  // #624: org records owned by OrganizationManager. The schema endpoint and
  // admin org-CRUD routes resolve through this manager now.
  const mockOrganizationManager = {
    list: vi.fn().mockResolvedValue([]),
    getById: vi.fn().mockResolvedValue(null),
    getByFile: vi.fn().mockResolvedValue(null),
    create: vi.fn().mockResolvedValue({ '@id': 'urn:org:new', name: 'New' }),
    update: vi.fn().mockResolvedValue({ '@id': 'urn:org:test', name: 'Updated' }),
    delete: vi.fn().mockResolvedValue(true),
    getInstallOrg: vi.fn().mockResolvedValue(null)
  };

  const mockConfigurationManager = {
    getProperty: vi.fn((key, defaultValue) => {
      const defaults = {
        'ngdpbase.front-page': 'Welcome',
        'ngdpbase.theme.active': 'default',
        'ngdpbase.application-name': 'ngdpbase',
        'ngdpbase.version': '1.0.0',
        'ngdpbase.system-category': {
          general:       { label: 'general',       storageLocation: { defaultstore: 'pages/' },  enabled: true },
          system:        { label: 'system',        storageLocation: { defaultstore: 'pages/' }, enabled: true },
          documentation: { label: 'documentation', storageLocation: { defaultstore: 'pages/' }, enabled: true },
          developer:     { label: 'developer',   enabled: true },
          addon:         { label: 'addon',         storageLocation: { defaultstore: 'pages/' },  enabled: true }
        }
      };
      return key in defaults ? defaults[key] : defaultValue;
    }),
    getCustomProperty: vi.fn().mockReturnValue(null),
    get: vi.fn().mockReturnValue(null),
    getAllProperties: vi.fn().mockReturnValue({}),
    getResolvedDataPath: vi.fn((key, defaultPath) => defaultPath)
  };

  const mockVariableManager = {
    expandVariables: vi.fn().mockReturnValue('expanded content')
  };

  const mockExportManager = {
    getExports: vi.fn().mockResolvedValue([])
  };

  const mockValidationManager = {
    validateContent: vi.fn().mockResolvedValue({ isValid: true }),
    validateMetadata: vi.fn().mockResolvedValue({ isValid: true }),
    generateValidMetadata: vi.fn().mockImplementation((title, baseMetadata) => ({
      title: title || 'Untitled',
      uuid: baseMetadata?.uuid || 'test-uuid-123',
      'system-category': baseMetadata?.['system-category'] || 'General',
      'user-keywords': baseMetadata?.['user-keywords'] || [],
      author: baseMetadata?.author || 'testuser',
      created: new Date().toISOString(),
      modified: new Date().toISOString()
    }))
  };

  const mockBackgroundJobManager = {
    registerJob: vi.fn(),
    enqueue: vi.fn().mockResolvedValue('mock-run-id'),
    getStatus: vi.fn().mockReturnValue(null),
    getActiveJobs: vi.fn().mockReturnValue([])
  };

  const MockEngine = vi.fn().mockImplementation(function () {
    return {
      getManager: vi.fn((name) => {
        if (name === 'PluginManager') return { ...TEST_PLUGIN_MANAGER, execute: vi.fn(async () => '<div data-notifications></div>') };
        const mockManagers = {
          UserManager: mockUserManager,
          PolicyDecisionPoint: mockPolicyDecisionPoint,
          // Who holds which role is RoleManager's (#1431 step 12).
          RoleManager: { resolveUserRoles: vi.fn().mockResolvedValue([]) },
          PageManager: mockPageManager,
          RenderingManager: mockRenderingManager,
          SearchManager: mockSearchManager,
          TemplateManager: mockTemplateManager,
          PolicyInformationPoint: mockPolicyInformationPoint,
          NotificationManager: mockNotificationManager,
          SchemaManager: mockSchemaManager,
          OrganizationManager: mockOrganizationManager,
          ConfigurationManager: mockConfigurationManager,
          VariableManager: mockVariableManager,
          ExportManager: mockExportManager,
          ValidationManager: mockValidationManager,
          CacheManager: mockCacheManager,
          BackgroundJobManager: mockBackgroundJobManager,
          // #2049: the user list shows the invitations waiting.
          AuthManager: { listInvitations: vi.fn().mockResolvedValue([]), invitationsUnavailable: vi.fn().mockReturnValue(null) }
        };
        return mockManagers[name] || {};
      }),
      getApplicationName: vi.fn().mockReturnValue('ngdpbase'),
      getCapabilities: vi.fn().mockReturnValue({}),
      config: {
        features: {
          maintenance: { enabled: false, allowAdmins: true }
        }
      },
      // #1906: the dashboard reads the one maintenance door.
      maintenance: { has: () => false, reasons: () => [] }
    };
  });
  return { default: MockEngine };
});

describe('WikiRoutes - Comprehensive Route Testing', () => {
  let app;
  let lastRender: { view: string; data: Record<string, unknown> } | undefined;
  let wikiRoutes;
  let mockEngine;
  let mockUserManager;
  let mockPolicyDecisionPoint;
  let mockPageManager;
  let mockPolicyInformationPoint;
  let mockNotificationManager;
  let mockSchemaManager;
  let mockRenderingManager;
  let mockSearchManager;
  let mockTemplateManager;

  // Helper function to create user context objects for WikiContext
  const createUserContext = (username = 'testuser', roles = ['authenticated', 'Authenticated', 'All'], isAuthenticated = true) => ({
    username: username,
    displayName: username === 'testuser' ? 'Test User' : username.charAt(0).toUpperCase() + username.slice(1),
    email: `${username}@example.com`,
    isAuthenticated: isAuthenticated,
    roles: roles
  });

  beforeEach(async () => {
    // Initialize default authenticated user context for WikiContext mock
    // This is used by the MockWikiContext when creating WikiContext instances
    mockUserContext = createUserContext('testuser', ['authenticated', 'Authenticated', 'All'], true);

    // Create Express app
    app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));

    // Configure template engine
    app.set('view engine', 'ejs');
    app.set('views', path.join(__dirname, '../views'));

    // Mock template rendering to avoid file system dependencies
    app.use((req, res, next) => {
      res.render = (view, data, callback) => {
        lastRender = { view, data };
        // Return success response for template renders
        if (callback) {
          callback(null, '<html>Mock Template Content</html>');
        } else {
          res.send('<html>Mock Template Content</html>');
        }
      };
      next();
    });

    // Mock session middleware - uses mockUserContext for WikiContext
    app.use((req, res, next) => {
      req.session = {
        csrfToken: 'test-csrf-token',
        user: mockUserContext ? { username: mockUserContext.username } : null,
        destroy: (callback) => {
          // Mock session destroy for logout tests
          if (callback) callback();
        },
        save: (callback) => {
          // Mock session save for login tests
          if (callback) callback();
        }
      };
      // Set req.userContext - this is used by WikiRoutes.createWikiContext() to build WikiContext
      req.userContext = mockUserContext;
      // Parse cookies from headers
      if (req.headers.cookie) {
        req.cookies = require('cookie').parse(req.headers.cookie);
      } else {
        req.cookies = {};
      }
      next();
    });

    // Mock CSRF middleware
    app.use((req, res, next) => {
      req.csrfToken = () => 'test-csrf-token';

      // CSRF validation for POST requests
      if (req.method === 'POST') {
        const token = req.body._csrf || req.headers['x-csrf-token'] || req.headers['csrf-token'];
        if (!token || token !== 'test-csrf-token') {
          return res.status(403).json({ error: 'Invalid CSRF token' });
        }
      }

      next();
    });

    // Error logging middleware for debugging
    app.use((err, req, res, next) => {
      console.error('[TEST ERROR]:', err.message);
      console.error('[TEST ERROR STACK]:', err.stack);
      next(err);
    });

    // Create WikiRoutes instance with the same mock engine
    const WikiEngineModule = await import('../../WikiEngine');
    const WikiEngine = (WikiEngineModule).default ?? WikiEngineModule;
    mockEngine = new WikiEngine();
    wikiRoutes = new WikiRoutes(mockEngine);

    // Get mock managers from the same engine instance
    mockUserManager = mockEngine.getManager('UserManager');
    mockPolicyDecisionPoint = mockEngine.getManager('PolicyDecisionPoint');
    mockHolder.policyDecisionPoint = mockPolicyDecisionPoint as never;
    mockPageManager = mockEngine.getManager('PageManager');
    // #1622: the page-read door, answering from the engine's mocks.
    Object.assign(mockPageManager, readDoor(mockPageManager, mockEngine));
    mockPolicyInformationPoint = mockEngine.getManager('PolicyInformationPoint');
    mockNotificationManager = mockEngine.getManager('NotificationManager');
    mockSchemaManager = mockEngine.getManager('SchemaManager');
    mockRenderingManager = mockEngine.getManager('RenderingManager');
    mockSearchManager = mockEngine.getManager('SearchManager');
    mockTemplateManager = mockEngine.getManager('TemplateManager');

    // #622: establish default mock implementations BEFORE every test, not
    // after — that way the first test in the file gets defaults too, and any
    // test that flips a mock to a denial value can't leak into later tests.
    establishMockDefaults();

    // Register routes
    wikiRoutes.registerRoutes(app);
  });

  afterEach(() => {
    // #622: clear call history only. Implementations are re-established by
    // beforeEach for the next test.
    vi.clearAllMocks();
  });

  function establishMockDefaults() {
    mockPolicyInformationPoint.currentSubject.mockResolvedValue({
      username: 'testuser',
      displayName: 'Test User',
      email: 'test@example.com',
      isAuthenticated: true,
      roles: ['authenticated']
    });
    mockPolicyDecisionPoint.permits.mockReturnValue(true);
    mockPolicyDecisionPoint.getUserPermissions.mockResolvedValue(['read', 'write']);
    mockPolicyDecisionPoint.getUserGrants.mockResolvedValue([{ action: 'read', limited: false, where: [] }, { action: 'write', limited: false, where: [] }]);
    mockUserManager.getUser.mockResolvedValue({
      username: 'testuser',
      email: 'test@example.com',
      displayName: 'Test User',
      preferences: {}
    });
    mockUserManager.getUsers.mockResolvedValue([
      { username: 'admin', roles: ['admin'] },
      { username: 'testuser', roles: ['authenticated'] }
    ]);
    mockPageManager.getPageNames.mockResolvedValue(['Welcome', 'TestPage']);
    mockPageManager.getPage.mockImplementation((pageName) => {
      if (pageName === 'Footer' || pageName === 'LeftMenu') {
        return Promise.resolve(null); // These pages don't exist
      }
      return Promise.resolve({
        content: '# Test Page\nThis is a test page.',
        metadata: { title: 'TestPage' }
      });
    });
    mockPageManager.getPageContent.mockResolvedValue('# Test Page\nThis is a test page.');
    mockPageManager.isRequiredPage.mockReturnValue(false);
    mockRenderingManager.renderContent.mockReturnValue('<p>This is rendered content</p>');
    mockRenderingManager.renderMarkdown.mockReturnValue('<p>This is rendered markdown</p>');
    mockRenderingManager.getReferringPages.mockReturnValue([]);
    mockRenderingManager.rebuildLinkGraph.mockResolvedValue(true);
    mockRenderingManager.updatePageInLinkGraph.mockImplementation(() => {});
    mockRenderingManager.addPageToCache.mockImplementation(() => {});
    mockRenderingManager.removePageFromLinkGraph.mockImplementation(() => {});
    mockSearchManager.search.mockResolvedValue([]);
    mockSearchManager.advancedSearch.mockResolvedValue([]);
    mockSearchManager.rebuildIndex.mockResolvedValue(true);
    mockTemplateManager.render.mockImplementation((template, data, callback) => {
      if (callback) callback(null, '<html>Test Template</html>');
      return '<html>Test Template</html>';
    });
    mockTemplateManager.getTemplates.mockResolvedValue(['basic', 'template1', 'template2']);
    mockTemplateManager.getTemplate.mockResolvedValue({
      name: 'basic',  
      content: '# {{title}}\nTemplate content here'
    });
    mockPolicyInformationPoint.checkPagePermission.mockResolvedValue(true);
    // #632: LeftMenu / Footer / adminDashboard now use the canonical method;
    // reset it to the same default per test so tests that flip it for denial
    // don't bleed state into later tests.
    mockPolicyInformationPoint.checkPagePermissionWithContext.mockResolvedValue(true);
    mockPolicyInformationPoint.pageAffordance.mockResolvedValue(true);
    mockPolicyInformationPoint.removeACLMarkup.mockReturnValue('Content without ACL markup');
    mockPolicyInformationPoint.parseACL.mockReturnValue({ permissions: [] });
    mockNotificationManager.getNotifications.mockResolvedValue([]);
    mockNotificationManager.getAllNotifications.mockReturnValue([]);
    mockNotificationManager.getStats.mockResolvedValue({ total: 0, active: 0, expired: 0, byType: {}, byLevel: {} });
    mockNotificationManager.dismissNotification.mockResolvedValue(true);
    mockSchemaManager.getPerson.mockResolvedValue(null);
    mockSchemaManager.getOrganization.mockResolvedValue(null);

    // Reset config to initial state
    mockEngine.config = {
      features: {
        maintenance: { enabled: false, allowAdmins: true }
      }
    };
  }

  describe('Public Routes', () => {
    describe('GET /', () => {
      test('should redirect to Welcome page', async () => {
        const response = await request(app).get('/');
        expect(response.status).toBe(302);
        expect(response.headers.location).toBe('/view/Welcome');
      });
    });

    describe('GET /view/:page', () => {
      test('should return 200 for existing page', async () => {
        mockPageManager.getPage.mockResolvedValue({
          content: '# Test Page\nThis is a test page.',
          metadata: { title: 'TestPage' }
        });
        mockPolicyInformationPoint.checkPagePermission.mockResolvedValue(true);

        const response = await request(app).get('/view/TestPage');
        expect(response.status).toBe(200);
      });

      test('reads the page with the request\'s own context (#1418)', async () => {
        // The owner's sealed pages resolve only through the context that
        // carries their session handle, so the route forwards req.userContext
        // itself — not nothing, and not a subject rebuilt from its fields.
        mockPolicyInformationPoint.checkPagePermission.mockResolvedValue(true);

        await request(app).get('/view/TestPage');

        expect(mockPageManager.getPageContent).toHaveBeenCalledWith('TestPage', mockUserContext);
      });

      test('should return 404 for non-existent page', async () => {
        // viewPage uses getPageContent, not getPage
        mockPageManager.getPageContent.mockRejectedValue(new Error('Page "NonExistentPage" not found'));

        const response = await request(app).get('/view/NonExistentPage');
        expect(response.status).toBe(404);
      });
    });

    describe('GET /edit/:page', () => {
      test('should return 200 for authenticated user', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue({
          username: 'testuser',
          displayName: 'Test User',
          email: 'test@example.com',
          isAuthenticated: true,
          roles: ['authenticated']
        });
        mockPolicyDecisionPoint.permits.mockReturnValue(true);
        mockPageManager.getPage.mockResolvedValue({
          content: '# Test Page\nThis is a test page.',
          metadata: { title: 'TestPage' }
        });

        const response = await request(app).get('/edit/TestPage');
        expect(response.status).toBe(200);
      });

      test('should return 403 for unauthorized user', async () => {
        // editPage uses policyInformationPoint.checkPagePermissionWithContext for ACL check
        mockPolicyInformationPoint.checkPagePermissionWithContext.mockResolvedValue(false);

        const response = await request(app).get('/edit/TestPage');
        expect(response.status).toBe(403);
      });
    });

    describe('POST /save/:page', () => {
      test('should save page successfully', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue(createUserContext());
        mockPolicyDecisionPoint.permits.mockReturnValue(true);
        mockPageManager.savePage.mockImplementation(async (name: string, content: string, metadata?: Record<string, unknown>) => doorSaveResult(name, content, metadata));
        // Mock existing page for the save operation
        mockPageManager.getPage.mockResolvedValue({
          content: '# Test Page',
          metadata: { title: 'TestPage', 'system-category': 'General', uuid: 'test-uuid' }
        });

        const response = await request(app)
          .post('/save/TestPage')
          .send({
            content: '# Updated Content',
            'system-category': 'general',
            _csrf: 'test-csrf-token'
          });

        expect(response.status).toBe(302); // Redirect after save
      });

      test('looks up the existing page with the request\'s own context (#1418)', async () => {
        // Without it an owner's sealed page looked new on every save, and the
        // slug check refused the second save.
        mockPolicyInformationPoint.currentSubject.mockResolvedValue(createUserContext());
        mockPolicyDecisionPoint.permits.mockReturnValue(true);
        mockPageManager.savePage.mockImplementation(async (name: string, content: string, metadata?: Record<string, unknown>) => doorSaveResult(name, content, metadata));
        mockPageManager.getPage.mockResolvedValue({
          content: '# Test Page',
          metadata: { title: 'TestPage', 'system-category': 'General', uuid: 'test-uuid' }
        });

        await request(app)
          .post('/save/TestPage')
          .send({ content: '# Updated Content', 'system-category': 'general', _csrf: 'test-csrf-token' });

        // Every lookup the save makes — not just one of them.
        expect(mockPageManager.getPage).toHaveBeenCalled();
        for (const call of mockPageManager.getPage.mock.calls) {
          expect(call[1]).toBe(mockUserContext);
        }
      });

      test('should return 403 for CSRF failure', async () => {
        const response = await request(app)
          .post('/save/TestPage')
          .send({ content: '# Updated Content' });

        expect(response.status).toBe(403);
      });

      test('should return 409 when rename target title is already in use (#280)', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue(createUserContext());
        mockPolicyDecisionPoint.permits.mockReturnValue(true);
        mockPageManager.getPage.mockResolvedValue({
          content: '# Old Title',
          metadata: { title: 'OldTitle', 'system-category': 'general', uuid: 'uuid-old' }
        });
        // Provider throws when the new title is already taken by another page
        mockPageManager.savePage.mockRejectedValueOnce(
          new Error('Title "Existing Title" is already in use by page uuid-other')
        );

        const response = await request(app)
          .post('/save/OldTitle')
          .send({
            content: '# Existing Title',
            title: 'Existing Title',
            'system-category': 'general',
            _csrf: 'test-csrf-token'
          });

        expect(response.status).toBe(409);
      });

      test('should return 409 when UUID is already assigned to another page (#280)', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue(createUserContext());
        mockPolicyDecisionPoint.permits.mockReturnValue(true);
        mockPageManager.getPage.mockResolvedValue({
          content: '# Page A',
          metadata: { title: 'PageA', 'system-category': 'general', uuid: 'shared-uuid' }
        });
        mockPageManager.savePage.mockRejectedValueOnce(
          new Error('UUID "shared-uuid" is already assigned to page "PageB"')
        );

        const response = await request(app)
          .post('/save/PageA')
          .send({
            content: '# Page A',
            'system-category': 'general',
            _csrf: 'test-csrf-token'
          });

        expect(response.status).toBe(409);
      });

      // #1369: the editor saves with fetch and asks for JSON, so it can show
      // the outcome in the page instead of a raw response.
      describe('when the editor asks for JSON (#1369)', () => {
        test('a save answers { ok, redirect } instead of a 302', async () => {
          mockPolicyInformationPoint.currentSubject.mockResolvedValue(createUserContext());
          mockPolicyDecisionPoint.permits.mockReturnValue(true);
          mockPageManager.savePage.mockImplementation(async (name: string, content: string, metadata?: Record<string, unknown>) => doorSaveResult(name, content, metadata));
          mockPageManager.getPage.mockResolvedValue({
            content: '# Test Page',
            metadata: { title: 'TestPage', 'system-category': 'General', uuid: 'test-uuid' }
          });

          const response = await request(app)
            .post('/save/TestPage')
            .set('Accept', 'application/json')
            .send({ content: '# Updated Content', 'system-category': 'general', _csrf: 'test-csrf-token' });

          expect(response.status).toBe(200);
          // #1815: a save that renamed nothing left no referrer unchanged.
          expect(response.body).toEqual({ ok: true, redirect: '/view/TestPage', linksNotRewritten: [] });
        });

        describe('title conflict names the page, not its id (#2371)', () => {
          const conflict = (title = 'Entero') => new PageTitleConflictError(title, '4e18f7b1-753a-4840-8d80-038709ef2f21');
          const arrange = (err: Error) => {
            mockPolicyInformationPoint.currentSubject.mockResolvedValue(createUserContext());
            mockPolicyDecisionPoint.permits.mockReturnValue(true);
            mockPageManager.getPage.mockResolvedValue({
              content: '# Old Title',
              metadata: { title: 'OldTitle', 'system-category': 'general', uuid: 'uuid-old' }
            });
            mockPageManager.savePage.mockRejectedValueOnce(err);
          };
          const save = () => request(app).post('/save/OldTitle');
          const body = { content: '# x', title: 'Entero', 'system-category': 'general', _csrf: 'test-csrf-token' };

          test('the error page gets the plain message, the page title and its link, and no id', async () => {
            arrange(conflict());
            const response = await save().send(body);
            expect(response.status).toBe(409);
            expect(lastRender?.view).toBe('error');
            expect(lastRender?.data.title).toBe('Page Conflict');
            expect(lastRender?.data.message).toBe('A page called "Entero" already exists.');
            expect(lastRender?.data.conflictingPage).toEqual({ title: 'Entero', url: '/view/Entero' });
            expect(JSON.stringify(lastRender?.data)).not.toContain('4e18f7b1');
          });

          test('the JSON reply has the same text and the link target, and no id', async () => {
            arrange(conflict());
            const response = await save().set('Accept', 'application/json').send(body);
            expect(response.status).toBe(409);
            expect(response.body).toEqual({
              ok: false,
              error: 'A page called "Entero" already exists.',
              conflictingPage: { title: 'Entero', url: '/view/Entero' }
            });
          });

          test('the link is the encoded /view/ URL of a title with special characters', async () => {
            arrange(conflict('R&D / "Plans"'));
            const response = await save().set('Accept', 'application/json').send(body);
            expect(response.body.conflictingPage.url).toBe('/view/R%26D%20%2F%20%22Plans%22');
          });

          test('the log keeps the id', async () => {
            const errorLog = vi.spyOn(logger, 'error').mockImplementation(() => logger);
            arrange(conflict());
            await save().send(body);
            const logged = errorLog.mock.calls.flat().map(String).join(' ');
            expect(logged).toContain('4e18f7b1-753a-4840-8d80-038709ef2f21');
            errorLog.mockRestore();
          });

          test('the private-store clash stays as it is and names nothing', async () => {
            arrange(new Error('A page with this title is already in use in this store'));
            const response = await save().set('Accept', 'application/json').send(body);
            expect(response.status).toBe(409);
            expect(response.body).toEqual({ ok: false, error: 'A page with this title is already in use in this store' });
          });
        });

        test('a failed save answers { ok: false, error } with its status, not an error page', async () => {
          mockPolicyInformationPoint.currentSubject.mockResolvedValue(createUserContext());
          mockPolicyDecisionPoint.permits.mockReturnValue(true);
          mockPageManager.getPage.mockResolvedValue({
            content: '# Old Title',
            metadata: { title: 'OldTitle', 'system-category': 'general', uuid: 'uuid-old' }
          });
          mockPageManager.savePage.mockRejectedValueOnce(
            new Error('Title "Existing Title" is already in use by page uuid-other')
          );

          const response = await request(app)
            .post('/save/OldTitle')
            .set('Accept', 'application/json')
            .send({ content: '# Existing Title', title: 'Existing Title', 'system-category': 'general', _csrf: 'test-csrf-token' });

          expect(response.status).toBe(409);
          expect(response.body).toEqual({ ok: false, error: 'Title "Existing Title" is already in use by page uuid-other' });
        });
      });
    });

    // #1355: tests mark the pages they create; system keywords are server-owned,
    // so this admin-only call is the only way to stamp `test-artifact`.
    describe('POST /api/page/:identifier/test-artifact', () => {
      const post = (id: string) => request(app)
        .post(`/api/page/${encodeURIComponent(id)}/test-artifact`)
        .set('x-csrf-token', 'test-csrf-token')
        .send({});

      test('an admin marks a page: system keyword added, saved through PageManager', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue(createUserContext('admin', ['admin', 'Authenticated', 'All']));
        mockPolicyDecisionPoint.permits.mockReturnValue(true);
        mockPageManager.getPage.mockResolvedValue({
          content: 'body', metadata: { title: 'NGDPBASE-test-X', uuid: 'u1', 'system-keywords': ['general'] }
        });

        const res = await post('NGDPBASE-test-X');

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true, pageName: 'NGDPBASE-test-X', changed: true, systemKeywords: ['general', 'test-artifact'] });
        const [, , metadata] = mockPageManager.savePage.mock.calls.at(-1);
        expect(metadata['system-keywords']).toEqual(['general', 'test-artifact']);
        expect(metadata.title).toBe('NGDPBASE-test-X');
      });

      test('a page already marked is left alone', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue(createUserContext('admin', ['admin', 'Authenticated', 'All']));
        mockPolicyDecisionPoint.permits.mockReturnValue(true);
        mockPageManager.getPage.mockResolvedValue({
          content: 'body', metadata: { title: 'NGDPBASE-test-Y', 'system-keywords': ['test-artifact'] }
        });
        mockPageManager.savePage.mockClear();

        const res = await post('NGDPBASE-test-Y');

        expect(res.status).toBe(200);
        expect(res.body.changed).toBe(false);
        expect(mockPageManager.savePage).not.toHaveBeenCalled();
      });

      test('a non-admin is refused before the page is even looked up', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue(createUserContext());
        mockPolicyDecisionPoint.permits.mockReturnValue(false);
        mockPageManager.getPage.mockClear();

        const res = await post('Some Page');

        expect(res.status).toBe(403);
        expect(mockPageManager.getPage).not.toHaveBeenCalled();
      });

      test('a missing page is a 404', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue(createUserContext('admin', ['admin', 'Authenticated', 'All']));
        mockPolicyDecisionPoint.permits.mockReturnValue(true);
        mockPageManager.getPage.mockResolvedValue(null);

        expect((await post('No Such Page')).status).toBe(404);
      });
    });

    // #2008: the end-of-run sweep of pages a test made — admin only, through
    // PageManager's test-artifact door, which deletes nothing without the keyword.
    describe('POST /api/admin/test-artifacts/sweep', () => {
      const sweep = () => request(app)
        .post('/api/admin/test-artifacts/sweep')
        .set('x-csrf-token', 'test-csrf-token')
        .send({});

      test('an admin sweeps: the door is asked with the request\'s own context and its answer returned', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue(createUserContext('admin', ['admin', 'Authenticated', 'All']));
        mockPolicyDecisionPoint.permits.mockReturnValue(true);
        mockPageManager.deleteTestArtifacts = vi.fn().mockResolvedValue({
          deleted: [{ title: 'NGDPBASE-test-A', uuid: 'u1' }], failed: []
        });

        const res = await sweep();

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true, deleted: [{ title: 'NGDPBASE-test-A', uuid: 'u1' }], failed: [] });
        expect(mockPageManager.deleteTestArtifacts).toHaveBeenCalledTimes(1);
        // The whole sweep: no narrowing argument.
        expect(mockPageManager.deleteTestArtifacts.mock.calls[0]).toHaveLength(1);
        // The request's own context, forwarded (never rebuilt or omitted).
        expect(mockPageManager.deleteTestArtifacts.mock.calls[0][0]).toHaveProperty('username');
      });

      test('a non-admin is refused and nothing is deleted', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue(createUserContext());
        mockPolicyDecisionPoint.permits.mockReturnValue(false);
        mockPageManager.deleteTestArtifacts = vi.fn();

        const res = await sweep();

        expect(res.status).toBe(403);
        expect(mockPageManager.deleteTestArtifacts).not.toHaveBeenCalled();
      });

      test('anonymous is refused and nothing is deleted', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue(null);
        mockPolicyDecisionPoint.permits.mockReturnValue(false);
        mockPageManager.deleteTestArtifacts = vi.fn();

        const res = await sweep();

        expect([401, 403]).toContain(res.status);
        expect(mockPageManager.deleteTestArtifacts).not.toHaveBeenCalled();
      });
    });

    describe('GET /create', () => {
      test('should return 200 for authenticated user', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue(createUserContext());
        mockPolicyDecisionPoint.permits.mockReturnValue(true);

        const response = await request(app).get('/create');
        expect(response.status).toBe(200);
      });
    });

    describe('POST /create', () => {
      test('should create page successfully', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue(createUserContext());
        mockPolicyDecisionPoint.permits.mockReturnValue(true);
        // Make sure the new page doesn't exist
        mockPageManager.getPage.mockImplementation((pageName) => {
          if (pageName === 'NewPage') return Promise.resolve(null);
          if (pageName === 'Footer' || pageName === 'LeftMenu') return Promise.resolve(null);
          return Promise.resolve({
            content: '# Test Page\nThis is a test page.',
            metadata: { title: 'TestPage' }
          });
        });

        const response = await request(app)
          .post('/create')
          .send({
            pageName: 'NewPage',
            templateName: 'basic',
            categories: ['general'],
            _csrf: 'test-csrf-token'
          });

        expect(response.status).toBe(302);
      });

      test('should return 409 when page with same name already exists (#280)', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue(createUserContext());
        mockPolicyDecisionPoint.permits.mockReturnValue(true);
        // getPage returns an existing page for the requested name
        mockPageManager.getPage.mockImplementation((pageName) => {
          if (pageName === 'Markdown Cheat Sheet') {
            return Promise.resolve({
              content: '# Markdown Cheat Sheet',
              metadata: {
                title: 'Markdown Cheat Sheet',
                uuid: '0ba6544e-ec5e-4e25-9c58-5d32a4e3d695',
                slug: 'markdown-cheat-sheet',
                'system-category': 'general'
              }
            });
          }
          return Promise.resolve(null);
        });

        const response = await request(app)
          .post('/create')
          .send({
            pageName: 'Markdown Cheat Sheet',
            templateName: 'basic',
            categories: ['general'],
            _csrf: 'test-csrf-token'
          });

        expect(response.status).toBe(409);
      });
    });

    describe('POST /delete/:page', () => {
      test('should delete page successfully', async () => {
        // Page metadata must NOT have System/Admin category for isRequiredPage() to return false
        mockPageManager.getPage.mockResolvedValue({
          content: '# Test Page\nThis is a test page.',
          metadata: { title: 'TestPage', 'system-category': 'General' }
        });
        // ACL check must pass for delete permission
        mockPolicyInformationPoint.checkPagePermissionWithContext.mockResolvedValue(true);

        // JSON request returns JSON response
        const response = await request(app)
          .post('/delete/TestPage')
          .set('Accept', 'application/json')
          .send({ _csrf: 'test-csrf-token' });

        expect(response.status).toBe(200);
        expect(response.body.success).toBe(true);
        expect(response.body.redirect).toBe('/');
      });

      test('should prevent deletion of a shipped page the page door refuses', async () => {
        // #2255: a shipped page is decided by its system-category's policies, through the page door
        mockPageManager.getPageMetadata.mockResolvedValue({
          title: 'TestPage',
          uuid: 'shipped-uuid',
          'system-category': 'system'
        });
        mockPageManager.isShippedPageCopy = vi.fn().mockResolvedValueOnce(true);
        mockPageManager.getPage.mockResolvedValue({
          content: '# Test Page\nThis is a test page.',
          metadata: { title: 'TestPage', 'system-category': 'system' }
        });
        // The page door refuses: no policy grants pushed-pages-delete to this user.
        mockPolicyInformationPoint.checkPagePermissionWithContext.mockResolvedValue(false);

        const response = await request(app)
          .post('/delete/TestPage')
          .send({ _csrf: 'test-csrf-token' });

        expect(response.status).toBe(403);
      });
    });

    describe('GET /search', () => {
      test('should return 200 for search page', async () => {
        const response = await request(app).get('/search?q=test');
        expect(response.status).toBe(200);
      });
    });

    describe('GET /login', () => {
      test('should redirect authenticated user away from login page', async () => {
        // loginPage checks req.userContext.isAuthenticated and redirects if true
        // Default test middleware sets isAuthenticated=true
        const response = await request(app).get('/login');
        expect(response.status).toBe(302); // Redirects authenticated users away
      });
    });

    describe('POST /login', () => {
      test('should process login successfully', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue({ username: 'testuser' });

        const response = await request(app)
          .post('/login')
          .send({
            username: 'testuser',
            password: 'password',
            _csrf: 'test-csrf-token'
          });

        expect(response.status).toBe(302);
      });
    });

    describe('GET /logout', () => {
      test('#1631: never signs out; a visitor with no signed-in session is sent home', async () => {
        // A GET only asks (confirmLogout); signing out is the CSRF-checked POST below.
        const response = await request(app).get('/logout');

        expect(response.status).toBe(302);
        expect(response.headers.location).toBe('/');
      });
    });

    describe('POST /logout', () => {
      test('should destroy session and redirect to home', async () => {
        // processLogout calls req.session.destroy() and redirects to /
        const response = await request(app)
          .post('/logout')
          .send({ _csrf: 'test-csrf-token' });

        expect(response.status).toBe(302);
        expect(response.headers.location).toBe('/');
      });
    });

    describe('GET /register', () => {
      test('should return 200 for register page', async () => {
        const response = await request(app).get('/register');
        expect(response.status).toBe(200);
      });
    });

    describe('POST /register', () => {
      test('should register user successfully', async () => {
        mockUserManager.createUser.mockResolvedValue(true);

        const response = await request(app)
          .post('/register')
          .send({
            username: 'newuser',
            email: 'newuser@example.com',
            password: 'password',
            _csrf: 'test-csrf-token'
          });

        expect(response.status).toBe(302);
      });
    });

    describe('GET /profile', () => {
      test('should return 200 for authenticated user', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue({ username: 'testuser' });
        mockUserManager.getUser.mockResolvedValue({
          username: 'testuser',
          email: 'test@example.com',
          displayName: 'Test User',
          preferences: {}
        });

        const response = await request(app).get('/profile');
        expect(response.status).toBe(200);
      });
    });

    describe('POST /profile', () => {
      test('should update profile successfully', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue({ username: 'testuser' });
        mockUserManager.updateUser.mockResolvedValue(true);

        const response = await request(app)
          .post('/profile')
          .send({
            displayName: 'Test User',
            email: 'test@example.com',
            _csrf: 'test-csrf-token'
          });

        expect(response.status).toBe(302);
      });
    });

    describe('POST /preferences', () => {
      test('should update preferences successfully', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue({ username: 'testuser' });

        const response = await request(app)
          .post('/preferences')
          .send({
            theme: 'dark',
            _csrf: 'test-csrf-token'
          });

        expect(response.status).toBe(302);
      });
    });

    describe('GET /user-info', () => {
      test('should return user info', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue({
          username: 'testuser',
          displayName: 'Test User'
        });

        const response = await request(app).get('/user-info');
        expect(response.status).toBe(200);
      });
    });
  });

  describe('Admin Routes', () => {
    beforeEach(() => {
      // Set up admin user for all admin tests
      mockPolicyInformationPoint.currentSubject.mockResolvedValue({
        username: 'admin',
        displayName: 'Admin User',
        email: 'admin@example.com',
        isExternal: false,
        createdAt: new Date('2023-01-01'),
        lastLogin: new Date('2024-01-01'),
        isAuthenticated: true,
        isAdmin: true,
        roles: ['admin']
      });
      mockPolicyDecisionPoint.permits.mockReturnValue(true);
    });

    describe('GET /admin', () => {
      test('should return 200 for admin user', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue({
          username: 'admin',
          displayName: 'Admin User',
          email: 'admin@example.com',
          isExternal: false,
          createdAt: new Date('2023-01-01'),
          lastLogin: new Date('2024-01-01'),
          isAuthenticated: true,
          isAdmin: true,
          roles: ['admin']
        });
        mockPolicyDecisionPoint.permits.mockReturnValue(true);
        mockPageManager.getPageNames.mockResolvedValue(['Welcome']);
        mockPageManager.isRequiredPage.mockResolvedValue(true);

        const response = await request(app).get('/admin');
        expect(response.status).toBe(200);
      });

      test('should return 403 for non-admin user', async () => {
        // #1198: the dashboard asks admin-read of policy, like every other
        // admin surface. It used to ask `view` on a fake page, which global
        // policy granted to anyone, behind an isAuthenticated pre-check.
        mockPolicyDecisionPoint.permits.mockReturnValue(false);

        const response = await request(app).get('/admin');
        expect(response.status).toBe(403);
      });
    });

    describe('POST /admin/maintenance/toggle', () => {
      test('should toggle maintenance mode for admin', async () => {
        const response = await request(app)
          .post('/admin/maintenance/toggle')
          .send({ _csrf: 'test-csrf-token' });

        expect(response.status).toBe(302);
      });
    });

    describe('GET /admin/users', () => {
      test('should return user list for admin', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue({ 
          username: 'admin',
          displayName: 'Admin User',
          email: 'admin@example.com',
          roles: ['admin']
        });
        mockPolicyDecisionPoint.permits.mockReturnValue(true);
        mockUserManager.getUsers.mockReturnValue([]);

        const response = await request(app).get('/admin/users');
        expect(response.status).toBe(200);
      });
    });

    describe('POST /admin/users', () => {
      test('should create user for admin', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue({ 
          username: 'admin',
          displayName: 'Admin User',
          email: 'admin@example.com',
          roles: ['admin']
        });
        mockPolicyDecisionPoint.permits.mockReturnValue(true);
        mockUserManager.createUser.mockResolvedValue(true);

        const response = await request(app)
          .post('/admin/users')
          .send({
            username: 'newuser',
            email: 'newuser@example.com',
            password: 'password',
            _csrf: 'test-csrf-token'
          });

        expect(response.status).toBe(302);
      });
    });

    describe('PUT /admin/users/:username', () => {
      test('should update user for admin', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue({ 
          username: 'admin',
          displayName: 'Admin User',
          email: 'admin@example.com'
        });
        mockPolicyDecisionPoint.permits.mockReturnValue(true);
        mockUserManager.updateUser.mockResolvedValue(true);

        const response = await request(app)
          .put('/admin/users/testuser')
          .send({
            displayName: 'Updated Name',
            _csrf: 'test-csrf-token'
          });

        expect(response.status).toBe(200);
      });
    });

    describe('DELETE /admin/users/:username', () => {
      test('should delete user for admin', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue({ 
          username: 'admin',
          displayName: 'Admin User',
          email: 'admin@example.com'
        });
        mockPolicyDecisionPoint.permits.mockReturnValue(true);
        mockUserManager.deleteUser.mockResolvedValue(true);

        const response = await request(app)
          .delete('/admin/users/testuser')
          .send({ _csrf: 'test-csrf-token' });

        expect(response.status).toBe(200);
      });
    });

    describe('GET /admin/roles', () => {
      test('should return role list for admin', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue({
          username: 'admin',
          displayName: 'Admin User',
          email: 'admin@example.com',
          isExternal: false,
          createdAt: new Date('2023-01-01'),
          lastLogin: new Date('2024-01-01'),
          isAuthenticated: true,
          isAdmin: true,
          roles: ['admin']
        });
        const response = await request(app).get('/admin/roles');
        expect(response.status).toBe(200);
      });
    });

    describe('GET /admin/notifications', () => {
      test('should return notifications for admin', async () => {
        // Ensure clean config state
        mockEngine.config = {
          features: {
            maintenance: { enabled: false, allowAdmins: true }
          }
        };
        
        // Reset notification manager mocks
        mockNotificationManager.getAllNotifications.mockReturnValue([]);
        mockNotificationManager.getStats.mockReturnValue({ total: 0, active: 0, expired: 0, byType: {}, byLevel: {} });
        
        mockPolicyInformationPoint.currentSubject.mockResolvedValue({
          username: 'admin',
          displayName: 'Admin User',
          email: 'admin@example.com',
          isExternal: false,
          createdAt: new Date('2023-01-01'),
          lastLogin: new Date('2024-01-01'),
          isAuthenticated: true,
          isAdmin: true,
          roles: ['admin']
        });
        mockPolicyDecisionPoint.permits.mockReturnValue(true);

        const response = await request(app).get('/admin/notifications');
        expect(response.status).toBe(200);
      });
    });

    describe('POST /admin/notifications/:id/dismiss', () => {
      test('should dismiss notification for admin', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue({ 
          username: 'admin',
          displayName: 'Admin User',
          email: 'admin@example.com'
        });
        mockPolicyDecisionPoint.permits.mockReturnValue(true);

        const mockNotificationManager = mockEngine.getManager('NotificationManager');
        mockNotificationManager.dismissNotification.mockResolvedValue(true);

        const response = await request(app)
          .post('/admin/notifications/123/dismiss')
          .send({ _csrf: 'test-csrf-token' });

        expect(response.status).toBe(302);
      });
    });

    describe('POST /admin/notifications/clear-all', () => {
      test('should clear all notifications for admin', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue({ 
          username: 'admin',
          displayName: 'Admin User',
          email: 'admin@example.com'
        });
        mockPolicyDecisionPoint.permits.mockReturnValue(true);

        const response = await request(app)
          .post('/admin/notifications/clear-all')
          .send({ _csrf: 'test-csrf-token' });

        expect(response.status).toBe(302);
      });
    });

    describe('GET /schema/person/:identifier', () => {
      test('should return person schema for admin', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue({ 
          username: 'admin',
          displayName: 'Admin User',
          email: 'admin@example.com'
        });
        mockPolicyDecisionPoint.permits.mockReturnValue(true);

        const mockSchemaManager = mockEngine.getManager('SchemaManager');
        mockSchemaManager.getPerson.mockResolvedValue({
          name: 'John Doe',
          jobTitle: 'Developer'
        });

        const response = await request(app).get('/schema/person/johndoe');
        expect(response.status).toBe(200);
      });

      test('should return 404 for non-existent person', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue({ 
          username: 'admin',
          displayName: 'Admin User',
          email: 'admin@example.com'
        });
        mockPolicyDecisionPoint.permits.mockReturnValue(true);

        const mockSchemaManager = mockEngine.getManager('SchemaManager');
        mockSchemaManager.getPerson.mockResolvedValue(null);

        const response = await request(app).get('/schema/person/nonexistent');
        expect(response.status).toBe(404);
      });
    });

    describe('GET /schema/organization/:identifier', () => {
      test('should return organization schema for admin', async () => {
        mockPolicyInformationPoint.currentSubject.mockResolvedValue({
          username: 'admin',
          displayName: 'Admin User',
          email: 'admin@example.com'
        });
        mockPolicyDecisionPoint.permits.mockReturnValue(true);

        // #624: org records resolve through OrganizationManager.list() now;
        // the route's findOrganizationByName helper iterates list and matches
        // by lowercased `name`.
        const mockOrganizationManager = mockEngine.getManager('OrganizationManager');
        mockOrganizationManager.list.mockResolvedValue([{
          '@id': 'https://example.com',
          name: 'Test Company',
          url: 'https://example.com'
        }]);

        const response = await request(app).get('/schema/organization/test%20company');
        expect(response.status).toBe(200);
      });
    });
  });

  describe('Error Handling', () => {
    test('should return 404 for unknown routes', async () => {
      const response = await request(app).get('/unknown-route');
      expect(response.status).toBe(404);
    });

    test('should handle server errors gracefully', async () => {
      // profilePage calls userManager.getUser() which should throw
      mockUserManager.getUser.mockRejectedValue(new Error('Database connection failed'));

      const response = await request(app).get('/profile');
      expect(response.status).toBe(500);
    });
  });

  describe('CSRF Protection', () => {
    test('should reject POST requests without CSRF token', async () => {
      const response = await request(app)
        .post('/login')
        .send({ username: 'test', password: 'pass' });

      expect(response.status).toBe(403);
    });

    test('should reject POST requests with invalid CSRF token', async () => {
      const response = await request(app)
        .post('/login')
        .send({
          username: 'test',
          password: 'pass',
          _csrf: 'invalid-token'
        });

      expect(response.status).toBe(403);
    });
  });

  describe('Authentication Checks', () => {
    test('should redirect unauthenticated users to login for protected routes', async () => {
      // Set mockUserContext to unauthenticated state - the middleware reads this on each request
      mockUserContext = ANONYMOUS_SUBJECT; // #1399: an anonymous caller is a real principal
      mockPolicyDecisionPoint.permits.mockResolvedValue(false); // ...refused by POLICY, not by a missing user

      const response = await request(app).get('/profile');
      expect(response.status).toBe(302); // Should redirect to login
    });

    test('should allow anonymous access to public routes', async () => {
      mockPolicyInformationPoint.currentSubject.mockResolvedValue(null);
      mockPageManager.getPage.mockResolvedValue({
        content: '# Public Page',
        metadata: { title: 'PublicPage' }
      });

      const response = await request(app).get('/view/PublicPage');
      expect(response.status).toBe(200);
    });
  });
});