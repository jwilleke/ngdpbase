/**
 * #2929 — a signed-in person reads at least what an anonymous visitor reads.
 *
 * An account holding admin + vault-owner and no reader signs in with a
 * password; admin (required-aal 2) steps down, leaving vault-owner, which no
 * shipped policy granted page-read. The public page anonymous visitors read
 * was refused with default_deny. An agent token or an OAuth access token at
 * AAL1 steps admin down the same way.
 *
 * Run against the SHIPPED policies and role levels, a real PolicyEvaluator,
 * PolicyDecisionPoint and PolicyInformationPoint. The session's roles come from
 * `AuthManager.subjectRoles`, as `app.ts` sets them; the site offers passkeys,
 * so admin's level 2 is reachable and a password session sits below it.
 */

import fs from 'fs';
import path from 'path';
import PolicyInformationPoint from '../PolicyInformationPoint';
import PolicyDecisionPoint from '../PolicyDecisionPoint';
import PolicyEvaluator from '../../managers/PolicyEvaluator';
import RoleManager from '../../managers/RoleManager';
import AuthManager from '../../managers/AuthManager.js';
import { formatPrivatePageName, parsePrivatePageName } from '../../utils/privateStorePath';
import { mayEnterVaultAtDoor } from '../../utils/privateStoreAccess';
import type { ActorContext } from '../../context/ActorContext';
import { markSubject } from '../../context/coreMint';

const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../config/app-default-config.json'), 'utf8')) as Record<string, unknown>;

const meta = (extra: Record<string, unknown> = {}) =>
  ({ title: 'P', uuid: 'u1', lastModified: '', 'system-category': 'general', author: 'system', ...extra });
/** The stub role store: the roles an account holds as its subject was made, set by `hold`. The PDP asks the PIP, which reads them, for every decision. */
const HELD: Record<string, string[]> = {};
const hold = (username: string, roles: string[]) => { HELD[username] = roles; };
const anonymous = markSubject({ username: 'Anonymous', roles: ['anonymous'], isAuthenticated: false });

describe('#2929 a signed-in person keeps public read (shipped policies)', () => {
  let pip: PolicyInformationPoint;
  let pdp: PolicyDecisionPoint;
  let am: AuthManager;

  beforeEach(async () => {
    const config: Record<string, unknown> = { ...shipped };
    const managers: Record<string, unknown> = {
      ConfigurationManager: { getProperty: (key: string, def: unknown) => (key in config ? config[key] : def) },
      ValidationManager: { getDefaultSystemCategory: () => 'general' },
      AuditManager: { logAuditEvent: () => Promise.resolve() },
      ShareManager: { isEncryptedVault: () => Promise.resolve(false) },
      UserManager: { getUser: (name: string) => Promise.resolve(name in HELD ? { username: name, isActive: true } : null) },
      PageManager: {
        checkPrivatePageAccess: async (ctx: { userContext?: ActorContext }, name: string, adminEntry = 'none') => {
          const parsed = parsePrivatePageName(name);
          if (!parsed) return null;
          if (!ctx.userContext) return false;
          return mayEnterVaultAtDoor(adminEntry === 'none' ? null : pdp, ctx.userContext, { owner: parsed.owner, vault: parsed.store, resource: name }, adminEntry === 'record');
        }
      }
    };
    const engine = { getManager: (name: string) => managers[name] ?? null } as never;
    const roleManager = new RoleManager(engine);
    vi.spyOn(roleManager, 'resolveUserRoles').mockImplementation((_ctx: unknown, name: string) => Promise.resolve(HELD[name] ?? []));
    managers.RoleManager = roleManager;
    am = new AuthManager(engine);
    vi.spyOn(am, 'reachableAal').mockReturnValue(2);
    managers.AuthManager = am;
    const evaluator = new PolicyEvaluator(engine);
    pdp = new PolicyDecisionPoint(engine);
    managers.PolicyEvaluator = evaluator;
    managers.PolicyDecisionPoint = pdp;
    await evaluator.initialize();
    pip = new PolicyInformationPoint(engine);
    await pip.initialize();
    managers.PolicyInformationPoint = pip;
  });

  /** The request subject of a password (AAL1) session for an account holding `roles`. */
  const passwordSession = (username: string, roles: string[]) => {
    const session = markSubject({ username, isAuthenticated: true, ...am.subjectRoles(roles, 1) });
    hold(username, session.roles);
    return session;
  };

  const may = (subject: unknown, action: string, pageMetadata: unknown, pageName = 'Grandpa of the Future') =>
    pip.checkPagePermissionWithContext({ pageName, userContext: subject, pageMetadata }, action);

  test('admin steps down at a password sign-in, leaving vault-owner', () => {
    expect(passwordSession('jim', ['admin', 'vault-owner']).roles).toEqual(['vault-owner']);
  });

  test('the stepped-down admin views a public general page, reads public attachments and searches', async () => {
    const jim = passwordSession('jim', ['admin', 'vault-owner']);
    expect(await may(jim, 'view', meta())).toBe(true);
    expect(await pdp.permits(jim, 'asset-read')).toBe(true);
    expect(await pdp.permits(jim, 'search-page')).toBe(true);
  });

  test('the stepped-down admin is still refused a vault page, an audience it is not in, and admin actions', async () => {
    const jim = passwordSession('jim', ['admin', 'vault-owner']);
    expect(await may(jim, 'view', meta({ author: 'alice' }), formatPrivatePageName('alice', 'default', 'Diary'))).toBe(false);
    expect(await may(jim, 'view', meta({ audience: ['editor'] }))).toBe(false);
    for (const action of ['admin-system', 'admin-users', 'admin-roles']) expect(await pdp.permits(jim, action)).toBe(false);
    expect(await may(jim, 'edit', meta())).toBe(false);
    // The same account signed in with a passkey holds them.
    const passkey = markSubject({ username: 'jim', isAuthenticated: true, ...am.subjectRoles(['admin', 'vault-owner'], 2) });
    hold('jim', passkey.roles);
    expect(await pdp.permits(passkey, 'admin-system')).toBe(true);
  });

  test('a signed-in user whose only role is vault-owner reads public pages', async () => {
    const vera = passwordSession('vera', ['vault-owner']);
    expect(await may(vera, 'view', meta())).toBe(true);
    expect(await pdp.permits(vera, 'asset-read')).toBe(true);
    expect(await pdp.permits(vera, 'search-page')).toBe(true);
  });

  test('anonymous still reads public pages and is refused vault pages and restricted audiences', async () => {
    expect(await may(anonymous, 'view', meta())).toBe(true);
    expect(await may(anonymous, 'view', meta({ author: 'alice' }), formatPrivatePageName('alice', 'default', 'Diary'))).toBe(false);
    expect(await may(anonymous, 'view', meta({ audience: ['editor'] }))).toBe(false);
  });

  describe('a bearer token at AAL1: an agent token and an OAuth access token', () => {
    const READS = ['page-read', 'asset-read', 'search-page'];
    // As bearerAuth's contextFor builds it: the account's roles at the token's level, its scopes alongside.
    const tokenActor = (viaToken: Record<string, unknown>) => {
      const roles = am.rolesAtSignIn(['admin', 'vault-owner'], 1).kept;
      hold('jim', roles);
      return markSubject({ username: 'jim', isAuthenticated: true, roles, viaToken });
    };
    const actors = {
      'agent token': () => tokenActor({ id: 't1', name: 'mcp', scopes: [...READS, 'admin-system'] }),
      'OAuth access token': () => tokenActor({ id: 't2', name: 'oauth', clientId: 'c1', audience: 'https://example.test/api', scopes: [...READS, 'admin-system'] })
    };

    for (const [kind, actor] of Object.entries(actors)) {
      test(`${kind}: admin steps down, and it views a public page, reads attachments and searches`, async () => {
        expect(actor().roles).toEqual(['vault-owner']);
        expect(await may(actor(), 'view', meta())).toBe(true);
        expect(await pdp.permits(actor(), 'asset-read')).toBe(true);
        expect(await pdp.permits(actor(), 'search-page')).toBe(true);
      });

      test(`${kind}: still refused a vault page, an audience it is not in, and admin actions its scope names`, async () => {
        expect(await may(actor(), 'view', meta({ author: 'alice' }), formatPrivatePageName('alice', 'default', 'Diary'))).toBe(false);
        expect(await may(actor(), 'view', meta({ audience: ['editor'] }))).toBe(false);
        expect(await pdp.permits(actor(), 'admin-system')).toBe(false);
      });
    }

    test('a token without a read scope is refused the read, whatever the policy grants', async () => {
      const noRead = tokenActor({ id: 't3', name: 'narrow', scopes: ['search-page'] });
      expect(await may(noRead, 'view', meta())).toBe(false);
      expect(await pdp.permits(noRead, 'asset-read')).toBe(false);
    });
  });
});
