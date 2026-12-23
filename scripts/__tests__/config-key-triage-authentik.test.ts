/**
 * #1190 step 2, slice 3: the Authentik bearer keys, the one group that touches
 * sign-in, and the end of the triage.
 *
 * 1. Each key is declared with the value `AuthManager` falls back to, which is
 *    the safe one: the provider is off, and with no issuer, JWKS URL and
 *    audience it registers nothing, so a bearer token is never accepted until an
 *    operator sets all three. A token with no group match gets the least
 *    privileged role, `reader`.
 * 2. No allow-list entry says "pending triage": each says why it is unshipped.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_KEY_ALLOWLIST } from '../../src/utils/configKeyAllowlist';

const ROOT = path.resolve(__dirname, '..', '..');
const shipped = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/app-default-config.json'), 'utf8')) as Record<string, unknown>;
const allowList: Record<string, string> = CONFIG_KEY_ALLOWLIST;

// src/managers/AuthManager.ts, the Authentik bearer registration (#818)
const FALLBACKS: Record<string, unknown> = {
  'ngdpbase.auth.authentik-bearer.enabled': false,
  'ngdpbase.auth.authentik-bearer.issuer': '',
  'ngdpbase.auth.authentik-bearer.jwks-url': '',
  'ngdpbase.auth.authentik-bearer.audience': '',
  'ngdpbase.auth.authentik-bearer.default-role': 'reader',
  'ngdpbase.auth.authentik-bearer.group-map': {}
};

describe('#1190 slice 3: Authentik bearer keys are declared with the safe fallback', () => {
  test.each(Object.entries(FALLBACKS))('%s is declared as %j and not allow-listed', (key, value) => {
    expect(shipped[key]).toEqual(value);
    expect(allowList).not.toHaveProperty(key);
  });
});

describe('#1190 the allow-list has no entry pending triage', () => {
  test.each(Object.entries(allowList))('%s gives a reason', (_key, reason) => {
    expect(reason.trim().length).toBeGreaterThan(20);
    expect(reason).not.toMatch(/pending triage/i);
  });
});
