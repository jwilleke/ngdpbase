/**
 * #3276 part 8: the text renderer (LinkParserHandler) resolves a bracket link on
 * a vault page to that vault's file for its owner, like the page renderer does.
 * Another reader gets the public names only, and a public page never reads a vault.
 *
 * @jest-environment node
 */
import LinkParserHandler from '../LinkParserHandler';

vi.mock('fs-extra', () => ({
  default: { pathExists: vi.fn().mockResolvedValue(false), readJson: vi.fn().mockResolvedValue({}) },
  pathExists: vi.fn().mockResolvedValue(false),
  readJson: vi.fn().mockResolvedValue({})
}));

type Place = { kind: 'public' } | { kind: 'vault'; owner: string; vault: string };
interface Rec { id: string; filename: string; place: Place }

const PUBLIC_LABS: Rec = { id: 'pub-1', filename: 'labs.pdf', place: { kind: 'public' } };
const VAULT_LABS: Rec = { id: 'vault-1', filename: 'labs.pdf', place: { kind: 'vault', owner: 'alice', vault: 'health' } };
const VAULT_ONLY: Rec = { id: 'vault-2', filename: 'scan.pdf', place: { kind: 'vault', owner: 'alice', vault: 'health' } };
const VAULT_LABS_2: Rec = { id: 'vault-3', filename: 'labs.pdf', place: { kind: 'vault', owner: 'alice', vault: 'health' } };
const VAULT_PAGE = 'vaults/alice/health/Notes';

async function setup(files: Rec[], records = true) {
  const fileManager = {
    filesAreRecords: vi.fn(() => records),
    list: vi.fn(async (ctx: { username: string }, filter: { place?: Place } = {}) => {
      if (filter.place?.kind === 'vault') {
        const { owner, vault } = filter.place;
        if (ctx?.username !== owner) return [];
        return files.filter((f) => f.place.kind === 'vault' && f.place.owner === owner && f.place.vault === vault);
      }
      return files.filter((f) => !filter.place || f.place.kind === filter.place.kind);
    })
  };
  const managers: Record<string, unknown> = {
    PageManager: { getAllPages: vi.fn().mockResolvedValue([]) },
    ConfigurationManager: { getProperty: vi.fn((_k: string, dv: unknown) => dv) },
    FileManager: fileManager
  };
  const handler = new LinkParserHandler();
  await (handler as unknown as { onInitialize: (c: unknown) => Promise<void> }).onInitialize({ engine: { getManager: vi.fn((n: string) => managers[n] ?? null) } });
  return { handler, fileManager };
}

const ctxFor = (user: string, pageName: string) => {
  const userContext = { username: user, isAuthenticated: true, roles: [] };
  return { wikiContext: { pageName, userContext }, pageContext: { pageName, userContext }, pageName, userContext } as never;
};

describe('LinkParserHandler: a link by name on a vault page (#3276 part 8)', () => {
  test('the owner reads a vault file by name, and it wins over a public file of the same name', async () => {
    const { handler } = await setup([PUBLIC_LABS, VAULT_LABS, VAULT_ONLY]);
    const html = await handler.process('[labs.pdf] [scan.pdf]', ctxFor('alice', VAULT_PAGE));
    expect(html).toContain('href="/attachments/vault-1"');
    expect(html).toContain('href="/attachments/vault-2"');
    expect(html).not.toContain('/attachments/pub-1');
  });

  test('two vault files of one name: the first listed wins', async () => {
    const { handler } = await setup([PUBLIC_LABS, VAULT_LABS, VAULT_LABS_2]);
    const html = await handler.process('[labs.pdf]', ctxFor('alice', VAULT_PAGE));
    expect(html).toContain('href="/attachments/vault-1"');
    expect(html).not.toContain('vault-3');
  });

  test('another reader gets the public file, never a vault file', async () => {
    const { handler } = await setup([PUBLIC_LABS, VAULT_LABS, VAULT_ONLY]);
    const html = await handler.process('[labs.pdf] [scan.pdf]', ctxFor('bob', VAULT_PAGE));
    expect(html).toContain('href="/attachments/pub-1"');
    expect(html).not.toContain('vault-1');
    expect(html).not.toContain('vault-2');
  });

  test('a public page reads no vault, even for the owner', async () => {
    const { handler, fileManager } = await setup([VAULT_ONLY]);
    const html = await handler.process('[scan.pdf]', ctxFor('alice', 'Home'));
    expect(html).not.toContain('vault-2');
    expect(fileManager.list).toHaveBeenCalledTimes(1);
  });

  test('with the flag at legacy a vault page reads public names only', async () => {
    const { handler, fileManager } = await setup([PUBLIC_LABS, VAULT_LABS], false);
    const html = await handler.process('[labs.pdf]', ctxFor('alice', VAULT_PAGE));
    expect(html).toContain('href="/attachments/pub-1"');
    expect(fileManager.list).toHaveBeenCalledTimes(1);
  });
});
