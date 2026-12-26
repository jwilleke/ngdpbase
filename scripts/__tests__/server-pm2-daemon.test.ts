/**
 * `server.sh` and PM2 daemons of other users or other PM2_HOMEs (#3091).
 *
 * `ensure_single_pm2_daemon` (start), `status` and `unlock` used to count every
 * `PM2.*God Daemon` process on the host and `pkill -9` them all, which killed the
 * shared daemon of the service account whenever another user had a personal one.
 * They must now touch only the daemon of the active PM2_HOME.
 *
 * Nothing here talks to pm2 or to a real daemon. The "daemons" are `sleep`
 * processes whose process title is `PM2 v6.0.0: God Daemon (<home>)`, which is
 * the title PM2 gives its daemon. `npx` is a stub, `ps` is the real one except
 * for the owner of one pid, which a test can set to look like another user's.
 * `pkill` is a stub that only logs, so the old unscoped `pkill -9 -f` can never
 * reach a real daemon of this host while a test shows it is called.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const SERVER_SH = path.resolve(__dirname, '../../server.sh');
const realPs = ['/bin/ps', '/usr/bin/ps'].find((p) => fs.existsSync(p)) ?? 'ps';

let dir: string;
let homeA: string;
let homeB: string;
let spawned: number[];

/** A long-running process whose title looks like PM2's daemon of `home`. It is not our child, so nothing leaves a zombie. */
function fakeDaemon(home: string): number {
  const r = spawnSync('bash', ['-c', 'bash -c \'exec -a "$0" sleep 300\' "$1" </dev/null >/dev/null 2>&1 & echo $!', '_', `PM2 v6.0.0: God Daemon (${home})`], {
    encoding: 'utf8'
  });
  const pid = Number(r.stdout.trim());
  expect(pid).toBeGreaterThan(0);
  spawned.push(pid);
  spawnSync('sleep', ['0.3']);
  return pid;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const state = spawnSync(realPs, ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' }).stdout.trim();
  return state !== '' && !state.startsWith('Z');
}

function pidFile(home: string, content: string): void {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'pm2.pid'), content);
}

/** Makes `ps -p <pid> -o uid=` and `-o user=` answer for another user, for that one pid. */
function ownedByAnotherUser(pid: number): void {
  fs.writeFileSync(
    path.join(dir, 'bin', 'ps'),
    `#!/bin/bash
if [ "$1" = "-p" ] && [ "$2" = "${pid}" ]; then
  case "$*" in
    *uid=*) echo 64999; exit 0;;
    *user=*) echo otheruser; exit 0;;
  esac
fi
exec ${realPs} "$@"
`,
    { mode: 0o755 }
  );
}

function run(command: string, extraEnv: NodeJS.ProcessEnv = {}) {
  const r = spawnSync('bash', ['./server.sh', command], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`,
      HOME: dir,
      PM2_HOME: homeA,
      FAST_STORAGE: './data',
      PORT: '39998',
      ...extraEnv
    }
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

/** Every call server.sh made to the stubbed pkill, which kills by pattern whoever owns the process. */
function pkillCalls(): string {
  const f = path.join(dir, 'pkill.log');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
}

/** `start` stops at "already running" right after the daemon check, because .ngdpbase.pid names a live process. */
function start(extraEnv: NodeJS.ProcessEnv = {}) {
  fs.writeFileSync(path.join(dir, '.ngdpbase.pid'), String(process.pid));
  return run('start', extraEnv);
}

beforeEach(() => {
  spawned = [];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-3091-'));
  homeA = path.join(dir, 'pm2-home-a');
  homeB = path.join(dir, 'pm2-home-b');
  fs.copyFileSync(SERVER_SH, path.join(dir, 'server.sh'));
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.mkdirSync(path.join(dir, 'dist'));
  fs.mkdirSync(path.join(dir, 'data'));
  fs.writeFileSync(path.join(dir, 'bin', 'npx'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'bin', 'pkill'), `#!/bin/bash\necho "pkill $*" >> "${path.join(dir, 'pkill.log')}"\n`, { mode: 0o755 });
});

afterEach(() => {
  for (const pid of spawned) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('server.sh start: ensure_single_pm2_daemon (#3091)', () => {
  it('leaves a daemon of another PM2_HOME alone and names its pid and owner', () => {
    const a = fakeDaemon(homeA);
    const b = fakeDaemon(homeB);
    pidFile(homeA, String(a));

    const r = start();
    expect(pkillCalls()).toBe('');

    expect(alive(b)).toBe(true);
    expect(alive(a)).toBe(true);
    expect(r.out).not.toContain('Killing all');
    expect(r.out).toMatch(new RegExp(`another PM2 daemon \\(pid ${b}, user \\S+\\) is running with a different PM2_HOME; leaving it alone`));
  });

  it('stops a stale duplicate of the active home that this user owns, and keeps the daemon in pm2.pid', () => {
    const a = fakeDaemon(homeA);
    const stale = fakeDaemon(homeA);
    const b = fakeDaemon(homeB);
    pidFile(homeA, String(a));

    const r = start();
    expect(pkillCalls()).toBe('');

    expect(alive(stale)).toBe(false);
    expect(alive(a)).toBe(true);
    expect(alive(b)).toBe(true);
    expect(r.out).toContain(`stale duplicate PM2 daemon (pid ${stale})`);
  });

  it('does not kill a stale duplicate owned by another user, and warns with its pid and owner', () => {
    const a = fakeDaemon(homeA);
    const stale = fakeDaemon(homeA);
    pidFile(homeA, String(a));
    ownedByAnotherUser(stale);

    const r = start();
    expect(pkillCalls()).toBe('');

    expect(alive(stale)).toBe(true);
    expect(alive(a)).toBe(true);
    expect(r.out).toContain(`pid ${stale}, user otheruser`);
  });

  it('does nothing and prints nothing about daemons when exactly one daemon runs', () => {
    const a = fakeDaemon(homeA);
    pidFile(homeA, String(a));

    const r = start();
    expect(pkillCalls()).toBe('');

    expect(alive(a)).toBe(true);
    expect(r.out).not.toMatch(/stale duplicate|pm2.pid does not name/);
    expect(r.out).not.toContain(`pid ${a}`);
  });

  it('does nothing when no daemon runs', () => {
    pidFile(homeA, '999999');

    const r = start();
    expect(pkillCalls()).toBe('');

    expect(r.out).not.toMatch(/stale duplicate|pm2.pid does not name/);
  });

  it('kills nothing when the pid file is unreadable text, not a number', () => {
    const a = fakeDaemon(homeA);
    const stale = fakeDaemon(homeA);
    pidFile(homeA, 'not-a-pid\n');

    const r = start();
    expect(pkillCalls()).toBe('');

    expect(alive(a)).toBe(true);
    expect(alive(stale)).toBe(true);
    expect(r.out).not.toContain('Killing all');
  });

  it('honours PM2_HOME set only in .env', () => {
    const a = fakeDaemon(homeA);
    const b = fakeDaemon(homeB);
    pidFile(homeB, String(b));
    fs.writeFileSync(path.join(dir, '.env'), `PM2_HOME=${homeB}\n`);

    const r = start({ PM2_HOME: undefined });
    expect(pkillCalls()).toBe('');

    expect(alive(a)).toBe(true);
    expect(alive(b)).toBe(true);
    expect(r.out).toMatch(new RegExp(`another PM2 daemon \\(pid ${a},`));
  });

  it('falls back to $HOME/.pm2 with no PM2_HOME set', () => {
    const home = path.join(dir, '.pm2');
    const own = fakeDaemon(home);
    const other = fakeDaemon(homeB);
    pidFile(home, String(own));

    const r = start({ PM2_HOME: undefined });
    expect(pkillCalls()).toBe('');

    expect(alive(own)).toBe(true);
    expect(alive(other)).toBe(true);
    expect(r.out).toMatch(new RegExp(`another PM2 daemon \\(pid ${other},`));
  });
});

describe('server.sh status (#3091)', () => {
  it("does not count another PM2_HOME's daemon as a duplicate", () => {
    const a = fakeDaemon(homeA);
    const b = fakeDaemon(homeB);
    pidFile(homeA, String(a));

    const r = run('status');
    expect(pkillCalls()).toBe('');

    expect(r.out).not.toContain('PM2 daemons running (should be 1)');
    expect(r.out).not.toContain('PM2 daemon not running');
    expect(alive(a)).toBe(true);
    expect(alive(b)).toBe(true);
  });

  it('warns about a second daemon of the active home', () => {
    const a = fakeDaemon(homeA);
    fakeDaemon(homeA);
    pidFile(homeA, String(a));

    const r = run('status');
    expect(pkillCalls()).toBe('');

    expect(r.out).toContain('2 PM2 daemons running for this PM2_HOME (should be 1)');
  });
});

describe('server.sh unlock (#3091)', () => {
  it("stops the active home's daemon and never signals another PM2_HOME's", () => {
    const a = fakeDaemon(homeA);
    const b = fakeDaemon(homeB);
    pidFile(homeA, String(a));

    const r = run('unlock');
    expect(pkillCalls()).toBe('');

    expect(alive(a)).toBe(false);
    expect(alive(b)).toBe(true);
    expect(r.out).toContain('Server unlocked');
  });
});
