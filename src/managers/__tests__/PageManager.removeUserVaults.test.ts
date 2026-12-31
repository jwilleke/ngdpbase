/**
 * #3140 (slice 4 of #2007): PageManager.removeUserVaults removes the vaults of
 * a person who deleted their own account: the whole `{privateroot}/{user}`
 * directory, and nothing of anyone else's.
 */
vi.unmock('../PageManager');

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import PageManager from '../PageManager';

const JOB = { username: 'system', origin: 'boot', reason: 'remove the vaults of ann', requestedAt: new Date().toISOString() };

describe('PageManager.removeUserVaults (#3140)', () => {
  let dir: string;
  beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rmvaults-3140-')); });
  afterEach(async () => { await fs.remove(dir); });

  const make = () => {
    const managers: Record<string, unknown> = {
      ConfigurationManager: {
        getProperty: vi.fn((_k: string, d: unknown) => d),
        getResolvedDataPath: vi.fn((_k: string, d: unknown) => (_k === 'ngdpbase.page.provider.filesystem.storagedir' ? dir : d))
      }
    };
    return new PageManager({ getManager: (n: string) => managers[n] ?? null }) as unknown as {
      removeUserVaults: (ctx: unknown, username: string) => Promise<{ vaults: number; failed: number }>;
    };
  };

  test('removes every vault of the person and leaves other people and the shared folders', async () => {
    for (const p of ['vaults/ann/default/p1.md', 'vaults/ann/journal/p2.md', 'vaults/ann/user-keys.json', 'vaults/bob/default/p3.md', 'vaults/shared-folders/docs/p4.md']) {
      await fs.outputFile(path.join(dir, p), 'x');
    }
    const result = await make().removeUserVaults(JOB, 'ann');

    expect(result).toEqual({ vaults: 2, failed: 0 });
    expect(await fs.pathExists(path.join(dir, 'vaults/ann'))).toBe(false);
    expect(await fs.pathExists(path.join(dir, 'vaults/bob/default/p3.md'))).toBe(true);
    expect(await fs.pathExists(path.join(dir, 'vaults/shared-folders/docs/p4.md'))).toBe(true);
  });

  test('a person with no vaults is a no-op', async () => {
    expect(await make().removeUserVaults(JOB, 'ann')).toEqual({ vaults: 0, failed: 0 });
  });

  test.each(['', '..', 'a/b'])('refuses the name %j before touching the disk', async (name) => {
    await fs.outputFile(path.join(dir, 'vaults/bob/default/p3.md'), 'x');
    await expect(make().removeUserVaults(JOB, name)).rejects.toThrow();
    expect(await fs.pathExists(path.join(dir, 'vaults/bob/default/p3.md'))).toBe(true);
  });

  test('refuses without a context', async () => {
    await expect(make().removeUserVaults(undefined, 'ann')).rejects.toThrow(/ActorContext/);
  });
});
