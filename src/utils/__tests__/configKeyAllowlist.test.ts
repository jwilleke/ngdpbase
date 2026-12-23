/**
 * #1190: the unshipped-keys list lives under `src/` so the run-time warning in
 * `ConfigurationManager.getProperty` and `npm run lint:config-keys` read one
 * list. The runtime image carries `dist/`, not `scripts/`.
 */
import { CONFIG_KEY_ALLOWLIST } from '../configKeyAllowlist';

describe('#1190 configKeyAllowlist', () => {
  test('holds the 23 reasoned unshipped keys', () => {
    expect(Object.keys(CONFIG_KEY_ALLOWLIST)).toHaveLength(23);
  });

  test.each(Object.entries(CONFIG_KEY_ALLOWLIST))('%s is a ngdpbase key with a reason', (key, reason) => {
    expect(key.startsWith('ngdpbase.')).toBe(true);
    expect(reason.trim().length).toBeGreaterThan(20);
  });
});
