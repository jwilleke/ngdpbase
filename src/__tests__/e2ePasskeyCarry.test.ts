/**
 * #3268 — the run's passkey is enrolled by the first E2E setup, but its private
 * key lives only in that setup's virtual authenticator. A later sign-in
 * (`setup-fresh-*`) cannot enrol another passkey (step-up gated), so the first
 * setup saves the credentials and a later one loads them into its own virtual
 * authenticator and signs in with the passkey.
 *
 * Drives the real helpers against a stand-in for Playwright's CDP session.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { dropCarriedPasskeys, loadCarriedPasskeys, saveCarriedPasskeys } from '../../tests/e2e/fixtures/helpers';

const CREDENTIAL = {
  credentialId: 'Y3JlZA==',
  isResidentCredential: true,
  rpId: 'localhost',
  privateKey: 'cHJpdg==',
  userHandle: 'dXNlcg==',
  signCount: 2
};

interface Sent { method: string; params: Record<string, unknown> }

/** A CDP session that answers getCredentials with `credentials` and records every call. */
function fakeCdp(credentials: unknown[] = []): { cdp: { send: (method: string, params: Record<string, unknown>) => Promise<unknown> }; sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    cdp: {
      send: async (method, params) => {
        sent.push({ method, params });
        return method === 'WebAuthn.getCredentials' ? { credentials } : {};
      }
    }
  };
}

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'passkey-carry-'));
  file = path.join(dir, '.auth', 'passkey.json');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('carrying the run passkey between E2E setups (#3268)', () => {
  test('save writes what the authenticator holds, and returns the count', async () => {
    const { cdp, sent } = fakeCdp([CREDENTIAL]);
    const saved = await saveCarriedPasskeys(cdp, 'auth-1', file);
    expect(saved).toBe(1);
    expect(sent).toEqual([{ method: 'WebAuthn.getCredentials', params: { authenticatorId: 'auth-1' } }]);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual([CREDENTIAL]);
  });

  test('load adds each saved credential to the given authenticator', async () => {
    await saveCarriedPasskeys(fakeCdp([CREDENTIAL]).cdp, 'auth-1', file);
    const { cdp, sent } = fakeCdp();
    const loaded = await loadCarriedPasskeys(cdp, 'auth-2', file);
    expect(loaded).toBe(1);
    expect(sent).toEqual([{ method: 'WebAuthn.addCredential', params: { authenticatorId: 'auth-2', credential: CREDENTIAL } }]);
  });

  test('load with no saved file adds nothing and returns 0', async () => {
    const { cdp, sent } = fakeCdp();
    expect(await loadCarriedPasskeys(cdp, 'auth-2', file)).toBe(0);
    expect(sent).toEqual([]);
  });

  test('save with no credentials writes no file (an empty authenticator is not a carry-over)', async () => {
    expect(await saveCarriedPasskeys(fakeCdp([]).cdp, 'auth-1', file)).toBe(0);
    expect(fs.existsSync(file)).toBe(false);
  });

  test('a file that is not a list of credentials fails, naming the file and what to do', async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"oops":true}');
    await expect(loadCarriedPasskeys(fakeCdp().cdp, 'auth-2', file)).rejects.toThrow(/passkey\.json.*delete it/i);
  });

  test('drop removes the file, and is quiet when there is none', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '[]');
    dropCarriedPasskeys(file);
    expect(fs.existsSync(file)).toBe(false);
    expect(() => dropCarriedPasskeys(file)).not.toThrow();
  });
});
