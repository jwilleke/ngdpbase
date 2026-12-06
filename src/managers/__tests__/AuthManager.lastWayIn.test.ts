/**
 * #2663 (R14, R20) — what counts as a way in once addresses are channels. A
 * real AuthManager and FileCredentialsProvider in a temp directory; only the
 * temp directory is removed. ChannelManager is a stand-in that answers each
 * row's sign-in state.
 */
vi.unmock('../../providers/FileCredentialsProvider');

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AuthManager from '../AuthManager';
import { CREDENTIALS_KEY_ENV } from '../../providers/BaseCredentialsProvider';

const KEY = 'test-credentials-key-not-a-secret';
const subject = (username: string) => ({ username, roles: ['reader'], isAuthenticated: true }) as never;

describe('AuthManager and the last way in (#2663)', () => {
  let dir: string;
  let file: string;
  const savedKey = process.env[CREDENTIALS_KEY_ENV];
  let config: Record<string, unknown>;
  let users: Record<string, { password?: string; email?: string; allowedAuthMethods?: string[] }>;
  /** The sign-in state ChannelManager answers for each address row; absent is off. */
  let signIn: Record<string, string>;
  let withdrawn: Array<{ username: string; scope: string; subject: string; why: string }>;

  const started = async (): Promise<AuthManager> => {
    const managers: Record<string, unknown> = {
      ConfigurationManager: {
        getProperty: (k: string, d: unknown) => (k in config ? config[k] : d),
        getCustomProperty: () => undefined,
        getResolvedDataPath: (k: string, d: string) => (k === 'ngdpbase.auth.credentials.file' ? file : d),
        isBaseUrlExplicit: () => true,
        getBaseURL: () => 'https://wiki.example.com'
      },
      PolicyDecisionPoint: {
        permits: (_s: unknown, action: string) => Promise.resolve(action === 'account-security'),
        holds: (_s: unknown, action: string) => Promise.resolve(action === 'account-security')
      },
      UserManager: {
        getUser: (u: string) => Promise.resolve(users[u] ? { username: u, ...users[u], password: undefined } : null),
        hasPassword: (u: string) => Promise.resolve(Boolean(users[u]?.password))
      },
      EmailManager: { isEnabled: () => true, send: () => Promise.resolve(), getProviderName: () => 'console' },
      ChannelManager: { stateOf: (_u: string, row: { id: string }, purpose: string) => Promise.resolve(purpose === 'signin-link' ? signIn[row.id] ?? 'off' : 'off') },
      ConsentManager: {
        withdraw: (username: string, scope: string, subject: string, _ctx: unknown, why: string) => { withdrawn.push({ username, scope, subject, why }); return Promise.resolve([]); }
      },
      AuditManager: { logAuditEvent: () => Promise.resolve('evt') },
      NotificationManager: { notifyAdmins: () => Promise.resolve('n1') }
    };
    const manager = new AuthManager({ getManager: (n: string) => managers[n] ?? null });
    await manager.initialize();
    return manager;
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-2663-am-'));
    file = path.join(dir, 'users', 'credentials.json');
    process.env[CREDENTIALS_KEY_ENV] = KEY;
    config = {};
    users = { lin: { email: 'Lin@Example.org' }, ann: { password: 'scrypt$x', email: 'ann@example.org' } };
    signIn = {};
    withdrawn = [];
  });

  afterEach(() => {
    if (savedKey === undefined) delete process.env[CREDENTIALS_KEY_ENV]; else process.env[CREDENTIALS_KEY_ENV] = savedKey;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('the account email (Open question 2)', () => {
    test('is the account\'s own email, lower-cased, when it can sign in by email link', async () => {
      config['ngdpbase.auth.magic-link.enabled'] = true;
      const am = await started();
      expect(await am.accountEmailLink('lin')).toBe('lin@example.org');
    });

    test('is null with email-link sign-in off, for an account not allowed it, or with no email', async () => {
      expect(await (await started()).accountEmailLink('lin')).toBeNull();
      config['ngdpbase.auth.magic-link.enabled'] = true;
      users.lin.allowedAuthMethods = ['password'];
      users.ann.email = '';
      const am = await started();
      expect(await am.accountEmailLink('lin')).toBeNull();
      expect(await am.accountEmailLink('ann')).toBeNull();
      expect(await am.accountEmailLink('nobody')).toBeNull();
    });
  });

  test('counts the channel address rows, for the cutover record', async () => {
    const am = await started();
    expect(am.channelAddressCount()).toBe(0);
    await am.addChannelAddress(subject('ann'), 'ann', 'email', 'ann@example.org');
    await am.addCredential(subject('ann'), 'ann', { kind: 'passkey', subject: 'cred-1', secret: 'pk', label: 'Phone' });
    expect(am.channelAddressCount()).toBe(1);
  });

  describe('what counts as a way in (R14)', () => {
    const LAST = /last way into the account/;
    const passkey = (am: AuthManager, user = 'lin') => am.addCredential(subject(user), user, { kind: 'passkey', subject: `cred-${user}`, secret: 'pk', label: 'Phone' });

    test('an address with no sign-in consent is not a way in: the last passkey cannot be removed', async () => {
      const am = await started();
      const key = await passkey(am);
      await am.addChannelAddress(subject('lin'), 'lin', 'email', 'lin@example.org');
      await expect(am.removeCredential(subject('lin'), 'lin', key)).rejects.toThrow(LAST);
    });

    test.each(['on', 'on-carried-over'])('an address whose sign-in reads %s is a way in: the passkey can go', async (state) => {
      const am = await started();
      const key = await passkey(am);
      const row = (await am.addChannelAddress(subject('lin'), 'lin', 'email', 'lin@example.org'))!;
      signIn[row] = state;
      expect(await am.removeCredential(subject('lin'), 'lin', key)).toBe(true);
    });

    test('removing the last consented address is refused; with a password or a passkey remaining it is allowed', async () => {
      const am = await started();
      const lins = (await am.addChannelAddress(subject('lin'), 'lin', 'email', 'lin@example.org'))!;
      signIn[lins] = 'on';
      await expect(am.removeCredential(subject('lin'), 'lin', lins)).rejects.toThrow(LAST);
      await passkey(am);
      expect(await am.removeCredential(subject('lin'), 'lin', lins)).toBe(true);
      const anns = (await am.addChannelAddress(subject('ann'), 'ann', 'email', 'ann@example.org'))!;
      signIn[anns] = 'on';
      expect(await am.removeCredential(subject('ann'), 'ann', anns)).toBe(true);
    });

    test('keepsWayInWithout answers for a row whose sign-in consent would be withdrawn', async () => {
      const am = await started();
      const row = (await am.addChannelAddress(subject('lin'), 'lin', 'email', 'lin@example.org'))!;
      signIn[row] = 'on';
      expect(await am.keepsWayInWithout('lin', row)).toBe(false);
      expect(await am.keepsWayInWithout('lin', null)).toBe(true);
      await passkey(am);
      expect(await am.keepsWayInWithout('lin', row)).toBe(true);
      expect(await am.keepsWayInWithout('ann', null)).toBe(true);
    });

    test('the account email, while it signs in by email link and is not a row, is a way in', async () => {
      config['ngdpbase.auth.magic-link.enabled'] = true;
      const am = await started();
      const key = await passkey(am);
      expect(await am.keepsWayInWithout('lin', key)).toBe(true);
      // Once it is a row, the row's own sign-in consent decides.
      await am.addChannelAddress(subject('lin'), 'lin', 'email', 'lin@example.org');
      await expect(am.removeCredential(subject('lin'), 'lin', key)).rejects.toThrow(LAST);
    });

    test('removing an address withdraws its consents, as address-removed', async () => {
      const am = await started();
      const row = (await am.addChannelAddress(subject('ann'), 'ann', 'email', 'ann@example.org'))!;
      expect(await am.removeCredential(subject('ann'), 'ann', row)).toBe(true);
      expect(withdrawn).toEqual([
        { username: 'ann', scope: 'channel-signin-link', subject: row, why: 'address-removed' },
        { username: 'ann', scope: 'channel-notice', subject: row, why: 'address-removed' }
      ]);
    });
  });
});
