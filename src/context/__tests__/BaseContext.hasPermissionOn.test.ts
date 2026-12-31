/**
 * hasPermissionOn(action, pageName) — a capability asked about the page it is
 * for (#1539). For a vault page: the container rule (the owner, never a role)
 * and then the capability with the page's vault, so the `vault-owner` policy
 * decides. For any other page: the PDP asked about the page, which reads its
 * system-category from the PIP (#2255). Run against the SHIPPED policies.
 */
vi.unmock('../../managers/PolicyEvaluator');
import fs from 'fs';
import path from 'path';
import BaseContext, { type EngineLike } from '../BaseContext';
import PolicyEvaluator from '../../managers/PolicyEvaluator';
import PolicyDecisionPoint from '../../security/PolicyDecisionPoint';
import PolicyInformationPoint from '../../security/PolicyInformationPoint';
import { formatPrivatePageName } from '../../utils/privateStorePath';
import type { PermissionSubject } from '../../managers/UserManager.js';
import { markSubject } from '../coreMint';

class TestContext extends BaseContext {
  constructor(engine: EngineLike, subject: PermissionSubject | null) {
    super(engine, subject);
  }
}

const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../config/app-default-config.json'), 'utf8')) as Record<string, unknown>;

function engine(roles: Record<string, string[]>): EngineLike {
  const configManager = { getProperty: (key: string, def: unknown) => (key in shipped ? shipped[key] : def) };
  const managers: Record<string, unknown> = { ConfigurationManager: configManager };
  const e = { getManager: (n: string) => managers[n] ?? null } as EngineLike;
  managers.PolicyDecisionPoint = new PolicyDecisionPoint(e as never);
  const pe = new PolicyEvaluator(e as never);
  (pe as unknown as { configManager: unknown }).configManager = configManager;
  managers.PolicyEvaluator = pe;
  // #2255: the PIP reads a page's category from its frontmatter.
  managers.PageManager = { getPageMetadata: async (name: string) => (name === 'Main' ? { title: 'Main', uuid: 'm', 'system-category': 'general' } : null) };
  // The PDP asks the PIP for the roles an account holds; the stub role store answers.
  managers.UserManager = { getUser: async (name: string) => (name in roles ? { username: name, isActive: true } : null) };
  managers.RoleManager = { resolveUserRoles: async (_ctx: unknown, name: string) => roles[name] ?? [] };
  managers.PolicyInformationPoint = new PolicyInformationPoint(e as never);
  return e;
}

const subject = (username: string, roles: string[]) => (markSubject({ username, roles, isAuthenticated: true })) as PermissionSubject;
const engineFor = (username: string, roles: string[]) => engine({ [username]: roles });
const ALICE_DIARY = formatPrivatePageName('alice', 'default', 'Diary');

describe('hasPermissionOn (#1539)', () => {
  test('a reader with vault-owner may create and edit in their own vault', async () => {
    const ctx = new TestContext(engineFor('alice', ['reader', 'vault-owner']), subject('alice', ['reader', 'vault-owner']));
    expect(await ctx.hasPermissionOn('page-create', ALICE_DIARY)).toBe(true);
    expect(await ctx.hasPermissionOn('page-edit', ALICE_DIARY)).toBe(true);
  });

  test('…but not on a public page, where their role decides', async () => {
    const ctx = new TestContext(engineFor('alice', ['reader', 'vault-owner']), subject('alice', ['reader', 'vault-owner']));
    expect(await ctx.hasPermissionOn('page-edit', 'Main')).toBe(false);
    expect(await ctx.hasPermissionOn('page-read', 'Main')).toBe(true);
  });

  test('without vault-owner, even an editor is refused in their own vault', async () => {
    const ctx = new TestContext(engineFor('alice', ['editor']), subject('alice', ['editor']));
    expect(await ctx.hasPermissionOn('page-edit', ALICE_DIARY)).toBe(false);
    expect(await ctx.hasPermissionOn('page-edit', 'Main')).toBe(true);
  });

  test('another person’s vault is refused whatever their roles', async () => {
    const ctx = new TestContext(engineFor('bob', ['admin', 'vault-owner']), subject('bob', ['admin', 'vault-owner']));
    expect(await ctx.hasPermissionOn('page-read', ALICE_DIARY)).toBe(false);
    expect(await ctx.hasPermissionOn('page-create', ALICE_DIARY)).toBe(false);
  });
});
