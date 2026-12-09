/**
 * #2702 — the email second step of a password sign-in reads the sign-in
 * consent of each address row (`channel-signin-link`, #2663). An address added
 * for notices only, or with sign-in links turned off, does not approve a
 * sign-in. A real AuthManager and FileCredentialsProvider in a temp directory;
 * ChannelManager is a stand-in that answers each row's sign-in state.
 */
vi.unmock('../../providers/FileCredentialsProvider');

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AuthManager from '../AuthManager';
import ChannelManager from '../ChannelManager';
import { TEST_PLUGIN_MANAGER } from '../../test-support/plugins';
import { CREDENTIALS_KEY_ENV } from '../../providers/BaseCredentialsProvider';

const subject = (username: string) => ({ username, roles: ['reader'], isAuthenticated: true }) as never;
const FIRST = { success: true, username: 'ann', provider: 'password', factors: [{ provider: 'password', amr: ['pwd'], aal: 1 as const, at: new Date().toISOString() }] };

describe('the email second step and sign-in consent (#2702)', () => {
  let dir: string;
  let file: string;
  const savedKey = process.env[CREDENTIALS_KEY_ENV];
  let sent: Array<{ to: string; subject: string; text: string }>;
  /** The sign-in state ChannelManager answers for each address row; absent is off. */
  let signIn: Record<string, string>;
  /** What ChannelManager answers when asked to record the consent of a freshly enrolled row. */
  let recorded: Array<{ username: string; row: string }>;
  let recordOk: boolean;

  const started = async (): Promise<AuthManager> => {
    const managers: Record<string, unknown> = {
      ConfigurationManager: {
        getProperty: (k: string, d: unknown) => (k === 'ngdpbase.auth.factors' ? [{ authproviderid: 'password' }, { authproviderid: 'magic-link' }] : d),
        getCustomProperty: () => undefined,
        getResolvedDataPath: (k: string, d: string) => (k === 'ngdpbase.auth.credentials.file' ? file : d),
        isBaseUrlExplicit: () => true,
        getBaseURL: () => 'https://wiki.example.com',
        getApplicationName: () => 'Willeke Family'
      },
      PolicyDecisionPoint: { permits: (_s: unknown, action: string) => Promise.resolve(action === 'account-security') },
      UserManager: {
        getUser: (u: string) => Promise.resolve(u === 'ann' ? { username: 'ann', email: 'ann@example.org', preferences: {} } : null),
        hasPassword: () => Promise.resolve(true)
      },
      EmailManager: { isEnabled: () => true, send: (m: { to: string; subject: string; text: string }) => { sent.push(m); return Promise.resolve(); }, getProviderName: () => 'test' },
      PluginManager: TEST_PLUGIN_MANAGER,
      ChannelManager: {
        stateOf: (_u: string, row: { id: string }, purpose: string) => Promise.resolve(purpose === 'signin-link' ? signIn[row.id] ?? 'off' : 'off'),
        recordSignInConsent: (ctx: { username: string }, row: string) => { recorded.push({ username: ctx.username, row }); return Promise.resolve(recordOk); }
      },
      AuditManager: { logAuditEvent: () => Promise.resolve('evt') }
    };
    const manager = new AuthManager({ getManager: (n: string) => managers[n] ?? null });
    await manager.initialize();
    return manager;
  };

  /** An email address row for ann, written the way ChannelManager writes one. */
  const addressRow = async (am: AuthManager, address: string, state?: string): Promise<string> => {
    const id = (await am.addChannelAddress(subject('ann'), 'ann', 'email', address))!;
    if (state) signIn[id] = state;
    return id;
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-2702-'));
    file = path.join(dir, 'users', 'credentials.json');
    process.env[CREDENTIALS_KEY_ENV] = 'test-credentials-key-not-a-secret';
    sent = [];
    signIn = {};
    recorded = [];
    recordOk = true;
  });

  afterEach(() => {
    if (savedKey === undefined) delete process.env[CREDENTIALS_KEY_ENV]; else process.env[CREDENTIALS_KEY_ENV] = savedKey;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('an address with sign-in links off is not offered as a second factor, and the sign-in stays one step', async () => {
    const am = await started();
    await addressRow(am, 'notices@example.org');
    expect(await am.secondFactorsFor('ann')).toEqual([]);
    expect(await am.needsSecondStep(FIRST)).toBe(false);
  });

  test.each(['on', 'on-carried-over'])('an address whose sign-in reads %s is offered, masked', async (state) => {
    const am = await started();
    await addressRow(am, 'ann@example.org', state);
    expect(await am.secondFactorsFor('ann')).toEqual([{ id: 'email-link', label: 'Email link', target: 'a***@example.org' }]);
    expect(await am.needsSecondStep(FIRST)).toBe(true);
  });

  test('of two addresses only the one with sign-in on is offered', async () => {
    const am = await started();
    await addressRow(am, 'notices@example.org');
    await addressRow(am, 'ann@example.org', 'on');
    expect(await am.secondFactorsFor('ann')).toEqual([{ id: 'email-link', label: 'Email link', target: 'a***@example.org' }]);
  });

  test('the approval link is never sent to an address with sign-in links off', async () => {
    const am = await started();
    await addressRow(am, 'notices@example.org');
    const handle = await am.beginTwoStep(FIRST, { binding: 'b', ip: '192.0.2.1', userAgent: 'Chrome' });
    expect(await am.sendEmailApproval(handle, 'b')).toBe('unavailable');
    expect(sent).toEqual([]);
  });

  test('the approval link goes to the address with sign-in on, though an older one is off', async () => {
    const am = await started();
    await addressRow(am, 'notices@example.org');
    await addressRow(am, 'ann@example.org', 'on');
    const handle = await am.beginTwoStep(FIRST, { binding: 'b', ip: '192.0.2.1', userAgent: 'Chrome' });
    expect(await am.sendEmailApproval(handle, 'b')).toBe('sent');
    expect(sent.map((m) => m.to)).toEqual(['ann@example.org']);
  });

  test('enrolling the account email as a second factor records its sign-in consent', async () => {
    const am = await started();
    expect(await am.startEmailFactorEnrolment(subject('ann'), 'ann')).toBe('sent');
    const token = /confirm\?t=([\w-]+)/.exec(sent.at(-1).text)[1];
    expect(await am.confirmEmailFactorEnrolment(subject('ann'), token)).toBe(true);
    const [row] = (await am.listCredentials(subject('ann'), 'ann')).filter((c) => c.kind === 'email');
    expect(recorded).toEqual([{ username: 'ann', row: row.id }]);
  });

  test('when the consent cannot be recorded the enrolment is taken back, not left as a factor that never works', async () => {
    recordOk = false;
    const am = await started();
    await am.startEmailFactorEnrolment(subject('ann'), 'ann');
    const token = /confirm\?t=([\w-]+)/.exec(sent.at(-1).text)[1];
    expect(await am.confirmEmailFactorEnrolment(subject('ann'), token)).toBe(false);
    expect((await am.listCredentials(subject('ann'), 'ann')).filter((c) => c.kind === 'email')).toEqual([]);
  });
});

describe('an email second factor enrolled before #2720, after the #2721 backfill', () => {
  let dir: string;
  const savedKey = process.env[CREDENTIALS_KEY_ENV];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-2721-'));
    process.env[CREDENTIALS_KEY_ENV] = 'test-credentials-key-not-a-secret';
    fs.mkdirSync(path.join(dir, 'channels'));
    fs.writeFileSync(path.join(dir, 'channels', 'cutover.json'), JSON.stringify({ at: '2020-01-01T00:00:00.000Z' }));
  });

  afterEach(() => {
    if (savedKey === undefined) delete process.env[CREDENTIALS_KEY_ENV]; else process.env[CREDENTIALS_KEY_ENV] = savedKey;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a password alone signed in; once the backfill has run the account needs a second step', async () => {
    const records = new Set<string>();
    const managers: Record<string, unknown> = {};
    Object.assign(managers, {
      ConfigurationManager: {
        getProperty: (k: string, d: unknown) => (k === 'ngdpbase.auth.factors' ? [{ authproviderid: 'password' }, { authproviderid: 'magic-link' }] : d),
        getCustomProperty: () => undefined,
        getResolvedDataPath: (k: string, d: string) => (k === 'ngdpbase.auth.credentials.file' ? path.join(dir, 'users', 'credentials.json') : k === 'ngdpbase.channels.storagedir' ? path.join(dir, 'channels') : d),
        isBaseUrlExplicit: () => true,
        getBaseURL: () => 'https://wiki.example.com',
        getApplicationName: () => 'Willeke Family'
      },
      PolicyDecisionPoint: { permits: (_s: unknown, action: string) => Promise.resolve(action === 'account-security') },
      UserManager: {
        getUser: (u: string) => Promise.resolve(u === 'ann' ? { username: 'ann', email: 'ann@example.org', preferences: {} } : null),
        hasPassword: () => Promise.resolve(true)
      },
      EmailManager: { isEnabled: () => true, send: () => Promise.resolve(), getProviderName: () => 'test' },
      PluginManager: TEST_PLUGIN_MANAGER,
      ConsentManager: {
        keepsRecords: () => true,
        documents: () => Promise.resolve([{ id: 'channel-signin-link-consent', version: '1', title: 'Sign-in links' }]),
        pendingFor: (_u: string, scope: string, row?: string) => Promise.resolve(records.has(`${scope}|${row}`) ? [] : [{ id: 'channel-signin-link-consent', version: '1' }]),
        hasRecordAbout: (_u: string, scope: string, row: string) => Promise.resolve(records.has(`${scope}|${row}`)),
        standsAbout: (_u: string, scope: string, row: string) => Promise.resolve(records.has(`${scope}|${row}`)),
        recordEnrolmentConsent: (_ctx: unknown, _u: string, scope: string, row: string) => { records.add(`${scope}|${row}`); return Promise.resolve([{}]); }
      },
      AuditManager: { logAuditEvent: () => Promise.resolve('evt'), flushAuditQueue: () => Promise.resolve(), credentialAddLabel: () => Promise.resolve(null) }
    });
    const engine = { getManager: (n: string) => managers[n] ?? null };
    const am = new AuthManager(engine);
    managers.AuthManager = am;
    await am.initialize();
    // The row v5.52.0 wrote: enrolled as a second factor, with no sign-in consent record.
    await am.addCredential(subject('ann'), 'ann', { kind: 'email', subject: 'ann@example.org', secret: '', label: 'Email: approve sign-ins' });
    const cm = new ChannelManager(engine as never);
    managers.ChannelManager = cm;

    expect(await am.needsSecondStep(FIRST)).toBe(false);
    await cm.initialize();
    expect(await am.needsSecondStep(FIRST)).toBe(true);
    expect(await am.secondFactorsFor('ann')).toEqual([{ id: 'email-link', label: 'Email link', target: 'a***@example.org' }]);
  });
});
