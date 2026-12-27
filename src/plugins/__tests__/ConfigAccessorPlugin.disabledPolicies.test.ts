/**
 * #1640 — a disabled policy (`"enabled": false`) is not in force, so the access-policy
 * displays (`[{ConfigAccessor type='actions'}]` and `type='policies'`) leave it out, as the
 * PDP does. Otherwise the help page would list an action nobody is granted.
 */
import ConfigAccessorPluginModule from '../ConfigAccessorPlugin';
import { asExecuted } from '../../test-support/plugins';

const ConfigAccessorPlugin = asExecuted(ConfigAccessorPluginModule);

const policies = [
  { id: 'live-rule', name: 'Live rule', effect: 'allow', subjects: [{ type: 'role', value: 'editor' }], resources: [{ type: 'page', pattern: '*' }], actions: ['page-edit'] },
  { id: 'off-rule', name: 'Switched off rule', effect: 'allow', subjects: [{ type: 'role', value: 'editor' }], resources: [{ type: 'page', pattern: '*' }], actions: ['asset-upload'], enabled: false }
];

function context() {
  const managers: Record<string, unknown> = {
    ConfigurationManager: { getProperty: (k: string, d?: unknown) => (k === 'ngdpbase.access.policies' ? policies : d), getAllProperties: () => ({}) }
  };
  return { engine: { getManager: (n: string) => managers[n] ?? null }, userContext: { username: 'someone', roles: [] }, pageName: 'Policies' } as never;
}

describe('#1640 ConfigAccessor leaves out a disabled policy', () => {
  test('type=actions lists the actions of policies in force only', async () => {
    const html = await ConfigAccessorPlugin.execute(context(), { type: 'actions' });
    expect(html).toContain('page-edit');
    expect(html).not.toContain('asset-upload');
  });

  test('type=policies lists the policies in force only', async () => {
    const html = await ConfigAccessorPlugin.execute(context(), { type: 'policies' });
    expect(html).toContain('Live rule');
    expect(html).not.toContain('Switched off rule');
  });
});
