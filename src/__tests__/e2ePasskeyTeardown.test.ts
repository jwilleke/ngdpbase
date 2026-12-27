/**
 * #3210 — the e2e run's passkey must not be left on the account it signed in as.
 *
 * `tests/e2e/global-teardown.ts` removes the `e2e-virtual` passkey the setup
 * enrolled (#3204). When the server refuses the removal (step-up gated), the
 * next run cannot clear it either, so the teardown fails the run and names the
 * account, instead of warning about a next run that cannot help.
 *
 * Drives the real `removeRunPasskey` and the real `removeE2EPasskeys` row
 * parser against a stand-in for Playwright's request context.
 */
import type { APIRequestContext } from '@playwright/test';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { removeRunPasskey } from '../../tests/e2e/global-teardown';

const ORIGIN = 'http://localhost:3704';

const PROFILE = `<html><head><meta name="csrf-token" content="tok"></head><body><table>
<tr><td><input type="text" name="label" value="Laptop"></td>
<td><form action="/profile/credentials/other-id/remove" method="post"></form></td></tr>
<tr><td><input type="text" name="label" value="e2e-virtual"></td>
<td><form action="/profile/credentials/run-id/remove" method="post"></form></td></tr>
</table></body></html>`;

/** A request context whose Remove answers with `location`. Records what it posted. */
function fakeApi(location: string): { api: APIRequestContext; posted: string[] } {
  const posted: string[] = [];
  const api = {
    get: async () => ({ text: async () => PROFILE }),
    post: async (url: string) => {
      posted.push(url);
      return { status: () => 302, headers: () => ({ location }) };
    }
  } as unknown as APIRequestContext;
  return { api, posted };
}

describe('removeRunPasskey (#3210)', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  test('removes only the run\'s passkey and reports how many', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { api, posted } = fakeApi('/profile?success=Credential+removed');
    await removeRunPasskey(api, ORIGIN, 'admin');
    expect(posted).toEqual([`${ORIGIN}/profile/credentials/run-id/remove`]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Removed 1 'e2e-virtual' passkey(s)"));
  });

  test('fails the run, naming the account, when the server refuses the removal', async () => {
    const { api } = fakeApi('/reauth?next=%2Fprofile');
    await expect(removeRunPasskey(api, ORIGIN, 'admin')).rejects.toThrow(/'e2e-virtual' passkey.*'admin'|'admin'.*'e2e-virtual' passkey/s);
  });
});
