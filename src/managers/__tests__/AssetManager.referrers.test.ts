/**
 * #3318: AssetManager.assetReferrers — who links to a page or a file.
 *
 * The one lookup behind the delete warning, and later the orphan files list
 * (#3319). It names only the assets the asker may open and counts the rest.
 */

import AssetManager from '../AssetManager';
import type { ActorContext } from '../../context/ActorContext';

const ASKER = { username: 'rita', roles: ['editor'], isAuthenticated: true } as unknown as ActorContext;

interface Opts {
  linkGraph?: Record<string, string[]>;
  unreadable?: string[];
  fileReferrers?: { pages: string[]; hidden: number } | Error;
}

function makeManager({ linkGraph = {}, unreadable = [], fileReferrers = { pages: [], hidden: 0 } }: Opts = {}) {
  const getReferringPagesFor = vi.fn(async (page: string) => linkGraph[page] ?? []);
  const filterPagesFor = vi.fn(async (_c: unknown, names: string[]) => names.filter((n) => !unreadable.includes(n)));
  const referringPagesOf = vi.fn(async () => {
    if (fileReferrers instanceof Error) throw fileReferrers;
    return fileReferrers;
  });
  const managers: Record<string, unknown> = {
    RenderingManager: { getReferringPagesFor },
    PageManager: { filterPagesFor },
    AttachmentManager: { referringPagesOf }
  };
  const manager = new AssetManager({ getManager: (n: string) => managers[n] ?? null } as never);
  const lookup = (ref: { type: string; id: string }) =>
    (manager as unknown as { assetReferrers(r: unknown, c: ActorContext): Promise<{ count: number; referrers: Array<{ title: string; url: string }>; hidden: number }> }).assetReferrers(ref, ASKER);
  return { lookup, getReferringPagesFor, filterPagesFor, referringPagesOf };
}

describe('AssetManager.assetReferrers — a page', () => {
  it('lists each linking page by title with a link to open it', async () => {
    const { lookup } = makeManager({ linkGraph: { Target: ['Home', 'Garden Notes'] } });
    expect(await lookup({ type: 'page', id: 'Target' })).toEqual({
      count: 2,
      referrers: [{ title: 'Home', url: '/view/Home' }, { title: 'Garden Notes', url: '/view/Garden%20Notes' }],
      hidden: 0
    });
  });

  it('counts a page that links it twice once, and not the page itself', async () => {
    const { lookup } = makeManager({ linkGraph: { Target: ['Home', 'Home', 'Target'] } });
    const found = await lookup({ type: 'page', id: 'Target' });
    expect(found.count).toBe(1);
    expect(found.referrers.map((r) => r.title)).toEqual(['Home']);
  });

  it('counts a linking page the asker may not open and never names it', async () => {
    const { lookup, filterPagesFor } = makeManager({ linkGraph: { Target: ['Home', 'Secret Plans'] }, unreadable: ['Secret Plans'] });
    const found = await lookup({ type: 'page', id: 'Target' });
    expect(found).toEqual({ count: 2, referrers: [{ title: 'Home', url: '/view/Home' }], hidden: 1 });
    expect(JSON.stringify(found)).not.toContain('Secret');
    expect(filterPagesFor).toHaveBeenCalledWith(ASKER, ['Home', 'Secret Plans'], 'view');
  });

  it('a page nothing links to has none', async () => {
    const { lookup } = makeManager();
    expect(await lookup({ type: 'page', id: 'Target' })).toEqual({ count: 0, referrers: [], hidden: 0 });
  });

  it('asks the link graph as the asker', async () => {
    const { lookup, getReferringPagesFor } = makeManager();
    await lookup({ type: 'page', id: 'Target' });
    expect(getReferringPagesFor).toHaveBeenCalledWith('Target', ASKER);
  });
});

describe('AssetManager.assetReferrers — a file', () => {
  it('lists the pages that link the file, and counts the hidden ones', async () => {
    const { lookup, referringPagesOf } = makeManager({ fileReferrers: { pages: ['Home'], hidden: 2 } });
    expect(await lookup({ type: 'file', id: 'abc' })).toEqual({
      count: 3,
      referrers: [{ title: 'Home', url: '/view/Home' }],
      hidden: 2
    });
    expect(referringPagesOf).toHaveBeenCalledWith('abc', ASKER);
  });

  it('a file nothing links to has none', async () => {
    const { lookup } = makeManager();
    expect(await lookup({ type: 'file', id: 'abc' })).toEqual({ count: 0, referrers: [], hidden: 0 });
  });

  it('a failed lookup is an error, never an empty answer', async () => {
    const { lookup } = makeManager({ fileReferrers: new Error('index down') });
    await expect(lookup({ type: 'file', id: 'abc' })).rejects.toThrow('index down');
  });
});

describe('AssetManager.assetReferrers — bad input', () => {
  it('an unknown type is refused', async () => {
    const { lookup } = makeManager();
    await expect(lookup({ type: 'folder', id: 'x' })).rejects.toThrow(/type/i);
  });

  it('a missing link graph is an error, never an empty answer', async () => {
    const manager = new AssetManager({ getManager: () => null } as never);
    await expect((manager as unknown as { assetReferrers(r: unknown, c: unknown): Promise<unknown> }).assetReferrers({ type: 'page', id: 'x' }, ASKER)).rejects.toThrow();
  });
});
