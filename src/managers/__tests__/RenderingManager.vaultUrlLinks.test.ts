/**
 * A link written as the page's address, absolute or encoded, names the page
 * it points at, so a vault page that links that way is listed as a referrer (#2642).
 */

import RenderingManager from '../RenderingManager';

const FROM = 'vaults/jim/default/2026-12-02 Molly and Breast Cancer';
const MEW = 'vaults/jim/default/MEW Right Breast';
const JOURNAL = 'vaults/jim/journal/2026-12-02-1-journal-jim';
const ORIGIN = 'https://wiki.example.test:3000';

async function managerWith(pages: Array<{ name: string; text: string }>) {
  const pageManager = {
    isSharedIndexable: vi.fn(() => true),
    getAllPages: vi.fn(async () => []),
    getPage: vi.fn(async () => null),
    searchOwnPrivatePages: vi.fn(async () => pages.map((p) => ({ name: p.name, document: { text: p.text } })))
  };
  const engine = {
    log: vi.fn(),
    getManager: vi.fn((name: string) => {
      if (name === 'PageManager') return pageManager;
      if (name === 'ConfigurationManager') return { getProperty: vi.fn((_k: string, d: unknown) => d), getBaseURL: () => ORIGIN };
      return null;
    })
  };
  const manager = new RenderingManager(engine);
  await manager.initialize();
  return manager;
}

describe('referrers of a vault page (#2642)', () => {
  const ctx = { username: 'jim', roles: ['reader'] } as never;

  test('an absolute URL link with %20 lists the linking page', async () => {
    const manager = await managerWith([
      { name: FROM, text: `See [MEW](${ORIGIN}/vaults/jim/default/MEW%20Right%20Breast) and [journal](${ORIGIN}/vaults/jim/journal/2026-12-02-1-journal-jim).` }
    ]);
    expect(await manager.getReferringPagesFor(MEW, ctx)).toContain(FROM);
    expect(await manager.getReferringPagesFor(JOURNAL, ctx)).toContain(FROM);
  });

  test('a root-relative path link lists the linking page', async () => {
    const manager = await managerWith([{ name: FROM, text: 'See [MEW](/vaults/jim/default/MEW%20Right%20Breast).' }]);
    expect(await manager.getReferringPagesFor(MEW, ctx)).toContain(FROM);
  });

  test('a link to another site is not a referrer', async () => {
    const manager = await managerWith([{ name: FROM, text: 'See [x](https://example.com/vaults/jim/default/MEW%20Right%20Breast).' }]);
    expect(await manager.getReferringPagesFor(MEW, ctx)).toEqual([]);
  });

  test('a [store/Title] wiki link lists the linking page, in the linking page\'s own vault', async () => {
    const manager = await managerWith([
      { name: JOURNAL, text: 'See [default/2026-12-02 Molly and Breast Cancer].' },
      { name: MEW, text: 'See [the case|default/2026-12-02 Molly and Breast Cancer].' }
    ]);
    const referrers = await manager.getReferringPagesFor(FROM, ctx);
    expect(referrers).toContain(JOURNAL);
    expect(referrers).toContain(MEW);
  });

  test('a [store/Title] link resolves in the owner of the page it sits in', async () => {
    const manager = await managerWith([{ name: 'vaults/molly/journal/Entry', text: 'See [default/2026-12-02 Molly and Breast Cancer].' }]);
    expect(await manager.getReferringPagesFor(FROM, ctx)).toEqual([]);
  });
});
