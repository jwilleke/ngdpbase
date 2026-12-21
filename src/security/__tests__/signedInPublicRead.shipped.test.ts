/**
 * #2929 — a signed-in person reads at least what an anonymous visitor reads.
 *
 * An account holding admin + vault-owner and no reader signs in with a
 * password; admin (required-aal 2) steps down, leaving vault-owner, which no
 * shipped policy granted page-read. The public page anonymous visitors read
 * was refused with default_deny.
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

const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../config/app-default-config.json'), 'utf8')) as Record<string, unknown>;

const meta = (extra: Record<string, unknown> = {}) =>
  ({ title: 'P', uuid: 'u1', lastModified: '', 'system-category': 'general', author: 'system', ...extra });
const anonymous = { username: 'Anonymous', roles: ['anonymous'], isAuthenticated: false };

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
    managers.RoleManager = new RoleManager(engine);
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
  const passwordSession = (username: string, roles: string[]) =>
    ({ username, isAuthenticated: true, ...am.subjectRoles(roles, 1) });

  const may = (subject: unknown, action: string, pageMetadata: unknown, pageName = 'Grandpa of the Future') =>
    pip.checkPagePermissionWithContext({ pageName, userContext: subject, pageMetadata }, action);

  test('admin steps down at a password sign-in, leaving vault-owner', () => {
    expect(passwordSession('jim', ['admin', 'vault-owner']).roles).toEqual(['vault-owner']);
  });

  test('the stepped-down admin views a public general page, reads public attachments and searches', async () => {
    const jim = passwordSession('jim', ['admin', 'vault-owner']);
    expect(await may(jim, 'view', meta())).toBe(true);
    expect(await pdp.permits(jim as never, 'asset-read')).toBe(true);
    expect(await pdp.permits(jim as never, 'search-page')).toBe(true);
  });

  test('the stepped-down admin is still refused a vault page, an audience it is not in, and admin actions', async () => {
    const jim = passwordSession('jim', ['admin', 'vault-owner']);
    expect(await may(jim, 'view', meta({ author: 'alice' }), formatPrivatePageName('alice', 'default', 'Diary'))).toBe(false);
    expect(await may(jim, 'view', meta({ audience: ['editor'] }))).toBe(false);
    for (const action of ['admin-system', 'admin-users', 'admin-roles']) expect(await pdp.permits(jim as never, action)).toBe(false);
    expect(await may(jim, 'edit', meta())).toBe(false);
    // The same account signed in with a passkey holds them.
    const passkey = { username: 'jim', isAuthenticated: true, ...am.subjectRoles(['admin', 'vault-owner'], 2) };
    expect(await pdp.permits(passkey as never, 'admin-system')).toBe(true);
  });

  test('a signed-in user whose only role is vault-owner reads public pages', async () => {
    const vera = passwordSession('vera', ['vault-owner']);
    expect(await may(vera, 'view', meta())).toBe(true);
    expect(await pdp.permits(vera as never, 'asset-read')).toBe(true);
    expect(await pdp.permits(vera as never, 'search-page')).toBe(true);
  });

  test('anonymous still reads public pages and is refused vault pages and restricted audiences', async () => {
    expect(await may(anonymous, 'view', meta())).toBe(true);
    expect(await may(anonymous, 'view', meta({ author: 'alice' }), formatPrivatePageName('alice', 'default', 'Diary'))).toBe(false);
    expect(await may(anonymous, 'view', meta({ audience: ['editor'] }))).toBe(false);
  });
});
