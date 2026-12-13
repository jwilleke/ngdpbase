/**
 * #2779 — a passkey prompt the browser refused is recorded as
 * `passkey-client-error`: the error's name, the host in the address bar, the
 * browser, and the host this site's passkeys are tied to, so the two hosts can
 * be compared. Names only; nothing of a credential exists to record.
 *
 * Sabotage (2026-12-13): dropping rpID from the record's metadata turns both tests red.
 */
import type { Request } from 'express';
import AuthManager from '../AuthManager';

function double(rpID: string | null) {
  const audit = { logAuditEvent: vi.fn(() => Promise.resolve('a')) };
  const self = {
    engine: { getManager: (n: string) => (n === 'AuditManager' ? audit : null) },
    passkeyRelyingParty: () => (rpID ? { rpID, origin: `https://${rpID}`, rpName: 'x' } : null)
  };
  const record = (r: Request, f: Parameters<AuthManager['recordPasskeyClientError']>[1]) =>
    AuthManager.prototype.recordPasskeyClientError.call(self, r, f);
  return { audit, record };
}

const request = (session: Record<string, unknown> = {}) => ({ ip: '1.2.3.4', session } as unknown as Request);
const fields = { errorName: 'NotAllowedError', pageHost: 'jminim4.nerdsbythehour.com:3000', userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/131' };

describe('AuthManager.recordPasskeyClientError (#2779)', () => {
  test('writes one passkey-client-error record with the name, both hosts and the browser', async () => {
    const { audit, record } = double('jminim4.nerdsbythehour.com');
    await record(request(), fields);
    expect(audit.logAuditEvent).toHaveBeenCalledTimes(1);
    expect(audit.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'passkey-client-error',
      user: 'anonymous',
      ipAddress: '1.2.3.4',
      result: 'failure',
      metadata: { errorName: 'NotAllowedError', pageHost: 'jminim4.nerdsbythehour.com:3000', userAgent: fields.userAgent, rpID: 'jminim4.nerdsbythehour.com' }
    }));
  });

  test('a signed-in step-up names the account; passkeys off records rpID as null', async () => {
    const { audit, record } = double(null);
    await record(request({ username: 'jim' }), fields);
    expect(audit.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      user: 'jim',
      metadata: expect.objectContaining({ rpID: null })
    }));
  });
});
