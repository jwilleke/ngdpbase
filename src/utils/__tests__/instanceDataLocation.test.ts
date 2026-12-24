import { describe, it, expect } from 'vitest';
import { instanceDataLocationRefusal, applyStorageDefaults, resolveInstanceDataFolder } from '../instanceDataLocation.js';

/**
 * #3038 (Jim's rules on #1190, and his 2026-12-24 decision): startup refuses, in
 * every environment, only when FAST_STORAGE and INSTANCE_DATA_FOLDER are both
 * unset or blank. INSTANCE_DATA_FOLDER alone is accepted as FAST_STORAGE with one
 * deprecation warning. SLOW_STORAGE defaults to FAST_STORAGE with one warning.
 * Supersedes the checkout-only rule of #1562.
 */
describe('instanceDataLocationRefusal', () => {
  it('refuses when FAST_STORAGE is unset, anywhere', () => {
    expect(instanceDataLocationRefusal({})).toContain('Refusing to start');
  });

  it('treats blank and whitespace-only values as unset', () => {
    expect(instanceDataLocationRefusal({ FAST_STORAGE: '' })).not.toBeNull();
    expect(instanceDataLocationRefusal({ FAST_STORAGE: '   ' })).not.toBeNull();
  });

  it('does not refuse when only the legacy INSTANCE_DATA_FOLDER is set (accepted with a deprecation warning)', () => {
    expect(instanceDataLocationRefusal({ INSTANCE_DATA_FOLDER: '/srv/ngdpbase/data' })).toBeNull();
    expect(instanceDataLocationRefusal({ FAST_STORAGE: '', INSTANCE_DATA_FOLDER: '/srv/ngdpbase/data' })).toBeNull();
  });

  it('refuses when both are unset or blank', () => {
    expect(instanceDataLocationRefusal({ FAST_STORAGE: '', INSTANCE_DATA_FOLDER: '' })).toContain('Refusing to start');
    expect(instanceDataLocationRefusal({ FAST_STORAGE: ' ', INSTANCE_DATA_FOLDER: '  ' })).not.toBeNull();
  });

  it('says either variable satisfies it, and prefers FAST_STORAGE', () => {
    const message = instanceDataLocationRefusal({}) ?? '';
    expect(message).toContain('INSTANCE_DATA_FOLDER');
    expect(message).toContain('FAST_STORAGE=/srv/ngdpbase/data');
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

describe('resolveInstanceDataFolder', () => {
  it('returns FAST_STORAGE, then the legacy INSTANCE_DATA_FOLDER, else undefined', () => {
    expect(resolveInstanceDataFolder({ FAST_STORAGE: '/fast', INSTANCE_DATA_FOLDER: '/old' })).toBe('/fast');
    expect(resolveInstanceDataFolder({ INSTANCE_DATA_FOLDER: '/old' })).toBe('/old');
    expect(resolveInstanceDataFolder({ FAST_STORAGE: '', INSTANCE_DATA_FOLDER: '/old' })).toBe('/old');
    expect(resolveInstanceDataFolder({})).toBeUndefined();
  });

  it('treats blank and whitespace-only values as unset', () => {
    expect(resolveInstanceDataFolder({ FAST_STORAGE: '', INSTANCE_DATA_FOLDER: '' })).toBeUndefined();
    expect(resolveInstanceDataFolder({ FAST_STORAGE: '  ' })).toBeUndefined();
  });
});

describe('applyStorageDefaults', () => {
  it('accepts INSTANCE_DATA_FOLDER alone as FAST_STORAGE, with one deprecation warning that says to rename it', () => {
    const env: Record<string, string | undefined> = { INSTANCE_DATA_FOLDER: '/srv/old', SLOW_STORAGE: '/srv/old' };
    const { deprecationWarning, mismatchWarning } = applyStorageDefaults(env);
    expect(env.FAST_STORAGE).toBe('/srv/old');
    expect(deprecationWarning).toMatch(/rename INSTANCE_DATA_FOLDER to FAST_STORAGE/i);
    expect(deprecationWarning).toContain('/srv/old');
    expect(mismatchWarning).toBeNull();
  });

  it('accepts INSTANCE_DATA_FOLDER when FAST_STORAGE is blank, replacing the blank', () => {
    const env: Record<string, string | undefined> = { FAST_STORAGE: '', INSTANCE_DATA_FOLDER: '/srv/old' };
    expect(applyStorageDefaults(env).deprecationWarning).not.toBeNull();
    expect(env.FAST_STORAGE).toBe('/srv/old');
  });

  it('gives no deprecation warning when FAST_STORAGE is set', () => {
    expect(applyStorageDefaults({ FAST_STORAGE: '/fast' }).deprecationWarning).toBeNull();
    expect(applyStorageDefaults({ FAST_STORAGE: '/fast', INSTANCE_DATA_FOLDER: '/fast' }).deprecationWarning).toBeNull();
  });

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
    const { mismatchWarning } = applyStorageDefaults(env);
    expect(mismatchWarning).toContain('INSTANCE_DATA_FOLDER');
    expect(mismatchWarning).toContain('/srv/old');
    expect(mismatchWarning).toContain('/app/data');
  });

  it('gives no INSTANCE_DATA_FOLDER warning when it is unset or equal to FAST_STORAGE', () => {
    expect(applyStorageDefaults({ FAST_STORAGE: '/fast' }).mismatchWarning).toBeNull();
    expect(applyStorageDefaults({ FAST_STORAGE: '/fast', INSTANCE_DATA_FOLDER: '/fast' }).mismatchWarning).toBeNull();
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

  it('changes nothing when both are unset or blank (the refusal comes first)', () => {
    const env: Record<string, string | undefined> = { FAST_STORAGE: '', INSTANCE_DATA_FOLDER: ' ' };
    const { warning, deprecationWarning } = applyStorageDefaults(env);
    expect(warning).toBeNull();
    expect(deprecationWarning).toBeNull();
    expect(env.SLOW_STORAGE).toBeUndefined();
    expect(env.FAST_STORAGE).toBe('');
  });

  it('defaults SLOW_STORAGE to the legacy folder when only INSTANCE_DATA_FOLDER is set', () => {
    const env: Record<string, string | undefined> = { INSTANCE_DATA_FOLDER: '/srv/old' };
    expect(applyStorageDefaults(env).warning).toContain('/srv/old');
    expect(env.SLOW_STORAGE).toBe('/srv/old');
  });
});
