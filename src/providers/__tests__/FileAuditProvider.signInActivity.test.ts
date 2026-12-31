/**
 * #1766 — the person's sign-in activity on the file provider reads the live
 * log and the archives inside `ngdpbase.audit.retentiondays`, not only the
 * records held in memory, and lists only rows that are the person's own: their
 * sign-ins and failed attempts, changes to their credentials and tokens, and
 * what someone did for them under a proxy grant.
 */
vi.unmock('../FileAuditProvider');

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import FileAuditProvider from '../FileAuditProvider';

let dir: string;
const DAY = 24 * 60 * 60 * 1000;

const makeProvider = (): FileAuditProvider => {
  const config: Record<string, unknown> = {
    'ngdpbase.audit.provider.file.logdirectory': dir,
    'ngdpbase.audit.provider.file.auditfilename': 'audit.log',
    'ngdpbase.audit.provider.file.archivefilename': 'audit-archive.log',
    'ngdpbase.audit.retentiondays': 90,
    'ngdpbase.audit.flushinterval': 100000
  };
  const engine = {
    getManager: (name: string) => (name === 'ConfigurationManager'
      ? { getProperty: (k: string, d: unknown) => (k in config ? config[k] : d), getResolvedDataPath: () => dir }
      : null)
  } as never;
  return new FileAuditProvider(engine);
};

const line = (record: Record<string, unknown>): string => JSON.stringify({ result: 'success', ...record });
const signIn = (timestamp: string, user: string, id = 'x'): string =>
  line({ timestamp, eventType: 'authentication-success', user, ipAddress: '203.0.113.5', metadata: { id } });
const write = (name: string, lines: string[]): Promise<void> => fs.writeFile(path.join(dir, name), lines.join('\n') + '\n');
const archive = async (name: string, lines: string[], mtime: Date): Promise<void> => {
  await write(name, lines);
  await fs.utimes(path.join(dir, name), mtime, mtime);
};
const stamps = (read: { results: unknown[] }): string[] => read.results.map((r) => (r as { timestamp: string }).timestamp);

describe('FileAuditProvider.signInActivityRead (#1766)', () => {
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-1766-'));
  });
  afterEach(async () => {
    await fs.remove(dir);
  });

  test('finds a sign-in older than the last 1000 lines of the live log, newest first', async () => {
    const lines = [signIn('2026-12-08T00:00:00.000Z', 'ann')];
    for (let i = 0; i < 1500; i++) lines.push(line({ timestamp: `2026-12-09T00:00:${String(i % 60).padStart(2, '0')}.000Z`, eventType: 'page-read', user: 'x', resource: 'Main' }));
    lines.push(signIn('2026-12-10T00:00:00.000Z', 'ann'));
    await write('audit.log', lines);
    const provider = await makeInitialized();
    expect(stamps(await provider.signInActivityRead('ann'))).toEqual(['2026-12-10T00:00:00.000Z', '2026-12-08T00:00:00.000Z']);
    await provider.close();
  });

  test('reads an archive inside retention and leaves out one past it: the boundary is the archive\'s newest record, as the retention job reads it', async () => {
    await write('audit.log', [signIn('2026-12-20T00:00:00.000Z', 'ann', 'live')]);
    const provider = await makeInitialized();
    // Written after start-up so the retention job has not removed the stale one yet.
    await archive('audit-archive.log.inside', [signIn('2026-09-30T00:00:00.000Z', 'ann', 'inside')], new Date(Date.now() - 89 * DAY));
    await archive('audit-archive.log.past', [signIn('2026-06-01T00:00:00.000Z', 'ann', 'past')], new Date(Date.now() - 91 * DAY));
    const read = await provider.signInActivityRead('ann');
    expect(read.results.map((r) => (r as unknown as { metadata: { id: string } }).metadata.id)).toEqual(['live', 'inside']);
    expect(read.truncated).toBe(false);
    await provider.close();
  });

  test('lists only the person\'s own rows, never another person\'s', async () => {
    await write('audit.log', [
      signIn('2026-12-01T00:00:00.000Z', 'ann'),
      signIn('2026-12-01T00:00:01.000Z', 'bob'),
      line({ timestamp: '2026-12-01T00:00:02.000Z', eventType: 'authentication-failed', user: 'bob', ipAddress: '198.51.100.7', result: 'failure' }),
      line({ timestamp: '2026-12-01T00:00:03.000Z', eventType: 'user-edit', action: 'credential-add', user: 'bob', resource: 'bob', metadata: { kind: 'passkey' } }),
      line({ timestamp: '2026-12-01T00:00:04.000Z', eventType: 'token-mint', user: 'bob', metadata: { owner: 'bob', ownerUser: 'bob' } }),
      line({ timestamp: '2026-12-01T00:00:05.000Z', eventType: 'page-edit', user: 'bob', actor: 'ann', resource: 'Bobs page' }),
      line({ timestamp: '2026-12-01T00:00:06.000Z', eventType: 'recovery-credential-remove', user: 'admin', resource: 'bob' })
    ]);
    const provider = await makeInitialized();
    expect(stamps(await provider.signInActivityRead('ann'))).toEqual(['2026-12-01T00:00:00.000Z']);
    const bob = await provider.signInActivityRead('bob');
    // bob's sign-in, failure, credential, token and recovery rows, and ann acting for him
    expect(bob.results).toHaveLength(6);
    await provider.close();
  });

  test('every kind of row the page shows is found: sign-ins, failures, credential and token changes by anyone, recovery, and proxy actions', async () => {
    await write('audit.log', [
      signIn('2026-12-01T00:00:00.000Z', 'ann'),
      line({ timestamp: '2026-12-01T00:00:01.000Z', eventType: 'authentication-failed', user: 'ann', ipAddress: '203.0.113.9', result: 'failure' }),
      line({ timestamp: '2026-12-01T00:00:02.000Z', eventType: 'user-edit', action: 'credential-add', user: 'admin', resource: 'ann', metadata: { kind: 'passkey' } }),
      line({ timestamp: '2026-12-01T00:00:03.000Z', eventType: 'user-edit', action: 'credential-remove', user: 'ann', resource: 'ann' }),
      line({ timestamp: '2026-12-01T00:00:04.000Z', eventType: 'user-edit', action: 'credential-rename', user: 'ann', resource: 'ann' }),
      line({ timestamp: '2026-12-01T00:00:05.000Z', eventType: 'token-mint', user: 'ann', metadata: { owner: 'urn:uuid:ann-1', ownerUser: 'ann' } }),
      line({ timestamp: '2026-12-01T00:00:06.000Z', eventType: 'token-revoke', user: 'admin', metadata: { owner: 'ann' } }),
      line({ timestamp: '2026-12-01T00:00:07.000Z', eventType: 'token-extend', user: 'admin', metadata: { owner: 'urn:uuid:ann-1' } }),
      line({ timestamp: '2026-12-01T00:00:08.000Z', eventType: 'recovery-credential-remove', user: 'admin', resource: 'ann' }),
      line({ timestamp: '2026-12-01T00:00:09.000Z', eventType: 'proxy-switch', user: 'ann', actor: 'jim', resource: 'grant-1' }),
      line({ timestamp: '2026-12-01T00:00:10.000Z', eventType: 'page-edit', user: 'ann', actor: 'jim', resource: 'Lab results' }),
      // Not the person's sign-in activity: their own page read, their logout, a role change on another's account, a user-edit of another action.
      line({ timestamp: '2026-12-01T00:00:11.000Z', eventType: 'page-read', user: 'ann', resource: 'Main' }),
      line({ timestamp: '2026-12-01T00:00:12.000Z', eventType: 'authentication-logout', user: 'ann' }),
      line({ timestamp: '2026-12-01T00:00:13.000Z', eventType: 'user-edit', action: 'profile-edit', user: 'admin', resource: 'ann' }),
      // ann acting for jim is jim's data, not hers.
      line({ timestamp: '2026-12-01T00:00:14.000Z', eventType: 'page-edit', user: 'jim', actor: 'ann', resource: 'Jims page' })
    ]);
    const provider = await makeInitialized();
    const read = await provider.signInActivityRead('ann', { ownerId: 'urn:uuid:ann-1' });
    expect(stamps(read).map((s) => s.slice(17, 19))).toEqual(['10', '09', '08', '07', '06', '05', '04', '03', '02', '01', '00']);
    await provider.close();
  });

  test('a since bound leaves out rows made before it, and the limit and truncated flag count only what is kept (#3437)', async () => {
    await write('audit.log', [
      signIn('2026-11-01T00:00:00.000Z', 'ann', 'old'),
      line({ timestamp: '2026-11-02T00:00:00.000Z', eventType: 'token-mint', user: 'ann', metadata: { owner: 'urn:uuid:ann-1', ownerUser: 'ann' } }),
      signIn('2026-12-01T10:00:00.000Z', 'ann', 'at'),
      signIn('2026-12-02T00:00:00.000Z', 'ann', 'new')
    ]);
    const provider = await makeInitialized();
    const read = await provider.signInActivityRead('ann', { ownerId: 'urn:uuid:ann-1', since: '2026-12-01T10:00:00.000Z' });
    expect(read.results.map((r) => (r as unknown as { metadata: { id: string } }).metadata.id)).toEqual(['new', 'at']);
    expect(read.truncated).toBe(false);
    await provider.close();
  });

  test('the records of this start are read too, before they are flushed', async () => {
    await write('audit.log', [signIn('2026-12-01T00:00:00.000Z', 'ann')]);
    const provider = await makeInitialized();
    await provider.logAuditEvent({ eventType: 'authentication-success', user: 'ann', action: 'login', result: 'success', severity: 'low', ipAddress: '203.0.113.5', metadata: {} });
    expect((await provider.signInActivityRead('ann')).results).toHaveLength(2);
    await provider.close();
  });

  test('an archive that cannot be read makes the answer truncated, and the rest is still read', async () => {
    await write('audit.log', [signIn('2026-12-20T00:00:00.000Z', 'ann')]);
    const provider = await makeInitialized();
    await fs.mkdir(path.join(dir, 'audit-archive.log.unreadable'));
    const read = await provider.signInActivityRead('ann');
    expect(read.truncated).toBe(true);
    expect(read.results).toHaveLength(1);
    await provider.close();
  });

  test('a line that is not JSON is skipped, not fatal', async () => {
    await write('audit.log', ['{broken', signIn('2026-12-20T00:00:00.000Z', 'ann')]);
    const provider = await makeInitialized();
    expect((await provider.signInActivityRead('ann')).results).toHaveLength(1);
    await provider.close();
  });
});

async function makeInitialized(): Promise<FileAuditProvider> {
  const provider = makeProvider();
  await provider.initialize();
  return provider;
}
