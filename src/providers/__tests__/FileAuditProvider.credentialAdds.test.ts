/**
 * #2736 — the #2721 backfill needs the `credential-add` entries of every
 * account, and to know how far back the log reaches. The provider keeps only
 * the last 1000 lines of the live file in memory, so a row older than that was
 * "no entry" and its editable label decided. `credentialAddRead` reads the
 * live log and every archive, and says when it cannot reach far enough.
 */
vi.unmock('../FileAuditProvider');

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import FileAuditProvider from '../FileAuditProvider';

let dir: string;

const makeProvider = (): FileAuditProvider => {
  const config: Record<string, unknown> = {
    'ngdpbase.audit.provider.file.logdirectory': dir,
    'ngdpbase.audit.provider.file.auditfilename': 'audit.log',
    'ngdpbase.audit.provider.file.archivefilename': 'audit-archive.log',
    'ngdpbase.audit.flushinterval': 100000
  };
  const engine = {
    getManager: (name: string) => (name === 'ConfigurationManager'
      ? { getProperty: (k: string, d: unknown) => (k in config ? config[k] : d), getResolvedDataPath: () => dir }
      : null)
  } as never;
  return new FileAuditProvider(engine);
};

const record = (timestamp: string, resource: string, credentialId: string, label = 'Email: approve sign-ins', action = 'credential-add'): string =>
  JSON.stringify({ timestamp, eventType: 'user-edit', action, resource, user: resource, result: 'success', metadata: { credentialId, label } });
const filler = (timestamp: string): string => JSON.stringify({ timestamp, eventType: 'page-view', action: 'view', resource: 'Main', user: 'x', result: 'success' });
const write = (name: string, lines: string[]): Promise<void> => fs.writeFile(path.join(dir, name), lines.join('\n') + (lines.length ? '\n' : ''));

describe('FileAuditProvider.credentialAddRead (#2736)', () => {
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-2736-'));
  });
  afterEach(async () => {
    await fs.remove(dir);
  });

  const ids = (read: { results: unknown[] }): string[] =>
    read.results.map((r) => (r as { metadata: { credentialId: string } }).metadata.credentialId).sort();

  test('finds an entry older than the last 1000 lines of the live log, which the in-memory window drops', async () => {
    const lines = [record('2026-12-08T00:00:00.000Z', 'ann', 'old-row')];
    for (let i = 0; i < 1500; i++) lines.push(filler(`2026-12-09T00:00:${String(i % 60).padStart(2, '0')}.000Z`));
    await write('audit.log', lines);
    const provider = makeProvider();
    await provider.initialize();
    expect((await provider.searchAuditLogs({ action: 'credential-add', resource: 'ann' }, { limit: 10000 })).results).toHaveLength(0);
    expect(ids(await provider.credentialAddRead('ann'))).toEqual(['old-row']);
    await provider.close();
  });

  test('reads the archives too, for the one account asked about, and nothing of another account', async () => {
    await write('audit-archive.log.2026-12-01T00-00-00-000Z', [record('2026-12-01T00:00:00.000Z', 'ann', 'a1'), record('2026-12-01T00:00:01.000Z', 'bo', 'b1')]);
    await write('audit-archive.log.2026-12-05T00-00-00-000Z', [record('2026-12-05T00:00:00.000Z', 'ann', 'a2'), record('2026-12-05T00:00:01.000Z', 'ann', 'a3', 'x', 'credential-remove')]);
    await write('audit.log', [record('2026-12-09T00:00:00.000Z', 'ann', 'a4')]);
    const provider = makeProvider();
    await provider.initialize();
    const read = await provider.credentialAddRead('ann');
    expect(ids(read)).toEqual(['a1', 'a2', 'a4']);
    expect(read.truncated).toBe(false);
    await provider.close();
  });

  test('the oldest timestamp is the first record of the oldest file, whatever its kind', async () => {
    await write('audit-archive.log.2026-12-01T00-00-00-000Z', [filler('2026-12-01T00:00:00.000Z'), record('2026-12-01T00:00:05.000Z', 'ann', 'a1')]);
    await write('audit.log', [record('2026-12-09T00:00:00.000Z', 'ann', 'a4')]);
    const provider = makeProvider();
    await provider.initialize();
    expect((await provider.credentialAddRead('ann')).oldestTimestamp).toBe('2026-12-01T00:00:00.000Z');
    await provider.close();
  });

  test('an empty log has no oldest timestamp and counts as truncated', async () => {
    await write('audit.log', []);
    const provider = makeProvider();
    await provider.initialize();
    expect(await provider.credentialAddRead('ann')).toEqual({ results: [], truncated: true, oldestTimestamp: null });
    await provider.close();
  });

  test('an archive that cannot be read makes the answer truncated, and the rest is still read', async () => {
    await fs.mkdir(path.join(dir, 'audit-archive.log.2026-12-01T00-00-00-000Z'));
    await write('audit.log', [record('2026-12-09T00:00:00.000Z', 'ann', 'a4')]);
    const provider = makeProvider();
    await provider.initialize();
    const read = await provider.credentialAddRead('ann');
    expect(read.truncated).toBe(true);
    expect(ids(read)).toEqual(['a4']);
    await provider.close();
  });

  test('a line that is not JSON is skipped, not fatal', async () => {
    await write('audit.log', ['{broken', record('2026-12-09T00:00:00.000Z', 'ann', 'a4')]);
    const provider = makeProvider();
    await provider.initialize();
    const read = await provider.credentialAddRead('ann');
    expect(ids(read)).toEqual(['a4']);
    expect(read.oldestTimestamp).toBe('2026-12-09T00:00:00.000Z');
    await provider.close();
  });

  test('without an account it answers the window only, with no entry', async () => {
    await write('audit.log', [record('2026-12-09T00:00:00.000Z', 'ann', 'a4')]);
    const provider = makeProvider();
    await provider.initialize();
    expect(await provider.credentialAddRead()).toEqual({ results: [], truncated: false, oldestTimestamp: '2026-12-09T00:00:00.000Z' });
    await provider.close();
  });

  test('a record written since the last flush is found, and the files are read once while they do not change', async () => {
    await write('audit.log', [record('2026-12-09T00:00:00.000Z', 'ann', 'a4')]);
    const provider = makeProvider();
    await provider.initialize();
    const readFileSpy = vi.spyOn(fs, 'readFile');
    await provider.credentialAddRead('ann');
    await provider.credentialAddRead('bo');
    await provider.credentialAddRead();
    const reads = readFileSpy.mock.calls.filter((c) => String(c[0]).endsWith('audit.log')).length;
    expect(reads).toBeLessThanOrEqual(1);
    await provider.logAuditEvent({ eventType: 'user-edit', action: 'credential-add', resource: 'ann', user: 'ann', result: 'success', metadata: { credentialId: 'fresh', label: 'x' } } as never);
    expect(ids(await provider.credentialAddRead('ann'))).toEqual(['a4', 'fresh']);
    await provider.close();
  });
});
