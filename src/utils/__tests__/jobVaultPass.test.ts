/**
 * #1920 first step: a job a person started may read that person's own sealed
 * vault while the session that granted the pass lives.
 *
 * The pass is a record in memory that points at the granting session's key bag.
 * These tests use the real bag, the real `dekFor` and the real session-end
 * door; nothing about keys is mocked.
 */

import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  MAX_JOB_VAULT_PASSES_PER_OWNER,
  clearUnlockedPrivateStores,
  dekFor,
  grantJobVaultPass,
  hasUnlockedKey,
  jobVaultPassOf,
  kekFor,
  lockPrivateStores,
  onJobVaultPassEvent,
  revokeJobVaultPass,
  setUnlockedDek,
  sweepOrphanedKeys,
  unlockPrivateStores,
  unlockedStoreIdsFor,
  type JobVaultPassEvent
} from '../privateStoreUnlock';
import { endSession, type SessionEndReason } from '../sessionEnd';
import { markJobContext } from '../../context/coreMint';
import { jobContextFromRequest, type JobContext } from '../../context/JobContext';
import type { PermissionSubject } from '../../managers/UserManager';

const ALL_REASONS: SessionEndReason[] = ['logout', 'idle-timeout', 'max-age', 'password-changed', 'superseded', 'account-deleted', 'account-disabled'];

interface Seat {
  handle: string;
  dek: Buffer;
  subject: PermissionSubject;
}

/** A signed-in owner whose bag holds a DEK for each vault named. */
function signIn(username: string, handle: string, vaults: string[] = ['yourphr']): Seat {
  unlockPrivateStores(handle, username, randomBytes(32));
  const dek = randomBytes(32);
  for (const v of vaults) setUnlockedDek(handle, v, dek);
  const subject: PermissionSubject = { username, roles: ['editor'], isAuthenticated: true, privateStoreHandle: handle };
  return { handle, dek, subject };
}

/** A job context as core mints it for a run: who asked, and the run it is. */
function jobFor(username: string, runId: string, extra: Partial<JobContext> = {}): JobContext {
  return markJobContext({ username, origin: 'request' as const, requestedAt: new Date().toISOString(), runId, ...extra });
}

function engineStub(): { getManager(name: string): unknown } {
  return { getManager: () => null };
}

describe('#1920 job vault pass: grant and read', () => {
  beforeEach(() => clearUnlockedPrivateStores());
  afterEach(() => clearUnlockedPrivateStores());

  test('with no pass, a job gets no key, though its owner is signed in', () => {
    const molly = signIn('molly', 'h-molly');
    expect(dekFor(jobFor('molly', 'run-1'), 'molly', 'yourphr')).toBeUndefined();
    // The owner's own request still reads it.
    expect(dekFor(molly.subject, 'molly', 'yourphr')?.equals(molly.dek)).toBe(true);
  });

  test('the owner grants a pass to one run, and that run reads the vault', () => {
    const molly = signIn('molly', 'h-molly');
    expect(grantJobVaultPass(molly.subject, { runId: 'run-1', vaults: ['yourphr'] })).toEqual({ ok: true });
    const dek = dekFor(jobFor('molly', 'run-1'), 'molly', 'yourphr');
    expect(dek?.equals(molly.dek)).toBe(true);
  });

  test('each read is a copy: changing it leaves the bag intact', () => {
    const molly = signIn('molly', 'h-molly');
    grantJobVaultPass(molly.subject, { runId: 'run-1', vaults: ['yourphr'] });
    const first = dekFor(jobFor('molly', 'run-1'), 'molly', 'yourphr') as Buffer;
    first.fill(0);
    expect(dekFor(jobFor('molly', 'run-1'), 'molly', 'yourphr')?.equals(molly.dek)).toBe(true);
  });

  test('another run of the same owner has no pass', () => {
    const molly = signIn('molly', 'h-molly');
    grantJobVaultPass(molly.subject, { runId: 'run-1', vaults: ['yourphr'] });
    expect(dekFor(jobFor('molly', 'run-2'), 'molly', 'yourphr')).toBeUndefined();
  });

  test('a vault outside the pass stays closed, though the bag holds it', () => {
    const molly = signIn('molly', 'h-molly', ['yourphr', 'journal']);
    grantJobVaultPass(molly.subject, { runId: 'run-1', vaults: ['yourphr'] });
    expect(dekFor(jobFor('molly', 'run-1'), 'molly', 'journal')).toBeUndefined();
  });

  test("a pass for one owner opens nothing of another owner's, whatever the run id", () => {
    const molly = signIn('molly', 'h-molly');
    const jim = signIn('jim', 'h-jim');
    grantJobVaultPass(molly.subject, { runId: 'run-1', vaults: ['yourphr'] });
    // A job context for jim carrying molly's run id.
    expect(dekFor(jobFor('jim', 'run-1'), 'jim', 'yourphr')).toBeUndefined();
    // molly's job asking for jim's vault.
    expect(dekFor(jobFor('molly', 'run-1'), 'jim', 'yourphr')).toBeUndefined();
    expect(jim.dek.length).toBe(32);
  });

  test("a pass an admin granted for their own vault opens none of molly's", () => {
    const molly = signIn('molly', 'h-molly');
    const admin = signIn('admin', 'h-admin');
    grantJobVaultPass(admin.subject, { runId: 'run-9', vaults: ['yourphr'] });
    expect(dekFor(jobFor('molly', 'run-9'), 'molly', 'yourphr')).toBeUndefined();
    expect(molly.dek.length).toBe(32);
  });

  test('a context core did not mint gets no key, though it names the run', () => {
    const molly = signIn('molly', 'h-molly');
    grantJobVaultPass(molly.subject, { runId: 'run-1', vaults: ['yourphr'] });
    const byHand = { username: 'molly', origin: 'request', requestedAt: new Date().toISOString(), runId: 'run-1' } as JobContext;
    expect(dekFor(byHand, 'molly', 'yourphr')).toBeUndefined();
    // A copy is unminted too.
    expect(dekFor({ ...jobFor('molly', 'run-1') }, 'molly', 'yourphr')).toBeUndefined();
  });

  test.each(['schedule', 'boot', 'operator'] as const)('a %s-origin job is never given the owner\'s key', (origin) => {
    const molly = signIn('molly', 'h-molly');
    grantJobVaultPass(molly.subject, { runId: 'run-1', vaults: ['yourphr'] });
    expect(dekFor(jobFor('molly', 'run-1', { origin }), 'molly', 'yourphr')).toBeUndefined();
  });

  test('a job that came through a token, a share or a proxy grant is refused', () => {
    const molly = signIn('molly', 'h-molly');
    grantJobVaultPass(molly.subject, { runId: 'run-1', vaults: ['yourphr'] });
    const viaToken = { id: 't1', name: 'agent', scopes: [] } as never;
    const viaShare = { id: 's1' } as never;
    const viaProxy = { kind: 'proxy', grantId: 'g1', actor: 'jim', scopes: ['vault-proxy'] } as never;
    expect(dekFor(jobFor('molly', 'run-1', { viaToken }), 'molly', 'yourphr')).toBeUndefined();
    expect(dekFor(jobFor('molly', 'run-1', { viaShare }), 'molly', 'yourphr')).toBeUndefined();
    expect(dekFor(jobFor('molly', 'run-1', { viaProxy }), 'molly', 'yourphr')).toBeUndefined();
  });

  test('a job still carries no key of its own (#2047): no KEK, no handle, no listing', () => {
    const molly = signIn('molly', 'h-molly');
    grantJobVaultPass(molly.subject, { runId: 'run-1', vaults: ['yourphr'] });
    const job = jobFor('molly', 'run-1');
    expect(kekFor(job)).toBeUndefined();
    expect(hasUnlockedKey(job)).toBe(false);
    expect(unlockedStoreIdsFor(job)).toEqual([]);
    expect('privateStoreHandle' in job).toBe(false);
  });

  test('a request-origin job built from the owner\'s request has no run id until core sets one', () => {
    const molly = signIn('molly', 'h-molly');
    const job = jobContextFromRequest({ ...molly.subject, runId: 'run-1' } as never);
    expect(job.runId).toBeUndefined();
  });

  test('the pass lists ids only: no key, no handle, no byte of the DEK', () => {
    const molly = signIn('molly', 'h-molly');
    grantJobVaultPass(molly.subject, { runId: 'run-1', vaults: ['yourphr'] });
    const seen = jobVaultPassOf('run-1');
    expect(seen).toMatchObject({ runId: 'run-1', owner: 'molly', vaults: ['yourphr'] });
    const text = JSON.stringify(seen);
    expect(text).not.toContain('h-molly');
    expect(text).not.toContain(molly.dek.toString('hex'));
    expect(text).not.toContain(molly.dek.toString('base64'));
    expect(Object.keys(seen as object).sort()).toEqual(['grantedAt', 'owner', 'runId', 'vaults']);
  });
});

describe('#1920 job vault pass: who may grant', () => {
  beforeEach(() => clearUnlockedPrivateStores());
  afterEach(() => clearUnlockedPrivateStores());

  test('a session with no unlocked vault cannot grant', () => {
    const subject: PermissionSubject = { username: 'molly', roles: [], isAuthenticated: true };
    const refused = grantJobVaultPass(subject, { runId: 'run-1', vaults: ['yourphr'] });
    expect(refused).toMatchObject({ ok: false, reason: 'not-owner-session' });
    expect((refused as { message: string }).message).toMatch(/sign in/i);
  });

  test('a session whose bag belongs to someone else cannot grant for its username', () => {
    signIn('admin', 'h-admin');
    const subject: PermissionSubject = { username: 'molly', roles: [], isAuthenticated: true, privateStoreHandle: 'h-admin' };
    expect(grantJobVaultPass(subject, { runId: 'run-1', vaults: ['yourphr'] })).toMatchObject({ ok: false, reason: 'not-owner-session' });
  });

  test('a job, a token, a share and a proxy cannot grant', () => {
    const molly = signIn('molly', 'h-molly');
    const viaToken = { id: 't1', name: 'agent', scopes: [] } as never;
    const viaShare = { id: 's1' } as never;
    const viaProxy = { kind: 'proxy', grantId: 'g1', actor: 'jim', scopes: ['vault-proxy'], keyHandle: 'h-molly' } as never;
    const job = jobFor('molly', 'run-0');
    // A job context that somehow names the handle.
    const jobWithHandle = markJobContext({ ...job, privateStoreHandle: 'h-molly' }) as never;
    for (const ctx of [jobWithHandle, { ...molly.subject, viaToken }, { ...molly.subject, viaShare }, { ...molly.subject, viaProxy }]) {
      expect(grantJobVaultPass(ctx, { runId: 'run-1', vaults: ['yourphr'] })).toMatchObject({ ok: false, reason: 'not-owner-session' });
    }
    expect(jobVaultPassOf('run-1')).toBeUndefined();
  });

  test('a missing context is a refusal, not a crash', () => {
    expect(grantJobVaultPass(undefined, { runId: 'run-1', vaults: ['yourphr'] })).toMatchObject({ ok: false, reason: 'not-owner-session' });
  });

  test('a vault the session has not unlocked cannot be named', () => {
    const molly = signIn('molly', 'h-molly', ['yourphr']);
    expect(grantJobVaultPass(molly.subject, { runId: 'run-1', vaults: ['yourphr', 'journal'] })).toMatchObject({ ok: false, reason: 'vault-locked' });
    expect(jobVaultPassOf('run-1')).toBeUndefined();
  });

  test('a pass names at least one vault', () => {
    const molly = signIn('molly', 'h-molly');
    expect(grantJobVaultPass(molly.subject, { runId: 'run-1', vaults: [] })).toMatchObject({ ok: false, reason: 'no-vaults' });
  });

  test('a run id another person holds a pass for cannot be taken over', () => {
    const molly = signIn('molly', 'h-molly');
    const jim = signIn('jim', 'h-jim');
    grantJobVaultPass(molly.subject, { runId: 'run-1', vaults: ['yourphr'] });
    expect(grantJobVaultPass(jim.subject, { runId: 'run-1', vaults: ['yourphr'] })).toMatchObject({ ok: false, reason: 'run-has-other-owner' });
    expect(jobVaultPassOf('run-1')?.owner).toBe('molly');
  });

  test('the owner granting the same run again, from a new session, moves the pass to that session', () => {
    const first = signIn('molly', 'h-old');
    grantJobVaultPass(first.subject, { runId: 'run-1', vaults: ['yourphr'] });
    const second = signIn('molly', 'h-new');
    expect(grantJobVaultPass(second.subject, { runId: 'run-1', vaults: ['yourphr'] })).toEqual({ ok: true });
    lockPrivateStores('h-old');
    expect(dekFor(jobFor('molly', 'run-1'), 'molly', 'yourphr')?.equals(second.dek)).toBe(true);
    lockPrivateStores('h-new');
    expect(dekFor(jobFor('molly', 'run-1'), 'molly', 'yourphr')).toBeUndefined();
  });

  test('one person holds at most the cap of passes at once; ending one frees a place', () => {
    const molly = signIn('molly', 'h-molly');
    const jim = signIn('jim', 'h-jim');
    for (let i = 0; i < MAX_JOB_VAULT_PASSES_PER_OWNER; i++) {
      expect(grantJobVaultPass(molly.subject, { runId: `run-${i}`, vaults: ['yourphr'] })).toEqual({ ok: true });
    }
    const over = grantJobVaultPass(molly.subject, { runId: 'run-over', vaults: ['yourphr'] });
    expect(over).toMatchObject({ ok: false, reason: 'too-many' });
    // Another person's count is their own.
    expect(grantJobVaultPass(jim.subject, { runId: 'run-jim', vaults: ['yourphr'] })).toEqual({ ok: true });
    revokeJobVaultPass('run-0');
    expect(grantJobVaultPass(molly.subject, { runId: 'run-over', vaults: ['yourphr'] })).toEqual({ ok: true });
  });
});

describe('#1920 job vault pass: it ends with the session', () => {
  beforeEach(() => clearUnlockedPrivateStores());
  afterEach(() => clearUnlockedPrivateStores());

  test.each(ALL_REASONS)('the key is gone for the job after a session ends by %s', (reason) => {
    const molly = signIn('molly', 'h-molly');
    grantJobVaultPass(molly.subject, { runId: 'run-1', vaults: ['yourphr'] });
    expect(dekFor(jobFor('molly', 'run-1'), 'molly', 'yourphr')).toBeDefined();
    endSession(engineStub(), { id: 'sid-1', username: 'molly', privateStoreHandle: 'h-molly' }, reason, {});
    expect(dekFor(jobFor('molly', 'run-1'), 'molly', 'yourphr')).toBeUndefined();
    expect(jobVaultPassOf('run-1')).toBeUndefined();
  });

  test('a session that expired in the store and is swept ends the pass too', () => {
    const molly = signIn('molly', 'h-molly');
    grantJobVaultPass(molly.subject, { runId: 'run-1', vaults: ['yourphr'] });
    expect(sweepOrphanedKeys(new Set())).toBe(1);
    expect(dekFor(jobFor('molly', 'run-1'), 'molly', 'yourphr')).toBeUndefined();
    expect(jobVaultPassOf('run-1')).toBeUndefined();
  });

  test("a second open session does not keep the pass alive, and ending it does not end the first's", () => {
    const granting = signIn('molly', 'h-granting');
    const other = signIn('molly', 'h-other');
    grantJobVaultPass(granting.subject, { runId: 'run-1', vaults: ['yourphr'] });
    lockPrivateStores('h-other');
    expect(dekFor(jobFor('molly', 'run-1'), 'molly', 'yourphr')?.equals(granting.dek)).toBe(true);
    lockPrivateStores('h-granting');
    expect(other.handle).toBe('h-other');
    expect(dekFor(jobFor('molly', 'run-1'), 'molly', 'yourphr')).toBeUndefined();
  });

  test('signing in again on the same handle does not bring the old pass back', () => {
    const molly = signIn('molly', 'h-molly');
    grantJobVaultPass(molly.subject, { runId: 'run-1', vaults: ['yourphr'] });
    lockPrivateStores('h-molly');
    signIn('molly', 'h-molly');
    expect(dekFor(jobFor('molly', 'run-1'), 'molly', 'yourphr')).toBeUndefined();
  });

  test('a pass whose granting bag lost the vault opens nothing', () => {
    const molly = signIn('molly', 'h-molly');
    grantJobVaultPass(molly.subject, { runId: 'run-1', vaults: ['yourphr'] });
    // The bag is rebuilt without the DEK, as a locked session would be.
    unlockPrivateStores('h-molly', 'molly', randomBytes(32));
    expect(dekFor(jobFor('molly', 'run-1'), 'molly', 'yourphr')).toBeUndefined();
  });

  test('revoking a run\'s pass ends only that run\'s', () => {
    const molly = signIn('molly', 'h-molly');
    grantJobVaultPass(molly.subject, { runId: 'run-1', vaults: ['yourphr'] });
    grantJobVaultPass(molly.subject, { runId: 'run-2', vaults: ['yourphr'] });
    expect(revokeJobVaultPass('run-1')).toBe(true);
    expect(revokeJobVaultPass('run-1')).toBe(false);
    expect(dekFor(jobFor('molly', 'run-1'), 'molly', 'yourphr')).toBeUndefined();
    expect(dekFor(jobFor('molly', 'run-2'), 'molly', 'yourphr')).toBeDefined();
  });
});

describe('#1920 job vault pass: events for the audit log', () => {
  let events: JobVaultPassEvent[];
  let off: () => void;
  beforeEach(() => {
    clearUnlockedPrivateStores();
    events = [];
    off = onJobVaultPassEvent((e) => events.push(e));
  });
  afterEach(() => {
    off();
    clearUnlockedPrivateStores();
  });

  test('grant, first use of each vault, and the end are reported; a later read is not', () => {
    const molly = signIn('molly', 'h-molly', ['yourphr', 'journal']);
    grantJobVaultPass(molly.subject, { runId: 'run-1', vaults: ['yourphr', 'journal'] });
    const job = jobFor('molly', 'run-1');
    dekFor(job, 'molly', 'yourphr');
    dekFor(job, 'molly', 'yourphr');
    dekFor(job, 'molly', 'journal');
    lockPrivateStores('h-molly');
    expect(events.map((e) => [e.kind, e.vault ?? null])).toEqual([
      ['granted', null],
      ['used', 'yourphr'],
      ['used', 'journal'],
      ['ended', null]
    ]);
    expect(events[0]).toMatchObject({ runId: 'run-1', owner: 'molly', vaults: ['yourphr', 'journal'] });
    expect(events[3]).toMatchObject({ runId: 'run-1', owner: 'molly', reason: 'session-ended' });
  });

  test('a refused read and a refused grant report nothing', () => {
    const molly = signIn('molly', 'h-molly');
    grantJobVaultPass({ ...molly.subject, privateStoreHandle: undefined }, { runId: 'run-1', vaults: ['yourphr'] });
    dekFor(jobFor('molly', 'run-1'), 'molly', 'yourphr');
    expect(events).toEqual([]);
  });

  test('revoking reports the end with the reason given', () => {
    const molly = signIn('molly', 'h-molly');
    grantJobVaultPass(molly.subject, { runId: 'run-1', vaults: ['yourphr'] });
    revokeJobVaultPass('run-1', 'run-finished');
    expect(events.at(-1)).toMatchObject({ kind: 'ended', runId: 'run-1', reason: 'run-finished' });
  });

  test('no event carries a key, a handle or a byte of the DEK', () => {
    const molly = signIn('molly', 'h-molly');
    grantJobVaultPass(molly.subject, { runId: 'run-1', vaults: ['yourphr'] });
    dekFor(jobFor('molly', 'run-1'), 'molly', 'yourphr');
    lockPrivateStores('h-molly');
    const text = JSON.stringify(events);
    expect(text).not.toContain('h-molly');
    expect(text).not.toContain(molly.dek.toString('hex'));
    expect(text).not.toContain(molly.dek.toString('base64'));
  });

  test('a listener that throws does not stop the read, the grant or the sign-out', () => {
    off();
    const warn = vi.fn();
    off = onJobVaultPassEvent(() => { warn(); throw new Error('listener broke'); });
    const molly = signIn('molly', 'h-molly');
    expect(grantJobVaultPass(molly.subject, { runId: 'run-1', vaults: ['yourphr'] })).toEqual({ ok: true });
    expect(dekFor(jobFor('molly', 'run-1'), 'molly', 'yourphr')?.equals(molly.dek)).toBe(true);
    expect(() => lockPrivateStores('h-molly')).not.toThrow();
    expect(warn).toHaveBeenCalled();
    expect(dekFor(jobFor('molly', 'run-1'), 'molly', 'yourphr')).toBeUndefined();
  });
});
