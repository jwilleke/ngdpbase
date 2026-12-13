/**
 * #2779 — a passkey prompt the browser refused never reaches the server, so
 * nobody could see why. The page now posts the error's name and its host to
 * POST /auth/passkey/client-error, which AuthManager records; the two options
 * routes log the Host, Origin and rpID of each request that does arrive.
 */
import WikiRoutes, { passkeyClientErrorRateLimiter } from '../WikiRoutes';
import logger from '../../utils/logger.js';

vi.mock('../../utils/logger.js', () => ({
  default: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const res = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), end: vi.fn().mockReturnThis(), set: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis() });

function routes() {
  const authManager = {
    passkeyAuthenticationOptions: vi.fn().mockResolvedValue({ challenge: 'chal-1', rpId: 'jminim4.nerdsbythehour.com' }),
    passkeyRelyingParty: vi.fn(() => ({ rpID: 'jminim4.nerdsbythehour.com', origin: 'https://jminim4.nerdsbythehour.com:3000', rpName: 'x' })),
    recordPasskeyClientError: vi.fn().mockResolvedValue(undefined)
  };
  const engine = {
    getManager: vi.fn((n: string) => (n === 'AuthManager' ? authManager
      : n === 'ConfigurationManager' ? { getProperty: (_k: string, d: unknown) => d } : null))
  };
  const r = new WikiRoutes(engine) as unknown as Record<string, unknown>;
  r.permitted = vi.fn().mockResolvedValue(true);
  return { r: r as Record<string, (q: unknown, s: unknown) => Promise<void>>, authManager };
}

function req(body: unknown, headers: Record<string, string> = {}, ip = '1.2.3.4') {
  const h: Record<string, string> = { 'user-agent': 'Mozilla/5.0 (Linux; Android 14) Chrome/131', ...headers };
  return { session: {}, body, ip, headers: h, get: (k: string) => h[k.toLowerCase()], query: {}, params: {} };
}

beforeEach(() => {
  passkeyClientErrorRateLimiter.reset();
  vi.mocked(logger.info).mockClear();
});

describe('POST /auth/passkey/client-error (#2779)', () => {
  test('records the error name, the page host and the browser, and answers 204', async () => {
    const { r, authManager } = routes();
    const out = res();
    const q = req({ name: 'NotAllowedError', host: 'jminim4.nerdsbythehour.com:3000' });
    await r.passkeyClientError(q, out);
    expect(authManager.recordPasskeyClientError).toHaveBeenCalledWith(q, {
      errorName: 'NotAllowedError',
      pageHost: 'jminim4.nerdsbythehour.com:3000',
      userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/131'
    });
    expect(out.status).toHaveBeenCalledWith(204);
  });

  test.each([
    [{ name: 'NotAllowedError', host: 'h', credential: 'x' }],
    [{ name: 'NotAllowedError', host: 'h', userAgent: 'spoofed' }],
    [{ name: 42, host: 'h' }],
    [{ name: 'NotAllowedError' }],
    [null],
    ['NotAllowedError']
  ])('refuses any other shape, and records nothing: %j', async (body) => {
    const { r, authManager } = routes();
    const out = res();
    await r.passkeyClientError(req(body), out);
    expect(out.status).toHaveBeenCalledWith(400);
    expect(authManager.recordPasskeyClientError).not.toHaveBeenCalled();
  });

  test('caps each field and drops control characters, so a line in the log stays one line', async () => {
    const { r, authManager } = routes();
    await r.passkeyClientError(req({ name: 'Not\nAllowed' + 'E'.repeat(500), host: 'h\r\n'.repeat(400) }, { 'user-agent': 'U'.repeat(5000) }), res());
    const fields = authManager.recordPasskeyClientError.mock.calls[0][1] as Record<string, string>;
    expect(fields.errorName.startsWith('NotAllowed')).toBe(true);
    expect(fields.errorName.length).toBeLessThanOrEqual(64);
    expect(fields.pageHost).toMatch(/^h+$/);
    expect(fields.pageHost.length).toBeLessThanOrEqual(260);
    expect(fields.userAgent.length).toBeLessThanOrEqual(512);
  });

  test('is rate limited per address: past the budget, 429 and no record; another address is unaffected', async () => {
    const { r, authManager } = routes();
    const body = { name: 'NotAllowedError', host: 'h' };
    for (let i = 0; i < 10; i++) await r.passkeyClientError(req(body), res());
    expect(authManager.recordPasskeyClientError).toHaveBeenCalledTimes(10);
    const out = res();
    await r.passkeyClientError(req(body), out);
    expect(out.status).toHaveBeenCalledWith(429);
    expect(authManager.recordPasskeyClientError).toHaveBeenCalledTimes(10);
    await r.passkeyClientError(req(body, {}, '5.6.7.8'), res());
    expect(authManager.recordPasskeyClientError).toHaveBeenCalledTimes(11);
  });
});

describe('the passkey options routes log Host, Origin and rpID (#2779)', () => {
  const headers = { host: 'jminim4.nerdsbythehour.com:3000', origin: 'https://jminim4.nerdsbythehour.com:3000' };
  const logged = (): string => vi.mocked(logger.info).mock.calls.map(c => String(c[0])).join('\n');

  test.each(['passkeyAuthenticateOptions', 'passkeyReauthOptions'])('%s', async (handler) => {
    const { r } = routes();
    await r[handler](req({}, headers), res());
    const line = logged();
    expect(line).toContain('host=jminim4.nerdsbythehour.com:3000');
    expect(line).toContain('origin=https://jminim4.nerdsbythehour.com:3000');
    expect(line).toContain('rpID=jminim4.nerdsbythehour.com');
  });

  test('a header with a line break is logged on one line', async () => {
    const { r } = routes();
    await r.passkeyAuthenticateOptions(req({}, { host: 'a\nFAKE entry', origin: 'o' }), res());
    expect(logged()).not.toContain('\n');
  });
});
