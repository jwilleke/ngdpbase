/**
 * #3268 — a later E2E sign-in (`setup-fresh-tokens`, `setup-fresh-maintenance`)
 * cannot remove the passkey the first setup enrolled: the delete is step-up
 * gated and the fresh password sign-in is sent to /auth/reauth. Those setups
 * tolerate that one answer, and only that one; the first setup still throws.
 *
 * Drives the real `removeE2EPasskeys` row parser against a stand-in for
 * Playwright's request context.
 */
import type { APIRequestContext } from '@playwright/test';
import { describe, expect, test } from 'vitest';
import { removeE2EPasskeys } from '../../tests/e2e/fixtures/helpers';

const ORIGIN = 'http://localhost:3704';

const PROFILE = `<html><head><meta name="csrf-token" content="tok"></head><body><table>
<tr><td><input type="text" name="label" value="e2e-virtual"></td>
<td><form action="/profile/credentials/run-id/remove" method="post"></form></td></tr>
</table></body></html>`;

/** A request context whose Remove answers `status` with `location`. */
function fakeApi(status: number, location?: string): APIRequestContext {
  return {
    get: async () => ({ text: async () => PROFILE }),
    post: async () => ({ status: () => status, headers: () => (location === undefined ? {} : { location }) })
  } as unknown as APIRequestContext;
}

describe('removeE2EPasskeys step-up tolerance (#3268)', () => {
  test('a 302 to /auth/reauth is skipped, and counted, when tolerateStepUp is set', async () => {
    const result = await removeE2EPasskeys(fakeApi(302, '/auth/reauth?next=%2Fprofile'), ORIGIN, { tolerateStepUp: true });
    expect(result).toEqual({ removed: 0, refused: [], skipped: 1 });
  });

  test('an absolute Location on the same path is skipped too', async () => {
    const result = await removeE2EPasskeys(fakeApi(302, `${ORIGIN}/auth/reauth?next=%2Fprofile`), ORIGIN, { tolerateStepUp: true });
    expect(result.skipped).toBe(1);
    expect(result.refused).toEqual([]);
  });

  test('a 302 to /auth/reauth is still refused without the flag (the first setup)', async () => {
    const result = await removeE2EPasskeys(fakeApi(302, '/auth/reauth?next=%2Fprofile'), ORIGIN);
    expect(result.skipped).toBe(0);
    expect(result.refused).toEqual(['302 /auth/reauth?next=%2Fprofile']);
  });

  test('a 500 is refused even with the flag', async () => {
    const result = await removeE2EPasskeys(fakeApi(500), ORIGIN, { tolerateStepUp: true });
    expect(result.skipped).toBe(0);
    expect(result.refused).toEqual(['500 (no Location)']);
  });

  test('a 302 to another path is refused even with the flag', async () => {
    const result = await removeE2EPasskeys(fakeApi(302, '/login?error=denied'), ORIGIN, { tolerateStepUp: true });
    expect(result.skipped).toBe(0);
    expect(result.refused).toEqual(['302 /login?error=denied']);
  });

  test('a path that only contains /auth/reauth is refused (no substring match)', async () => {
    const result = await removeE2EPasskeys(fakeApi(302, '/login?next=/auth/reauth'), ORIGIN, { tolerateStepUp: true });
    expect(result.skipped).toBe(0);
    expect(result.refused).toHaveLength(1);
  });
});
