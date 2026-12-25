/**
 * ChannelManager addresses and the preference file (#2663, slice 2 of #2629).
 *
 * The preference files are written to a per-test mkdtemp folder, removed
 * afterwards. The credentials store, accounts, consent, mail and the audit
 * sink are stand-ins.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ChannelManager, { ADDRESS_REFUSED, LAST_WAY_IN } from '../ChannelManager';
import logger from '../../utils/logger';

interface Row { id: string; username: string; kind: string; subject: string; secret: string; label: string }

const person = (username: string): never => ({ username, roles: ['reader'], isAuthenticated: true, ipAddress: '192.0.2.10' }) as never;

describe('ChannelManager addresses (#2663)', () => {
  let dir: string;
  let rows: Row[];
  let mailed: Array<{ to: string; subject: string; text: string; html?: string }>;
  let mailFails: boolean;
  let audited: Array<Record<string, unknown>>;
  let config: Record<string, unknown>;
  let users: Record<string, { username: string; createdAt?: string }>;
  let consent: Record<string, unknown>;
  let cm: ChannelManager;
  /** What AuthManager answers: does the account keep a way in without this row's sign-in? */
  let keepsWayIn: boolean;

  const build = async (): Promise<ChannelManager> => {
    const managers: Record<string, unknown> = {
      ConfigurationManager: {
        getProperty: (k: string, d: unknown) => (k in config ? config[k] : d),
        getResolvedDataPath: (k: string, d: string) => (k === 'ngdpbase.channels.storagedir' ? dir : d),
        getBaseURL: () => 'https://wiki.example.org',
        getApplicationName: () => String(config['ngdpbase.application-name'] ?? 'ngdpbase')
      },
      UserManager: { getUser: (u: string) => Promise.resolve(users[u]) },
      PluginManager: { formatters: { escapeHtml: (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') } },
      EmailManager: {
        isEnabled: () => true,
        send: (m: { to: string; subject: string; text: string; html?: string }) => {
          if (mailFails) return Promise.reject(new Error(`relay refused ${m.to}`));
          mailed.push(m);
          return Promise.resolve();
        }
      },
      AuthManager: {
        addChannelAddress: (_ctx: unknown, username: string, kind: string, subject: string) => {
          if (rows.some((r) => r.kind === kind && r.subject === subject)) return Promise.resolve(null);
          const row = { id: `row-${rows.length + 1}`, username, kind, subject, secret: '', label: subject };
          rows.push(row);
          return Promise.resolve(row.id);
        },
        channelAddress: (id: string) => rows.find((r) => r.id === id) ?? null,
        listCredentials: (_ctx: unknown, username: string) => Promise.resolve(rows.filter((r) => r.username === username).map(({ secret: _s, ...v }) => ({ ...v, createdAt: '2026-03-01T00:00:00.000Z' }))),
        keepsWayInWithout: () => Promise.resolve(keepsWayIn)
      },
      ConsentManager: consent,
      AuditManager: {
        logAuditEvent: (e: Record<string, unknown>) => { audited.push(e); return Promise.resolve('evt'); },
        flushAuditQueue: () => Promise.resolve()
      }
    };
    const manager = new ChannelManager({ getManager: (n: string) => managers[n] ?? null });
    await manager.initialize();
    return manager;
  };

  const tokenOf = (m: { text: string }): string => /t=([A-Za-z0-9_-]+)/.exec(m.text)[1];

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'channels-2663-'));
    rows = [];
    mailed = [];
    mailFails = false;
    audited = [];
    config = {};
    users = { ann: { username: 'ann', createdAt: '2026-01-01T00:00:00.000Z' }, bob: { username: 'bob', createdAt: '2026-02-01T00:00:00.000Z' } };
    keepsWayIn = true;
    consent = {
      keepsRecords: () => true,
      documents: () => Promise.resolve([{ id: 'doc', version: '1' }]),
      pendingFor: () => Promise.resolve([{ id: 'doc' }])
    };
    cm = await build();
  });

  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('registry', () => {
    test('email and in-app are registered; in-app carries notices only and has no address', () => {
      expect(cm.list().map((c) => c.id)).toEqual(['email', 'in-app']);
      const inApp = cm.get('in-app')!;
      expect(inApp.purposes).toEqual(['notice']);
      expect(inApp.addressKind).toBeNull();
      const email = cm.get('email')!;
      expect([email.addressKind, email.credentialKind, [...email.purposes]]).toEqual(['email', 'email', ['signin-link', 'notice']]);
      expect(email.state().offered).toBe(true);
    });
  });

  describe('verification', () => {
    test('sends one message with a link, and confirming writes a row with the address lower-cased', async () => {
      expect(await cm.sendVerification(person('ann'), 'email', 'Ann@Example.org')).toBe('sent');
      expect(mailed).toHaveLength(1);
      expect(mailed[0].to).toBe('ann@example.org');
      expect(mailed[0].text).toContain('https://wiki.example.org/profile/channels/verify?t=');
      const result = await cm.confirmVerification(person('ann'), tokenOf(mailed[0]));
      expect(result).toEqual({ ok: true, id: 'row-1' });
      expect(rows[0]).toMatchObject({ username: 'ann', kind: 'email', subject: 'ann@example.org' });
    });

    test('the message names the site (R17), escaped in HTML', async () => {
      config['ngdpbase.application-name'] = 'Pat & <Co> Wiki';
      await cm.sendVerification(person('ann'), 'email', 'ann@example.org');
      expect(mailed[0].subject).toContain('Pat & <Co> Wiki');
      expect(mailed[0].text).toContain('Pat & <Co> Wiki');
      expect(mailed[0].html).toContain('Pat &amp; &lt;Co&gt; Wiki');
      expect(mailed[0].html).not.toContain('<Co>');
    });

    test('the token is single use', async () => {
      await cm.sendVerification(person('ann'), 'email', 'ann@example.org');
      const t = tokenOf(mailed[0]);
      expect((await cm.confirmVerification(person('ann'), t)).ok).toBe(true);
      expect((await cm.confirmVerification(person('ann'), t)).ok).toBe(false);
      expect(rows).toHaveLength(1);
    });

    test('the token expires after 30 minutes', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      await cm.sendVerification(person('ann'), 'email', 'ann@example.org');
      vi.setSystemTime(Date.now() + 30 * 60_000 + 1);
      expect((await cm.confirmVerification(person('ann'), tokenOf(mailed[0]))).ok).toBe(false);
      expect(rows).toHaveLength(0);
    });

    test('the token binds to the account that asked', async () => {
      await cm.sendVerification(person('ann'), 'email', 'ann@example.org');
      const t = tokenOf(mailed[0]);
      expect((await cm.confirmVerification(person('bob'), t)).ok).toBe(false);
      expect(rows).toHaveLength(0);
    });

    test('a second request for the same address replaces the first token', async () => {
      config['ngdpbase.channels.throttle.verify-per-minute'] = 10;
      await cm.sendVerification(person('ann'), 'email', 'ann@example.org');
      await cm.sendVerification(person('ann'), 'email', 'ann@example.org');
      expect((await cm.confirmVerification(person('ann'), tokenOf(mailed[0]))).ok).toBe(false);
      expect((await cm.confirmVerification(person('ann'), tokenOf(mailed[1]))).ok).toBe(true);
    });

    test('peeking at a token changes nothing', async () => {
      await cm.sendVerification(person('ann'), 'email', 'ann@example.org');
      const t = tokenOf(mailed[0]);
      expect(cm.peekVerification(t)).toEqual({ channel: 'email', address: 'ann@example.org', username: 'ann' });
      expect(cm.peekVerification(t)).not.toBeNull();
      expect(rows).toHaveLength(0);
      expect((await cm.confirmVerification(person('ann'), t)).ok).toBe(true);
      expect(cm.peekVerification('nope')).toBeNull();
    });

    test('an address another account holds gives the neutral refusal, not naming the holder', async () => {
      rows.push({ id: 'row-x', username: 'bob', kind: 'email', subject: 'shared@example.org', secret: '', label: '' });
      expect(await cm.sendVerification(person('ann'), 'email', 'shared@example.org')).toBe('sent');
      const result = await cm.confirmVerification(person('ann'), tokenOf(mailed[0]));
      expect(result).toEqual({ ok: false, reason: ADDRESS_REFUSED });
      expect(ADDRESS_REFUSED).toBe('This address cannot be used. Use another.');
      expect(JSON.stringify(result)).not.toContain('bob');
      expect(JSON.stringify(audited)).not.toContain('bob');
    });

    test('a token, share link or proxy cannot add an address: nothing is sent and nothing is confirmed', async () => {
      for (const via of [{ viaToken: { id: 't' } }, { viaShare: { id: 's' } }, { viaProxy: { owner: 'ann', proxy: 'bob' } }]) {
        expect(await cm.sendVerification({ ...(person('ann') as object), ...via }, 'email', 'ann@example.org')).toBe('refused');
      }
      expect(mailed).toHaveLength(0);
      await cm.sendVerification(person('ann'), 'email', 'ann@example.org');
      const proxied = { ...(person('ann') as object), viaProxy: { owner: 'ann', proxy: 'bob' } } as never;
      expect((await cm.confirmVerification(proxied, tokenOf(mailed[0]))).ok).toBe(false);
      expect(rows).toHaveLength(0);
      expect(audited.filter((e) => e.eventType === 'channel-refuse')).toHaveLength(4);
    });

    test.each([
      '"1"<victim@example.org>', 'x<victim@example.org>', 'g:victim@example.org;', 'victim@example.org, other@example.org',
      '(c)victim@example.org', 'victim@[192.0.2.1].org'
    ])('an address that is not one plain mailbox (%s) is refused, and nothing is sent', async (raw) => {
      expect(await cm.sendVerification(person('ann'), 'email', raw)).toBe('invalid');
      expect(mailed).toHaveLength(0);
    });

    test('a malformed address or an address-less channel is refused, and nothing is sent', async () => {
      expect(await cm.sendVerification(person('ann'), 'email', 'not-an-address')).toBe('invalid');
      expect(await cm.sendVerification(person('ann'), 'in-app', 'ann@example.org')).toBe('invalid');
      expect(mailed).toHaveLength(0);
    });

    test('a pending verification shows as waiting; a row with no consent is off', async () => {
      await cm.sendVerification(person('ann'), 'email', 'ann@example.org');
      expect(await cm.stateOf('ann', { channel: 'email', address: 'ann@example.org' }, 'notice')).toBe('waiting');
      await cm.confirmVerification(person('ann'), tokenOf(mailed[0]));
      expect(await cm.stateOf('ann', { id: 'row-1' }, 'notice')).toBe('off');
      expect(await cm.stateOf('ann', { id: 'row-1' }, 'signin-link')).toBe('off');
    });

    test('a row with a standing consent at the current wording is on', async () => {
      consent.pendingFor = () => Promise.resolve([]);
      expect(await cm.stateOf('ann', { id: 'row-1' }, 'notice')).toBe('on');
    });

    test('a row is off, not on, when the consent folder is unusable and nothing reads as pending', async () => {
      consent.pendingFor = () => Promise.resolve([]);
      consent.keepsRecords = () => false;
      expect(await cm.stateOf('ann', { id: 'row-1' }, 'notice')).toBe('off');
      expect(await cm.stateOf('ann', { id: 'row-1' }, 'signin-link')).toBe('off');
    });

    test('a row is off when the purpose has no consent wording to accept', async () => {
      consent.pendingFor = () => Promise.resolve([]);
      consent.documents = () => Promise.resolve([]);
      expect(await cm.stateOf('ann', { id: 'row-1' }, 'notice')).toBe('off');
    });
  });

  describe('the section', () => {
    test('in-app first, each address row of the person with its state per purpose, what is waiting, and what can be added', async () => {
      rows.push({ id: 'row-a', username: 'ann', kind: 'email', subject: 'ann@example.org', secret: '', label: 'Email address' });
      rows.push({ id: 'row-b', username: 'bob', kind: 'email', subject: 'bob@example.org', secret: '', label: 'Email address' });
      rows.push({ id: 'row-p', username: 'ann', kind: 'passkey', subject: 'cred', secret: 'x', label: 'Phone' });
      await cm.sendVerification(person('ann'), 'email', 'new@example.org');
      const section = await cm.sectionFor(person('ann'));
      expect(section.inApp).toBe(true);
      expect(section.addable).toEqual([{ id: 'email', label: 'Email' }]);
      expect(section.rows).toEqual([{
        id: 'row-a', channel: 'email', label: 'Email', address: 'ann@example.org', createdAt: '2026-03-01T00:00:00.000Z',
        states: { 'signin-link': 'off', notice: 'off' }
      }]);
      expect(section.waiting).toEqual([{ channel: 'email', label: 'Email', address: 'new@example.org' }]);
      expect(JSON.stringify(section)).not.toMatch(/t=|token/);
      expect(section.noticeConsent).toEqual({ id: 'doc', version: '1', title: 'doc' });
    });

    test('names the preferred sign-in address, or null', async () => {
      consent.standsAbout = () => Promise.resolve(true);
      rows.push({ id: 'row-a', username: 'ann', kind: 'email', subject: 'ann@example.org', secret: '', label: 'Email address' });
      expect((await cm.sectionFor(person('ann'))).signInChannel).toBeNull();
      await cm.setSignInChannel(person('ann'), 'row-a');
      expect((await cm.sectionFor(person('ann'))).signInChannel).toBe('row-a');
    });

    test('a channel that is not offered cannot be added to', async () => {
      config['ngdpbase.channels.email.enabled'] = false;
      expect((await cm.sectionFor(person('ann'))).addable).toEqual([]);
    });
  });

  describe('consent on and off (R4, R7, R14)', () => {
    const SEEN = [{ id: 'doc', version: '1' }];
    let calls: Array<[string, ...unknown[]]>;

    beforeEach(() => {
      calls = [];
      rows.push({ id: 'row-a', username: 'ann', kind: 'email', subject: 'ann@example.org', secret: '', label: 'Email address' });
      consent.accept = (_ctx: unknown, scope: string, seen: unknown, how: string, subject: string) => { calls.push(['accept', scope, seen, how, subject]); return Promise.resolve([{}]); };
      consent.withdrawOwn = (_ctx: unknown, scope: string, subject: string, how: string) => { calls.push(['withdrawOwn', scope, subject, how]); return Promise.resolve([{}]); };
    });

    test('turning a purpose on records the person\'s consent to the wording shown, about the row', async () => {
      expect(await cm.setConsent(person('ann'), 'row-a', 'notice', true, SEEN)).toEqual({ ok: true });
      expect(calls).toEqual([['accept', 'channel-notice', SEEN, 'profile', 'row-a']]);
    });

    test('turning notices off withdraws, and never asks about the last way in', async () => {
      consent.pendingFor = () => Promise.resolve([]);
      keepsWayIn = false;
      expect(await cm.setConsent(person('ann'), 'row-a', 'notice', false, [])).toEqual({ ok: true });
      expect(calls).toEqual([['withdrawOwn', 'channel-notice', 'row-a', 'profile']]);
    });

    test('withdrawing sign-in links on the last way in is refused, and nothing is withdrawn', async () => {
      consent.pendingFor = () => Promise.resolve([]);
      keepsWayIn = false;
      const result = await cm.setConsent(person('ann'), 'row-a', 'signin-link', false, []);
      expect(result).toEqual({ ok: false, reason: LAST_WAY_IN });
      expect(LAST_WAY_IN).toBe('This is the last way into the account; add another before turning it off.');
      expect(calls).toEqual([]);
      expect(audited.some((e) => e.eventType === 'channel-refuse')).toBe(true);
    });

    test('with another way in remaining, withdrawing sign-in links is allowed and clears the preference that named it', async () => {
      consent.pendingFor = () => Promise.resolve([]);
      await cm.setSignInChannel(person('ann'), 'row-a');
      expect(await cm.setConsent(person('ann'), 'row-a', 'signin-link', false, [])).toEqual({ ok: true });
      expect(calls).toEqual([['withdrawOwn', 'channel-signin-link', 'row-a', 'profile']]);
      expect(await cm.getSignInChannel('ann')).toBeNull();
    });

    test('the preference is cleared in the file when sign-in links are turned off, so turning them on again does not revive it (#2704)', async () => {
      let on = true;
      consent.pendingFor = () => Promise.resolve(on ? [] : [{ id: 'doc', version: '1' }]);
      consent.withdrawOwn = () => { on = false; return Promise.resolve([{}]); };
      await cm.setSignInChannel(person('ann'), 'row-a');
      expect(await cm.setConsent(person('ann'), 'row-a', 'signin-link', false, [])).toEqual({ ok: true });
      on = true;
      expect(await cm.getSignInChannel('ann')).toBeNull();
    });

    test('another account\'s row, a purpose the channel does not carry, or a proxy is refused', async () => {
      rows.push({ id: 'row-b', username: 'bob', kind: 'email', subject: 'bob@example.org', secret: '', label: '' });
      expect((await cm.setConsent(person('ann'), 'row-b', 'notice', true, SEEN)).ok).toBe(false);
      expect((await cm.setConsent(person('ann'), 'row-a', 'bogus', true, SEEN)).ok).toBe(false);
      const proxied = { ...(person('ann') as object), viaProxy: { owner: 'ann', proxy: 'bob' } } as never;
      expect((await cm.setConsent(proxied, 'row-a', 'notice', true, SEEN)).ok).toBe(false);
      expect(calls).toEqual([]);
    });
  });

  describe('sending', () => {
    test('nothing is sent to an address with no row; send takes a row id, never a raw address', async () => {
      const r = await cm.send('ann', 'ann@example.org', { kind: 'notice', subject: 'Hi', text: 'Hello' });
      expect(r.ok).toBe(false);
      expect(mailed).toHaveLength(0);
      expect(audited.some((e) => e.eventType === 'channel-refuse')).toBe(true);
    });

    test('a row of another account is refused', async () => {
      rows.push({ id: 'row-b', username: 'bob', kind: 'email', subject: 'bob@example.org', secret: '', label: '' });
      expect((await cm.send('ann', 'row-b', { kind: 'notice', subject: 'Hi', text: 'Hello' })).ok).toBe(false);
      expect(mailed).toHaveLength(0);
    });

    test('a verified row is sent to, and the audit names the channel, never the address', async () => {
      rows.push({ id: 'row-a', username: 'ann', kind: 'email', subject: 'ann@example.org', secret: '', label: '' });
      expect((await cm.send('ann', 'row-a', { kind: 'notice', subject: 'Hi', text: 'Hello' })).ok).toBe(true);
      expect(mailed.map((m) => m.to)).toEqual(['ann@example.org']);
      const sent = audited.find((e) => e.eventType === 'channel-send');
      expect(JSON.stringify(sent)).toContain('email');
      expect(JSON.stringify(audited)).not.toContain('ann@example.org');
    });
  });

  describe('throttle', () => {
    test('a second verification within a minute is throttled and audited', async () => {
      expect(await cm.sendVerification(person('ann'), 'email', 'a1@example.org')).toBe('sent');
      expect(await cm.sendVerification(person('ann'), 'email', 'a2@example.org')).toBe('throttled');
      expect(mailed).toHaveLength(1);
      expect(audited.some((e) => e.eventType === 'channel-throttle')).toBe(true);
    });

    test('the per-hour limit holds', async () => {
      config['ngdpbase.channels.throttle.verify-per-minute'] = 100;
      config['ngdpbase.channels.throttle.verify-per-hour'] = 2;
      expect(await cm.sendVerification(person('ann'), 'email', 'a1@example.org')).toBe('sent');
      expect(await cm.sendVerification(person('ann'), 'email', 'a2@example.org')).toBe('sent');
      expect(await cm.sendVerification(person('ann'), 'email', 'a3@example.org')).toBe('throttled');
    });

    test('the per-destination limit holds across accounts', async () => {
      config['ngdpbase.channels.throttle.verify-per-destination-per-day'] = 1;
      expect(await cm.sendVerification(person('ann'), 'email', 'victim@example.org')).toBe('sent');
      expect(await cm.sendVerification(person('bob'), 'email', 'Victim@example.org')).toBe('throttled');
      expect(mailed).toHaveLength(1);
    });
  });

  describe('preference file', () => {
    beforeEach(() => {
      consent.standsAbout = () => Promise.resolve(true);
      rows.push({ id: 'row-1', username: 'ann', kind: 'email', subject: 'ann@example.org', secret: '', label: '' });
    });

    test('round-trips, bound to the account, owner-only', async () => {
      expect(await cm.getSignInChannel('ann')).toBeNull();
      await cm.setSignInChannel(person('ann'), 'row-1');
      expect(await cm.getSignInChannel('ann')).toBe('row-1');
      const file = path.join(dir, 'ann.json');
      const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      expect(saved.account).toBe('2026-01-01T00:00:00.000Z');
      expect(saved.signInChannel).toBe('row-1');
      expect(typeof saved.updatedAt).toBe('string');
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      expect(audited.some((e) => e.eventType === 'channel-preference')).toBe(true);
    });

    test('setting the sign-in channel keeps the other fields of the file, so one preference never wipes another (#1969)', async () => {
      const file = path.join(dir, 'ann.json');
      fs.writeFileSync(file, JSON.stringify({ account: '2026-01-01T00:00:00.000Z', signInChannel: null, notices: ['row-1'], updatedAt: '2026-01-02T00:00:00.000Z' }), { mode: 0o600 });
      await cm.setSignInChannel(person('ann'), 'row-1');
      const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      expect(saved.signInChannel).toBe('row-1');
      expect(saved.notices).toEqual(['row-1']);
      expect(saved.updatedAt).not.toBe('2026-01-02T00:00:00.000Z');
    });

    test('a file from an earlier account of the same name is not read', async () => {
      await cm.setSignInChannel(person('ann'), 'row-1');
      users.ann = { username: 'ann', createdAt: '2026-06-01T00:00:00.000Z' };
      expect(await cm.getSignInChannel('ann')).toBeNull();
    });

    test('only the person sets their own preference', async () => {
      await expect(cm.setSignInChannel(person('bob'), 'row-1', 'ann')).rejects.toThrow();
    });

    test('the preference names only one of the person\'s own address rows', async () => {
      rows.push({ id: 'row-b', username: 'bob', kind: 'email', subject: 'bob@example.org', secret: '', label: '' });
      await expect(cm.setSignInChannel(person('ann'), 'row-b')).rejects.toThrow();
      await expect(cm.setSignInChannel(person('ann'), 'no-such-row')).rejects.toThrow();
      expect(await cm.getSignInChannel('ann')).toBeNull();
      await cm.setSignInChannel(person('ann'), null);
      expect(await cm.getSignInChannel('ann')).toBeNull();
    });

    test('a row that is off for sign-in links is refused, and no file is written (#2704)', async () => {
      consent.standsAbout = () => Promise.resolve(false);
      await expect(cm.setSignInChannel(person('ann'), 'row-1')).rejects.toThrow();
      expect(fs.existsSync(path.join(dir, 'ann.json'))).toBe(false);
      expect(audited.some((e) => e.eventType === 'channel-refuse')).toBe(true);
    });

    test('a preferred row is not returned once turned off or removed (#2704)', async () => {
      let on = true;
      consent.standsAbout = () => Promise.resolve(on);
      await cm.setSignInChannel(person('ann'), 'row-1');
      expect(await cm.getSignInChannel('ann')).toBe('row-1');
      on = false;
      expect(await cm.getSignInChannel('ann')).toBeNull();
      on = true;
      expect(await cm.getSignInChannel('ann')).toBe('row-1');
      rows.splice(0, rows.length);
      expect(await cm.getSignInChannel('ann')).toBeNull();
    });

    test('a preferred row that now belongs to another account is not returned (#2704)', async () => {
      consent.standsAbout = () => Promise.resolve(true);
      await cm.setSignInChannel(person('ann'), 'row-1');
      rows[0].username = 'bob';
      expect(await cm.getSignInChannel('ann')).toBeNull();
    });

    test('deleting the account removes its preference file and its pending verifications, and no one else\'s', async () => {
      rows.push({ id: 'row-b', username: 'bob', kind: 'email', subject: 'bob@example.org', secret: '', label: '' });
      await cm.setSignInChannel(person('ann'), 'row-1');
      await cm.setSignInChannel(person('bob'), 'row-b');
      await cm.sendVerification(person('ann'), 'email', 'ann.new@example.org');
      await cm.sendVerification(person('bob'), 'email', 'bob.new@example.org');
      const [annToken, bobToken] = mailed.map(tokenOf);
      await cm.removeAccount('ann');
      expect(fs.existsSync(path.join(dir, 'ann.json'))).toBe(false);
      expect(cm.peekVerification(annToken)).toBeNull();
      expect((await cm.sectionFor(person('ann'))).waiting).toEqual([]);
      expect(await cm.getSignInChannel('bob')).toBe('row-b');
      expect(cm.peekVerification(bobToken)).not.toBeNull();
    });

    test('deleting an account with no preference file is not an error', async () => {
      await expect(cm.removeAccount('ann')).resolves.toBeUndefined();
    });

    test('the folder is in the backup as the optional part channels', () => {
      expect(cm.backupFolders()).toEqual([{ part: 'channels', folder: dir, optional: true }]);
    });
  });

  describe('audit and logs (R16)', () => {
    const ADDRESS = 'private.person@example.org';
    let logged: string[];

    beforeEach(() => {
      logged = [];
      for (const level of ['info', 'warn', 'error'] as const) {
        vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => { logged.push(args.map(String).join(' ')); return logger; }) as never);
      }
    });

    afterEach(() => vi.restoreAllMocks());

    /** Run one step; it must leave exactly the audit event named and at least one log line. */
    const leaves = async (eventType: string, step: () => Promise<unknown>): Promise<void> => {
      const [a, l] = [audited.length, logged.length];
      await step();
      expect(audited.slice(a).map((e) => e.eventType)).toContain(eventType);
      expect(logged.length).toBeGreaterThan(l);
    };

    test('every send, refusal, throttle and failure has an audit event and a log line, and neither names the address', async () => {
      consent.accept = () => Promise.resolve([{}]);
      consent.withdrawOwn = () => Promise.resolve([{}]);
      const proxied = { ...(person('ann') as object), viaProxy: { owner: 'ann', proxy: 'bob' } } as never;

      await leaves('channel-refuse', () => cm.sendVerification(proxied, 'email', ADDRESS));
      await leaves('channel-refuse', () => cm.sendVerification(person('ann'), 'email', 'not an address'));
      config['ngdpbase.channels.email.enabled'] = false;
      await leaves('channel-refuse', () => cm.sendVerification(person('ann'), 'email', ADDRESS));
      config['ngdpbase.channels.email.enabled'] = true;
      mailFails = true;
      await leaves('channel-sendfail', () => cm.sendVerification(person('ann'), 'email', ADDRESS));
      mailFails = false;
      config['ngdpbase.channels.throttle.verify-per-minute'] = 100;
      await leaves('channel-add', () => cm.sendVerification(person('ann'), 'email', ADDRESS));
      config['ngdpbase.channels.throttle.verify-per-minute'] = 0;
      await leaves('channel-throttle', () => cm.sendVerification(person('ann'), 'email', ADDRESS));
      await leaves('channel-refuse', () => cm.confirmVerification(person('ann'), 'no-such-token'));
      await leaves('channel-verify', () => cm.confirmVerification(person('ann'), tokenOf(mailed[mailed.length - 1])));
      const id = rows[rows.length - 1].id;
      rows.push({ id: 'row-other', username: 'bob', kind: 'email', subject: 'other.person@example.org', secret: '', label: '' });
      await cm.sendVerification(person('bob'), 'email', 'x@example.org');

      await leaves('channel-send', () => cm.send('ann', id, { kind: 'notice', subject: 'Hi', text: 'Hello' }));
      mailFails = true;
      await leaves('channel-sendfail', () => cm.send('ann', id, { kind: 'notice', subject: 'Hi', text: 'Hello' }));
      mailFails = false;
      await leaves('channel-refuse', () => cm.send('ann', 'row-other', { kind: 'notice', subject: 'Hi', text: 'Hello' }));
      await leaves('channel-refuse', () => cm.setConsent(person('ann'), 'row-other', 'notice', true, []));
      consent.pendingFor = () => Promise.resolve([]);
      keepsWayIn = false;
      await leaves('channel-refuse', () => cm.setConsent(person('ann'), id, 'signin-link', false, []));
      await leaves('channel-refuse', () => cm.confirmCarriedOver(person('ann'), id, []));
      await leaves('channel-refuse', () => cm.setSignInChannel(proxied, id).catch(() => undefined));
      await leaves('channel-preference', () => cm.setSignInChannel(person('ann'), id));

      const everything = JSON.stringify(audited) + logged.join('\n');
      for (const address of [ADDRESS, 'other.person@example.org', 'private.person']) expect(everything).not.toContain(address);
    });
  });
});
