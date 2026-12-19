import { describe, it, expect } from 'vitest';
import path from 'path';
import { instanceDataLocationRefusal } from '../instanceDataLocation.js';

/**
 * #1562: with FAST_STORAGE unset, every ./data path resolves against the
 * process's start folder, so a run from the source checkout wrote import-runs,
 * logs and a generated data/.env into the repo's data/. Jim's rule
 * (2026-10-03): refuse only when both FAST_STORAGE and INSTANCE_DATA_FOLDER
 * are unset and the working directory is a git checkout.
 */
describe('instanceDataLocationRefusal', () => {
  const checkout = '/home/dev/ngdpbase';
  const inCheckout = (p: string): boolean => p === path.join(checkout, '.git');
  const nowhere = (): boolean => false;

  it('refuses when both variables are unset and the working directory is a git checkout', () => {
    expect(instanceDataLocationRefusal({}, checkout, inCheckout)).toContain('Refusing to start');
  });

  it('treats blank variables as unset', () => {
    expect(instanceDataLocationRefusal({ FAST_STORAGE: '', INSTANCE_DATA_FOLDER: '' }, checkout, inCheckout)).not.toBeNull();
  });

  it('names the folder at risk, why it matters, and how to fix it', () => {
    const message = instanceDataLocationRefusal({}, checkout, inCheckout) ?? '';
    expect(message).toContain(path.join(checkout, 'data'));
    expect(message).toContain('FAST_STORAGE is not set');
    expect(message).toContain('not backed up as instance data');
    expect(message).toContain('FAST_STORAGE=/srv/ngdpbase/data');
  });

  it('allows FAST_STORAGE set, including an explicit ./data', () => {
    expect(instanceDataLocationRefusal({ FAST_STORAGE: '/srv/ngdpbase/data' }, checkout, inCheckout)).toBeNull();
    expect(instanceDataLocationRefusal({ FAST_STORAGE: './data' }, checkout, inCheckout)).toBeNull();
  });

  it('allows the legacy INSTANCE_DATA_FOLDER', () => {
    expect(instanceDataLocationRefusal({ INSTANCE_DATA_FOLDER: '/srv/ngdpbase/data' }, checkout, inCheckout)).toBeNull();
  });

  it('allows a working directory with no .git (the Docker image)', () => {
    expect(instanceDataLocationRefusal({}, '/app', nowhere)).toBeNull();
  });

  it('looks for .git in the working directory, a file or a folder (a git worktree has a file)', () => {
    const seen: string[] = [];
    instanceDataLocationRefusal({}, checkout, (p) => { seen.push(p); return false; });
    expect(seen).toEqual([path.join(checkout, '.git')]);
  });

  it('never echoes a secret value from the environment', () => {
    const message = instanceDataLocationRefusal({ NGDPBASE_SESSION_SECRET: 'do-not-print-me' }, checkout, inCheckout) ?? '';
    expect(message).not.toContain('do-not-print-me');
  });
});
