/**
 * PageManager Tests
 *
 * PageManager is a thin proxy that delegates all operations to a provider.
 * These tests verify the proxy behavior, not the provider logic itself.
 * Provider logic is tested in provider-specific test files.
 */

import PageManager from '../PageManager';
import { TEST_ACTOR, actor } from '../../test-support/actors';
import { ANONYMOUS_SUBJECT } from '../UserManager';
import type { WikiEngine } from '../../types/WikiEngine';
import { withWriteDoorAllowing } from '../../__tests__/__fixtures__/pageWriteDoor';
import { PageTitleConflictError, pageTitleConflictLink, pageTitleConflictText } from '../../utils/pageTitleConflict';
import { CORE_PAGE_PROVIDER_KEY } from '../../context/corePageProviderKey';
import logger from '../../utils/logger';

// Mock ConfigurationManager
const mockConfigurationManager = {
  getProperty: vi.fn((key, defaultValue) => {
    const config = {
      'ngdpbase.page.enabled': true,
      'ngdpbase.page.provider.default': 'filesystemprovider',
      'ngdpbase.page.provider': 'filesystemprovider',
      'ngdpbase.directories.pages': './pages',
      'ngdpbase.directories.required-pages': './required-pages'
    };
    return config[key] !== undefined ? config[key] : defaultValue;
  })
};

// Mock engine; #1815: the write door's deciders allow, these tests are not about who may write
const mockEngine = {
  getManager: vi.fn(withWriteDoorAllowing((name) => {
    if (name === 'ConfigurationManager') return mockConfigurationManager;
    return null;
  })),
  getConfig: vi.fn(() => ({ get: vi.fn() }))
};

describe('PageManager', () => {
  let pageManager;

  beforeEach(async () => {
    vi.clearAllMocks();

    // Reset mock implementation to default behavior
    mockConfigurationManager.getProperty.mockImplementation((key, defaultValue) => {
      const config = {
        'ngdpbase.page.enabled': true,
        'ngdpbase.page.provider.default': 'filesystemprovider',
        'ngdpbase.page.provider': 'filesystemprovider',
        'ngdpbase.directories.pages': './pages',
        'ngdpbase.directories.required-pages': './required-pages'
      };
      return config[key] !== undefined ? config[key] : defaultValue;
    });

    pageManager = new PageManager(mockEngine);
    await pageManager.initialize();
  });

  afterEach(async () => {
    if (pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY)) {
      await pageManager.shutdown();
    }
  });

  describe('Initialization', () => {
    test('should require ConfigurationManager', async () => {
      const engineWithoutConfig = { getManager: vi.fn(() => null) };
      const manager = new PageManager(engineWithoutConfig);

      await expect(manager.initialize()).rejects.toThrow('PageManager requires ConfigurationManager');
    });

    test('should initialize provider', async () => {
      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY)).toBeTruthy();
      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).initialized).toBe(true);
    });

    test('should get configuration from ConfigurationManager', async () => {
      expect(mockConfigurationManager.getProperty).toHaveBeenCalledWith('ngdpbase.page.enabled', true);
      expect(mockConfigurationManager.getProperty).toHaveBeenCalledWith('ngdpbase.page.provider', expect.any(String));
    });

    test('should handle disabled page storage', async () => {
      mockConfigurationManager.getProperty.mockImplementation((key, defaultValue) => {
        if (key === 'ngdpbase.page.enabled') return false;
        return defaultValue;
      });

      const disabledManager = new PageManager(mockEngine);
      await disabledManager.initialize();

      expect(disabledManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY)).toBeNull();
    });
  });

  describe('getCurrentPageProvider()', () => {
    test('should return the provider instance', () => {
      const provider = pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY);
      expect(provider).toBe(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY));
      expect(provider).toBeTruthy();
    });

    test('should return provider with correct interface', () => {
      const provider = pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY);
      expect(provider.getProviderInfo).toBeDefined();
      expect(typeof provider.getProviderInfo).toBe('function');
    });

    // #2739: an add-on holds this same PageManager through engine.getManager.
    test('returns null without the core key', () => {
      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY)).toBeTruthy();
      expect(pageManager.getCurrentPageProvider()).toBeNull();
    });

    test('returns null for a key of the same shape or a copy of the core key', () => {
      expect(pageManager.getCurrentPageProvider({ purpose: CORE_PAGE_PROVIDER_KEY.purpose })).toBeNull();
      expect(pageManager.getCurrentPageProvider(Object.freeze({ ...CORE_PAGE_PROVIDER_KEY }))).toBeNull();
      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY.purpose)).toBeNull();
    });

    test('returns null when called through a computed name', () => {
      expect(pageManager['getCurrent' + 'PageProvider']()).toBeNull();
    });

    test('logs the refusal under a stable message', () => {
      const warn = vi.spyOn(logger, 'warn');
      pageManager.getCurrentPageProvider();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('[PageManager] getCurrentPageProvider refused: caller has no core key (#2739)'));
      warn.mockRestore();
    });
  });

  describe('Proxy Methods', () => {
    test('getPage() should delegate to provider', async () => {
      const mockPage = { title: 'Test', content: '# Test' };
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).getPage = vi.fn().mockResolvedValue(mockPage);

      const result = await pageManager.getPage('Test', TEST_ACTOR);

      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).getPage).toHaveBeenCalledWith('Test', TEST_ACTOR);
      expect(result).toBe(mockPage);
    });

    test('getPageContent() should delegate to provider', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).getPageContent = vi.fn().mockResolvedValue('# Content');

      const result = await pageManager.getPageContent('Test', TEST_ACTOR);

      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).getPageContent).toHaveBeenCalledWith('Test', TEST_ACTOR);
      expect(result).toBe('# Content');
    });

    test('getPageMetadata() should delegate to provider', async () => {
      const mockMetadata = { title: 'Test', uuid: '123' };
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).getPageMetadata = vi.fn().mockResolvedValue(mockMetadata);

      const result = await pageManager.getPageMetadata('Test', TEST_ACTOR);

      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).getPageMetadata).toHaveBeenCalledWith('Test', TEST_ACTOR);
      expect(result).toBe(mockMetadata);
    });

    test('savePage() should delegate to provider', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage = vi.fn(async (name: string) => ({ name, uuid: 'uuid-1' }));

      await pageManager.savePage('Test', '# Content', { category: 'General' }, TEST_ACTOR);

      // #1462 slice 2: one door — the save also stamps who wrote it.
      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage).toHaveBeenCalledWith(
        'Test',
        '# Content',
        { category: 'General', author: TEST_ACTOR.username, editor: TEST_ACTOR.username },
        TEST_ACTOR
      );
    });

    test('deletePage() should delegate to provider', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).deletePage = vi.fn().mockResolvedValue(undefined);
      // #1815: delete decides on the page it finds, so the page is there.
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).getPage = vi.fn().mockResolvedValue({ uuid: 'uuid-1', content: 'x', metadata: { title: 'Test' } });

      await pageManager.deletePage('Test', TEST_ACTOR);

      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).deletePage).toHaveBeenCalledWith('Test', TEST_ACTOR);
    });

    test('pageExists() should delegate to provider', () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).pageExists = vi.fn().mockReturnValue(true);

      const result = pageManager.pageExists('Test', TEST_ACTOR);

      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).pageExists).toHaveBeenCalledWith('Test', TEST_ACTOR);
      expect(result).toBe(true);
    });

    test('getAllPages() should delegate to provider', async () => {
      const mockPages = [{ title: 'Page1' }, { title: 'Page2' }];
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).getAllPages = vi.fn().mockResolvedValue(mockPages);

      const result = await pageManager.getAllPages();

      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).getAllPages).toHaveBeenCalled();
      expect(result).toBe(mockPages);
    });

    test('refreshPageList() should delegate to provider', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).refreshPageList = vi.fn().mockResolvedValue(undefined);

      await pageManager.refreshPageList();

      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).refreshPageList).toHaveBeenCalled();
    });
  });

  describe('The page door (#1462)', () => {
    test('savePage() should require an ActorContext', async () => {
      await expect(pageManager.savePage('Test Page', 'body', {}, null)).rejects.toThrow(
        'PageManager.savePage requires an ActorContext'
      );
    });

    test('savePage() stamps author and editor from the acting context', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage = vi.fn(async (name: string) => ({ name, uuid: 'uuid-1' }));

      await pageManager.savePage('Test Page', '# Test Content', { category: 'General' }, { username: 'testuser' });

      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage).toHaveBeenCalledWith(
        'Test Page',
        '# Test Content',
        {
          category: 'General',
          author: 'testuser',
          editor: 'testuser'
        },
        // #1179: the save acts as the request's subject.
        expect.objectContaining({ username: 'testuser' })
      );
    });

    test('savePage() names the anonymous subject when that is who acted', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage = vi.fn(async (name: string) => ({ name, uuid: 'uuid-1' }));

      await pageManager.savePage('Test Page', '# Test Content', {}, ANONYMOUS_SUBJECT);

      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage).toHaveBeenCalledWith(
        'Test Page',
        '# Test Content',
        { author: ANONYMOUS_SUBJECT.username, editor: ANONYMOUS_SUBJECT.username },
        // #1462 slice 2: the subject the caller named, never one invented here.
        ANONYMOUS_SUBJECT
      );
    });

    // #1354: `editor` is who made this version, from the save's context.
    test('savePage() records the signed-in user as editor, not the stored editor (#1354)', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage = vi.fn(async (name: string) => ({ name, uuid: 'uuid-1' }));
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).getPage = vi.fn().mockResolvedValue({
        content: 'old', metadata: { title: 'Cell', author: 'jim', editor: 'system' }
      });

      // The save route carries the stored frontmatter forward, editor included.
      await pageManager.savePage('Cell', 'new', { title: 'Cell', editor: 'system' }, { username: 'alice' });

      const saved = pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage.mock.calls[0][2];
      expect(saved.editor).toBe('alice');
      expect(saved.author).toBe('jim');
    });

    test('savePage() never makes the editor the author of a page that has none (#1354)', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage = vi.fn(async (name: string) => ({ name, uuid: 'uuid-1' }));
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).getPage = vi.fn().mockResolvedValue({
        content: 'old', metadata: { title: 'Year 1925' }
      });

      await pageManager.savePage('Year 1925', 'new', { title: 'Year 1925', author: 'alice' }, { username: 'alice' });

      const saved = pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage.mock.calls[0][2];
      expect(saved).not.toHaveProperty('author');
      expect(saved.editor).toBe('alice');
    });

    test('savePage() takes the editor from a system job\'s own context (#1354)', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage = vi.fn(async (name: string) => ({ name, uuid: 'uuid-1' }));

      // A context-free system write is a JobContext: it names its principal,
      // so the editor comes from it rather than from the caller's metadata.
      const job = { username: 'system', origin: 'boot', requestedAt: new Date().toISOString(), reason: 'migration' };
      await pageManager.savePage('Migrated', 'x', { editor: 'somebody-else' }, job);

      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage.mock.calls[0][2].editor).toBe('system');
    });

    // ---------------------------------------------------------------------
    // #639 Slice B: privacy normalization on save
    // ---------------------------------------------------------------------

    test('savePage() — top-level private:true → emits private:true only (#802 Slice 4: system-location retired)', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage = vi.fn(async (name: string) => ({ name, uuid: 'uuid-1' }));
      mockConfigurationManager.getProperty.mockImplementation((key, dv) => {
        if (key === 'ngdpbase.user-keywords') return { private: { storageLocation: 'private' } };
        if (key === 'ngdpbase.system-category') return {};
        return dv;
      });

      // #1815: a save into alice's vault is alice's own, signed in.
      await pageManager.savePage('Secret', 'body', { private: true }, { username: 'alice', isAuthenticated: true });

      const saved = pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage.mock.calls[0][2];
      expect(saved.private).toBe(true);
      // #802 Slice 4: PageManager no longer mirrors private:true to the
      // legacy system-location storage hint. Providers route off
      // `metadata.private` directly.
      expect(saved['system-location']).toBeUndefined();
    });

    test('savePage() — stray user-keywords:[private] is stripped defensively but no longer triggers privacy (#639 Slice E)', async () => {
      // Slice E removed the back-compat that treated 'private' in user-keywords
      // as a privacy signal. The defensive strip remains — if external authoring
      // tools or hand-edits introduce a stray 'private' it gets cleaned out on
      // save. But it does NOT make the page private; only the top-level
      // `private: true` field does.
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage = vi.fn(async (name: string) => ({ name, uuid: 'uuid-1' }));

      await pageManager.savePage('P', 'body', { 'user-keywords': ['private', 'notes'] }, { username: 'alice' });

      const saved = pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage.mock.calls[0][2];
      expect(saved.private).toBeUndefined();          // not promoted to private
      expect(saved['system-location']).toBeUndefined();
      expect(saved['user-keywords']).toEqual(['notes']); // 'private' stripped defensively
    });

    test('savePage() — both signals present → strips keyword, keeps top-level', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage = vi.fn(async (name: string) => ({ name, uuid: 'uuid-1' }));
      mockConfigurationManager.getProperty.mockImplementation((key, dv) => {
        if (key === 'ngdpbase.user-keywords') return { private: { storageLocation: 'private' } };
        if (key === 'ngdpbase.system-category') return {};
        return dv;
      });

      await pageManager.savePage('P', 'body', {
        private: true,
        'user-keywords': ['private', 'notes']
        // #1815: a save into alice's vault is alice's own, signed in.
      }, { username: 'alice', isAuthenticated: true });

      const saved = pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage.mock.calls[0][2];
      expect(saved.private).toBe(true);
      expect(saved['user-keywords']).toEqual(['notes']);
    });

    test('savePage() — non-private save does NOT add private or system-location', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage = vi.fn(async (name: string) => ({ name, uuid: 'uuid-1' }));

      await pageManager.savePage('Public', 'body', { 'user-keywords': ['notes'] }, { username: 'alice' });

      const saved = pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage.mock.calls[0][2];
      expect(saved.private).toBeUndefined();
      expect(saved['system-location']).toBeUndefined();
      expect(saved['user-keywords']).toEqual(['notes']); // unchanged
    });

    test('savePage() — incoming private:false reaches the provider as the move-out signal, adding nothing else (#1456)', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage = vi.fn(async (name: string) => ({ name, uuid: 'uuid-1' }));

      await pageManager.savePage('P', 'body', { private: false }, { username: 'alice' });

      // An unticked Private box on a private page moves it out of its store,
      // so the provider must see the explicit false (it strips `private` from
      // a public page's frontmatter itself — FileSystemProvider-privateStore).
      const saved = pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage.mock.calls[0][2];
      expect(saved.private).toBe(false);
      expect(saved['system-location']).toBeUndefined();
      expect(saved['user-keywords'] ?? []).not.toContain('private');
    });

    test('savePage() — leaves user-keywords untouched when no `private` to strip', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage = vi.fn(async (name: string) => ({ name, uuid: 'uuid-1' }));

      await pageManager.savePage('P', 'body', { 'user-keywords': ['notes', 'wip'] }, { username: 'alice' });

      const saved = pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage.mock.calls[0][2];
      expect(saved['user-keywords']).toEqual(['notes', 'wip']);
    });

    // ---------------------------------------------------------------------
    // #893 (Slice 1 of #869): vocabulary-bucket normalization on save
    // ---------------------------------------------------------------------

    test('savePage() — lifecycle keyword in user-keywords becomes status field (#893)', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage = vi.fn(async (name: string) => ({ name, uuid: 'uuid-1' }));
      await pageManager.savePage('P', 'body', { 'user-keywords': ['draft', 'travel'] }, { username: 'alice' });

      const saved = pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage.mock.calls[0][2];
      expect(saved.status).toBe('draft');
      expect(saved['user-keywords']).toEqual(['travel']);
    });

    test('savePage() — highest lifecycle state wins across both keyword arrays (#893)', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage = vi.fn(async (name: string) => ({ name, uuid: 'uuid-1' }));
      await pageManager.savePage('P', 'body', {
        'user-keywords': ['draft'],
        'system-keywords': ['review', 'general']
      }, { username: 'alice' });

      const saved = pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage.mock.calls[0][2];
      expect(saved.status).toBe('review');
      expect(saved['user-keywords']).toEqual([]);
      expect(saved['system-keywords']).toEqual(['general']);
    });

    test('savePage() — explicit status wins over keyword-derived lifecycle (#893)', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage = vi.fn(async (name: string) => ({ name, uuid: 'uuid-1' }));
      await pageManager.savePage('P', 'body', {
        status: 'review',
        'user-keywords': ['published']
      }, { username: 'alice' });

      const saved = pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage.mock.calls[0][2];
      expect(saved.status).toBe('review');
      expect(saved['user-keywords']).toEqual([]);
    });

    test('savePage() — capture moves user-keywords → system-keywords (#893)', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage = vi.fn(async (name: string) => ({ name, uuid: 'uuid-1' }));
      await pageManager.savePage('P', 'body', { 'user-keywords': ['capture', 'travel'] }, { username: 'alice' });

      const saved = pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage.mock.calls[0][2];
      expect(saved['user-keywords']).toEqual(['travel']);
      expect(saved['system-keywords']).toEqual(['capture']);
      expect(saved.status).toBeUndefined();
    });

    test('savePage() — capture does not duplicate in system-keywords (#893)', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage = vi.fn(async (name: string) => ({ name, uuid: 'uuid-1' }));
      await pageManager.savePage('P', 'body', {
        'user-keywords': ['capture'],
        'system-keywords': ['capture']
      }, { username: 'alice' });

      const saved = pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage.mock.calls[0][2];
      expect(saved['system-keywords']).toEqual(['capture']);
      expect(saved['user-keywords']).toEqual([]);
    });

    test('savePage() — explicit default status (published) maps to absence (#893)', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage = vi.fn(async (name: string) => ({ name, uuid: 'uuid-1' }));
      await pageManager.savePage('P', 'body', { status: 'published', 'user-keywords': ['travel'] }, { username: 'alice' });

      const saved = pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage.mock.calls[0][2];
      expect(saved.status).toBeUndefined();
      expect(saved['user-keywords']).toEqual(['travel']);
    });

    test('savePage() — status catalog is config-driven: custom order wins (#893)', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage = vi.fn(async (name: string) => ({ name, uuid: 'uuid-1' }));
      mockConfigurationManager.getProperty.mockImplementation((key, dv) => {
        if (key === 'ngdpbase.status') {
          return {
            idea: { label: 'idea', order: 1, enabled: true },
            final: { label: 'final', order: 2, default: true, enabled: true }
          };
        }
        if (key === 'ngdpbase.system-category') return {};
        return dv;
      });
      await pageManager.savePage('P', 'body', { 'user-keywords': ['idea', 'travel'] }, { username: 'alice' });

      const saved = pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage.mock.calls[0][2];
      expect(saved.status).toBe('idea');
      expect(saved['user-keywords']).toEqual(['travel']);
      // 'draft' is NOT in the custom catalog — stays an ordinary keyword
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage.mockClear();
      await pageManager.savePage('P', 'body', { 'user-keywords': ['draft'] }, { username: 'alice' });
      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage.mock.calls[0][2]['user-keywords']).toEqual(['draft']);
    });

    test('savePage() — clean vocabulary passes through untouched (#893)', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage = vi.fn(async (name: string) => ({ name, uuid: 'uuid-1' }));
      await pageManager.savePage('P', 'body', {
        status: 'draft',
        'user-keywords': ['travel'],
        'system-keywords': ['general']
      }, { username: 'alice' });

      const saved = pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage.mock.calls[0][2];
      expect(saved.status).toBe('draft');
      expect(saved['user-keywords']).toEqual(['travel']);
      expect(saved['system-keywords']).toEqual(['general']);
    });

    // #1462 slice 3: one delete door, and the context is mandatory on it.
    test('deletePage() should require an ActorContext', async () => {
      await expect(pageManager.deletePage('Test Page', null)).rejects.toThrow(
        'PageManager.deletePage requires an ActorContext'
      );
    });

    test('deletePage() deletes as the subject it was given', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).deletePage = vi.fn().mockResolvedValue(undefined);
      // #1815: delete decides on the page it finds, so the page is there.
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).getPage = vi.fn().mockResolvedValue({ uuid: 'uuid-1', content: 'x', metadata: { title: 'Test Page' } });

      await pageManager.deletePage('Test Page', { username: 'testuser' });

      // #947: the acting user is passed through so the tombstone records who deleted it
      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).deletePage).toHaveBeenCalledWith(
        'Test Page',
        // #1179: the context names the deleter on the tombstone.
        expect.objectContaining({ username: 'testuser' })
      );
    });
  });

  describe('Backup and Restore', () => {
    test('backup() should delegate to provider and wrap result', async () => {
      const providerBackup = { pages: [{ title: 'Test' }] };
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).backup = vi.fn().mockResolvedValue(providerBackup);

      const result = await pageManager.backup();

      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).backup).toHaveBeenCalled();
      expect(result.managerName).toBe('PageManager');
      expect(result.timestamp).toBeTruthy();
      expect(result.providerBackup).toBe(providerBackup);
    });

    test('restore() should extract provider backup and delegate', async () => {
      const providerBackup = { pages: [{ title: 'Test' }] };
      const managerBackup = {
        managerName: 'PageManager',
        timestamp: new Date().toISOString(),
        providerBackup: providerBackup
      };

      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).restore = vi.fn().mockResolvedValue(undefined);

      await pageManager.restore(managerBackup);

      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).restore).toHaveBeenCalledWith(providerBackup);
    });

    test('backup() should return null providerBackup if provider lacks backup method', async () => {
      // Remove backup method from provider
      delete pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).backup;

      // Should return result with null providerBackup when provider lacks backup method
      const result = await pageManager.backup();
      expect(result.managerName).toBe('PageManager');
      expect(result.providerBackup).toBeNull();
    });
  });

  describe('shutdown()', () => {
    test('should call provider shutdown', async () => {
      // Mock shutdown method
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).shutdown = vi.fn().mockResolvedValue(undefined);

      await pageManager.shutdown();

      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).shutdown).toHaveBeenCalled();
    });

    test('should handle provider without shutdown method', async () => {
      // Remove shutdown method
      delete pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).shutdown;

      // Should still work (provider.shutdown() will be undefined)
      await expect(pageManager.shutdown()).resolves.not.toThrow();
    });
  });

  describe('getPageUUID()', () => {
    test('should delegate to provider', () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).getPageUUID = vi.fn().mockReturnValue('test-uuid-001');

      const result = pageManager.getPageUUID('My Page', TEST_ACTOR);

      // #1418: the caller's context reaches the provider — a sealed page resolves only through it.
      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).getPageUUID).toHaveBeenCalledWith('My Page', TEST_ACTOR);
      expect(result).toBe('test-uuid-001');
    });

    test('should return null when provider returns null', () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).getPageUUID = vi.fn().mockReturnValue(null);

      expect(pageManager.getPageUUID('unknown', TEST_ACTOR)).toBeNull();
    });
  });

  describe('isSharedIndexable() (#1419)', () => {
    test('asks the provider as the anonymous subject — stated, not a default', () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).pageExists = vi.fn().mockReturnValue(false);

      expect(pageManager.isSharedIndexable('Sealed Diary')).toBe(false);
      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).pageExists).toHaveBeenCalledWith('Sealed Diary', ANONYMOUS_SUBJECT);
    });
  });

  describe('invalidatePageCache() — content cache, then the page-data version (#1751)', () => {
    test('evicts the provider content cache and bumps PageManager, so every cached render re-renders', () => {
      const bump = vi.fn().mockResolvedValue('v2');
      mockEngine.getManager.mockImplementation((name) => {
        if (name === 'ConfigurationManager') return mockConfigurationManager;
        if (name === 'CacheManager') return { bump };
        return null;
      });
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).invalidatePageCache = vi.fn().mockReturnValue('My Page');

      expect(pageManager.invalidatePageCache('My Page')).toBe('My Page');
      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).invalidatePageCache).toHaveBeenCalledWith('My Page');
      expect(bump).toHaveBeenCalledWith('PageManager');
    });

    test('a page in no process cache (a sealed page) still bumps the version', () => {
      const bump = vi.fn().mockResolvedValue('v2');
      mockEngine.getManager.mockImplementation((name) => (name === 'CacheManager' ? { bump } : name === 'ConfigurationManager' ? mockConfigurationManager : null));
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).invalidatePageCache = vi.fn().mockReturnValue(null);

      expect(pageManager.invalidatePageCache('Sealed Diary')).toBeNull();
      expect(bump).toHaveBeenCalledWith('PageManager');
    });
  });

  describe('savePage() duplicate guard (#587)', () => {
    test('should call validationManager.checkConflicts() and throw on conflict', async () => {
      const mockCheckConflicts = vi.fn().mockResolvedValue({
        hasConflict: true,
        conflictType: 'title-duplicate',
        message: 'A page with title \'Speed\' already exists under UUID other-uuid'
      });
      mockEngine.getManager.mockImplementation(withWriteDoorAllowing((name) => {
        if (name === 'ConfigurationManager') return mockConfigurationManager;
        if (name === 'ValidationManager') return { checkConflicts: mockCheckConflicts, sanitizeMetadata: (m: unknown) => m };
        return null;
      }));

      await expect(
        pageManager.savePage('Speed', '# Speed', { uuid: 'new-uuid' }, TEST_ACTOR)
      ).rejects.toThrow("A page with title 'Speed' already exists");

      expect(mockCheckConflicts).toHaveBeenCalledWith('new-uuid', 'Speed', '', TEST_ACTOR);
    });

    describe('a title clash is a PageTitleConflictError, naming the page not its id (#2371)', () => {
      const clash = async (holder: { title: string } | null) => {
        const mockCheckConflicts = vi.fn().mockResolvedValue({
          hasConflict: true,
          conflictType: 'title-duplicate',
          conflictingUuid: 'other-uuid-1234',
          message: "A page with title 'speed' already exists under UUID other-uuid-1234"
        });
        mockEngine.getManager.mockImplementation(withWriteDoorAllowing((name) => {
          if (name === 'ConfigurationManager') return mockConfigurationManager;
          if (name === 'ValidationManager') return { checkConflicts: mockCheckConflicts, sanitizeMetadata: (m: unknown) => m };
          return null;
        }));
        pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).getPageByUUID = vi.fn(async () => (holder ? { name: holder.title, uuid: 'other-uuid-1234', metadata: { title: holder.title } } : null));
        return pageManager.savePage('speed', '# Speed', { uuid: 'new-uuid' }, TEST_ACTOR).catch((e: unknown) => e);
      };

      test('names the other page by its own title; the id is only in the message for the log', async () => {
        const err = await clash({ title: 'Speed' });
        expect(err).toBeInstanceOf(PageTitleConflictError);
        const conflict = err as PageTitleConflictError;
        expect(pageTitleConflictText(conflict)).toBe('A page called "Speed" already exists.');
        expect(pageTitleConflictLink(conflict)).toEqual({ title: 'Speed', url: '/view/Speed' });
        expect(pageTitleConflictText(conflict)).not.toContain('other-uuid');
      });

      test('falls back to the requested title when the holder cannot be read', async () => {
        const err = await clash(null);
        expect(err).toBeInstanceOf(PageTitleConflictError);
        expect(pageTitleConflictLink(err as PageTitleConflictError).title).toBe('speed');
      });
    });

    describe('a slug clash is a PageTitleConflictError too (#2376)', () => {
      const slugClash = async (holder: { title: string } | null, typed = 'R&D Plans v2') => {
        mockEngine.getManager.mockImplementation(withWriteDoorAllowing((name) => {
          if (name === 'ConfigurationManager') return mockConfigurationManager;
          if (name === 'ValidationManager') return {
            // The slug is checked before the title, so a title clash arrives as this too.
            checkConflicts: vi.fn().mockResolvedValue({ hasConflict: true, conflictType: 'uuid-mismatch', conflictingUuid: 'other-uuid-1234', message: "A page with slug 'r-d-plans-v2' already exists under UUID other-uuid-1234" }),
            sanitizeMetadata: (m: unknown) => m
          };
          return null;
        }));
        pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).getPageByUUID = vi.fn(async () => (holder ? { name: holder.title, uuid: 'other-uuid-1234', metadata: { title: holder.title } } : null));
        return pageManager.savePage(typed, '# Plans', { uuid: 'new-uuid' }, TEST_ACTOR).catch((e: unknown) => e);
      };

      test('the same title, ignoring case: the title text, the other page by its own title', async () => {
        const err = await slugClash({ title: 'Speed' }, 'speed');
        expect(err).toBeInstanceOf(PageTitleConflictError);
        expect(pageTitleConflictText(err as PageTitleConflictError)).toBe('A page called "Speed" already exists.');
        expect(pageTitleConflictLink(err as PageTitleConflictError)).toEqual({ title: 'Speed', url: '/view/Speed' });
      });

      test('another title with the same slug: too close, still linking the other page', async () => {
        const err = await slugClash({ title: 'R-D Plans v2' });
        expect(err).toBeInstanceOf(PageTitleConflictError);
        expect(pageTitleConflictText(err as PageTitleConflictError)).toBe('That name is too close to the name of an existing page, "R-D Plans v2".');
        expect(pageTitleConflictLink(err as PageTitleConflictError)).toEqual({ title: 'R-D Plans v2', url: '/view/R-D%20Plans%20v2', tooClose: true });
      });

      test('the id is only in the message, for the log', async () => {
        const err = await slugClash({ title: 'R-D Plans v2' }) as PageTitleConflictError;
        expect(err).toBeInstanceOf(PageTitleConflictError);
        expect(err.message).toContain('other-uuid-1234');
        expect(pageTitleConflictText(err)).not.toContain('other-uuid');
        expect(JSON.stringify(pageTitleConflictLink(err))).not.toContain('other-uuid');
      });

      test('falls back to the typed title when the holder cannot be read', async () => {
        const err = await slugClash(null, 'Speed');
        expect(err).toBeInstanceOf(PageTitleConflictError);
        expect(pageTitleConflictText(err as PageTitleConflictError)).toBe('A page called "Speed" already exists.');
      });
    });

    test('should proceed normally when no conflict', async () => {
      const mockCheckConflicts = vi.fn().mockResolvedValue({ hasConflict: false, conflictType: null });
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage = vi.fn(async (name: string) => ({ name, uuid: 'uuid-1' }));
      mockEngine.getManager.mockImplementation(withWriteDoorAllowing((name) => {
        if (name === 'ConfigurationManager') return mockConfigurationManager;
        if (name === 'ValidationManager') return { checkConflicts: mockCheckConflicts, sanitizeMetadata: (m: unknown) => m };
        return null;
      }));

      await pageManager.savePage('New Page', '# Hello', { uuid: 'new-uuid' }, TEST_ACTOR);

      expect(mockCheckConflicts).toHaveBeenCalled();
      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage).toHaveBeenCalledWith(
        'New Page',
        '# Hello',
        { uuid: 'new-uuid', author: TEST_ACTOR.username, editor: TEST_ACTOR.username },
        TEST_ACTOR
      );
    });
  });

  describe('restore() edge cases', () => {
    test('restore() logs warning on provider class mismatch', async () => {
      const providerBackup = { pages: [] };
      const managerBackup = {
        managerName: 'PageManager',
        timestamp: new Date().toISOString(),
        providerClass: 'OtherProvider',
        providerBackup
      };
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).restore = vi.fn().mockResolvedValue(undefined);
      // Should not throw — just warns
      await expect(pageManager.restore(managerBackup)).resolves.not.toThrow();
    });

    test('restore() logs warning when no providerBackup in data', async () => {
      const managerBackup = {
        managerName: 'PageManager',
        timestamp: new Date().toISOString(),
        providerBackup: null
      };
      // No providerBackup → else branch
      await expect(pageManager.restore(managerBackup)).resolves.not.toThrow();
    });

    test('restore() logs warning when provider has no restore method', async () => {
      const managerBackup = {
        managerName: 'PageManager',
        timestamp: new Date().toISOString(),
        providerBackup: { pages: [] }
      };
      delete pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).restore;
      // provider.restore undefined → else branch
      await expect(pageManager.restore(managerBackup)).resolves.not.toThrow();
    });

    test('restore() rethrows when provider.restore() throws', async () => {
      const managerBackup = {
        managerName: 'PageManager',
        timestamp: new Date().toISOString(),
        providerBackup: { pages: [] }
      };
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).restore = vi.fn().mockRejectedValue(new Error('restore fail'));
      await expect(pageManager.restore(managerBackup)).rejects.toThrow('restore fail');
    });
  });

  describe('deletePage() acting user', () => {
    test('a subject with no username still deletes', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).deletePage = vi.fn().mockResolvedValue(true);
      // #1815: delete decides on the page it finds, so the page is there.
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).getPage = vi.fn().mockResolvedValue({ uuid: 'uuid-1', content: 'x', metadata: { title: 'TestPage' } });
      await expect(pageManager.deletePage('TestPage', { roles: [] })).resolves.toBe(true);
    });

    test('the subject given is the one handed to the provider', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).deletePage = vi.fn().mockResolvedValue(true);
      // #1815: delete decides on the page it finds, so the page is there.
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).getPage = vi.fn().mockResolvedValue({ uuid: 'uuid-1', content: 'x', metadata: { title: 'TestPage' } });
      await expect(pageManager.deletePage('TestPage', { username: 'alice' })).resolves.toBe(true);
      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).deletePage).toHaveBeenCalledWith(
        'TestPage',
        expect.objectContaining({ username: 'alice' })
      );
    });
  });

  describe('Provider Normalization', () => {
    test('should normalize filesystemprovider to FileSystemProvider', async () => {
      // This is tested implicitly in initialization
      expect(pageManager.providerClass).toBe('FileSystemProvider');
    });

    test('should normalize versioningfileprovider to VersioningFileProvider', async () => {
      mockConfigurationManager.getProperty.mockImplementation((key, defaultValue) => {
        if (key === 'ngdpbase.page.provider') return 'versioningfileprovider';
        if (key === 'ngdpbase.page.provider.default') return 'filesystemprovider';
        if (key === 'ngdpbase.page.enabled') return true;
        return defaultValue;
      });

      const manager = new PageManager(mockEngine);
      await manager.initialize();

      expect(manager.providerClass).toBe('VersioningFileProvider');
      await manager.shutdown();
    });
  });

  describe('savePage() private store requires ActorContext (#1389)', () => {
    // #1179/#1382: the context is mandatory and positional — not an option bag
    // a caller can leave out — and the provider is handed the one it was given.
    test('savePage refuses without a context', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage = vi.fn(async (name: string) => ({ name, uuid: 'uuid-1' }));

      await expect(
        pageManager.savePage('Diary', '# secret', { private: true, author: 'molly' }, undefined)
      ).rejects.toThrow(/ActorContext/);

      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage).not.toHaveBeenCalled();
    });

    test('a store write forwards the caller\'s context to the provider', async () => {
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage = vi.fn(async (name: string) => ({ name, uuid: 'uuid-1' }));
      pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).getPage = vi.fn().mockResolvedValue(null);
      const molly = actor('molly');

      await pageManager.savePage('Diary', '# secret', { private: true, author: 'molly' }, molly);

      expect(pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY).savePage).toHaveBeenCalledWith(
        'Diary',
        '# secret',
        { private: true, author: 'molly', editor: 'molly' },
        molly
      );
    });
  });
});

describe('PageManager.getPrivatePageOwner (#1398)', () => {
  const OWNER_CTX = { username: 'alice', roles: ['editor'], isAuthenticated: true };
  const withProvider = (provider: Record<string, unknown>): PageManager => {
    const pm = new PageManager(mockEngine);
    pm.__setProviderForTest(provider);
    return pm;
  };

  test('private page: owner and store come from the name, not frontmatter author (#1456)', async () => {
    const getPageMetadata = vi.fn().mockResolvedValue({ uuid: 'u1', private: true, author: 'renamed', store: 'other' });
    const pm = withProvider({ getPageMetadata });
    await expect(pm.getPrivatePageOwner('vaults/alice/yourphr/Diary', OWNER_CTX))
      .resolves.toEqual({ creator: 'alice', store: 'yourphr' });
    expect(getPageMetadata).toHaveBeenCalledWith('vaults/alice/yourphr/Diary', OWNER_CTX);
  });

  test('a private name whose page does not exist: null', async () => {
    const pm = withProvider({ getPageMetadata: vi.fn().mockResolvedValue(null) });
    await expect(pm.getPrivatePageOwner('vaults/alice/default/Nope', OWNER_CTX)).resolves.toBeNull();
  });

  test('public or missing page: null', async () => {
    const pm = withProvider({
      getPageMetadata: vi.fn()
        .mockResolvedValueOnce({ uuid: 'u2' })
        .mockResolvedValueOnce(null)
    });
    await expect(pm.getPrivatePageOwner('Main', OWNER_CTX)).resolves.toBeNull();
    await expect(pm.getPrivatePageOwner('Nope', OWNER_CTX)).resolves.toBeNull();
  });

  test('a public page with private frontmatter is still public: null', async () => {
    const pm = withProvider({
      getPageMetadata: vi.fn().mockResolvedValue({ uuid: 'u4', private: true, author: 'alice' })
    });
    await expect(pm.getPrivatePageOwner('Diary', OWNER_CTX)).resolves.toBeNull();
  });

  test('the page is confirmed through the caller\'s context, not an ambient session', async () => {
    // A sealed store's page is found only by a context holding its handle (P1).
    const pm = withProvider({
      getPageMetadata: vi.fn((_name: string, ctx: { privateStoreHandle?: string }) =>
        Promise.resolve(ctx.privateStoreHandle === 'sid-1' ? { uuid: 'u3' } : null))
    });
    await expect(
      pm.getPrivatePageOwner('vaults/alice/yourphr/Labs', { ...OWNER_CTX, privateStoreHandle: 'sid-1' })
    ).resolves.toEqual({ creator: 'alice', store: 'yourphr' });
    await expect(pm.getPrivatePageOwner('vaults/alice/yourphr/Labs', OWNER_CTX)).resolves.toBeNull();
  });
});

describe('PageManager.checkPrivatePageAccess — the private container rule (#1382)', () => {
  const withProvider = (provider: Record<string, unknown>): PageManager => {
    const pm = new PageManager(mockEngine);
    pm.__setProviderForTest(provider);
    return pm;
  };
  const DIARY = 'vaults/alice/default/Diary';
  const privatePage = () => withProvider({
    getPageMetadata: vi.fn().mockResolvedValue({ uuid: 'u1', private: true, author: 'alice' })
  });
  const ctx = (userContext: Record<string, unknown> | undefined) => ({ pageName: DIARY, content: '', userContext });

  test('the owner is allowed', async () => {
    await expect(privatePage().checkPrivatePageAccess(
      ctx({ username: 'alice', roles: ['editor'], isAuthenticated: true }), DIARY
    )).resolves.toBe(true);
  });

  test('admin, another user and anonymous are refused — no role reaches in', async () => {
    const pm = privatePage();
    for (const who of [
      { username: 'root', roles: ['admin'], isAuthenticated: true },
      { username: 'bob', roles: ['editor'], isAuthenticated: true },
      undefined
    ]) {
      await expect(pm.checkPrivatePageAccess(ctx(who), DIARY)).resolves.toBe(false);
    }
  });

  test('ownership is the owner in the name, not frontmatter author (#1456)', async () => {
    const pm = withProvider({
      getPageMetadata: vi.fn().mockResolvedValue({ uuid: 'u1', private: true, author: 'mallory' })
    });
    await expect(pm.checkPrivatePageAccess(ctx({ username: 'mallory', roles: [], isAuthenticated: true }), DIARY)).resolves.toBe(false);
    await expect(pm.checkPrivatePageAccess(ctx({ username: 'alice', roles: [], isAuthenticated: true }), DIARY)).resolves.toBe(true);
  });

  test('a public or missing page is not decided here (null)', async () => {
    const pm = withProvider({
      getPageMetadata: vi.fn().mockResolvedValueOnce({ uuid: 'u2' }).mockResolvedValueOnce(null)
    });
    const who = ctx({ username: 'bob', roles: [], isAuthenticated: true });
    await expect(pm.checkPrivatePageAccess(who, 'Main')).resolves.toBeNull();
    await expect(pm.checkPrivatePageAccess(who, 'Nope')).resolves.toBeNull();
  });

  test('decided from the name alone, so a refusal never reveals whether the page exists (#1456)', async () => {
    // Neither a missing page nor a failing store changes the answer.
    for (const getPageMetadata of [vi.fn().mockResolvedValue(null), vi.fn().mockRejectedValue(new Error('disk'))]) {
      const pm = withProvider({ getPageMetadata });
      await expect(pm.checkPrivatePageAccess(
        ctx({ username: 'bob', roles: [], isAuthenticated: true }), 'vaults/alice/default/Nope'
      )).resolves.toBe(false);
      await expect(pm.checkPrivatePageAccess(
        ctx({ username: 'alice', roles: [], isAuthenticated: true }), 'vaults/alice/default/Nope'
      )).resolves.toBe(true);
      expect(getPageMetadata).not.toHaveBeenCalled();
    }
  });
});
