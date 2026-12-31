/**
 * PageManager provider seal (#3196)
 *
 * `__setProviderForTest` is gated on `NODE_ENV === 'test'`, but in-process code can set that
 * variable itself. Once `initialize()` starts, the seam is closed: the
 * `NODE_ENV` check no longer matters for a live engine.
 */

import PageManager from '../PageManager';
import { withWriteDoorAllowing } from '../../__tests__/__fixtures__/pageWriteDoor';
import { CORE_PAGE_PROVIDER_KEY } from '../../context/corePageProviderKey';

const configValues: Record<string, unknown> = {
  'ngdpbase.page.enabled': true,
  'ngdpbase.page.provider.default': 'filesystemprovider',
  'ngdpbase.page.provider': 'filesystemprovider',
  'ngdpbase.directories.pages': './pages',
  'ngdpbase.directories.required-pages': './required-pages'
};

const mockConfigurationManager = {
  getProperty: vi.fn((key: string, defaultValue: unknown) => (configValues[key] !== undefined ? configValues[key] : defaultValue))
};

const mockEngine = {
  getManager: vi.fn(withWriteDoorAllowing((name: string) => (name === 'ConfigurationManager' ? mockConfigurationManager : null))),
  getConfig: vi.fn(() => ({ get: vi.fn() }))
};

describe('PageManager provider seal (#3196)', () => {
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
  });

  test('after initialize(), __setProviderForTest throws even with NODE_ENV=test', async () => {
    const manager = new PageManager(mockEngine);
    await manager.initialize();
    const booted = manager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY);
    expect(booted).toBeTruthy();

    process.env.NODE_ENV = 'test';
    expect(() => manager.__setProviderForTest({ getAllPageInfo: async () => [] })).toThrow(/sealed after initialize\(\)/);
    expect(() => manager.__setProviderForTest(null)).toThrow(/sealed after initialize\(\)/);

    // the booted provider is still the one in place
    expect(manager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY)).toBe(booted);
    await manager.shutdown();
  });

  test('on a manager that was never initialized, __setProviderForTest works under NODE_ENV=test', () => {
    const manager = new PageManager(mockEngine);
    process.env.NODE_ENV = 'test';
    const fake = { getAllPageInfo: async () => [] };

    expect(() => manager.__setProviderForTest(fake)).not.toThrow();
    // a second swap before initialize() is still allowed
    expect(() => manager.__setProviderForTest(null)).not.toThrow();
  });

  test('outside NODE_ENV=test, a never-initialized manager still refuses the swap', () => {
    const manager = new PageManager(mockEngine);
    process.env.NODE_ENV = 'production';

    expect(() => manager.__setProviderForTest(null)).toThrow(/allowed only in tests/);
  });

  test('after initialize() fails without a ConfigurationManager, __setProviderForTest throws (#3206)', async () => {
    const manager = new PageManager({
      getManager: vi.fn(withWriteDoorAllowing(() => null)),
      getConfig: vi.fn(() => ({ get: vi.fn() }))
    });
    process.env.NODE_ENV = 'test';
    const fake = { getAllPageInfo: async () => [] };
    manager.__setProviderForTest(fake);

    await expect(manager.initialize()).rejects.toThrow(/PageManager requires ConfigurationManager/);

    expect(() => manager.__setProviderForTest(null)).toThrow(/sealed after initialize\(\)/);
    expect(manager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY)).toBe(fake);
  });

  test.each([
    ['the provider name is invalid', '', /Provider name cannot be empty/],
    ['the provider cannot be loaded', 'ngdpbase-nonexistent-provider-3206', /NgdpbaseNonexistentProvider3206/]
  ])('after initialize() fails because %s, __setProviderForTest throws (#3206)', async (_case, providerName, message) => {
    const manager = new PageManager({
      getManager: vi.fn(withWriteDoorAllowing((name: string) => (name === 'ConfigurationManager' ? { getProperty: (key: string, defaultValue: unknown) => (key === 'ngdpbase.page.provider' ? providerName : mockConfigurationManager.getProperty(key, defaultValue)) } : null))),
      getConfig: vi.fn(() => ({ get: vi.fn() }))
    });
    process.env.NODE_ENV = 'test';
    const fake = { getAllPageInfo: async () => [] };
    manager.__setProviderForTest(fake);

    await expect(manager.initialize()).rejects.toThrow(message);

    expect(() => manager.__setProviderForTest(null)).toThrow(/sealed after initialize\(\)/);
    expect(manager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY)).toBe(fake);
  });

  test('__setProviderForTest throws as soon as initialize() starts (#3206)', async () => {
    const manager = new PageManager(mockEngine);
    process.env.NODE_ENV = 'test';

    const starting = manager.initialize();
    try {
      expect(() => manager.__setProviderForTest(null)).toThrow(/sealed after initialize\(\)/);
    } finally {
      await starting;
      await manager.shutdown();
    }
  });
});
