import ConfigurationManager from '../ConfigurationManager';
import { CONFIG_KEY_ALLOWLIST } from '../../utils/configKeyAllowlist';

/**
 * #1190 step 1: `getAccessControlConfig` and `getAuditConfig` had no caller in
 * ngdpbase, ngdpbase-addons, ngdp-accounting-addons or yourphr. They were the only
 * readers of 8 keys no shipped config declares, which the allow-list kept with the
 * reason "which nothing calls". The getters and those entries go together.
 */
describe('ConfigurationManager: dead getters removed (#1190)', () => {
  test.each(['getAccessControlConfig', 'getAuditConfig'])('%s no longer exists', (name) => {
    expect(name in ConfigurationManager.prototype).toBe(false);
  });

  test('no allow-list reason says a getter nothing calls reads the key', () => {
    const stale = Object.entries(CONFIG_KEY_ALLOWLIST)
      .filter(([, reason]) => reason.includes('which nothing calls'))
      .map(([key]) => key);
    expect(stale).toEqual([]);
  });
});
