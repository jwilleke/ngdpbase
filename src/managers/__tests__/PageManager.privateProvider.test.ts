/**
 * #3126 — an add-on holds the real PageManager through `engine.getManager`, and a
 * TypeScript `private` field is gone after compile: `(pm as any).provider` still
 * read the provider, whose `savePage` and `deletePage` skip the page write door.
 * The field is now an ES private field (`#provider`), which the runtime itself
 * hides, so there is no property to read, however the name is spelled.
 */
vi.unmock('../PageManager');

import PageManager from '../PageManager';
import { CORE_PAGE_PROVIDER_KEY } from '../../context/corePageProviderKey';

function realPageManager(): PageManager {
  return new PageManager({ getManager: () => undefined } as never);
}

describe('PageManager keeps its provider private (#3126)', () => {
  it('has no readable provider property, by dot or by string', () => {
    const pm = realPageManager();
    expect((pm as any).provider).toBeUndefined();
    expect(pm['provider' as keyof PageManager]).toBeUndefined();
    expect(Object.getOwnPropertyNames(pm)).not.toContain('provider');
  });

  it('keeps the provider unreadable after a test hands it one', () => {
    const pm = realPageManager();
    const provider = { getPage: vi.fn() };
    pm.__setProviderForTest(provider as never);
    expect((pm as any).provider).toBeUndefined();
    expect(pm['provider' as keyof PageManager]).toBeUndefined();
    expect(Object.getOwnPropertyNames(pm)).not.toContain('provider');
  });

  it('hands the provider to core through its key, once a test has set one', () => {
    const pm = realPageManager();
    const provider = { getPage: vi.fn() };
    pm.__setProviderForTest(provider as never);
    expect(pm.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY)).toBe(provider);
    expect(pm.getCurrentPageProvider({} as never)).toBeNull();
  });

  it('refuses the test seam outside NODE_ENV=test', () => {
    const pm = realPageManager();
    vi.stubEnv('NODE_ENV', 'production');
    try {
      expect(() => pm.__setProviderForTest({} as never)).toThrow(/only in tests/);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(pm.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY)).toBeNull();
  });
});
