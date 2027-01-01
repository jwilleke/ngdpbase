/**
 * #3274: a file record gets the same permission walk as a page. The walk
 * (`canUserAccessPage`, `walkPageTiers`) runs unchanged; the one difference is
 * the action name the policies and the delegation ceilings are asked: `asset-*`
 * for a file, `page-*` for a page.
 *
 * Run against a real PolicyEvaluator, PolicyDecisionPoint and
 * PolicyInformationPoint over test policies that pair page-X with asset-X, so
 * "the same front matter gives the same decision" is a comparison of the two
 * calls, never a table of expected values.
 */

vi.unmock('../../managers/PageManager');

import fs from 'fs';
import path from 'path';
import PolicyInformationPoint from '../PolicyInformationPoint';
import PolicyDecisionPoint from '../PolicyDecisionPoint';
import PageManager from '../../managers/PageManager';
import PolicyEvaluator from '../../managers/PolicyEvaluator';
import { formatPrivatePageName, SHARED_FOLDER_OWNER } from '../../utils/privateStorePath';
import type { ActorContext } from '../../context/ActorContext';
import { markSubject } from '../../context/coreMint';

/** The shipped configuration: it declares the resource types and permissions the policies are written in. */
const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../config/app-default-config.json'), 'utf8')) as Record<string, unknown>;

const pair = (id: string, role: string, verb: string) => ({
  id,
  name: id,
  priority: 50,
  effect: 'allow',
  subjects: [{ type: 'role', value: role }],
  resources: [{ type: 'page', pattern: '*' }],
  actions: [`page-${verb}`, `asset-${verb}`]
});
const VAULT_OWNER = {
  id: 'vault-owner-test',
  name: 'vault-owner-test',
  priority: 50,
  effect: 'allow',
  subjects: [{ type: 'role', value: 'vault-owner' }],
  resources: [{ type: 'vault', pattern: '*' }],
  actions: ['page-read', 'page-edit', 'page-delete', 'asset-read', 'asset-edit', 'asset-delete']
};
const SHARED_DEFAULT = {
  id: 'shared-default-test',
  name: 'shared-default-test',
  priority: 50,
  effect: 'allow',
  subjects: [{ type: 'role', value: 'vault-owner' }],
  resources: [{ type: 'shared-folder', pattern: 'shared/default' }],
  actions: ['shared-folder-read', 'shared-folder-file']
};
const POLICIES = [pair('r', 'rd', 'read'), pair('w', 'wr', 'edit'), pair('d', 'dl', 'delete'), VAULT_OWNER, SHARED_DEFAULT];

/** The stub role store: the roles each account holds, filled by `user` below. Each account name stands for one set of roles. */
const ROLE_STORE: Record<string, string[]> = {};
const user = (username: string, roles: string[]): ActorContext => {
  ROLE_STORE[username] = roles;
  return (markSubject({ username, roles, isAuthenticated: true })) as never;
};
const anonymous = (): ActorContext => (markSubject({ username: 'Anonymous', roles: ['anonymous'], isAuthenticated: false })) as never;

const PLACES: Record<string, string> = {
  public: 'Quarterly',
  'own vault': formatPrivatePageName('molly', 'default', 'Quarterly'),
  "another's vault": formatPrivatePageName('bob', 'default', 'Quarterly'),
  'shared folder': formatPrivatePageName(SHARED_FOLDER_OWNER, 'default', 'Quarterly')
};
const AUDIENCES: Record<string, Record<string, unknown>> = {
  none: {},
  'names molly': { audience: ['molly'] },
  'names bob': { audience: ['bob'] }
};
const CALLERS: Record<string, ActorContext> = {
  molly: user('molly', ['rd', 'wr', 'dl', 'vault-owner']),
  'eve (policy roles only)': user('eve', ['rd', 'wr', 'dl']),
  'eve (read only)': user('eve-ro', ['rd']),
  anonymous: anonymous()
};
const meta = (title: string, extra: Record<string, unknown>) => ({ title, uuid: `u-${title}`, lastModified: '', 'system-category': 'general', ...extra });

function engineOver(policies: unknown[]) {
  const managers: Record<string, unknown> = {
    ConfigurationManager: {
      getProperty: (key: string, def: unknown) => (key === 'ngdpbase.access.policies' ? policies : key === 'ngdpbase.system.principal' ? 'system' : key in shipped ? shipped[key] : def),
      getUnresolvedProperty: (key: string, def: unknown) => (key === 'ngdpbase.access.policies' ? policies : key in shipped ? shipped[key] : def),
      getResolvedDataPath: () => '/tmp/ngdp-file-walk-test',
      isInitialized: () => true
    },
    // The PDP asks the PIP for the roles an account holds; the stub role store answers.
    UserManager: { getUser: async (name: string) => (name in ROLE_STORE ? { username: name, isActive: true } : null) },
    RoleManager: { resolveUserRoles: async (_ctx: unknown, name: string) => ROLE_STORE[name] ?? [] }
  };
  const engine = { getManager: (name: string) => managers[name] ?? null } as never;
  return { engine, managers };
}

async function realPip(policies: unknown[]): Promise<PolicyInformationPoint> {
  const { engine, managers } = engineOver(policies);
  const evaluator = new PolicyEvaluator(engine);
  const pdp = new PolicyDecisionPoint(engine);
  managers.PolicyEvaluator = evaluator;
  managers.PolicyDecisionPoint = pdp;
  await evaluator.initialize();
  const pip = new PolicyInformationPoint(engine);
  await pip.initialize();
  managers.PolicyInformationPoint = pip;
  // Tier 0, the vault's container rule, on a real PageManager: it reads only the name and the subject, no provider.
  const container = new PageManager({ getManager: () => null });
  managers.PageManager = { checkPrivatePageAccess: (...args: Parameters<PageManager['checkPrivatePageAccess']>) => container.checkPrivatePageAccess(...args) };
  return pip;
}

describe('a file record gets the page walk (#3274)', () => {
  let pip: PolicyInformationPoint;
  beforeEach(async () => {
    pip = await realPip(POLICIES);
  });

  test('parity: the same front matter on a page and on a file gives the same decision, over place, audience and caller', async () => {
    const seen = { allowed: 0, refused: 0 };
    for (const [place, name] of Object.entries(PLACES)) {
      for (const [audience, extra] of Object.entries(AUDIENCES)) {
        for (const [who, caller] of Object.entries(CALLERS)) {
          for (const action of ['view', 'edit', 'delete']) {
            const metadata = meta('Quarterly', extra) as never;
            const asPage = await pip.pageAffordanceFor(caller as never, name, action, metadata);
            const asFile = await pip.pageAffordanceFor(caller as never, name, action, metadata, 'file');
            expect(asFile, `${place} / audience ${audience} / ${who} / ${action}`).toBe(asPage);
            seen[asPage ? 'allowed' : 'refused']++;
          }
        }
      }
    }
    // The table is not all one answer.
    expect(seen.allowed).toBeGreaterThan(10);
    expect(seen.refused).toBeGreaterThan(10);
  });

  test("a file in someone else's vault or outside its audience is refused, one in the caller's own vault is allowed", async () => {
    const eve = user('eve-vault', ['rd', 'wr', 'dl', 'vault-owner']);
    const molly = CALLERS.molly;
    const mollysVault = formatPrivatePageName('molly', 'default', 'Lease.pdf');
    const metadata = meta('Lease.pdf', { encodingFormat: 'application/pdf' }) as never;
    expect(await pip.pageAffordanceFor(eve as never, mollysVault, 'view', metadata, 'file')).toBe(false);
    expect(await pip.pageAffordanceFor(molly as never, mollysVault, 'view', metadata, 'file')).toBe(true);
    const restricted = meta('Plan.pdf', { audience: ['bob'] }) as never;
    expect(await pip.pageAffordanceFor(molly as never, 'Plan.pdf', 'view', restricted, 'file')).toBe(false);
  });

  test('a file asks asset-*, a page asks page-*: a policy naming only one decides only its own kind', async () => {
    const assetOnly = await realPip([{ ...pair('a', 'rd', 'read'), actions: ['asset-read'] }]);
    const pageOnly = await realPip([{ ...pair('p', 'rd', 'read'), actions: ['page-read'] }]);
    const rd = user('rita', ['rd']) as never;
    const metadata = meta('Doc', {}) as never;
    expect(await assetOnly.pageAffordanceFor(rd, 'Doc', 'view', metadata, 'file')).toBe(true);
    expect(await assetOnly.pageAffordanceFor(rd, 'Doc', 'view', metadata)).toBe(false);
    expect(await pageOnly.pageAffordanceFor(rd, 'Doc', 'view', metadata, 'file')).toBe(false);
    expect(await pageOnly.pageAffordanceFor(rd, 'Doc', 'view', metadata)).toBe(true);
  });

  test('a page never becomes a file by its front matter: encodingFormat on a page does not change the action it asks', async () => {
    const pageOnly = await realPip([{ ...pair('p', 'rd', 'read'), actions: ['page-read'] }]);
    const assetOnly = await realPip([{ ...pair('a', 'rd', 'read'), actions: ['asset-read'] }]);
    const rd = user('rita', ['rd']) as never;
    const claimsPdf = meta('Doc', { encodingFormat: 'application/pdf' }) as never;
    expect(await pageOnly.pageAffordanceFor(rd, 'Doc', 'view', claimsPdf)).toBe(true);
    expect(await assetOnly.pageAffordanceFor(rd, 'Doc', 'view', claimsPdf)).toBe(false);
  });

  test('the author lock still binds a file: edit is refused to anyone but the author, as for a page', async () => {
    const wr = user('wanda', ['wr']) as never;
    const authorLocked = meta('Doc', { 'author-lock': true, author: 'someone-else' }) as never;
    const asPage = await pip.pageAffordanceFor(wr, 'Doc', 'edit', authorLocked);
    const asFile = await pip.pageAffordanceFor(wr, 'Doc', 'edit', authorLocked, 'file');
    expect(asFile).toBe(asPage);
  });

  test('the door records a refusal of a file as it does a page', async () => {
    const eve = user('eve-vault-ro', ['rd', 'vault-owner']) as never;
    const name = formatPrivatePageName('molly', 'default', 'Lease.pdf');
    const metadata = meta('Lease.pdf', { encodingFormat: 'application/pdf' }) as never;
    expect(await pip.canUserAccessPage(eve, name, 'view', metadata, 'file')).toBe(false);
  });
});

describe('a file record meets the same delegation ceilings, in asset-* names (#3274)', () => {
  /** What the issuer or the actor holds live. */
  let held: string[];
  /** The proxy grant on file. */
  let proxyGrants: Map<string, { owner: string; proxy: string; permissions: string[] }>;

  function ceilingPip(): PolicyInformationPoint {
    const managers: Record<string, unknown> = {};
    const engine = { getManager: (name: string) => managers[name] ?? null } as never;
    managers.ConfigurationManager = { getProperty: (_k: string, d: unknown) => d, getResolvedDataPath: () => '/tmp/ngdp-file-walk-ceiling', isInitialized: () => true };
    // Policy allows every signed-in user every action, so only a ceiling can refuse.
    managers.PolicyEvaluator = {
      evaluateAccess: async ({ userContext }: { userContext: { roles?: string[] } }) => {
        const anon = (userContext.roles ?? []).includes('anonymous');
        return { hasDecision: true, allowed: !anon, reason: 'test', policyName: anon ? 'deny-anon' : 'allow-all' };
      },
      compile: (userContext: { roles?: string[] }) => () => {
        const anon = (userContext.roles ?? []).includes('anonymous');
        return { allowed: !anon, hasDecision: true };
      }
    };
    managers.AuthManager = { stepUpNeeded: () => false, liveProxyGrant: (id: string) => proxyGrants.get(id) ?? null };
    const pdp = new PolicyDecisionPoint(engine);
    vi.spyOn(pdp, 'userHoldsPermission').mockImplementation(async (_u: string, action: string) => held.includes(action));
    vi.spyOn(pdp as never, 'issuerHoldsInVault').mockImplementation((async (_u: string, action: string) => held.includes(action)));
    managers.PolicyDecisionPoint = pdp;
    managers.PolicyInformationPoint = { subjectFor: async (u: string) => (markSubject({ username: u, roles: ['r'], isAuthenticated: true })), resolveSubjectNow: async (u: string) => (markSubject({ username: u, roles: ['r'], isAuthenticated: true })) };
    return new PolicyInformationPoint(engine);
  }

  const signedIn = (extra: Record<string, unknown>) => (markSubject({ username: 'jim', roles: ['editor', 'Authenticated'], isAuthenticated: true, ...extra })) as never;
  const meta2 = { title: 'Doc', uuid: 'u-doc', lastModified: '', 'system-category': 'general', 'user-keywords': ['trip'] } as never;

  beforeEach(() => {
    held = ['page-read', 'asset-read', 'page-edit', 'asset-edit'];
    proxyGrants = new Map([['g1', { owner: 'mom', proxy: 'jim', permissions: ['page-read', 'asset-read', 'vault-proxy'] }]]);
  });

  test('a token scope: page-read admits a page and refuses a file, asset-read the other way round', async () => {
    const pip = ceilingPip();
    await pip.initialize();
    const viaPageScope = signedIn({ viaToken: { id: 't1', name: 'laptop', scopes: ['page-read'] } });
    const viaAssetScope = signedIn({ viaToken: { id: 't2', name: 'laptop', scopes: ['asset-read'] } });
    expect(await pip.pageAffordanceFor(viaPageScope, 'Doc', 'view', meta2)).toBe(true);
    expect(await pip.pageAffordanceFor(viaPageScope, 'Doc', 'view', meta2, 'file')).toBe(false);
    expect(await pip.pageAffordanceFor(viaAssetScope, 'Doc', 'view', meta2, 'file')).toBe(true);
    expect(await pip.pageAffordanceFor(viaAssetScope, 'Doc', 'view', meta2)).toBe(false);
  });

  test('a share: its actions name asset-read for a file, page-read for a page, and the issuer must hold the one asked', async () => {
    const pip = ceilingPip();
    await pip.initialize();
    const share = (action: string) => (markSubject({
      username: 'Anonymous',
      roles: ['anonymous', 'All'],
      isAuthenticated: false,
      viaShare: { id: 's1', issuer: 'jim', actions: [action], resources: [{ type: 'page', pattern: 'keyword:trip' }], expiresAt: null }
    })) as never;
    // The control: with the policy that gives anonymous nothing, a share is the only way in.
    expect(await pip.pageAffordanceFor(share('page-read'), 'Doc', 'view', meta2)).toBe(true);
    expect(await pip.pageAffordanceFor(share('page-read'), 'Doc', 'view', meta2, 'file')).toBe(false);
    expect(await pip.pageAffordanceFor(share('asset-read'), 'Doc', 'view', meta2, 'file')).toBe(true);
    expect(await pip.pageAffordanceFor(share('asset-read'), 'Doc', 'view', meta2)).toBe(false);
    held = ['page-read'];
    expect(await pip.pageAffordanceFor(share('asset-read'), 'Doc', 'view', meta2, 'file')).toBe(false);
  });

  test('a proxy: the grant must carry asset-read to open a file, and revoking it ends it', async () => {
    const pip = ceilingPip();
    await pip.initialize();
    const proxy = (scopes: string[]) => (markSubject({
      username: 'mom', roles: ['r'], isAuthenticated: true, signIn: { at: 'fresh' }, aalCap: 1,
      viaProxy: { kind: 'proxy', grantId: 'g1', actor: 'jim', scopes }
    })) as never;
    expect(await pip.pageAffordanceFor(proxy(['page-read', 'asset-read']), 'Doc', 'view', meta2, 'file')).toBe(true);
    expect(await pip.pageAffordanceFor(proxy(['page-read']), 'Doc', 'view', meta2, 'file')).toBe(false);
    proxyGrants.delete('g1');
    expect(await pip.pageAffordanceFor(proxy(['page-read', 'asset-read']), 'Doc', 'view', meta2, 'file')).toBe(false);
  });
});
