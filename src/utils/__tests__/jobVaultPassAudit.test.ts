/**
 * #1920 first step: the pass is audited as granted, used and ended, through
 * the real audit recorder, and never with a key, a handle or a checkpoint.
 */

import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { bindJobVaultPassAudit } from '../jobVaultPassAudit';
import {
  clearUnlockedPrivateStores,
  dekFor,
  grantJobVaultPass,
  lockPrivateStores,
  revokeJobVaultPass,
  setUnlockedDek,
  unlockPrivateStores
} from '../privateStoreUnlock';
import { markJobContext } from '../../context/coreMint';
import type { JobContext } from '../../context/JobContext';
import type { PermissionSubject } from '../../managers/UserManager';

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('#1920 job vault pass audit', () => {
  let rows: Record<string, unknown>[];
  let unbind: () => void;
  let dek: Buffer;
  let subject: PermissionSubject;

  beforeEach(() => {
    clearUnlockedPrivateStores();
    rows = [];
    const sink = { logAuditEvent: async (row: Record<string, unknown>) => { rows.push(row); return 'id'; } };
    unbind = bindJobVaultPassAudit({ getManager: (name: string) => (name === 'AuditManager' ? sink : null) });
    unlockPrivateStores('h-molly', 'molly', randomBytes(32));
    dek = randomBytes(32);
    setUnlockedDek('h-molly', 'yourphr', dek);
    subject = { username: 'molly', roles: [], isAuthenticated: true, privateStoreHandle: 'h-molly' };
  });
  afterEach(() => {
    unbind();
    clearUnlockedPrivateStores();
  });

  const job = (): JobContext => markJobContext({ username: 'molly', origin: 'request' as const, requestedAt: new Date().toISOString(), runId: 'run-1' });

  test('grant, first use and the end of the session each leave one row naming the owner and the run', async () => {
    grantJobVaultPass(subject, { runId: 'run-1', vaults: ['yourphr'] });
    dekFor(job(), 'molly', 'yourphr');
    dekFor(job(), 'molly', 'yourphr');
    lockPrivateStores('h-molly');
    await flush();
    expect(rows.map((r) => r.eventType)).toEqual(['job-vault-pass-granted', 'job-vault-pass-used', 'job-vault-pass-ended']);
    for (const row of rows) {
      expect(row).toMatchObject({ user: 'molly', result: 'success', resource: 'run-1' });
      expect(row.metadata).toMatchObject({ runId: 'run-1' });
    }
    expect(rows[1].metadata).toMatchObject({ vault: 'yourphr' });
    expect(rows[2].metadata).toMatchObject({ reason: 'session-ended' });
  });

  test('a run that finishes ends its pass with that reason', async () => {
    grantJobVaultPass(subject, { runId: 'run-1', vaults: ['yourphr'] });
    revokeJobVaultPass('run-1', 'run-finished');
    await flush();
    expect(rows.at(-1)?.metadata).toMatchObject({ reason: 'run-finished' });
  });

  test('no row holds the handle or any byte of the DEK', async () => {
    grantJobVaultPass(subject, { runId: 'run-1', vaults: ['yourphr'] });
    dekFor(job(), 'molly', 'yourphr');
    lockPrivateStores('h-molly');
    await flush();
    const text = JSON.stringify(rows);
    expect(text).not.toContain('h-molly');
    expect(text).not.toContain(dek.toString('hex'));
    expect(text).not.toContain(dek.toString('base64'));
  });

  test('a sink that fails loses the row, never the read or the sign-out', async () => {
    unbind();
    const broken = { logAuditEvent: async () => { throw new Error('disk full'); } };
    unbind = bindJobVaultPassAudit({ getManager: () => broken });
    grantJobVaultPass(subject, { runId: 'run-1', vaults: ['yourphr'] });
    expect(dekFor(job(), 'molly', 'yourphr')?.equals(dek)).toBe(true);
    expect(() => lockPrivateStores('h-molly')).not.toThrow();
    await flush();
    expect(dekFor(job(), 'molly', 'yourphr')).toBeUndefined();
  });

  test('after unbinding, nothing more is recorded', async () => {
    unbind();
    grantJobVaultPass(subject, { runId: 'run-1', vaults: ['yourphr'] });
    await flush();
    expect(rows).toEqual([]);
  });
});
