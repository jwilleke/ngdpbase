/**
 * #3173 (step of #1825): a refused read or edit of a private or vault page
 * records the page's owner on the `authorization-deny` row, so the owner's
 * "Who accessed my data" list shows the attempt.
 *
 * The rows go through a real FileAuditProvider and are read back through
 * `searchEntriesAbout`, the query behind `/profile/access`, so these tests
 * fail when the row carries no owner, and not only when a field is missing.
 *
 * Sabotage check: dropping the `owner` / `ownerUser` fields from
 * PolicyInformationPoint.auditDenial fails every test that expects a row in
 * verifya's list.
 */
vi.unmock('../../providers/FileAuditProvider');

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import PolicyInformationPoint from '../PolicyInformationPoint';
import PolicyDecisionPoint from '../PolicyDecisionPoint';
import PolicyEvaluator from '../../managers/PolicyEvaluator';
import FileAuditProvider from '../../providers/FileAuditProvider';
import { formatPrivatePageName, parsePrivatePageName } from '../../utils/privateStorePath';
import { mayActInPrivateContainer } from '../../utils/privateStoreAccess';
import { fakeIdentityManager } from '../../test-support/identities';
import type { ActorContext } from '../../context/ActorContext';
import { markSubject } from '../../context/coreMint';

const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../config/app-default-config.json'), 'utf8')) as Record<string, unknown>;

const IDS: Record<string, string> = {
  verifya: 'urn:uuid:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  verifyb: 'urn:uuid:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
};

const verifyb = markSubject({ username: 'verifyb', roles: ['reader', 'vault-owner', 'Authenticated'], isAuthenticated: true, ipAddress: '203.0.113.9' });

const NOTES = formatPrivatePageName('verifya', 'default', 'Notes');
const meta = (extra: Record<string, unknown> = {}) => ({ title: 'Notes', uuid: 'n1', lastModified: '', 'system-category': 'general', ...extra });

let dir: string;
let provider: FileAuditProvider;
let pip: PolicyInformationPoint;
let existing: Set<string>;
let identities: ReturnType<typeof fakeIdentityManager>;

async function build(opts: { identityDown?: boolean; noContainerRule?: boolean } = {}): Promise<void> {
  existing = new Set([NOTES]);
  identities = fakeIdentityManager(IDS, { down: opts.identityDown });
  const config: Record<string, unknown> = {
    ...shipped,
    'ngdpbase.audit.provider.file.logdirectory': dir,
    'ngdpbase.audit.provider.file.auditfilename': 'audit.log',
    'ngdpbase.audit.provider.file.archivefilename': 'audit-archive.log',
    'ngdpbase.audit.provider.file.maxfilesize': '1MB',
    'ngdpbase.audit.provider.file.maxfiles': 5,
    'ngdpbase.audit.flushinterval': 100000
  };
  const managers: Record<string, unknown> = {
    ConfigurationManager: { getProperty: (key: string, def: unknown) => (key in config ? config[key] : def), getResolvedDataPath: () => dir },
    IdentityManager: identities,
    PageManager: {
      pageExists: (name: string) => existing.has(name),
      // The real container rule, as PageManager applies it; without it the door falls back to frontmatter `private` and `author`.
      checkPrivatePageAccess: opts.noContainerRule ? undefined : (ctx: { userContext?: ActorContext }, name: string) => {
        const parsed = parsePrivatePageName(name);
        if (!parsed) return Promise.resolve(null);
        return Promise.resolve(!!ctx.userContext && mayActInPrivateContainer(ctx.userContext, parsed.owner, { vault: parsed.store }));
      }
    }
  };
  const engine = { getManager: (name: string) => managers[name] ?? null } as never;
  provider = new FileAuditProvider(engine);
  await provider.initialize();
  managers.AuditManager = provider;
  const evaluator = new PolicyEvaluator(engine);
  const pdp = new PolicyDecisionPoint(engine);
  managers.PolicyEvaluator = evaluator;
  managers.PolicyDecisionPoint = pdp;
  await evaluator.initialize();
  pip = new PolicyInformationPoint(engine);
  await pip.initialize();
  managers.PolicyInformationPoint = pip;
}

/**
 * The refusal is fire-and-forget: its row is queued only after the provider's first
 * event has read the audit log from disk, which no count of event-loop ticks waits for.
 * Flush and count the `authorization-deny` rows until `expectedRows` have landed, so a
 * test that expects no row about the owner still waits for the refusal's own row.
 */
async function settle(audit: FileAuditProvider, expectedRows: number): Promise<void> {
  await vi.waitFor(async () => {
    await audit.flush();
    const found = await audit.searchAuditLogs({ eventType: 'authorization-deny' }, { limit: 100 });
    expect(found.total).toBe(expectedRows);
  }, { timeout: 5000, interval: 20 });
}

/** What `/profile/access` lists for `person`, as `searchEntriesAbout` is asked for it. */
async function listFor(person: string, view: 'normal' | 'all', ownerId?: string): Promise<Array<{ user?: string; resource?: string; action?: string; metadata?: Record<string, unknown> }>> {
  const found = await provider.searchEntriesAbout(person, { view, ...(ownerId ? { ownerId } : {}) });
  return found.results as never;
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ngdp-audit-3173-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await provider?.close();
  // Scoped to this test's own temp dir, never a live data tree.
  await fs.remove(dir);
});

describe('a refused private or vault page names its owner on the row (#3173)', () => {
  test('verifyb refused on verifya\'s vault page, read and edit: verifya\'s Normal view lists both, naming verifyb', async () => {
    await build();
    // The page door in front of /vaults/:owner/:store/:title and its /edit (privatePageRoute).
    expect(pip.canAccessPrivateContainer(verifyb, 'verifya', `page:${NOTES}`, 'view')).toBe(false);
    expect(pip.canAccessPrivateContainer(verifyb, 'verifya', `page:${NOTES}`, 'edit')).toBe(false);
    await settle(provider, 2);

    const rows = await listFor('verifya', 'normal', IDS.verifya);
    expect(rows.map((r) => [r.user, r.action, r.resource]).sort()).toEqual([
      ['verifyb', 'edit', `page:${NOTES}`],
      ['verifyb', 'view', `page:${NOTES}`]
    ]);
    // The same metadata as the other owner-bearing emitters: the identity @id, and the username beside it.
    expect(rows[0].metadata).toMatchObject({ owner: IDS.verifya, ownerUser: 'verifya' });
  });

  test('verifyb\'s own Normal view shows no row about verifya', async () => {
    await build();
    pip.canAccessPrivateContainer(verifyb, 'verifya', `page:${NOTES}`, 'view');
    await settle(provider, 1);
    expect(await listFor('verifyb', 'normal', IDS.verifyb)).toEqual([]);
  });

  test('the same refusal through the page door (a page whose metadata was read) names the owner', async () => {
    await build();
    expect(await pip.checkPagePermissionWithContext({ pageName: NOTES, userContext: verifyb, pageMetadata: meta() }, 'view')).toBe(false);
    await settle(provider, 1);
    const rows = await listFor('verifya', 'normal', IDS.verifya);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ user: 'verifyb', resource: NOTES });
    expect(rows[0].metadata).toMatchObject({ owner: IDS.verifya, ownerUser: 'verifya' });
  });

  test('a private page not under a vault name takes the creator as its owner', async () => {
    // The first event reads the audit log from disk before its row is queued; a slow disk must not make the read come back empty.
    const real = (FileAuditProvider.prototype as any).loadChainHead;
    vi.spyOn(FileAuditProvider.prototype as any, 'loadChainHead').mockImplementation(async function (this: unknown) {
      await new Promise((r) => setTimeout(r, 200));
      return real.call(this);
    });
    await build({ noContainerRule: true });
    const ctx = { pageName: 'Journal', userContext: verifyb, pageMetadata: meta({ title: 'Journal', private: true, author: 'verifya' }) };
    expect(await pip.checkPagePermissionWithContext(ctx, 'view')).toBe(false);
    await settle(provider, 1);
    const rows = await listFor('verifya', 'normal', IDS.verifya);
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({ owner: IDS.verifya, ownerUser: 'verifya' });
  });

  test('a refused read of a page that does not exist writes no owner, and nothing for verifya', async () => {
    await build();
    const ghost = formatPrivatePageName('verifya', 'default', 'Ghost');
    pip.canAccessPrivateContainer(verifyb, 'verifya', `page:${ghost}`, 'view');
    await pip.checkPagePermissionWithContext({ pageName: ghost, userContext: verifyb, pageMetadata: undefined }, 'view');
    await settle(provider, 2);
    expect(await listFor('verifya', 'all', IDS.verifya)).toEqual([]);
    // The refusal itself is still recorded, as today.
    const mine = await listFor('verifyb', 'all', IDS.verifyb);
    expect(mine.length).toBeGreaterThan(0);
    for (const row of mine) expect(row.metadata?.owner).toBeUndefined();
  });

  test('a refusal of the owner themselves writes no owner', async () => {
    await build();
    // verifya lacks `vault-owner`: policy refuses their own vault page, as for #1539.
    const plain = markSubject({ username: 'verifya', roles: ['reader', 'Authenticated'], isAuthenticated: true });
    expect(await pip.checkPagePermissionWithContext({ pageName: NOTES, userContext: plain, pageMetadata: meta() }, 'view')).toBe(false);
    await settle(provider, 1);
    const rows = await listFor('verifya', 'all', IDS.verifya);
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata?.owner).toBeUndefined();
    expect(rows[0].metadata?.ownerUser).toBeUndefined();
  });

  test('a refused read of a public page writes no owner', async () => {
    await build();
    const ctx = { pageName: 'Main', userContext: verifyb, pageMetadata: meta({ title: 'Main', author: 'verifya' }) };
    await pip.checkPagePermissionWithContext(ctx, 'edit');
    await settle(provider, 1);
    expect(await listFor('verifya', 'normal', IDS.verifya)).toEqual([]);
  });

  test('the identity store down: the row is still written, the owner by username', async () => {
    await build({ identityDown: true });
    pip.canAccessPrivateContainer(verifyb, 'verifya', `page:${NOTES}`, 'view');
    await settle(provider, 1);
    const rows = await listFor('verifya', 'normal');
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({ owner: 'verifya', ownerUser: 'verifya' });
  });
});
