/**
 * #1698 first step — what an administrator may do for a locked-out person:
 * end their sessions, remove a lost passkey or device, or send them a
 * recovery link by email. Never show the link, never type a password for
 * them. Real AuthManager, real UserManager and a real FileCredentialsProvider
 * in a temp directory (the only thing removed); mail, audit and policy are
 * stand-ins.
 *
 * Conditions @guswillecke set on the approach
 * (https://github.com/jwilleke/ngdpbase/issues/1698#issuecomment-8106688881),
 * one test group each:
 * 1. an administrator who changes someone's email cannot then recover the account;
 * 2. no working email path: the panel offers sessions and credentials only, and the link is never shown;
 * 3. not on yourself, not on a higher role, rate-limited, a new link cancels the old one, using it ends other sessions.
 */
vi.unmock('../../providers/FileCredentialsProvider');

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AuthManager from '../AuthManager';
import UserManager from '../UserManager';
import { TEST_PLUGIN_MANAGER } from '../../test-support/plugins';
import { CREDENTIALS_KEY_ENV } from '../../providers/BaseCredentialsProvider';

const HOUR = 3_600_000;
const subject = (username: string, roles: string[]) => ({ username, roles, isAuthenticated: true, ipAddress: '198.51.100.1' }) as never;
const ADMIN = subject('admin', ['admin']);
const STAFF = subject('staff', ['user-admin']);
const READER = subject('reader', ['reader']);
const ALICE = subject('alice', ['reader']);

function fakeReq() {
  const session: Record<string, unknown> = {
    id: 'pre', csrfToken: 'pre-token',
    regenerate: vi.fn((cb: (err?: unknown) => void) => {
      for (const k of Object.keys(session)) if (k !== 'regenerate' && k !== 'save') delete session[k];
      session.id = 'fresh';
      cb();
    }),
    save: vi.fn((cb: (err?: unknown) => void) => cb())
  };
  return { session, ip: '203.0.113.9', get: (h: string) => (h.toLowerCase() === 'user-agent' ? 'TestAgent/1.0' : undefined) } as never as { session: Record<string, unknown> };
}

describe('administrator recovery (#1698)', () => {
  let dir: string;
  let file: string;
  let store: Map<string, Record<string, unknown>>;
  let roles: Record<string, string[]>;
  let sent: Array<{ to: string; subject: string; text: string; html?: string }>;
  let mail: { enabled: boolean; failing: boolean };
  let audit: Array<Record<string, unknown>>;
  let auditFailsFor: string | null;
  const savedKey = process.env[CREDENTIALS_KEY_ENV];

  const started = async () => {
    const managers: Record<string, unknown> = {};
    Object.assign(managers, {
      ConfigurationManager: {
        getProperty: (_k: string, d: unknown) => d,
        getCustomProperty: () => undefined,
        getResolvedDataPath: (k: string) => (k === 'ngdpbase.auth.credentials.file' ? file : path.join(dir, 'pages')),
        isBaseUrlExplicit: () => true,
        getBaseURL: () => 'https://wiki.example.com',
        getApplicationName: () => 'Willeke Family'
      },
      PolicyDecisionPoint: {
        permits: (s: { username: string }, action: string) => Promise.resolve(['admin', 'staff'].includes(s.username) && ['user-edit', 'user-create'].includes(action)
          || (s.username === 'alice' && action === 'account-security')),
        holds: (s: { username: string }, action: string) => Promise.resolve(['admin', 'staff'].includes(s.username) && ['user-read', 'user-edit', 'user-create'].includes(action))
      },
      RoleManager: {
        applyRoleDiff: () => Promise.resolve(),
        resolveUserRoles: (_c: unknown, name: string) => Promise.resolve(roles[name] ?? []),
        hasRole: (_c: unknown, name: string, role: string) => Promise.resolve((roles[name] ?? []).includes(role))
      },
      PolicyInformationPoint: { isSystemPrincipal: () => false },
      EmailManager: {
        isEnabled: () => mail.enabled,
        isDeliveryFailing: () => mail.failing,
        send: (m: { to: string; subject: string; text: string; html?: string }) => { sent.push(m); return Promise.resolve(); },
        sendTo: (_ctx: unknown, to: string, subj: string, text: string, html?: string) => { sent.push({ to, subject: subj, text, html }); return Promise.resolve(); }
      },
      PluginManager: TEST_PLUGIN_MANAGER,
      AuditManager: {
        logAuditEvent: (e: Record<string, unknown>) => {
          if (auditFailsFor && e.eventType === auditFailsFor) return Promise.reject(new Error('audit disk full'));
          audit.push(e);
          return Promise.resolve('evt');
        },
        flushAuditQueue: () => Promise.resolve(),
        logAuthentication: (c: Record<string, unknown>, result: string, reason: string) => { audit.push({ eventType: `authentication-${result}`, ...c, reason }); return Promise.resolve('a'); }
      }
    });
    const engine = { getManager: (n: string) => managers[n] ?? null };
    const users = new UserManager(engine);
    (users as unknown as { provider: unknown }).provider = {
      getUser: (n: string) => Promise.resolve(store.get(n)),
      getAllUsers: () => Promise.resolve(store),
      updateUser: (n: string, u: Record<string, unknown>) => { store.set(n, u); return Promise.resolve(); },
      userExists: (n: string) => Promise.resolve(store.has(n))
    };
    managers.UserManager = users;
    const manager = new AuthManager(engine);
    await manager.initialize();
    return manager;
  };

  const linkToken = (i = -1): string => /\/invitation\?t=([\w-]+)/.exec(sent.at(i).text)[1];
  const events = (type: string) => audit.filter((e) => e.eventType === type);
  const person = (username: string, extra: Record<string, unknown> = {}) => ({
    username, email: `${username}@example.com`, displayName: username, password: 'scrypt$hash', isActive: true, loginCount: 4, lastLogin: '2026-12-01T00:00:00Z', ...extra
  });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-1698-recovery-'));
    file = path.join(dir, 'users', 'credentials.json');
    process.env[CREDENTIALS_KEY_ENV] = 'test-credentials-key-not-a-secret';
    store = new Map([
      ['admin', person('admin')],
      ['staff', person('staff')],
      ['root', person('root')],
      ['alice', person('alice')],
      ['noemail', person('noemail', { email: '' })]
    ]);
    roles = { admin: ['admin'], staff: ['user-admin'], root: ['admin'], alice: ['reader'], noemail: ['reader'] };
    sent = [];
    mail = { enabled: true, failing: false };
    audit = [];
    auditFailsFor = null;
  });

  afterEach(() => {
    vi.useRealTimers();
    if (savedKey === undefined) delete process.env[CREDENTIALS_KEY_ENV]; else process.env[CREDENTIALS_KEY_ENV] = savedKey;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('the link', () => {
    test('is emailed to the address on file and recorded first with the typed reason; the administrator is never given it', async () => {
      const am = await started();
      const out = await am.sendRecoveryLink(ADMIN, 'alice', 'lost her phone');
      expect(out.outcome).toBe('sent');
      expect(sent).toHaveLength(1);
      expect(sent[0].to).toBe('alice@example.com');
      expect(sent[0].text).toContain('https://wiki.example.com/invitation?t=');
      const token = linkToken();
      const [record] = events('invitation-send');
      expect(record).toMatchObject({ user: 'admin', resource: 'alice', reason: 'lost her phone' });
      expect(JSON.stringify(record)).not.toContain(token);
      // Nothing the administrator's side gets back holds the link.
      expect(JSON.stringify(out)).not.toContain(token);
      expect(JSON.stringify(await am.recoveryPanel(ADMIN, 'alice'))).not.toContain(token);
    });

    test('a recorded failure refuses it: no link, no email', async () => {
      const am = await started();
      auditFailsFor = 'invitation-send';
      await expect(am.sendRecoveryLink(ADMIN, 'alice', 'lost her phone')).rejects.toThrow();
      expect(sent).toHaveLength(0);
    });

    test('needs a typed reason', async () => {
      const am = await started();
      await expect(am.sendRecoveryLink(ADMIN, 'alice', '   ')).rejects.toThrow(/reason/i);
      expect(sent).toHaveLength(0);
    });

    test('only a holder of user-edit with a fresh sign-in may send it', async () => {
      const am = await started();
      await expect(am.sendRecoveryLink(READER, 'alice', 'lost her phone')).rejects.toThrow('Permission denied');
      expect(sent).toHaveLength(0);
    });

    test('a new link cancels the earlier unused one', async () => {
      const am = await started();
      await am.sendRecoveryLink(ADMIN, 'alice', 'first try');
      const first = linkToken();
      await am.sendRecoveryLink(ADMIN, 'alice', 'second try');
      const second = linkToken();
      expect(await am.invitationFor(first)).toBeNull();
      expect(await am.invitationFor(second)).toMatchObject({ username: 'alice' });
      expect(events('invitation-cancel')).toEqual([expect.objectContaining({ resource: 'alice', reason: 'replaced' })]);
    });

    test('sends are rate-limited per account: the fourth in an hour is refused and sends nothing', async () => {
      const am = await started();
      for (let i = 0; i < 3; i++) expect((await am.sendRecoveryLink(ADMIN, 'alice', `try ${i}`)).outcome).toBe('sent');
      const fourth = await am.sendRecoveryLink(ADMIN, 'alice', 'try 4');
      expect(fourth).toMatchObject({ outcome: 'refused' });
      expect(sent).toHaveLength(3);
      // Another person is not held up by it.
      store.set('bob', person('bob'));
      roles.bob = ['reader'];
      expect((await am.sendRecoveryLink(ADMIN, 'bob', 'lost his phone')).outcome).toBe('sent');
    });

    test('using it signs the person in once and ends every other session of the account', async () => {
      const am = await started();
      await am.sendRecoveryLink(ADMIN, 'alice', 'lost her phone');
      expect(store.get('alice').sessionGeneration).toBeUndefined();
      const req = fakeReq();
      expect(await am.useInvitation(req as never, linkToken())).toBe('/account/setup');
      expect(store.get('alice').sessionGeneration).toBe(1);
      // The new session is stamped with the new generation, so it is the one that stays.
      expect(req.session.sessionGeneration).toBe(1);
      expect(req.session.username).toBe('alice');
      expect(req.session.recoverySetup).toBe(true);
    });

    test('an ordinary invitation ends no sessions and opens no recovery setup', async () => {
      const am = await started();
      store.set('newbie', person('newbie', { password: '', loginCount: 0, lastLogin: undefined }));
      roles.newbie = ['reader'];
      expect((await am.inviteUser(ADMIN, 'newbie')).outcome).toBe('sent');
      const req = fakeReq();
      expect(await am.useInvitation(req as never, linkToken())).toBe('/account/setup');
      expect(store.get('newbie').sessionGeneration).toBeUndefined();
      expect(req.session.recoverySetup).toBeUndefined();
    });
  });

  describe('condition 1: an administrator cannot change the email and then recover the account', () => {
    test('no link for 72 hours after an administrator changed the email; the old address is the one that stays on file for the person', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));
      const am = await started();
      const users = (am as unknown as { engine: { getManager: (n: string) => UserManager } }).engine.getManager('UserManager');
      await users.updateUser('alice', { email: 'attacker@example.net' }, ADMIN);

      const refused = await am.sendRecoveryLink(ADMIN, 'alice', 'lost her phone');
      expect(refused).toMatchObject({ outcome: 'refused' });
      expect((refused as { reason: string }).reason).toMatch(/72 hours/);
      expect(sent).toHaveLength(0);
      expect((await am.recoveryPanel(ADMIN, 'alice') as { link: { available: boolean } }).link.available).toBe(false);

      vi.setSystemTime(new Date(Date.now() + 71 * HOUR));
      expect(await am.sendRecoveryLink(ADMIN, 'alice', 'still locked out')).toMatchObject({ outcome: 'refused' });

      vi.setSystemTime(new Date(Date.now() + 2 * HOUR));
      expect((await am.sendRecoveryLink(ADMIN, 'alice', 'still locked out')).outcome).toBe('sent');
      expect(sent[0].to).toBe('attacker@example.net');
    });

    test('the person changing their own email, through the emailed link, does not hold up recovery', async () => {
      const am = await started();
      expect(await am.requestEmailChange(ALICE, 'alice', 'alice.new@example.com', 'profile')).toBe('sent');
      const confirmUrl = sent.find((m) => m.to === 'alice.new@example.com');
      const token = /\/account\/email\/confirm\?t=([\w-]+)/.exec(confirmUrl.text)[1];
      expect(await am.confirmEmailChange(token)).toEqual({ outcome: 'changed', username: 'alice' });
      expect(store.get('alice').email).toBe('alice.new@example.com');
      expect(store.get('alice').emailChangedByAdminAt).toBeUndefined();

      sent.length = 0;
      expect((await am.sendRecoveryLink(ADMIN, 'alice', 'lost her phone')).outcome).toBe('sent');
      expect(sent[0].to).toBe('alice.new@example.com');
    });
  });

  describe('condition 2: no working email path', () => {
    test.each([
      ['no email on file', 'noemail', () => undefined],
      ['email not set up', 'alice', () => { mail.enabled = false; }],
      ['email delivery failing', 'alice', () => { mail.failing = true; }]
    ])('%s: the panel offers only end-sessions and remove-credential, and no link is made or shown', async (_label, who, arrange) => {
      arrange();
      const am = await started();
      const panel = await am.recoveryPanel(ADMIN, who) as { link: { available: boolean; reason?: string }; credentials: unknown[] };
      expect(panel.link.available).toBe(false);
      expect(panel.link.reason).toBeTruthy();
      expect(panel.credentials).toBeDefined();
      const out = await am.sendRecoveryLink(ADMIN, who, 'locked out');
      expect(['email-unavailable', 'refused']).toContain(out.outcome);
      expect(sent).toHaveLength(0);
      expect(events('invitation-send')).toHaveLength(0);
      await expect(am.endSessionsFor(ADMIN, who, 'locked out')).resolves.not.toThrow();
    });
  });

  describe('condition 3: scope and abuse limits', () => {
    test('not on the administrator\'s own account', async () => {
      const am = await started();
      expect(await am.recoveryPanel(ADMIN, 'admin')).toMatchObject({ refused: expect.any(String) });
      await expect(am.sendRecoveryLink(ADMIN, 'admin', 'myself')).resolves.toMatchObject({ outcome: 'refused' });
      await expect(am.endSessionsFor(ADMIN, 'admin', 'myself')).rejects.toThrow(/own account/);
      await expect(am.removeCredentialFor(ADMIN, 'admin', 'any', 'myself')).rejects.toThrow(/own account/);
      expect(sent).toHaveLength(0);
    });

    test('not on an account with a higher role than the administrator\'s', async () => {
      const am = await started();
      expect(await am.recoveryPanel(STAFF, 'root')).toMatchObject({ refused: expect.stringMatching(/administrator/i) });
      await expect(am.sendRecoveryLink(STAFF, 'root', 'locked out')).resolves.toMatchObject({ outcome: 'refused' });
      await expect(am.endSessionsFor(STAFF, 'root', 'locked out')).rejects.toThrow(/administrator/i);
      expect(sent).toHaveLength(0);
      expect(store.get('root').sessionGeneration).toBeUndefined();
      // An administrator may act on another administrator.
      expect((await am.sendRecoveryLink(ADMIN, 'root', 'locked out')).outcome).toBe('sent');
    });
  });

  describe('end sessions and remove a credential', () => {
    test('end sessions: recorded first with the reason, then the account\'s generation moves; the password does not', async () => {
      const am = await started();
      await am.endSessionsFor(ADMIN, 'alice', 'phone stolen');
      expect(events('recovery-sessions-end')).toEqual([expect.objectContaining({ user: 'admin', resource: 'alice', reason: 'phone stolen' })]);
      expect(store.get('alice').sessionGeneration).toBe(1);
      expect(store.get('alice').password).toBe('scrypt$hash');
    });

    test('end sessions: a record that cannot be written refuses it', async () => {
      const am = await started();
      auditFailsFor = 'recovery-sessions-end';
      await expect(am.endSessionsFor(ADMIN, 'alice', 'phone stolen')).rejects.toThrow();
      expect(store.get('alice').sessionGeneration).toBeUndefined();
    });

    test('end sessions: needs user-edit with a fresh sign-in, and a reason', async () => {
      const am = await started();
      await expect(am.endSessionsFor(READER, 'alice', 'x')).rejects.toThrow('Permission denied');
      await expect(am.endSessionsFor(ADMIN, 'alice', '')).rejects.toThrow(/reason/i);
      expect(store.get('alice').sessionGeneration).toBeUndefined();
    });

    test('remove a credential: recorded first with the reason, then removed; a record that fails keeps it', async () => {
      const am = await started();
      const id = await am.addCredential(ALICE, 'alice', { kind: 'passkey', subject: 'cred-1', secret: 'public-key', label: 'Old phone' });
      auditFailsFor = 'recovery-credential-remove';
      await expect(am.removeCredentialFor(ADMIN, 'alice', id, 'phone lost')).rejects.toThrow();
      expect((await am.listCredentials(ADMIN, 'alice')).map((c) => c.id)).toContain(id);

      auditFailsFor = null;
      expect(await am.removeCredentialFor(ADMIN, 'alice', id, 'phone lost')).toBe(true);
      expect(events('recovery-credential-remove')).toEqual([expect.objectContaining({ user: 'admin', resource: 'alice', reason: 'phone lost' })]);
      expect((await am.listCredentials(ADMIN, 'alice')).map((c) => c.id)).not.toContain(id);
    });
  });
});
