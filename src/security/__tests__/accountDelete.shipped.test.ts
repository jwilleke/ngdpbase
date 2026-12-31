/**
 * #2007 slice 1 — the shipped `account-delete` permission, asked of the real
 * PDP over the SHIPPED policies and the real step-up rule over the shipped
 * permission definitions.
 *
 * Every signed-in role may delete its own account except demo-admin (a demo
 * visitor changes nothing lasting), executive and vault-owner, which are never
 * an account's only role (the same exclusions as `token-mint`). Anonymous may
 * not. The permission asks for a fresh sign-in whenever step-up is on.
 */
vi.unmock('../../managers/PolicyEvaluator');

import fs from 'fs';
import path from 'path';
import PolicyEvaluator from '../../managers/PolicyEvaluator';
import AuthManager from '../../managers/AuthManager';
import PolicyDecisionPoint from '../PolicyDecisionPoint';
import { markSubject } from '../../context/coreMint';

const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../config/app-default-config.json'), 'utf8')) as Record<string, unknown>;
const roles = Object.keys(shipped['ngdpbase.roles.definitions'] as Record<string, unknown>);

const configManager = {
  getProperty: (k: string, d: unknown) => (k === 'ngdpbase.auth.step-up' ? { 'max-age-minutes': 5 } : k in shipped ? shipped[k] : d)
};
const managers: Record<string, unknown> = { ConfigurationManager: configManager };
const engine = { getManager: (n: string) => managers[n] ?? null } as never;
const evaluator = new PolicyEvaluator(engine);
(evaluator as unknown as { configManager: unknown }).configManager = configManager;
managers.PolicyEvaluator = evaluator;
const pdp = new PolicyDecisionPoint(engine);
managers.PolicyDecisionPoint = pdp;
const auth = new AuthManager(engine);
managers.AuthManager = auth;

const as = (role: string) => (markSubject({ username: 'u', roles: [role], isAuthenticated: role !== 'anonymous', signIn: undefined })) as never;
const never = new Set(['anonymous', 'vault-owner', 'demo-admin', 'executive']);

describe('account-delete as shipped (#2007)', () => {
  test('every signed-in role except demo-admin, executive and vault-owner holds it, and anonymous does not', async () => {
    const holds = async (role: string) => pdp.holds(as(role), 'account-delete');
    const lacking: string[] = [];
    for (const role of roles.filter((r) => !never.has(r))) if (!(await holds(role))) lacking.push(role);
    expect(lacking).toEqual([]);
    for (const role of never) expect(await holds(role)).toBe(false);
  });

  test('with step-up on, a stale sign-in is refused and a delegated credential never satisfies it', () => {
    expect(auth.stepUpNeeded('account-delete', undefined, ['reader'], false)).toBe(true);
    expect(auth.stepUpNeeded('account-delete', undefined, ['reader'], true)).toBe(true);
  });
});
