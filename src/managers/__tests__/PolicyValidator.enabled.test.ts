/**
 * #1640 — `enabled` on a policy is a boolean. A string "false" would read as in force, so the
 * save check refuses it, and a disabled policy that is malformed is still reported.
 *
 * @jest-environment node
 */
import PolicyValidator from '../PolicyValidator';
import fs from 'fs';
import path from 'path';

const core = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../config/app-default-config.json'), 'utf8')) as Record<string, unknown>;

async function validator(): Promise<PolicyValidator> {
  const engine = { getManager: (name: string) => (name === 'ConfigurationManager' ? { getProperty: (k: string, d: unknown) => (k in core ? core[k] : d), getUnresolvedProperty: (k: string, d: unknown) => (k in core ? core[k] : d) } : null) };
  const v = new PolicyValidator(engine);
  await v.initialize();
  return v;
}
const policy = (extra: Record<string, unknown>) => [{ id: 'p', name: 'p', effect: 'allow', subjects: [{ type: 'role', value: 'editor' }], resources: [{ type: 'system-category', pattern: 'general' }], actions: ['page-edit'], ...extra }];

describe('#1640 policyProblems and "enabled"', () => {
  test('true, false and no flag are accepted', async () => {
    const v = await validator();
    for (const extra of [{}, { enabled: true }, { enabled: false }]) expect(v.policyProblems(policy(extra))).toEqual([]);
  });

  test('a string "false" is refused, so it cannot sit in force by mistake', async () => {
    const problems = (await validator()).policyProblems(policy({ enabled: 'false' }));
    expect(problems.join(' ')).toContain('enabled');
  });

  test('a disabled policy naming an unknown permission is still reported', async () => {
    const problems = (await validator()).policyProblems(policy({ enabled: false, actions: ['no-such-permission'] }));
    expect(problems.join(' ')).toContain("action 'no-such-permission' is not a defined permission");
  });
});
