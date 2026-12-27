/**
 * #2071 — the session cookie is secure and a request came over plain http:
 * express-session sent no cookie, nobody can sign in, and nothing said why.
 * UserManager (sessions are its) reports it once per process: an error in the
 * log, "needs your attention" on the dashboard, and one admin notification.
 */
import UserManager from '../UserManager';
import logger from '../../utils/logger';
import { SESSION_COOKIE_WITHHELD_MESSAGE } from '../../utils/sessionSecurity';

function makeManager() {
  const notes: Array<{ level: string; title: string; message: string }> = [];
  const managers: Record<string, unknown> = {
    NotificationManager: {
      notifyAdmins: (n: { level: string; title: string; message: string }) => { notes.push(n); return Promise.resolve('n'); }
    }
  };
  const manager = new UserManager({ getManager: (n: string) => managers[n] ?? null });
  return { manager, notes };
}

describe('UserManager.reportSessionCookieWithheld (#2071)', () => {
  beforeEach(() => vi.mocked(logger.error).mockClear());

  test('the first report logs an error naming the fix, needs attention, and notifies admins', async () => {
    const { manager, notes } = makeManager();
    manager.reportSessionCookieWithheld();
    await Promise.resolve();

    const errors = vi.mocked(logger.error).mock.calls.map((c) => String(c[0]));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('set ngdpbase.session.secure to false');

    expect(manager.getManagerStatus()).toMatchObject({
      state: 'degraded',
      kind: 'attention',
      // #2354: plain words on the dashboard; the developer message is in the log and the notice.
      reason: 'Nobody can sign in over a plain http connection. Serve the site over https, or turn off secure cookies in the settings.',
      configKey: 'ngdpbase.session.secure'
    });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ level: 'error', message: SESSION_COOKIE_WITHHELD_MESSAGE });
  });

  test('every later request is silent: one log line and one notification per process', async () => {
    const { manager, notes } = makeManager();
    for (let i = 0; i < 5; i++) manager.reportSessionCookieWithheld();
    await Promise.resolve();
    expect(vi.mocked(logger.error)).toHaveBeenCalledTimes(1);
    expect(notes).toHaveLength(1);
  });

  test('never reported: the manager stays ready and nothing is logged', () => {
    const { manager, notes } = makeManager();
    expect(manager.getManagerStatus().state).toBe('ready');
    expect(vi.mocked(logger.error)).not.toHaveBeenCalled();
    expect(notes).toHaveLength(0);
  });
});

// #3151: the warning was a one-way latch, so one plain-http request left it on the dashboard until restart.
describe('UserManager.reportSessionCookieServed (#3151)', () => {
  const REASON = 'Nobody can sign in over a plain http connection. Serve the site over https, or turn off secure cookies in the settings.';
  const MINUTE = 60_000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
    vi.mocked(logger.error).mockClear();
  });
  afterEach(() => vi.useRealTimers());

  test('the dashboard line clears once https requests arrive and no plain-http request came for 10 minutes', async () => {
    const { manager } = makeManager();
    manager.reportSessionCookieWithheld();
    await Promise.resolve();
    expect(manager.getManagerStatus()).toMatchObject({ state: 'degraded', reason: REASON });

    vi.advanceTimersByTime(11 * MINUTE);
    manager.reportSessionCookieServed();

    expect(manager.getManagerStatus().state).toBe('ready');
  });

  test('it stays while plain-http requests keep coming, because the warning is still true', async () => {
    const { manager } = makeManager();
    manager.reportSessionCookieWithheld();
    await Promise.resolve();

    vi.advanceTimersByTime(8 * MINUTE);
    manager.reportSessionCookieWithheld();
    vi.advanceTimersByTime(8 * MINUTE);
    manager.reportSessionCookieServed();

    expect(manager.getManagerStatus()).toMatchObject({ state: 'degraded', reason: REASON });
  });

  test('an https request sooner than 10 minutes after the plain one does not clear it', async () => {
    const { manager } = makeManager();
    manager.reportSessionCookieWithheld();
    await Promise.resolve();

    vi.advanceTimersByTime(2 * MINUTE);
    manager.reportSessionCookieServed();

    expect(manager.getManagerStatus().state).toBe('degraded');
  });

  test('another fault set since stays reported', async () => {
    const { manager } = makeManager();
    manager.reportSessionCookieWithheld();
    await Promise.resolve();
    // @ts-expect-error reaching the protected setter to stand in for a different fault
    manager.markNeedsAttention('Some other fault');

    vi.advanceTimersByTime(11 * MINUTE);
    manager.reportSessionCookieServed();

    expect(manager.getManagerStatus()).toMatchObject({ state: 'degraded', reason: 'Some other fault' });
  });

  test('after it clears, a new plain-http request raises it again but notifies admins only once per start', async () => {
    const { manager, notes } = makeManager();
    manager.reportSessionCookieWithheld();
    await Promise.resolve();
    vi.advanceTimersByTime(11 * MINUTE);
    manager.reportSessionCookieServed();
    expect(manager.getManagerStatus().state).toBe('ready');

    manager.reportSessionCookieWithheld();
    await Promise.resolve();

    expect(manager.getManagerStatus()).toMatchObject({ state: 'degraded', reason: REASON });
    expect(notes).toHaveLength(1);
  });

  test('the log line names the method and the first path segment only', () => {
    const { manager } = makeManager();
    manager.reportSessionCookieWithheld({ method: 'GET', path: '/wiki/Main' });
    const errors = vi.mocked(logger.error).mock.calls.map((c) => String(c[0]));
    expect(errors[0]).toContain('GET /wiki/…');
    expect(errors[0]).not.toContain('Main');
  });

  test('a share link token in the path never reaches the log or the admin notice', async () => {
    const { manager, notes } = makeManager();
    manager.reportSessionCookieWithheld({ method: 'GET', path: '/share/abc123/file/1' });
    await Promise.resolve();
    const logged = vi.mocked(logger.error).mock.calls.map((c) => c.map(String).join(' ')).join('\n');
    expect(logged).toContain('GET /share/…');
    expect(logged).not.toContain('abc123');
    expect(JSON.stringify(notes)).not.toContain('abc123');
  });

  test('a one-segment path is logged whole, and the root as /', () => {
    const { manager } = makeManager();
    manager.reportSessionCookieWithheld({ method: 'POST', path: '/login' });
    expect(String(vi.mocked(logger.error).mock.calls[0][0])).toContain('POST /login.');
    vi.mocked(logger.error).mockClear();
    const other = makeManager().manager;
    other.reportSessionCookieWithheld({ method: 'GET', path: '/' });
    expect(String(vi.mocked(logger.error).mock.calls[0][0])).toContain('GET /.');
  });

  test('with nothing reported, an https request changes nothing', () => {
    const { manager } = makeManager();
    manager.reportSessionCookieServed();
    expect(manager.getManagerStatus().state).toBe('ready');
  });
});
