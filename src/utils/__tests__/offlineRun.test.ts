/**
 * #2917 — the offline-script opt-in is a switch inside the process, never an
 * environment variable, so a launcher cannot turn it on for the server.
 */
import fs from 'fs';
import path from 'path';
import { allowOfflineGroupMemberRun, offlineGroupMemberRunAllowed, optInFromArgs, resetOfflineRun } from '../offlineRun';

afterEach(() => {
  resetOfflineRun();
  delete process.env.NGDPBASE_OFFLINE_GROUP_MEMBER_RUN;
});

describe('#2917 offline group-member run opt-in', () => {
  test('is off by default', () => {
    expect(offlineGroupMemberRunAllowed()).toBe(false);
  });

  test('is on only after a script asks for it', () => {
    allowOfflineGroupMemberRun();
    expect(offlineGroupMemberRunAllowed()).toBe(true);
  });

  test('no environment variable turns it on', () => {
    process.env.NGDPBASE_OFFLINE_GROUP_MEMBER_RUN = '1';
    process.env.NGDPBASE_OFFLINE_RUN = '1';
    expect(offlineGroupMemberRunAllowed()).toBe(false);
  });

  test('--as-group-member with --apply asks for it', () => {
    expect(optInFromArgs(['--data', 'x', '--apply', '--as-group-member'])).toBe(true);
    expect(offlineGroupMemberRunAllowed()).toBe(true);
  });

  test.each([
    [['--data', 'x', '--apply']],
    [['--data', 'x', '--as-group-member']]
  ])('%j does not ask for it (the flag alone is a dry run, which never boots the engine)', (argv) => {
    expect(optInFromArgs(argv)).toBe(false);
    expect(offlineGroupMemberRunAllowed()).toBe(false);
  });
});

describe('#2917 the server path never sets the opt-in', () => {
  /** Every .ts file under src/ except tests and offlineRun.ts itself. */
  function sources(dir: string, out: string[] = []): string[] {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== '__tests__' && e.name !== 'node_modules') sources(full, out); }
      else if (e.name.endsWith('.ts') && e.name !== 'offlineRun.ts') out.push(full);
    }
    return out;
  }

  test('nothing under src/ turns it on', () => {
    const callers = sources(path.resolve(__dirname, '..', '..')).filter((f) => /allowOfflineGroupMemberRun\(|optInFromArgs\(/.test(fs.readFileSync(f, 'utf8')));
    expect(callers).toEqual([]);
  });
});
