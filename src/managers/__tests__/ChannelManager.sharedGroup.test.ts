/**
 * The channels folder at start, with the shared-group setting (#2751).
 *
 * A site that turns `ngdpbase.security.shared-group` on has its existing
 * `data/channels` folder opened to the group when the manager starts, not at
 * the next channel write. The folder's mode is the one `secretFileMode.ts`
 * gives, as `FileConsentProvider` does in `initialize` (#2749).
 *
 * The folder is a per-test mkdtemp one, removed afterwards.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ChannelManager from '../ChannelManager';
import { readSharedGroupSetting, SHARED_GROUP_KEY } from '../../utils/secretFileMode';

describe('ChannelManager start with the shared-group setting (#2751)', () => {
  let dir: string;

  const start = async (): Promise<void> => {
    const managers: Record<string, unknown> = {
      ConfigurationManager: {
        getProperty: (_k: string, d: unknown) => d,
        getResolvedDataPath: (k: string, d: string) => (k === 'ngdpbase.channels.storagedir' ? dir : d),
        getBaseURL: () => 'https://wiki.example.org'
      },
      AuthManager: { channelAddressCount: () => 0 },
      AuditManager: { logAuditEvent: () => Promise.resolve('evt'), flushAuditQueue: () => Promise.resolve() }
    };
    await new ChannelManager({ getManager: (n: string) => managers[n] ?? null } as never).initialize();
  };

  const modeOf = (p: string): number => fs.statSync(p).mode & 0o7777;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'channels-2751-'));
    fs.chmodSync(dir, 0o700);
  });

  afterEach(() => {
    readSharedGroupSetting((_key, fallback) => fallback);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('on: an existing folder at 0700 with its marker is opened to the group, with no save', async () => {
    fs.writeFileSync(path.join(dir, 'cutover.json'), `${JSON.stringify({ at: '2026-01-15T00:00:00.000Z' })}\n`, { mode: 0o600 });
    readSharedGroupSetting((key, fallback) => (key === SHARED_GROUP_KEY ? true : fallback));
    await start();
    expect(modeOf(dir)).toBe(0o2770);
  });

  test('on: an existing folder at 0700 that has no marker yet is opened to the group', async () => {
    readSharedGroupSetting((key, fallback) => (key === SHARED_GROUP_KEY ? true : fallback));
    await start();
    expect(modeOf(dir)).toBe(0o2770);
  });

  test('off: an existing folder at 0700 stays 0700', async () => {
    fs.writeFileSync(path.join(dir, 'cutover.json'), `${JSON.stringify({ at: '2026-01-15T00:00:00.000Z' })}\n`, { mode: 0o600 });
    await start();
    expect(modeOf(dir)).toBe(0o700);
  });
});
