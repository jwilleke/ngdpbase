import { createHmac } from 'node:crypto';

/**
 * The environment variable holding the SQLCipher key (#1536). Never a config
 * key: config is readable from the admin screens. Declared here, with no
 * dependencies, so the boot (`bootstrap-env.ts`) can name it without loading
 * DatabaseManager; DatabaseManager re-exports it.
 */
export const DATABASE_KEY_ENV = 'NGDPBASE_DATABASE_KEY';

/**
 * The environment variable holding the key a database key change moves the
 * databases to (#2078): read when the change is staged, never a config key.
 * The site keeps running on `NGDPBASE_DATABASE_KEY` until the restart that
 * applies the change, by which time `.env` must hold this key as that one.
 */
export const DATABASE_KEY_NEXT_ENV = 'NGDPBASE_DATABASE_KEY_NEXT';

/** What the fingerprint of no key (an unencrypted database) reads. */
export const NO_KEY_FINGERPRINT = 'none';

/**
 * A short fingerprint of a database key (#2078): the first 16 hex digits of an
 * HMAC of a fixed label under the key; `none` for no key. Recorded in a staged
 * restore's manifest, the logs and the audit trail so a key change can be
 * checked and named without the key appearing anywhere. Its label differs from
 * the backup key's, so the two never compare equal by accident.
 */
export function databaseKeyFingerprint(key: string): string {
  if (!key) return NO_KEY_FINGERPRINT;
  return createHmac('sha256', key).update('ngdpbase database key fingerprint v1').digest('hex').slice(0, 16);
}
