/**
 * #3276 part 8: a bracket link on a vault page finds that vault's file by name
 * when files are records. The reader decides (FileManager.list answers a vault
 * to its owner only); a public page never resolves a vault name; with the
 * storage flag at `legacy` nothing changes.
 */
import DOMLinkHandler from '../DOMLinkHandler';
import WikiDocument from '../../WikiDocument';

vi.mock('../../../../utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

import logger from '../../../../utils/logger';

type Place = { kind: 'public' } | { kind: 'vault'; owner: string; vault: string };
interface Rec { id: string; filename: string; place: Place }

const PUBLIC_LABS: Rec = { id: 'pub-1', filename: 'labs.pdf', place: { kind: 'public' } };
const VAULT_LABS: Rec = { id: 'vault-1', filename: 'labs.pdf', place: { kind: 'vault', owner: 'alice', vault: 'health' } };
const VAULT_ONLY: Rec = { id: 'vault-2', filename: 'scan.pdf', place: { kind: 'vault', owner: 'alice', vault: 'health' } };
const VAULT_LABS_2: Rec = { id: 'vault-3', filename: 'labs.pdf', place: { kind: 'vault', owner: 'alice', vault: 'health' } };
const ALICE = { username: 'alice', isAuthenticated: true, roles: [] };
const BOB = { username: 'bob', isAuthenticated: true, roles: [] };
const VAULT_PAGE = 'vaults/alice/health/Notes';

async function init(files: Rec[], records = true, vaultReadFails: boolean | string = false) {
  const fileManager = {
    filesAreRecords: vi.fn(() => records),
    list: vi.fn(async (ctx: { username: string }, filter: { place?: Place } = {}) => {
      if (filter.place?.kind === 'vault') {
        if (vaultReadFails) throw new Error(typeof vaultReadFails === 'string' ? vaultReadFails : 'vault is locked');
        const { owner, vault } = filter.place;
        if (ctx?.username !== owner) return [];
        return files.filter((f) => f.place.kind === 'vault' && f.place.owner === owner && f.place.vault === vault);
      }
      return files.filter((f) => !filter.place || f.place.kind === filter.place.kind);
    })
  };
  const managers: Record<string, unknown> = {
    PageManager: { getAllPages: vi.fn().mockResolvedValue([]), getFormerTitleLinkNames: vi.fn().mockResolvedValue([]) },
    ConfigurationManager: { getProperty: vi.fn((_k: string, dv: unknown) => dv) },
    FileManager: fileManager
  };
  const handler = new DOMLinkHandler({ getManager: vi.fn((n: string) => managers[n] ?? null) });
  await handler.initialize();
  return { handler, fileManager };
}

const link = (handler: DOMLinkHandler, target: string, pageName: string, userContext: unknown) =>
  handler.createNodeFromExtract({ type: 'link', target, id: 0 }, { pageName, userContext }, new WikiDocument(''));

describe('a link by name on a vault page (#3276 part 8)', () => {
  beforeEach(() => vi.clearAllMocks());

  test('the owner reads a vault file by name on a vault page of that vault', async () => {
    const { handler } = await init([VAULT_ONLY]);
    const node = await link(handler, 'scan.pdf', VAULT_PAGE, ALICE);
    expect(node.getAttribute('href')).toBe('/attachments/vault-2');
  });

  test('the vault file wins over a public file of the same name on its page', async () => {
    const { handler } = await init([PUBLIC_LABS, VAULT_LABS]);
    const node = await link(handler, 'labs.pdf', VAULT_PAGE, ALICE);
    expect(node.getAttribute('href')).toBe('/attachments/vault-1');
  });

  test('two vault files of one name: the first listed wins', async () => {
    const { handler } = await init([PUBLIC_LABS, VAULT_LABS, VAULT_LABS_2]);
    const node = await link(handler, 'labs.pdf', VAULT_PAGE, ALICE);
    expect(node.getAttribute('href')).toBe('/attachments/vault-1');
  });

  test('another reader gets the public file, never the vault file or its name', async () => {
    const { handler } = await init([PUBLIC_LABS, VAULT_LABS, VAULT_ONLY]);
    expect((await link(handler, 'labs.pdf', VAULT_PAGE, BOB)).getAttribute('href')).toBe('/attachments/pub-1');
    const missing = await link(handler, 'scan.pdf', VAULT_PAGE, BOB);
    expect(missing.outerHTML).toContain('File not found: scan.pdf.');
    expect(missing.outerHTML).not.toContain('vault-2');
  });

  test('a public page never resolves a vault name, even for the owner', async () => {
    const { handler, fileManager } = await init([VAULT_ONLY]);
    const node = await link(handler, 'scan.pdf', 'Home', ALICE);
    expect(node.outerHTML).toContain('File not found: scan.pdf.');
    expect(fileManager.list).toHaveBeenCalledTimes(1);
  });

  test('a vault read that fails leaves the public names and logs one warning with no file name', async () => {
    const { handler } = await init([PUBLIC_LABS, VAULT_LABS], true, true);
    const node = await link(handler, 'labs.pdf', VAULT_PAGE, ALICE);
    expect(node.getAttribute('href')).toBe('/attachments/pub-1');
    const warned = (logger.warn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(warned.filter((m) => m.startsWith('file.link.vault_names.failed'))).toHaveLength(1);
    expect(warned.join('\n')).not.toContain('labs.pdf');
  });

  test('a vault read whose error text holds a file name logs no file name', async () => {
    const { handler } = await init([PUBLIC_LABS, VAULT_LABS], true, 'bad front matter near title: scan.pdf');
    await link(handler, 'labs.pdf', VAULT_PAGE, ALICE);
    const warned = (logger.warn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(warned.filter((m) => m.startsWith('file.link.vault_names.failed'))).toHaveLength(1);
    expect(warned.join('\n')).not.toContain('scan.pdf');
  });

  test('a lookup logs the vault and the count, not a name', async () => {
    const { handler } = await init([VAULT_LABS, VAULT_ONLY]);
    await link(handler, 'labs.pdf', VAULT_PAGE, ALICE);
    expect(logger.debug).toHaveBeenCalledWith('file.link.vault_names store=records vault=health count=2');
  });

  test('with the flag at legacy a vault page resolves public names only and reads no vault', async () => {
    const { handler, fileManager } = await init([PUBLIC_LABS, VAULT_LABS], false);
    const node = await link(handler, 'labs.pdf', VAULT_PAGE, ALICE);
    expect(node.getAttribute('href')).toBe('/attachments/pub-1');
    expect(fileManager.list).toHaveBeenCalledTimes(1);
    expect(fileManager.list).toHaveBeenCalledWith(ALICE, { place: { kind: 'public' } });
  });
});
