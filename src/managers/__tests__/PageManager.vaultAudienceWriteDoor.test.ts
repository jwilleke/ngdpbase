/**
 * #3141 — a page in a vault is governed by its vault, not by frontmatter
 * `audience`. The read path skips Tier 1 on a vault page (walkPageTiers,
 * docs/private-stores.md), but the write door's audience check did not, so a
 * vault owner whose page's stored audience left them out could read the page
 * and never save it again. A shared folder's page is decided by the folder's
 * permission the same way. A page outside any container keeps #1964.
 */
vi.unmock('../PageManager');

import PageManager, { PageAudienceRefusedError } from '../PageManager';
import { ALLOWING_PIP, withWriteDoorAllowing } from '../../__tests__/__fixtures__/pageWriteDoor';

const TITLE = 'MEW-Medical Summary';
const VAULT = `vaults/molly/default/${TITLE}`;
const VAULT_MOVED = `vaults/molly/notes/${TITLE}`;
const SHARED = 'shared/family/Notes';
const PUBLIC = 'Board Minutes';
const UUID = 'b06973bc-56c2-4da0-8702-08408de8c207';

const MOLLY = { username: 'molly', roles: ['editor'], isAuthenticated: true } as never;
/** Someone the vault admits besides its owner (a delegate). */
const DELEGATE = { username: 'gus', roles: ['editor'], isAuthenticated: true } as never;
const OUTSIDER = { username: 'bob', roles: ['editor'], isAuthenticated: true } as never;

type Stored = { title: string; uuid: string; content: string; metadata: Record<string, unknown> };

/** The stored audience names Jim and Gus, never the writer under test. */
const stored = (name: string, extra: Record<string, unknown> = {}): Stored => ({
  title: name, uuid: UUID, content: 'old',
  metadata: { title: name.split('/').pop(), uuid: UUID, audience: ['jim', 'gus'], ...extra }
});

function makeManager(opts: { existing?: Stored[]; audienceAdmits?: boolean; refuseWrites?: boolean } = {}) {
  const byName = new Map((opts.existing ?? []).map((p) => [p.title, p]));
  const provider = {
    getPage: vi.fn(async (name: string) => byName.get(name) ?? null),
    getPageMetadata: vi.fn(async (name: string) => byName.get(name)?.metadata ?? null),
    savePage: vi.fn(async (name: string) => ({ name, uuid: UUID })),
    deletePage: vi.fn(async () => true),
    getRawFile: vi.fn(async (name: string) => ({ filePath: `/pages/${name}.md`, content: '---\n---\nold' })),
    getPageVersion: vi.fn(async () => ({ content: 'old body' })),
    getVersionHistory: vi.fn(async () => { throw new Error('no history'); })
  };
  // The audience leaves the writer out unless a test says otherwise.
  const pip = { ...ALLOWING_PIP, ...(opts.refuseWrites ? { canUserAccessPage: async () => false } : {}), audienceAdmits: vi.fn(async () => opts.audienceAdmits ?? false) };
  const pdp = opts.refuseWrites
    ? { decide: async () => ({ permit: false, applicable: true, reason: 'default_deny' }), permits: async () => false }
    : undefined;
  const managers: Record<string, unknown> = { PolicyInformationPoint: pip, ...(pdp ? { PolicyDecisionPoint: pdp } : {}) };
  const manager = new PageManager({
    getManager: vi.fn(withWriteDoorAllowing((name: string) => managers[name] ?? null))
  }) as unknown as {
    provider: unknown;
    savePage: (name: string, content: string, meta?: unknown, ctx?: unknown, o?: unknown) => Promise<unknown>;
    saveRawPageWithAdminOverride: (name: string, raw: string, ctx: unknown) => Promise<unknown>;
    deletePage: (id: string, ctx: unknown) => Promise<boolean>;
    getRawPageContent: (id: string, ctx: unknown) => Promise<{ content: string } | null>;
  };
  manager.__setProviderForTest(provider);
  return { manager, provider, pip };
}

describe('vault page writes ignore frontmatter audience (#3141)', () => {
  beforeEach(() => vi.clearAllMocks());

  test('the vault owner saves a vault page whose stored audience leaves them out', async () => {
    const { manager, provider, pip } = makeManager({ existing: [stored(VAULT, { private: true, author: 'molly', 'author-lock': true })] });
    await expect(manager.savePage(VAULT, 'new body', { title: TITLE }, MOLLY)).resolves.toBeTruthy();
    expect(provider.savePage).toHaveBeenCalled();
    expect(pip.audienceAdmits).not.toHaveBeenCalled();
  });

  test('the vault owner moves (renames between vaults) such a page', async () => {
    const { manager, provider } = makeManager({ existing: [stored(VAULT, { private: true })] });
    await expect(manager.savePage(VAULT_MOVED, 'old', { title: TITLE }, MOLLY, { moveFrom: VAULT })).resolves.toBeTruthy();
    expect(provider.savePage).toHaveBeenCalled();
  });

  test('the vault owner deletes such a page', async () => {
    const { manager, provider } = makeManager({ existing: [stored(VAULT, { private: true })] });
    await expect(manager.deletePage(VAULT, MOLLY)).resolves.toBe(true);
    expect(provider.deletePage).toHaveBeenCalled();
  });

  test('the raw editor opens and saves such a page', async () => {
    const { manager, provider } = makeManager({ existing: [stored(VAULT, { private: true })] });
    await expect(manager.getRawPageContent(VAULT, MOLLY)).resolves.toMatchObject({ content: expect.stringContaining('old') });
    const raw = `---\ntitle: ${TITLE}\naudience:\n  - jim\n  - gus\n---\nfixed\n`;
    await expect(manager.saveRawPageWithAdminOverride(VAULT, raw, MOLLY)).resolves.toBeTruthy();
    expect(provider.savePage).toHaveBeenCalled();
  });

  test('a delegate the vault admits writes such a page: the vault decides, not the audience', async () => {
    const { manager, provider, pip } = makeManager({ existing: [stored(VAULT, { private: true, audience: ['jim'] })] });
    await expect(manager.savePage(VAULT, 'delegate edit', { title: TITLE }, DELEGATE)).resolves.toBeTruthy();
    await expect(manager.deletePage(VAULT, DELEGATE)).resolves.toBe(true);
    expect(provider.savePage).toHaveBeenCalled();
    expect(pip.audienceAdmits).not.toHaveBeenCalled();
  });

  test('skipping the audience does not admit a writer the vault refuses', async () => {
    const { manager, provider } = makeManager({ existing: [stored(VAULT, { private: true })], refuseWrites: true });
    await expect(manager.savePage(VAULT, 'x', { title: TITLE }, OUTSIDER)).rejects.toThrow('You may not edit this page');
    expect(provider.savePage).not.toHaveBeenCalled();
  });

  test('a shared folder page is decided by its folder, not its audience', async () => {
    const { manager, provider } = makeManager({ existing: [stored(SHARED)] });
    await expect(manager.savePage(SHARED, 'x', { title: 'Notes' }, DELEGATE)).resolves.toBeTruthy();
    expect(provider.savePage).toHaveBeenCalled();
  });

  test('a non-vault page whose stored audience leaves the writer out is still refused (#1964)', async () => {
    const { manager, provider } = makeManager({ existing: [stored(PUBLIC)] });
    await expect(manager.savePage(PUBLIC, 'x', { title: PUBLIC }, OUTSIDER)).rejects.toBeInstanceOf(PageAudienceRefusedError);
    await expect(manager.deletePage(PUBLIC, OUTSIDER)).rejects.toBeInstanceOf(PageAudienceRefusedError);
    await expect(manager.getRawPageContent(PUBLIC, OUTSIDER)).rejects.toBeInstanceOf(PageAudienceRefusedError);
    expect(provider.savePage).not.toHaveBeenCalled();
    expect(provider.deletePage).not.toHaveBeenCalled();
  });

  test('a non-vault page admits a writer its audience names', async () => {
    const { manager } = makeManager({ existing: [stored(PUBLIC)], audienceAdmits: true });
    await expect(manager.savePage(PUBLIC, 'x', { title: PUBLIC }, DELEGATE)).resolves.toBeTruthy();
  });
});
