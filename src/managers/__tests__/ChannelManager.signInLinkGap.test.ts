/**
 * The count that checks #2720 on a live instance (#2723): `email` rows made
 * after the #2663 cutover that have no `channel-signin-link` record. Counts
 * only: the report holds no name, address or row id.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ChannelManager from '../ChannelManager';

interface Row { id: string; username: string; kind: string; subject: string; createdAt: string }

const CUTOVER = '2026-12-01T00:00:00.000Z';
const BEFORE = '2026-11-01T00:00:00.000Z';
const AFTER = '2026-12-05T00:00:00.000Z';

describe('ChannelManager.signInLinkGap (#2723)', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'channels-2723-'));
    fs.writeFileSync(path.join(dir, 'cutover.json'), JSON.stringify({ at: CUTOVER }));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const build = async (rows: Row[], recorded: Set<string>, extra: Record<string, unknown> = {}): Promise<ChannelManager> => {
    const managers: Record<string, unknown> = {
      ConfigurationManager: { getProperty: (_k: string, d: unknown) => d, getResolvedDataPath: (k: string, d: string) => (k === 'ngdpbase.channels.storagedir' ? dir : d) },
      EmailManager: { isEnabled: () => true, send: () => Promise.resolve() },
      AuthManager: { channelAddress: () => null, channelAddressCount: () => rows.length, allChannelEmailRows: () => rows },
      ConsentManager: { keepsRecords: () => true, hasRecordAbout: (_u: string, scope: string, subject: string) => Promise.resolve(recorded.has(`${scope}|${subject}`)) },
      // Every row was added for notices: its credential-add entry says so.
      AuditManager: {
        logAuditEvent: () => Promise.resolve('evt'),
        flushAuditQueue: () => Promise.resolve(),
        credentialAddEntries: (_ctx: unknown, username: string) =>
          Promise.resolve(new Map(rows.filter((r) => r.username === username).map((r) => [r.id, { label: 'Email address', how: 'channel-verify' }])))
      },
      ...extra
    };
    const manager = new ChannelManager({ getManager: (n: string) => managers[n] ?? null });
    await manager.initialize();
    return manager;
  };

  test('counts email rows made after the cutover that have no sign-in link record', async () => {
    const rows: Row[] = [
      { id: 'a', username: 'ann', kind: 'email', subject: 'ann@example.org', createdAt: BEFORE },
      { id: 'b', username: 'bo', kind: 'email', subject: 'bo@example.org', createdAt: AFTER },
      { id: 'c', username: 'cy', kind: 'email', subject: 'cy@example.org', createdAt: AFTER },
      { id: 'd', username: 'di', kind: 'email', subject: 'di@example.org', createdAt: AFTER }
    ];
    const cm = await build(rows, new Set(['channel-signin-link|c']));
    expect(await cm.signInLinkGap()).toEqual({ cutover: CUTOVER, emailRows: 4, afterCutover: 3, afterCutoverNoRecord: 2, afterCutoverFactorNoRecord: 0, afterCutoverFactorUnresolved: 0 });
  });

  test('a record about another scope does not count, and the result holds no name, address or row id', async () => {
    const rows: Row[] = [{ id: 'row-secret-1', username: 'ann', kind: 'email', subject: 'ann@example.org', createdAt: AFTER }];
    const cm = await build(rows, new Set(['channel-notice|row-secret-1']));
    const gap = await cm.signInLinkGap();
    expect(gap?.afterCutoverNoRecord).toBe(1);
    const text = JSON.stringify(gap);
    for (const leak of ['ann', 'example.org', 'row-secret-1']) expect(text).not.toContain(leak);
  });

  test('null when consent records cannot be read, so a missing store is never reported as zero', async () => {
    const cm = await build([], new Set(), { ConsentManager: { keepsRecords: () => false } });
    expect(await cm.signInLinkGap()).toBeNull();
  });
});
