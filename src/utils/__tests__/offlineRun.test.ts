/**
 * #2917 — the offline-script opt-in is a switch inside the process, never an
 * environment variable, so a launcher cannot turn it on for the server.
 */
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
