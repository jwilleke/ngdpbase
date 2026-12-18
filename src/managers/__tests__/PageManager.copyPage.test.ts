/**
 * #2822 — copy a page from another instance, keeping its uuid and slug.
 *
 * The copy goes through the page door (`savePage` with the raw-frontmatter
 * opt-out), so it versions, indexes and audits like any other write. It is
 * refused, with nothing written, when a user the page names as author or
 * editor does not exist here, when the page is already here, or when the
 * file lacks the identity a copy must keep.
 */
vi.unmock('../PageManager');

import PageManager, { PageCopyRefusedError } from '../PageManager';
import { withWriteDoorAllowing } from '../../__tests__/__fixtures__/pageWriteDoor';

const ADMIN = { username: 'admin', isAuthenticated: true } as never;
const settle = () => new Promise(resolve => setImmediate(resolve));

const AUTHOR = 'urn:uuid:a0e812e5-5112-48f8-92df-9138d61261aa';
const EDITOR = 'urn:uuid:b1f923f6-6223-49a9-a3e0-0249e72372bb';

const RAW = [
  '---',
  'title: Reference Page',
  'uuid: 11111111-2222-4333-8444-555555555555',
  'slug: reference-page',
  `author: ${AUTHOR}`,
  `editor: ${EDITOR}`,
  '---',
  '',
  'the body'
].join('\n');

function makeDoor(opts: { knownUsers?: string[]; existing?: Record<string, unknown> } = {}) {
  const known = new Set(opts.knownUsers ?? [AUTHOR, EDITOR]);
  const existing = opts.existing ?? {};
  const events: Array<Record<string, unknown>> = [];
  const provider = {
    getPage: vi.fn(async (id: string) => (id in existing ? existing[id] : null)),
    getPageMetadata: vi.fn(async () => null),
    getPageUUID: vi.fn(() => null),
    savePage: vi.fn(async (name: string, _c: string, md: Record<string, unknown>) => ({ name, uuid: md.uuid as string })),
    deletePage: vi.fn()
  };
  const identities = { usernameOf: vi.fn(async (_ctx: unknown, stored: string) => (known.has(stored) ? 'someone' : null)) };
  const search = { updatePageInIndex: vi.fn(async () => {}), removePageFromIndex: vi.fn(async () => {}) };
  const managers: Record<string, unknown> = {
    IdentityManager: identities,
    RenderingManager: { getReferringPages: vi.fn(() => []), removePageFromLinkGraph: vi.fn(), addPageToCache: vi.fn(), updatePageInLinkGraph: vi.fn() },
    SearchManager: search,
    AttachmentManager: { syncPageMentions: vi.fn(async () => {}) },
    AssetManager: { syncPageAssets: vi.fn(async () => {}) },
    CacheManager: { isInitialized: () => true, bump: vi.fn(async () => 'v2') },
    ValidationManager: { checkConflicts: vi.fn(async () => ({ hasConflict: false })), sanitizeMetadata: vi.fn((m: unknown) => m) },
    AuditManager: { logAuditEvent: vi.fn(async (e: Record<string, unknown>) => { events.push(e); return 'id'; }) },
    ConfigurationManager: { getProperty: (_k: string, d: unknown) => d, getResolvedDataPath: (_k: string, d: string) => d }
  };
  const pm = new PageManager({ getManager: vi.fn(withWriteDoorAllowing((name: string) => managers[name] ?? null)) });
  (pm as unknown as { provider: unknown }).provider = provider;
  return { pm, provider, events, search };
}

describe('PageManager.copyPage() (#2822)', () => {
  test('writes the page through the door with its uuid, slug, author and editor as given', async () => {
    const d = makeDoor();
    const saved = await d.pm.copyPage(RAW, ADMIN);

    expect(saved.uuid).toBe('11111111-2222-4333-8444-555555555555');
    expect(d.provider.savePage).toHaveBeenCalledTimes(1);
    const [name, content, metadata] = d.provider.savePage.mock.calls[0];
    expect(name).toBe('Reference Page');
    expect(content).toBe('\nthe body');
    expect(metadata).toMatchObject({
      uuid: '11111111-2222-4333-8444-555555555555',
      slug: 'reference-page',
      author: AUTHOR,
      editor: EDITOR
    });
    // The door indexes the page and audits the create, naming where it came from.
    expect(d.search.updatePageInIndex).toHaveBeenCalled();
    await settle();
    expect(d.events).toHaveLength(1);
    expect(d.events[0]).toMatchObject({
      user: 'admin',
      metadata: expect.objectContaining({
        importedFrom: 'page-copy',
        uuid: '11111111-2222-4333-8444-555555555555',
        slug: 'reference-page',
        author: AUTHOR,
        editor: EDITOR
      })
    });
  });

  test('is refused, listing every missing user, and writes nothing', async () => {
    const d = makeDoor({ knownUsers: [] });
    const err = await d.pm.copyPage(RAW, ADMIN).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PageCopyRefusedError);
    expect(err).toMatchObject({ reason: 'missing-users', missingUsers: [AUTHOR, EDITOR] });
    expect(d.provider.savePage).not.toHaveBeenCalled();
  });

  test('is refused when only the editor is missing', async () => {
    const d = makeDoor({ knownUsers: [AUTHOR] });
    await expect(d.pm.copyPage(RAW, ADMIN)).rejects.toMatchObject({ reason: 'missing-users', missingUsers: [EDITOR] });
    expect(d.provider.savePage).not.toHaveBeenCalled();
  });

  test.each([
    ['uuid', '11111111-2222-4333-8444-555555555555'],
    ['slug', 'reference-page'],
    ['title', 'Reference Page']
  ])('is refused when a page with the same %s is already here', async (_what, id) => {
    const d = makeDoor({ existing: { [id]: { title: 'Mine', uuid: 'other', metadata: {}, content: '' } } });
    await expect(d.pm.copyPage(RAW, ADMIN)).rejects.toMatchObject({ reason: 'exists' });
    expect(d.provider.savePage).not.toHaveBeenCalled();
  });

  test.each(['title', 'uuid', 'slug'])('is refused when the file has no %s', async (field) => {
    const d = makeDoor();
    const raw = RAW.split('\n').filter(l => !l.startsWith(`${field}:`)).join('\n');
    await expect(d.pm.copyPage(raw, ADMIN)).rejects.toMatchObject({ reason: 'invalid' });
    expect(d.provider.savePage).not.toHaveBeenCalled();
  });

  test.each([
    ['./11111111-2222-4333-8444-555555555555', 'a path in front of a uuid'],
    ['../../outside', 'a path out of the store'],
    ['11111111-2222-4333-8444-55555555555', 'a short uuid'],
    ['not-a-uuid', 'not a uuid']
  ])('is refused, before anything is read or written, for uuid %s (%s)', async (uuid) => {
    const d = makeDoor();
    const raw = RAW.replace('uuid: 11111111-2222-4333-8444-555555555555', `uuid: ${uuid}`);
    await expect(d.pm.copyPage(raw, ADMIN)).rejects.toMatchObject({ reason: 'invalid' });
    expect(d.provider.getPage).not.toHaveBeenCalled();
    expect(d.provider.savePage).not.toHaveBeenCalled();
  });

  test.each(['a/b', '../x', 'a..b'])('is refused for slug %s', async (slug) => {
    const d = makeDoor();
    const raw = RAW.replace('slug: reference-page', `slug: "${slug}"`);
    await expect(d.pm.copyPage(raw, ADMIN)).rejects.toMatchObject({ reason: 'invalid' });
    expect(d.provider.savePage).not.toHaveBeenCalled();
  });

  test('is refused for a private file, which the provider would rewrite, and writes nothing', async () => {
    const d = makeDoor();
    const raw = RAW.replace('slug: reference-page', 'slug: reference-page\nprivate: true');
    const err = await d.pm.copyPage(raw, ADMIN).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PageCopyRefusedError);
    expect(err).toMatchObject({ reason: 'invalid' });
    expect((err as Error).message).toMatch(/private/i);
    expect(d.provider.savePage).not.toHaveBeenCalled();
  });

  test.each([
    ['author', 'jim', 'b1f923f6-6223-49a9-a3e0-0249e72372bb'],
    ['editor', EDITOR.replace('urn:uuid:', ''), 'someone']
  ])('is refused when the %s is not a urn:uuid, naming it', async (field, bad) => {
    const d = makeDoor();
    const raw = RAW.split('\n').map(l => (l.startsWith(`${field}:`) ? `${field}: ${bad}` : l)).join('\n');
    const err = await d.pm.copyPage(raw, ADMIN).catch((e: unknown) => e);
    expect(err).toMatchObject({ reason: 'invalid' });
    expect((err as Error).message).toContain(bad);
    expect(d.provider.savePage).not.toHaveBeenCalled();
  });
});
