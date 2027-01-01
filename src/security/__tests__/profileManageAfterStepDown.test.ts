/**
 * #448 — no lockout: when a session's site roles step down for their
 * required-aal, the person still holds profile-manage through vault-owner (the
 * role every account is given), so they can reach their profile and enrol a
 * passkey. Asked of the real PDP over the SHIPPED policies.
 */
vi.unmock('../../managers/PolicyEvaluator');

import fs from 'fs';
import path from 'path';
import PolicyEvaluator from '../../managers/PolicyEvaluator';
import PolicyDecisionPoint from '../PolicyDecisionPoint';
import PolicyInformationPoint from '../PolicyInformationPoint';
import { markSubject } from '../../context/coreMint';

const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../config/app-default-config.json'), 'utf8')) as Record<string, unknown>;

const held: Record<string, string[]> = {};

describe('profile-manage survives a step-down (#448)', () => {
  const pdp = (() => {
    const configManager = { getProperty: (k: string, d: unknown) => (k in shipped ? shipped[k] : d) };
    const managers: Record<string, unknown> = {
      ConfigurationManager: configManager,
      // The stub role store: what the account holds, set by `subject` below (the stepped-down list is what the store holds at the decision).
      UserManager: { getUser: (name: string) => Promise.resolve(name in held ? { username: name, isActive: true } : null) },
      RoleManager: { resolveUserRoles: (_ctx: unknown, name: string) => Promise.resolve(held[name] ?? []) }
    };
    const engine = { getManager: (n: string) => managers[n] ?? null } as never;
    const evaluator = new PolicyEvaluator(engine);
    (evaluator as unknown as { configManager: unknown }).configManager = configManager;
    managers.PolicyEvaluator = evaluator;
    const decider = new PolicyDecisionPoint(engine);
    managers.PolicyDecisionPoint = decider;
    managers.PolicyInformationPoint = new PolicyInformationPoint(engine);
    return decider;
  })();
  const subject = (roles: string[]) => {
    held.admin = roles;
    return markSubject({ username: 'admin', roles, isAuthenticated: true }) as never;
  };

  test('an admin/vault-owner account, admin stepped down: still profile-manage, no admin powers', async () => {
    expect(await pdp.permits(subject(['vault-owner']), 'profile-manage')).toBe(true);
    expect(await pdp.permits(subject(['vault-owner']), 'admin-system')).toBe(false);
  });

  test('anonymous never gets profile-manage', async () => {
    expect(await pdp.permits(markSubject({ username: 'anonymous', roles: ['anonymous'], isAuthenticated: false }), 'profile-manage')).toBe(false);
  });
});
