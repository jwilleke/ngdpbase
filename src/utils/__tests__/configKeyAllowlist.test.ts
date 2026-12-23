/**
 * #1190: the unshipped-keys list lives under `src/` so the run-time warning in
 * `ConfigurationManager.getProperty` and `npm run lint:config-keys` read one
 * list. The runtime image carries `dist/`, not `scripts/`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_KEY_ALLOWLIST } from '../configKeyAllowlist';

describe('#1190 configKeyAllowlist', () => {
  test('holds the 10 reasoned unshipped keys', () => {
    expect(Object.keys(CONFIG_KEY_ALLOWLIST)).toHaveLength(10);
  });

  test.each(Object.entries(CONFIG_KEY_ALLOWLIST))('%s is a ngdpbase key with a reason', (key, reason) => {
    expect(key.startsWith('ngdpbase.')).toBe(true);
    expect(reason.trim().length).toBeGreaterThan(20);
  });
});

describe('#1190 time-zone is declared', () => {
  test('the shipped config declares ngdpbase.time-zone as UTC, the fallback every reader uses', () => {
    const shipped = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../config/app-default-config.json'), 'utf8')) as Record<string, unknown>;
    expect(shipped['ngdpbase.time-zone']).toBe('UTC');
  });
});
