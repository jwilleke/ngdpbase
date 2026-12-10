/**
 * Carrying existing sign-in addresses over (#2663, R20, D4; Open question 2).
 *
 * The first start writes `cutover.json` once. An `email` row written before
 * it reads as on, carried over, for sign-in links (never for notices), shows
 * its enrolment date and never expires; one written after it is off. The
 * account's own email, for an account that signs in by email link, is
 * carried over the same way. Confirming writes a real consent record.
 *
 * Files go to a per-test mkdtemp folder, removed afterwards. Accounts,
 * credentials, consent and the audit sink are stand-ins.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ChannelManager from '../ChannelManager';

interface Row { id: string; username: string; kind: string; subject: string; secret: string; label: string; createdAt: string }

const person = (username: string): never => ({ username, roles: ['reader'], isAuthenticated: true, ipAddress: '192.0.2.10' }) as never;
const BEFORE = '2026-01-15T00:00:00.000Z';
const SEEN = [{ id: 'channel-signin-link-consent', version: '1' }];

describe('ChannelManager migration (#2663)', () => {
  let dir: string;
  let rows: Row[];
  let audited: Array<Record<string, unknown>>;
  let users: Record<string, { username: string; email?: string; createdAt?: string }>;
  let emailLink: Set<string>;
  let accepted: Array<{ scope: string; seen: unknown; how: string; subject?: string; by: string }>;
  /** `scope|row|version` of each acceptance not withdrawn. */
  let standing: Set<string>;
  /** The sign-in wording's current version. */
  let wording: string;
  /** Any record, an acceptance or a withdrawal, about a scope and row. */
  let recorded: Set<string>;
  let withdrawals: Array<{ scope: string; subject: string; how: string; by: string }>;

  const build = async (): Promise<ChannelManager> => {
    const managers: Record<string, unknown> = {
      ConfigurationManager: {
        getProperty: (_k: string, d: unknown) => d,
        getResolvedDataPath: (k: string, d: string) => (k === 'ngdpbase.channels.storagedir' ? dir : d),
        getBaseURL: () => 'https://wiki.example.org'
      },
      UserManager: { getUser: (u: string) => Promise.resolve(users[u]) },
      EmailManager: { isEnabled: () => true, send: () => Promise.resolve() },
      AuthManager: {
        addChannelAddress: (_ctx: unknown, username: string, kind: string, subject: string) => {
          if (rows.some((r) => r.kind === kind && r.subject === subject)) return Promise.resolve(null);
          const row = { id: `row-${rows.length + 1}`, username, kind, subject, secret: '', label: 'Email address', createdAt: new Date().toISOString() };
          rows.push(row);
          return Promise.resolve(row.id);
        },
        channelAddress: (id: string) => rows.find((r) => r.id === id && (r.kind === 'email' || r.kind === 'sms')) ?? null,
        channelAddressCount: () => rows.filter((r) => r.kind === 'email' || r.kind === 'sms').length,
        listCredentials: (_ctx: unknown, username: string) => Promise.resolve(rows.filter((r) => r.username === username).map(({ secret: _s, ...v }) => v)),
        keepsWayInWithout: () => Promise.resolve(true),
        undoChannelAddress: (_ctx: unknown, username: string, id: string) => {
          const at = rows.findIndex((r) => r.id === id && r.username === username);
          if (at >= 0) rows.splice(at, 1);
          return Promise.resolve(at >= 0);
        },
        accountEmailLink: (username: string) => Promise.resolve(emailLink.has(username) ? users[username]?.email?.toLowerCase() ?? null : null)
      },
      ConsentManager: {
        keepsRecords: () => true,
        documents: () => Promise.resolve([{ id: 'channel-signin-link-consent', version: wording, title: 'Sign-in links' }]),
        pendingFor: (_u: string, scope: string, subject?: string) => Promise.resolve(subject && standing.has(`${scope}|${subject}|${wording}`) ? [] : [{ id: 'channel-signin-link-consent', version: wording }]),
        hasRecordAbout: (_u: string, scope: string, subject: string) => Promise.resolve(recorded.has(`${scope}|${subject}`)),
        standsAbout: (_u: string, scope: string, subject: string) => Promise.resolve([...standing].some((k) => k.startsWith(`${scope}|${subject}|`))),
        withdrawOwn: (ctx: { username: string }, scope: string, subject: string, how: string) => {
          withdrawals.push({ scope, subject, how, by: ctx.username });
          for (const k of [...standing]) if (k.startsWith(`${scope}|${subject}|`)) standing.delete(k);
          return Promise.resolve([{}]);
        },
        accept: (ctx: { username: string }, scope: string, seen: Array<{ version: string }>, how: string, subject?: string) => {
          accepted.push({ scope, seen, how, subject, by: ctx.username });
          if (subject) { standing.add(`${scope}|${subject}|${seen[0].version}`); recorded.add(`${scope}|${subject}`); }
          return Promise.resolve([{}]);
        }
      },
      AuditManager: {
        logAuditEvent: (e: Record<string, unknown>) => { audited.push(e); return Promise.resolve('evt'); },
        flushAuditQueue: () => Promise.resolve()
      }
    };
    const manager = new ChannelManager({ getManager: (n: string) => managers[n] ?? null });
    await manager.initialize();
    return manager;
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'channels-2663-mig-'));
    rows = [{ id: 'row-old', username: 'ann', kind: 'email', subject: 'ann@example.org', secret: '', label: 'Email: approve sign-ins', createdAt: BEFORE }];
    audited = [];
    users = {
      ann: { username: 'ann', email: 'ann@example.org', createdAt: '2025-01-01T00:00:00.000Z' },
      lin: { username: 'lin', email: 'Lin@Example.org', createdAt: '2025-01-01T00:00:00.000Z' }
    };
    emailLink = new Set(['lin']);
    accepted = [];
    standing = new Set();
    wording = '1';
    recorded = new Set();
    withdrawals = [];
  });

  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('the cutover', () => {
    test('the first start writes the marker once, with the default mode, and audits channel-migrate with a count', async () => {
      const cm = await build();
      const file = path.join(dir, 'cutover.json');
      const marker = JSON.parse(fs.readFileSync(file, 'utf8')) as { at: string };
      expect(Date.parse(marker.at)).not.toBeNaN();
      expect(cm.cutover()).toBe(marker.at);
      const plain = path.join(dir, 'plain-write.txt');
      fs.writeFileSync(plain, 'x');
      expect(fs.statSync(file).mode & 0o777).toBe(fs.statSync(plain).mode & 0o777);
      const migrate = audited.filter((e) => e.eventType === 'channel-migrate');
      expect(migrate).toHaveLength(1);
      expect((migrate[0].metadata as Record<string, unknown>).count).toBe(1);
    });

    test('a second start finds the marker and writes nothing', async () => {
      const first = await build();
      const at = first.cutover();
      audited = [];
      const second = await build();
      expect(second.cutover()).toBe(at);
      expect(audited.filter((e) => e.eventType === 'channel-migrate')).toHaveLength(0);
    });

    test('an account named cutover cannot overwrite the marker with a preference, so the next start keeps it', async () => {
      const first = await build();
      const at = first.cutover();
      for (const name of ['cutover', 'Cutover']) {
        users[name] = { username: name, createdAt: '2026-11-01T00:00:00.000Z' };
        const id = `row-${name}`;
        rows.push({ id, username: name, kind: 'email', subject: `${name.toLowerCase()}x@example.org`, secret: '', label: 'Email address', createdAt: BEFORE });
        await first.setSignInChannel(person(name), id).catch(() => undefined);
      }
      expect((JSON.parse(fs.readFileSync(path.join(dir, 'cutover.json'), 'utf8')) as { at: string }).at).toBe(at);
      expect(fs.readdirSync(dir).filter((f) => /^cutover\.json$/i.test(f))).toEqual(['cutover.json']);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.parse(at as string) + 60_000);
      expect((await build()).cutover()).toBe(at);
    });
  });

  describe('carried over', () => {
    test('a row from before the cutover is on, carried over, for sign-in links, and off for notices', async () => {
      const cm = await build();
      expect(await cm.stateOf('ann', { id: 'row-old' }, 'signin-link')).toBe('on-carried-over');
      expect(await cm.stateOf('ann', { id: 'row-old' }, 'notice')).toBe('off');
    });

    test('it never expires', async () => {
      const cm = await build();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.parse(BEFORE) + 5 * 365 * 24 * 60 * 60_000);
      expect(await cm.stateOf('ann', { id: 'row-old' }, 'signin-link')).toBe('on-carried-over');
    });

    test('a row written after the cutover is off on every purpose', async () => {
      const cm = await build();
      rows.push({ id: 'row-new', username: 'ann', kind: 'email', subject: 'new@example.org', secret: '', label: 'Email address', createdAt: new Date(Date.now() + 1000).toISOString() });
      expect(await cm.stateOf('ann', { id: 'row-new' }, 'signin-link')).toBe('off');
      expect(await cm.stateOf('ann', { id: 'row-new' }, 'notice')).toBe('off');
    });

    test('the section shows it with its enrolment date and a Confirm', async () => {
      const cm = await build();
      const section = await cm.sectionFor(person('ann'));
      expect(section.rows).toEqual([expect.objectContaining({ id: 'row-old', createdAt: BEFORE, states: { 'signin-link': 'on-carried-over', notice: 'off' } })]);
      expect(section.signInConsent).toEqual({ id: 'channel-signin-link-consent', version: '1', title: 'Sign-in links' });
    });

    test('confirming writes a real record, how carried-over-confirm, after which it reads as on', async () => {
      const cm = await build();
      expect(await cm.confirmCarriedOver(person('ann'), 'row-old', SEEN)).toEqual({ ok: true });
      expect(accepted).toEqual([{ scope: 'channel-signin-link', seen: SEEN, how: 'carried-over-confirm', subject: 'row-old', by: 'ann' }]);
      expect(await cm.stateOf('ann', { id: 'row-old' }, 'signin-link')).toBe('on');
    });

    test('withdrawing it before confirming writes the confirm and then the withdrawal', async () => {
      const cm = await build();
      expect(await cm.setConsent(person('ann'), 'row-old', 'signin-link', false, [])).toEqual({ ok: true });
      expect(accepted).toEqual([{ scope: 'channel-signin-link', seen: SEEN, how: 'carried-over-confirm', subject: 'row-old', by: 'ann' }]);
      expect(withdrawals).toEqual([{ scope: 'channel-signin-link', subject: 'row-old', how: 'profile', by: 'ann' }]);
    });

    test('once turned off it reads off, not carried over again, and is not offered a Confirm', async () => {
      const cm = await build();
      await cm.setConsent(person('ann'), 'row-old', 'signin-link', false, []);
      expect(await cm.stateOf('ann', { id: 'row-old' }, 'signin-link')).toBe('off');
      expect((await cm.confirmCarriedOver(person('ann'), 'row-old', SEEN)).ok).toBe(false);
    });

    test('a row that is not carried over, or is another account\'s, cannot be confirmed this way', async () => {
      const cm = await build();
      rows.push({ id: 'row-new', username: 'ann', kind: 'email', subject: 'new@example.org', secret: '', label: 'Email address', createdAt: new Date(Date.now() + 1000).toISOString() });
      expect((await cm.confirmCarriedOver(person('ann'), 'row-new', SEEN)).ok).toBe(false);
      expect((await cm.confirmCarriedOver(person('bob'), 'row-old', SEEN)).ok).toBe(false);
      expect(accepted).toHaveLength(0);
    });

    test('a token, share link or proxy cannot confirm it', async () => {
      const cm = await build();
      const proxied = { ...(person('ann') as object), viaProxy: { owner: 'ann', proxy: 'bob' } } as never;
      expect((await cm.confirmCarriedOver(proxied, 'row-old', SEEN)).ok).toBe(false);
      expect(accepted).toHaveLength(0);
    });

    test('wording seen at another version confirms nothing', async () => {
      const cm = await build();
      const result = await cm.confirmCarriedOver(person('lin'), 'account', [{ id: 'channel-signin-link-consent', version: '0' }]);
      expect(result.ok).toBe(false);
      expect(rows).toHaveLength(1);
      expect(accepted).toHaveLength(0);
    });
  });

  describe('a new wording version (Open question 2)', () => {
    const V2 = [{ id: 'channel-signin-link-consent', version: '2' }];

    test('a confirmed carried-over address stays on, carried over, until the person accepts the new wording or turns it off', async () => {
      const cm = await build();
      await cm.confirmCarriedOver(person('ann'), 'row-old', SEEN);
      wording = '2';
      expect(await cm.stateOf('ann', { id: 'row-old' }, 'signin-link')).toBe('on-carried-over');
      expect(await cm.confirmCarriedOver(person('ann'), 'row-old', V2)).toEqual({ ok: true });
      expect(await cm.stateOf('ann', { id: 'row-old' }, 'signin-link')).toBe('on');
    });

    test('so does an address the person turned on after the cutover, which may be their only email way in', async () => {
      const cm = await build();
      rows.push({ id: 'row-new', username: 'ann', kind: 'email', subject: 'new@example.org', secret: '', label: 'Email address', createdAt: new Date(Date.now() + 1000).toISOString() });
      await cm.setConsent(person('ann'), 'row-new', 'signin-link', true, SEEN);
      wording = '2';
      expect(await cm.stateOf('ann', { id: 'row-new' }, 'signin-link')).toBe('on-carried-over');
      expect(await cm.setConsent(person('ann'), 'row-new', 'signin-link', false, [])).toEqual({ ok: true });
      expect(await cm.stateOf('ann', { id: 'row-new' }, 'signin-link')).toBe('off');
    });

    test('one turned off stays off', async () => {
      const cm = await build();
      await cm.setConsent(person('ann'), 'row-old', 'signin-link', false, []);
      wording = '2';
      expect(await cm.stateOf('ann', { id: 'row-old' }, 'signin-link')).toBe('off');
    });
  });

  describe('the account email', () => {
    test('an account that signs in by email link has its own email carried over, on for sign-in links, off for notices', async () => {
      const cm = await build();
      const section = await cm.sectionFor(person('lin'));
      expect(section.account).toEqual({ address: 'lin@example.org', states: { 'signin-link': 'on-carried-over', notice: 'off' } });
      expect(await cm.stateOf('lin', { account: true }, 'signin-link')).toBe('on-carried-over');
    });

    test('an account that does not sign in by email link has none', async () => {
      const cm = await build();
      expect((await cm.sectionFor(person('ann'))).account).toBeNull();
      expect(await cm.stateOf('ann', { account: true }, 'signin-link')).toBe('off');
    });

    test('when the consent cannot be recorded, the row written for it is taken back, and it still reads carried over', async () => {
      const cm = await build();
      const managers = cm as unknown as { engine: { getManager(n: string): { accept: unknown } } };
      managers.engine.getManager('ConsentManager').accept = () => Promise.reject(new Error('audit store down'));
      expect((await cm.confirmCarriedOver(person('lin'), 'account', SEEN)).ok).toBe(false);
      expect(rows.filter((r) => r.username === 'lin')).toEqual([]);
      expect((await cm.sectionFor(person('lin'))).account).toEqual({ address: 'lin@example.org', states: { 'signin-link': 'on-carried-over', notice: 'off' } });
    });

    test('confirming it writes the address row and a real record on it; the section then shows the row instead', async () => {
      const cm = await build();
      expect(await cm.confirmCarriedOver(person('lin'), 'account', SEEN)).toEqual({ ok: true });
      const row = rows.find((r) => r.username === 'lin');
      expect(row).toMatchObject({ kind: 'email', subject: 'lin@example.org' });
      expect(accepted).toEqual([{ scope: 'channel-signin-link', seen: SEEN, how: 'carried-over-confirm', subject: row.id, by: 'lin' }]);
      const section = await cm.sectionFor(person('lin'));
      expect(section.account).toBeNull();
      expect(section.rows).toEqual([expect.objectContaining({ id: row.id, states: { 'signin-link': 'on', notice: 'off' } })]);
    });

    test('an account email that is already a row is shown once, as the row', async () => {
      emailLink.add('ann');
      const cm = await build();
      const section = await cm.sectionFor(person('ann'));
      expect(section.account).toBeNull();
      expect(section.rows.map((r) => r.id)).toEqual(['row-old']);
    });
  });
});
