/**
 * #2703 — an email link is not sent to an account whose sign-in links are
 * turned off for that address (`channel-signin-link`, #2663). A real
 * ChannelManager reads the consent; the credentials rows, accounts, consent
 * records, mail and the audit sink are stand-ins.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MagicLinkAuthProvider } from '../MagicLinkAuthProvider';
import ChannelManager from '../../managers/ChannelManager';

interface Row { id: string; username: string; kind: string; subject: string }

describe('MagicLinkAuthProvider and sign-in consent (#2703)', () => {
  let dir: string;
  let rows: Row[];
  /** Whether each row's sign-in consent stands (pendingFor answers nothing). */
  let consentOn: Record<string, boolean>;
  let accounts: Array<{ username: string; email: string; isActive?: boolean }>;
  let audited: Array<Record<string, unknown>>;
  let mail: { send: ReturnType<typeof vi.fn> };
  let provider: MagicLinkAuthProvider;
  const refusals = (): Array<Record<string, unknown>> => audited.filter((e) => e.eventType === 'channel-refuse');

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-2703-'));
    rows = [];
    consentOn = {};
    accounts = [{ username: 'ann', email: 'ann@example.org' }];
    audited = [];
    mail = { send: vi.fn().mockResolvedValue(undefined) };
    const managers: Record<string, unknown> = {
      ConfigurationManager: {
        getProperty: (_k: string, d: unknown) => d,
        getResolvedDataPath: (k: string, d: string) => (k === 'ngdpbase.channels.storagedir' ? dir : d),
        getBaseURL: () => 'https://wiki.example.org',
        getApplicationName: () => 'ngdpbase'
      },
      UserManager: {
        getUser: (u: string) => Promise.resolve(accounts.find((a) => a.username === u)),
        getUsersByEmail: (e: string) => Promise.resolve(accounts.filter((a) => a.email === e))
      },
      AuthManager: {
        channelAddress: (id: string) => rows.find((r) => r.id === id) ?? null,
        channelRows: (username: string, kind: string) => rows.filter((r) => r.username === username && r.kind === kind),
        accountEmailLink: (u: string) => Promise.resolve(accounts.find((a) => a.username === u)?.email ?? null),
        listCredentials: () => Promise.resolve([])
      },
      ConsentManager: {
        keepsRecords: () => true,
        documents: () => Promise.resolve([{ id: 'doc', version: '1' }]),
        pendingFor: (_u: string, _scope: string, rowId: string) => Promise.resolve(consentOn[rowId] ? [] : [{ id: 'doc' }]),
        standsAbout: () => Promise.resolve(false),
        hasRecordAbout: () => Promise.resolve(true)
      },
      AuditManager: { logAuditEvent: (e: Record<string, unknown>) => { audited.push(e); return Promise.resolve('evt'); }, flushAuditQueue: () => Promise.resolve() }
    };
    const engine = { getManager: (n: string) => managers[n] ?? null };
    const channels = new ChannelManager(engine);
    await channels.initialize();
    managers.ChannelManager = channels;
    provider = new MagicLinkAuthProvider(engine, { ttlMs: 15 * 60_000, mailProvider: mail as never });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('sign-in links turned off for the account email: no mail, no token, and the audit log has a refusal', async () => {
    rows.push({ id: 'row-1', username: 'ann', kind: 'email', subject: 'ann@example.org' });
    await provider.initiate({ email: 'ann@example.org', redirect: '/' });
    expect(mail.send).not.toHaveBeenCalled();
    expect(provider.getTokenCount()).toBe(0);
    expect(refusals()).toEqual([expect.objectContaining({ eventType: 'channel-refuse', result: 'failure', resource: 'ann', metadata: expect.objectContaining({ why: 'signin-link-off' }) })]);
  });

  test('sign-in links on for the account email: the link is sent', async () => {
    rows.push({ id: 'row-1', username: 'ann', kind: 'email', subject: 'ann@example.org' });
    consentOn['row-1'] = true;
    await provider.initiate({ email: 'ann@example.org', redirect: '/' });
    expect(mail.send).toHaveBeenCalledTimes(1);
    expect(refusals()).toEqual([]);
  });

  test('the account email with no row of its own (carried over, never confirmed): the link is sent', async () => {
    await provider.initiate({ email: 'ann@example.org', redirect: '/' });
    expect(mail.send).toHaveBeenCalledTimes(1);
  });

  test('an address shared by two accounts goes to the one with links on and never offers the one with links off', async () => {
    accounts.push({ username: 'bob', email: 'ann@example.org' }, { username: 'cy', email: 'ann@example.org' });
    rows.push({ id: 'row-ann', username: 'ann', kind: 'email', subject: 'ann@example.org' });
    consentOn['row-ann'] = false;
    await provider.initiate({ email: 'ann@example.org', redirect: '/' });
    expect(mail.send).toHaveBeenCalledTimes(1);
    const token = /token=([a-f0-9]+)/.exec(mail.send.mock.calls[0][0].text)[1];
    expect((await provider.verify({ token, account: 'ann' }))).toBeNull();
    expect((await provider.verify({ token, account: 'bob' }))).toEqual({ username: 'bob' });
  });
});
