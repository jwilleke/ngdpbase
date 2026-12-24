import { describe, it, expect } from 'vitest';
import { instanceDataLocationRefusal, applyStorageDefaults } from '../instanceDataLocation.js';

/**
 * #3038 (Jim's rules on #1190): FAST_STORAGE is required at every startup, with
 * no `./data` fallback and no git-checkout test. INSTANCE_DATA_FOLDER is a legacy
 * alias that never satisfies it. SLOW_STORAGE defaults to FAST_STORAGE with one
 * warning. Supersedes the checkout-only rule of #1562.
 */
describe('instanceDataLocationRefusal', () => {
  it('refuses when FAST_STORAGE is unset, anywhere', () => {
    expect(instanceDataLocationRefusal({})).toContain('Refusing to start');
  });

  it('treats blank and whitespace-only values as unset', () => {
    expect(instanceDataLocationRefusal({ FAST_STORAGE: '' })).not.toBeNull();
    expect(instanceDataLocationRefusal({ FAST_STORAGE: '   ' })).not.toBeNull();
  });

  it('refuses when only the legacy INSTANCE_DATA_FOLDER is set, and says to rename it', () => {
    const message = instanceDataLocationRefusal({ INSTANCE_DATA_FOLDER: '/srv/ngdpbase/data' }) ?? '';
    expect(message).toContain('Refusing to start');
    expect(message).toContain('INSTANCE_DATA_FOLDER');
    expect(message).toMatch(/rename/i);
  });

  it('gives no INSTANCE_DATA_FOLDER hint when that variable is unset', () => {
    expect(instanceDataLocationRefusal({}) ?? '').not.toContain('INSTANCE_DATA_FOLDER');
  });

  it('names the variable, what to do and an example value', () => {
    const message = instanceDataLocationRefusal({}) ?? '';
    expect(message).toContain('FAST_STORAGE is not set');
    expect(message).toContain('FAST_STORAGE=/srv/ngdpbase/data');
  });

  it('allows FAST_STORAGE set, including an explicit ./data', () => {
    expect(instanceDataLocationRefusal({ FAST_STORAGE: '/srv/ngdpbase/data' })).toBeNull();
    expect(instanceDataLocationRefusal({ FAST_STORAGE: './data' })).toBeNull();
  });

  it('never echoes a secret value from the environment', () => {
    const message = instanceDataLocationRefusal({ NGDPBASE_SESSION_SECRET: 'do-not-print-me' }) ?? '';
    expect(message).not.toContain('do-not-print-me');
  });
});

describe('applyStorageDefaults', () => {
  it('sets INSTANCE_DATA_FOLDER to FAST_STORAGE when unset or blank', () => {
    const unset: Record<string, string | undefined> = { FAST_STORAGE: '/fast' };
    applyStorageDefaults(unset);
    expect(unset.INSTANCE_DATA_FOLDER).toBe('/fast');

    const blank: Record<string, string | undefined> = { FAST_STORAGE: '/fast', INSTANCE_DATA_FOLDER: ' ' };
    applyStorageDefaults(blank);
    expect(blank.INSTANCE_DATA_FOLDER).toBe('/fast');
  });

  it('leaves a set INSTANCE_DATA_FOLDER alone', () => {
    const env: Record<string, string | undefined> = { FAST_STORAGE: '/fast', INSTANCE_DATA_FOLDER: '/old' };
    applyStorageDefaults(env);
    expect(env.INSTANCE_DATA_FOLDER).toBe('/old');
  });

  it('warns when a set INSTANCE_DATA_FOLDER names a different folder, so a baked FAST_STORAGE cannot move data unseen', () => {
    const env: Record<string, string | undefined> = { FAST_STORAGE: '/app/data', INSTANCE_DATA_FOLDER: '/srv/old', SLOW_STORAGE: '/app/data' };
    const { legacyWarning } = applyStorageDefaults(env);
    expect(legacyWarning).toContain('INSTANCE_DATA_FOLDER');
    expect(legacyWarning).toContain('/srv/old');
    expect(legacyWarning).toContain('/app/data');
  });

  it('gives no INSTANCE_DATA_FOLDER warning when it is unset or equal to FAST_STORAGE', () => {
    expect(applyStorageDefaults({ FAST_STORAGE: '/fast' }).legacyWarning).toBeNull();
    expect(applyStorageDefaults({ FAST_STORAGE: '/fast', INSTANCE_DATA_FOLDER: '/fast' }).legacyWarning).toBeNull();
  });

  it('defaults SLOW_STORAGE to FAST_STORAGE and returns one warning that names the folder', () => {
    const env: Record<string, string | undefined> = { FAST_STORAGE: '/srv/fast' };
    const { warning } = applyStorageDefaults(env);
    expect(env.SLOW_STORAGE).toBe('/srv/fast');
    expect(warning).toContain('SLOW_STORAGE is not set');
    expect(warning).toContain('/srv/fast');
  });

  it('defaults a blank SLOW_STORAGE too', () => {
    const env: Record<string, string | undefined> = { FAST_STORAGE: '/srv/fast', SLOW_STORAGE: '  ' };
    expect(applyStorageDefaults(env).warning).not.toBeNull();
    expect(env.SLOW_STORAGE).toBe('/srv/fast');
  });

  it('gives no warning when SLOW_STORAGE is set, even to the same folder', () => {
    const env: Record<string, string | undefined> = { FAST_STORAGE: '/srv/fast', SLOW_STORAGE: '/mnt/nas' };
    expect(applyStorageDefaults(env).warning).toBeNull();
    expect(env.SLOW_STORAGE).toBe('/mnt/nas');
    const same: Record<string, string | undefined> = { FAST_STORAGE: '/srv/fast', SLOW_STORAGE: '/srv/fast' };
    expect(applyStorageDefaults(same).warning).toBeNull();
  });

  it('changes nothing when FAST_STORAGE is unset (the refusal comes first)', () => {
    const env: Record<string, string | undefined> = { INSTANCE_DATA_FOLDER: '/old' };
    const { warning } = applyStorageDefaults(env);
    expect(warning).toBeNull();
    expect(env.SLOW_STORAGE).toBeUndefined();
  });
});
