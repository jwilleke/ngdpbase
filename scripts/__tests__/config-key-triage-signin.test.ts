/**
 * #1190 step 4: the 11 sign-in and permission keys no code reads.
 *
 * Each was read by hand (src/, addons/, views/, scripts/, and the default
 * branches of ngdpbase-addons, ngdp-accounting-addons and yourphr) and has no
 * reader. Every one is removed rather than kept, so that no operator or
 * hardening guide leans on a switch that does nothing:
 *
 * - access.policies.default-policy: "no policy matches" is a deny in
 *   PolicyInformationPoint; no setting changes it.
 * - auth.google-oidc.auto-provision, default-roles, hd: the legacy `google`
 *   entry registers only enabled, client-id, client-secret and callback-url;
 *   creating accounts is `auth.oidc.auto-provision` and the entry's own flag.
 * - auth.user.default-external, authorizer, session.store: nothing reads them;
 *   sessions live in `session.storagedir`.
 * - user.defaults.locale and timezone, user.enabled, user.security.sessionexpiration:
 *   nothing reads them; the display timezone is `default.timezone`, the session
 *   length is `session.max-age`.
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const shipped = JSON.parse(read('config/app-default-config.json')) as Record<string, unknown>;
const unread = JSON.parse(read('scripts/config-key-unread.json')) as Record<string, string>;

const REMOVED = [
  'ngdpbase.access.policies.default-policy',
  'ngdpbase.auth.google-oidc.auto-provision',
  'ngdpbase.auth.google-oidc.default-roles',
  'ngdpbase.auth.google-oidc.hd',
  'ngdpbase.auth.user.default-external',
  'ngdpbase.authorizer',
  'ngdpbase.session.store',
  'ngdpbase.user.defaults.locale',
  'ngdpbase.user.defaults.timezone',
  'ngdpbase.user.enabled',
  'ngdpbase.user.security.sessionexpiration'
];

// Pages and guides an operator reads as the list of live settings.
const LIVE_DOCS = [
  'required-pages/928a1050-3542-4140-9cd4-515bac154c84.md',
  'required-pages/6bcfabac-9646-4a1c-b6e5-855429d72df3.md',
  'docs/managers/UserManager.md',
  'docs/managers/UserManager-Complete-Guide.md'
];

// The security posture lists what an instance guarantees. Two of the keys sat in it,
// and docs/guides/security-developer-guide.md named them without the `ngdpbase.` prefix.
const posture = shipped['ngdpbase.security.posture'] as Record<string, unknown>;

describe('#1190 step 4: the sign-in and permission keys nothing reads are gone', () => {
  test.each(REMOVED)('%s is neither declared nor on the unread list', (key) => {
    expect(shipped).not.toHaveProperty(key);
    expect(unread).not.toHaveProperty(key);
  });

  test.each(LIVE_DOCS)('%s describes none of them as a setting', (file) => {
    const text = read(file);
    for (const key of REMOVED) expect(text, `${file} still names ${key}`).not.toContain(key);
  });

  test.each(REMOVED)('%s is not in the security posture view or its guide', (key) => {
    expect(posture).not.toHaveProperty(key);
    expect(read('docs/guides/security-developer-guide.md')).not.toContain(`\`${key.replace(/^ngdpbase\./, '')}\``);
  });

  test('the posture still lists the sign-in settings that act', () => {
    for (const key of ['ngdpbase.auth.oidc.auto-provision', 'ngdpbase.auth.magic-link.auto-provision', 'ngdpbase.application.registration']) {
      expect(posture, key).toHaveProperty(key);
    }
  });

  test('no entry left on the unread list is waiting for the reviewer of sign-in settings', () => {
    for (const [key, reason] of Object.entries(unread)) {
      expect(reason, key).not.toMatch(/sign-in or permission configuration/);
    }
  });

  test('the settings that do act stay declared', () => {
    for (const key of [
      'ngdpbase.access.policies.enabled',
      'ngdpbase.access.policies',
      'ngdpbase.auth.google-oidc.enabled',
      'ngdpbase.auth.google-oidc.client-id',
      'ngdpbase.session.storagedir',
      'ngdpbase.session.max-age',
      'ngdpbase.default.timezone',
      'ngdpbase.user.provider'
    ]) {
      expect(shipped, key).toHaveProperty(key);
    }
  });
});
