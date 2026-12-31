/**
 * `./server.sh update` (#2208).
 *
 * Runs the real server.sh against a throwaway git checkout whose `origin` is a
 * bare repo in os.tmpdir(). npm, npx (pm2), curl, lsof, pgrep and pkill are
 * stubs on PATH, so nothing here starts a server, touches a running pm2
 * daemon, or reads ./data. The stub build fails when the checked-out commit
 * has a BREAK_BUILD file, and the stub readiness check answers 503 when it has
 * BREAK_READY; that is how a test makes an update fail. The stub curl plays
 * an http site by default, or a TLS site when STUB_SCHEME is https: that one
 * answers plain http with a 301, as #1163's redirect server does (#2241).
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, spawnSync, type ChildProcess } from 'child_process';

const REPO_ROOT = path.resolve(__dirname, '..', '..');

let tmp: string;
let origin: string;
let seed: string;
let instance: string;
let stubBin: string;
let npmLog: string;
let curlLog: string;
let xdg: string;

// Under a git hook (husky's pre-push runs this suite) git exports GIT_DIR,
// GIT_INDEX_FILE and friends, which would aim these commands at the real repo.
const envWithoutGit = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));

function runGit(cwd: string, args: string[]): ReturnType<typeof spawnSync> {
  return spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...envWithoutGit,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid'
    }
  });
}

function git(cwd: string, ...args: string[]): string {
  // A commit or push from here must never reach this repository. Every
  // command runs only once git confirms its repository is inside tmp.
  if (args[0] !== 'init' && args[0] !== 'clone') {
    const dir = String(runGit(cwd, ['rev-parse', '--absolute-git-dir']).stdout).trim();
    if (!tmp || !dir.startsWith(fs.realpathSync(tmp))) throw new Error(`refusing git ${args[0]} outside the test dir: ${dir}`);
  }
  const r = runGit(cwd, args);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${String(r.stderr)}`);
  return String(r.stdout).trim();
}

function stub(name: string, body: string): void {
  const file = path.join(stubBin, name);
  fs.writeFileSync(file, `#!/bin/bash\n${body}\n`);
  fs.chmodSync(file, 0o755);
}

/** Commit a new version to origin, optionally with a marker file that breaks it. */
function publish(version: string, marker?: 'BREAK_BUILD' | 'BREAK_READY'): string {
  fs.writeFileSync(path.join(seed, 'package.json'), JSON.stringify({ name: 'fixture', version }));
  for (const m of ['BREAK_BUILD', 'BREAK_READY']) fs.rmSync(path.join(seed, m), { force: true });
  if (marker) fs.writeFileSync(path.join(seed, marker), '');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '-m', `v${version}`);
  git(seed, 'tag', `v${version}`);
  git(seed, 'push', '-q', '--tags', 'origin', 'master');
  return git(seed, 'rev-parse', 'HEAD');
}

function update(...args: string[]): { status: number | null; out: string } {
  return updateServing('http', ...args);
}

function updateEnv(scheme: 'http' | 'https', extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: `${stubBin}:${process.env.PATH}`,
    HOME: process.env.HOME,
    // The deploy lock lives under here, so a test never touches the real one.
    XDG_CONFIG_HOME: xdg,
    PORT: '39999',
    // server.sh start refuses without it (#3038).
    FAST_STORAGE: './data',
    UPDATE_READY_TIMEOUT: '2',
    STUB_INSTANCE: instance,
    STUB_PID: String(process.pid),
    NPM_LOG: npmLog,
    CURL_LOG: curlLog,
    STUB_SCHEME: scheme,
    ...extra
  };
}

function updateServing(scheme: 'http' | 'https', ...args: string[]): { status: number | null; out: string } {
  return updateIn(instance, scheme, {}, ...args);
}

function updateIn(dir: string, scheme: 'http' | 'https', extra: NodeJS.ProcessEnv, ...args: string[]): { status: number | null; out: string } {
  const r = spawnSync('bash', [path.join(dir, 'server.sh'), 'update', ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: updateEnv(scheme, extra)
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

/**
 * Starts an update that stops in the stub `npm install` until `<hold>.go`
 * exists, so it holds the site's lock for as long as a test needs. Its own
 * process group, so a test can kill it the way a crashed shell would die.
 */
function startHeldUpdate(dir: string, hold: string): ChildProcess {
  const child = spawn('bash', [path.join(dir, 'server.sh'), 'update'], {
    cwd: dir,
    detached: true,
    stdio: 'ignore',
    env: updateEnv('http', { NPM_HOLD: hold })
  });
  held.push(child);
  return child;
}

async function waitForFile(file: string, ms = 30000): Promise<void> {
  const until = Date.now() + ms;
  while (!fs.existsSync(file)) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function exited(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve(child.exitCode);
    child.once('exit', (code) => resolve(code));
  });
}

function npmCalls(): string[] {
  return fs.existsSync(npmLog) ? fs.readFileSync(npmLog, 'utf8').trim().split('\n').filter(Boolean) : [];
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdp-update-'));
  origin = path.join(tmp, 'origin.git');
  seed = path.join(tmp, 'seed');
  instance = path.join(tmp, 'instance');
  stubBin = path.join(tmp, 'bin');
  npmLog = path.join(tmp, 'npm.log');
  curlLog = path.join(tmp, 'curl.log');
  xdg = path.join(tmp, 'xdg');
  fs.mkdirSync(stubBin);

  git(tmp, 'init', '-q', '--bare', '-b', 'master', origin);
  git(tmp, 'clone', '-q', origin, seed);
  git(seed, 'symbolic-ref', 'HEAD', 'refs/heads/master');
  fs.copyFileSync(path.join(REPO_ROOT, 'server.sh'), path.join(seed, 'server.sh'));
  fs.chmodSync(path.join(seed, 'server.sh'), 0o755);
  fs.mkdirSync(path.join(seed, 'scripts'));
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'deploy-lock.sh'), path.join(seed, 'scripts', 'deploy-lock.sh'));
  fs.writeFileSync(path.join(seed, '.gitignore'), 'dist/\nnode_modules/\n.ngdpbase*.pid\n');
  publish('1.0.0');
  git(tmp, 'clone', '-q', origin, instance);

  // The build writes dist/ and records whether this commit should be ready.
  stub('npm', [
    'echo "$*" >> "$NPM_LOG"',
    // A held update stops here, inside the lock, until the test releases it.
    'if [ "$1" = "install" ] && [ -n "$NPM_HOLD" ]; then',
    '  touch "$NPM_HOLD.started"',
    '  while [ ! -e "$NPM_HOLD.go" ]; do sleep 0.1; done',
    'fi',
    'if [ "$1 $2" = "run build" ]; then',
    '  [ -f BREAK_BUILD ] && { echo "stub build failed"; exit 1; }',
    '  mkdir -p dist/src && echo "" > dist/src/app.js',
    '  if [ -f BREAK_READY ]; then touch dist/not-ready; else rm -f dist/not-ready; fi',
    'fi',
    'exit 0'
  ].join('\n'));
  // pm2 reports the app online, at a PID that exists (this test process). A
  // test can leave the app stopped by writing "stopped" to the state file;
  // pm2 start brings it back, pm2 delete (stop) takes it down.
  const state = path.join(tmp, 'pm2-state');
  stub('npx', [
    `state="${state}"`,
    'case "$3" in',
    '  show) echo "status $(cat "$state" 2>/dev/null || echo online)" ;;',
    '  start) echo online > "$state" ;;',
    '  delete) echo stopped > "$state" ;;',
    '  pid) echo "$STUB_PID" ;;',
    'esac',
    'exit 0'
  ].join('\n'));
  // The URL is the last argument. A TLS site answers plain http with a 301;
  // an http site fails the TLS handshake, which curl reports as 000.
  stub('curl', [
    'echo "$*" >> "$CURL_LOG"',
    'url="${@: -1}"',
    'case "$STUB_SCHEME:$url" in',
    '  https:http://*) echo -n 301; exit 0 ;;',
    '  http:https://*) echo -n 000; exit 35 ;;',
    'esac',
    '[ -f "$STUB_INSTANCE/dist/not-ready" ] && echo -n 503 || echo -n 200'
  ].join('\n'));
  stub('lsof', 'exit 1');
  stub('pgrep', 'exit 1');
  stub('pkill', 'exit 0');
});

const held: ChildProcess[] = [];

afterEach(() => {
  // A test that failed mid-way must not leave a held update running.
  for (const child of held.splice(0)) {
    if (child.pid && child.exitCode === null) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }
  // Only ever the per-test temp dir — never a repo path.
  if (tmp && tmp.startsWith(os.tmpdir())) fs.rmSync(tmp, { recursive: true, force: true });
});

describe('./server.sh update (#2208)', () => {
  it('fast-forwards to the tip of master, installs, builds and reports old → new', () => {
    const oldSha = git(instance, 'rev-parse', 'HEAD');
    const newSha = publish('1.1.0');

    const r = update();

    expect(r.status, r.out).toBe(0);
    expect(git(instance, 'rev-parse', 'HEAD')).toBe(newSha);
    expect(git(instance, 'symbolic-ref', '--short', 'HEAD')).toBe('master');
    expect(npmCalls()).toEqual(['install', 'run build']);
    expect(r.out).toContain(`1.0.0 (${oldSha.slice(0, 7)}) → 1.1.0 (${newSha.slice(0, 7)})`);
  }, 60000);

  it('leaves package-lock.json as committed when npm install rewrites it (#2519)', () => {
    // npm install can rewrite the lockfile (it drops an entry the manifest
    // does not list). The stub does the same, so the tree must be clean after.
    fs.writeFileSync(path.join(seed, 'package-lock.json'), '{"lockfileVersion":3}\n');
    publish('1.1.0');
    stub('npm', [
      'echo "$*" >> "$NPM_LOG"',
      'if [ "$1" = "install" ]; then echo "{\\"lockfileVersion\\":3,\\"rewritten\\":true}" > package-lock.json; fi',
      'if [ "$1 $2" = "run build" ]; then mkdir -p dist/src && echo "" > dist/src/app.js; fi',
      'exit 0'
    ].join('\n'));

    const r = update();

    expect(r.status, r.out).toBe(0);
    expect(git(instance, 'status', '--porcelain')).toBe('');
    expect(npmCalls()).toEqual(['install', 'run build']);
  }, 60000);

  it('checks out a named tag', () => {
    const v11 = publish('1.1.0');
    publish('1.2.0');

    const r = update('v1.1.0');

    expect(r.status, r.out).toBe(0);
    expect(git(instance, 'rev-parse', 'HEAD')).toBe(v11);
  }, 60000);

  it('refuses a dirty tree and names the changes, before touching anything', () => {
    const oldSha = git(instance, 'rev-parse', 'HEAD');
    publish('1.1.0');
    fs.writeFileSync(path.join(instance, 'local-notes.txt'), 'work in progress');

    const r = update();

    expect(r.status).not.toBe(0);
    expect(r.out).toContain('uncommitted changes');
    expect(r.out).toContain('local-notes.txt');
    expect(git(instance, 'rev-parse', 'HEAD')).toBe(oldSha);
    expect(npmCalls()).toEqual([]);
  }, 60000);

  it('refuses a non-fast-forward pull and never forces', () => {
    publish('1.1.0');
    fs.writeFileSync(path.join(instance, 'local.txt'), 'local commit');
    git(instance, 'add', 'local.txt');
    git(instance, 'commit', '-q', '-m', 'local');
    const localSha = git(instance, 'rev-parse', 'HEAD');

    const r = update();

    expect(r.status).not.toBe(0);
    expect(r.out).toContain('cannot be fast-forwarded');
    expect(git(instance, 'rev-parse', 'HEAD')).toBe(localSha);
    expect(npmCalls()).toEqual([]);
  }, 60000);

  it('rolls back to the old commit when the build fails, and starts it again', () => {
    const oldSha = git(instance, 'rev-parse', 'HEAD');
    publish('1.1.0', 'BREAK_BUILD');

    const r = update();

    expect(r.status).not.toBe(0);
    expect(r.out).toContain('failed at: npm run build');
    expect(r.out).toContain('Rolled back');
    expect(git(instance, 'rev-parse', 'HEAD')).toBe(oldSha);
    expect(git(instance, 'symbolic-ref', '--short', 'HEAD')).toBe('master');
    expect(git(instance, 'status', '--porcelain')).toBe('');
    expect(npmCalls()).toEqual(['install', 'run build', 'install', 'run build']);
    expect(r.out).toContain('Server started');
  }, 60000);

  it('rolls back when the readiness check never answers 200', () => {
    const oldSha = git(instance, 'rev-parse', 'HEAD');
    publish('1.1.0', 'BREAK_READY');

    const r = update();

    expect(r.status).not.toBe(0);
    expect(r.out).toContain('failed at: readiness check');
    expect(r.out).toContain('Rolled back');
    expect(git(instance, 'rev-parse', 'HEAD')).toBe(oldSha);
    expect(fs.existsSync(path.join(instance, 'dist', 'not-ready'))).toBe(false);
  }, 60000);

  it('sees an https-only (TLS) site as ready and does not roll back (#2241)', () => {
    const newSha = publish('1.1.0');

    const r = updateServing('https');

    expect(r.status, r.out).toBe(0);
    expect(git(instance, 'rev-parse', 'HEAD')).toBe(newSha);
    expect(r.out).toContain('Ready: https://localhost:39999/health/readiness');
    expect(r.out).not.toContain('Rolled back');
    const calls = fs.readFileSync(curlLog, 'utf8').trim().split('\n');
    expect(calls[0]).toContain('-sk');
    // Never follows the 301 to the public hostname.
    expect(calls.every((c) => !/(^| )-[a-zA-Z]*L/.test(c))).toBe(true);
  }, 60000);

  it('falls back to http on a site without TLS', () => {
    publish('1.1.0');

    const r = updateServing('http');

    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('Ready: http://localhost:39999/health/readiness');
    const calls = fs.readFileSync(curlLog, 'utf8').trim().split('\n');
    expect(calls).toEqual([
      expect.stringContaining('https://localhost:39999/health/readiness'),
      expect.stringContaining('http://localhost:39999/health/readiness')
    ]);
  }, 60000);

  it('rolls back a TLS site whose readiness answers 503, and reports both answers', () => {
    const oldSha = git(instance, 'rev-parse', 'HEAD');
    publish('1.1.0', 'BREAK_READY');

    const r = updateServing('https');

    expect(r.status).not.toBe(0);
    expect(r.out).toContain('Last readiness answer: https 503, http 301');
    expect(r.out).toContain('Rolled back');
    expect(git(instance, 'rev-parse', 'HEAD')).toBe(oldSha);
  }, 60000);

  describe('when the commit and the build are unchanged (#2532)', () => {
    const stampFile = (): string => path.join(instance, 'dist', '.built-from');
    const curlCalls = (): string => (fs.existsSync(curlLog) ? fs.readFileSync(curlLog, 'utf8') : '');

    it('does nothing on the second run at the same commit', () => {
      const sha = publish('1.1.0');
      const first = update();
      expect(first.status, first.out).toBe(0);
      expect(first.out).toContain('Updated:');
      fs.rmSync(npmLog, { force: true });
      fs.rmSync(curlLog, { force: true });

      const second = update();

      expect(second.status, second.out).toBe(0);
      expect(second.out).toContain(`already at 1.1.0 (${sha.slice(0, 7)}), nothing to do`);
      expect(npmCalls()).toEqual([]);
      expect(curlCalls()).toBe('');
      expect(second.out).not.toContain('Restarting');
      expect(second.out).not.toContain('Server started');
      expect(git(instance, 'status', '--porcelain')).toBe('');
    }, 60000);

    it('does nothing for a site that is online, with a matching build record', () => {
      publish('1.1.0');
      expect(update().status).toBe(0);
      fs.writeFileSync(path.join(tmp, 'pm2-state'), 'online\n');
      fs.rmSync(npmLog, { force: true });

      const r = update();

      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain('nothing to do');
      expect(npmCalls()).toEqual([]);
      expect(r.out).not.toContain('Server started');
    }, 60000);

    it('starts a stopped site without installing or building, when the build record matches', () => {
      const sha = publish('1.1.0');
      expect(update().status).toBe(0);
      fs.writeFileSync(path.join(tmp, 'pm2-state'), 'stopped\n');
      fs.rmSync(npmLog, { force: true });

      const r = update();

      expect(r.status, r.out).toBe(0);
      expect(r.out).not.toContain('nothing to do');
      expect(r.out).toContain('not running');
      expect(r.out).toContain('Server started');
      expect(r.out).toContain(`1.1.0 (${sha.slice(0, 7)})`);
      expect(npmCalls()).toEqual([]);
      expect(fs.readFileSync(path.join(tmp, 'pm2-state'), 'utf8').trim()).toBe('online');
    }, 60000);

    it('builds again when the build record is missing', () => {
      publish('1.1.0');
      expect(update().status).toBe(0);
      fs.rmSync(stampFile(), { force: true });
      fs.rmSync(npmLog, { force: true });

      const r = update();

      expect(r.status, r.out).toBe(0);
      expect(r.out).not.toContain('nothing to do');
      expect(npmCalls()).toEqual(['install', 'run build']);
    }, 60000);

    it('builds again when the build record is for another commit', () => {
      publish('1.1.0');
      expect(update().status).toBe(0);
      fs.writeFileSync(stampFile(), `${'0'.repeat(40)}\n`);
      fs.rmSync(npmLog, { force: true });

      const r = update();

      expect(r.status, r.out).toBe(0);
      expect(r.out).not.toContain('nothing to do');
      expect(npmCalls()).toEqual(['install', 'run build']);
    }, 60000);

    it('builds again when the built files are gone', () => {
      publish('1.1.0');
      expect(update().status).toBe(0);
      fs.rmSync(path.join(instance, 'dist'), { recursive: true, force: true });
      fs.rmSync(npmLog, { force: true });

      const r = update();

      expect(r.status, r.out).toBe(0);
      expect(r.out).not.toContain('nothing to do');
      expect(npmCalls()).toEqual(['install', 'run build']);
    }, 60000);

    it('still does the full job for a different ref, then skips that ref the next time', () => {
      const v11 = publish('1.1.0');
      publish('1.2.0');
      expect(update().status).toBe(0);
      fs.rmSync(npmLog, { force: true });

      const back = update('v1.1.0');

      expect(back.status, back.out).toBe(0);
      expect(git(instance, 'rev-parse', 'HEAD')).toBe(v11);
      expect(back.out).toContain('Updated:');
      expect(npmCalls()).toEqual(['install', 'run build']);
      fs.rmSync(npmLog, { force: true });

      const again = update('v1.1.0');

      expect(again.status, again.out).toBe(0);
      expect(again.out).toContain('nothing to do');
      expect(npmCalls()).toEqual([]);
    }, 60000);

    it('does not build the new commit as unchanged after a failed build', () => {
      publish('1.1.0');
      expect(update().status).toBe(0);
      publish('1.2.0', 'BREAK_BUILD');
      expect(update().status).not.toBe(0);
      fs.rmSync(npmLog, { force: true });

      const r = update();

      // The broken commit is tried again, never skipped as "already built".
      expect(r.status).not.toBe(0);
      expect(r.out).not.toContain('nothing to do');
      expect(npmCalls()).toContain('run build');
    }, 60000);

    it('records the rolled-back commit as built, so the next run on it does nothing', () => {
      const oldSha = git(instance, 'rev-parse', 'HEAD');
      publish('1.1.0', 'BREAK_BUILD');
      expect(update().status).not.toBe(0);

      expect(fs.readFileSync(stampFile(), 'utf8').trim()).toBe(oldSha);
      const r = update(oldSha);
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain('nothing to do');
    }, 60000);

    it('still refuses a dirty tree when the commit is unchanged', () => {
      publish('1.1.0');
      expect(update().status).toBe(0);
      fs.writeFileSync(path.join(instance, 'local-notes.txt'), 'work in progress');
      fs.rmSync(npmLog, { force: true });

      const r = update();

      expect(r.status).not.toBe(0);
      expect(r.out).toContain('uncommitted changes');
      expect(r.out).not.toContain('nothing to do');
    }, 60000);
  });

  // #2660: a checkout whose core.hooksPath points at a hook folder that has gone
  // stale (husky's `.husky/_/h` missing) makes git's post-checkout hook fail, and
  // git then exits non-zero for a checkout that worked. The update never needs a
  // git hook, so it must run its git calls with hooks off.
  describe('with a stale git hook folder (#2660)', () => {
    /** core.hooksPath on the instance -> a post-checkout hook that sources a missing `h`, as husky's does. */
    function staleHooks(): void {
      const hooks = path.join(tmp, 'stale-hooks');
      fs.mkdirSync(hooks);
      fs.writeFileSync(path.join(hooks, 'post-checkout'), '#!/bin/sh\n. "$(dirname "$0")/h"\n');
      fs.chmodSync(path.join(hooks, 'post-checkout'), 0o755);
      git(instance, 'config', 'core.hooksPath', hooks);
    }

    it('the fixture hook makes a plain git checkout fail', () => {
      staleHooks();
      const r = runGit(instance, ['-c', `core.hooksPath=${path.join(tmp, 'stale-hooks')}`, 'checkout', '-q', 'master']);
      expect(r.status).not.toBe(0);
    });

    it('fast-forwards to the tip of master', () => {
      staleHooks();
      const newSha = publish('1.1.0');

      const r = update();

      expect(r.out).not.toContain('Cannot check out');
      expect(r.status, r.out).toBe(0);
      expect(git(instance, 'rev-parse', 'HEAD')).toBe(newSha);
      expect(r.out).toContain('Updated:');
    }, 60000);

    it('checks out a named tag', () => {
      staleHooks();
      publish('1.1.0');
      const v12 = publish('1.2.0');

      const r = update('v1.2.0');

      expect(r.out).not.toContain('Cannot check out');
      expect(r.status, r.out).toBe(0);
      expect(git(instance, 'rev-parse', 'HEAD')).toBe(v12);
    }, 60000);

    it('rolls back to the old commit on the branch when the build fails', () => {
      staleHooks();
      const oldSha = git(instance, 'rev-parse', 'HEAD');
      publish('1.1.0', 'BREAK_BUILD');

      const r = update();

      expect(r.out).not.toContain('Cannot check out');
      expect(r.status).not.toBe(0);
      expect(r.out).toContain('Rolled back');
      expect(git(instance, 'rev-parse', 'HEAD')).toBe(oldSha);
      expect(git(instance, 'symbolic-ref', '--short', 'HEAD')).toBe('master');
      expect(git(instance, 'status', '--porcelain')).toBe('');
    }, 60000);

    it('rolls back to a detached old commit when the build fails', () => {
      const oldSha = git(instance, 'rev-parse', 'HEAD');
      git(instance, 'checkout', '-q', '--detach');
      staleHooks();
      publish('1.1.0', 'BREAK_BUILD');

      const r = update('v1.1.0');

      expect(r.out).not.toContain('Cannot check out');
      expect(r.status).not.toBe(0);
      expect(r.out).toContain('Rolled back');
      expect(git(instance, 'rev-parse', 'HEAD')).toBe(oldSha);
      expect(git(instance, 'status', '--porcelain')).toBe('');
    }, 60000);
  });
});

// Root passes every `-w` check, so a read-only path proves nothing as uid 0.
const itNotRoot = process.getuid?.() === 0 ? it.skip : it;

describe('./server.sh update refuses paths the caller cannot write, before touching the tree (#3291)', () => {
  /** Makes a path read-only, runs the test, and always puts the mode back so afterEach can delete it. */
  function withReadOnly(target: string, mode: number, run: () => void): void {
    const before = fs.statSync(target).mode & 0o7777;
    fs.chmodSync(target, mode);
    try {
      run();
    } finally {
      fs.chmodSync(target, before);
    }
  }

  /** Adds tracked files to the instance (pulled from origin) so a test can make one unwritable. */
  function track(files: Record<string, string>): void {
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(seed, rel)), { recursive: true });
      fs.writeFileSync(path.join(seed, rel), body);
    }
    publish('1.0.1');
    git(instance, 'pull', '-q', '--ff-only');
  }

  itNotRoot('refuses a tracked directory the caller cannot write, names it, and changes nothing', () => {
    track({ 'public/js/map.js': 'a' });
    const oldSha = git(instance, 'rev-parse', 'HEAD');
    publish('1.1.0');

    withReadOnly(path.join(instance, 'public/js'), 0o555, () => {
      const r = update();

      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain('public/js');
      expect(r.out).toContain('chmod');
      expect(git(instance, 'rev-parse', 'HEAD')).toBe(oldSha);
      expect(npmCalls()).toEqual([]);
    });
  }, 60000);

  itNotRoot('names a directory whose path has a space in it', () => {
    track({ 'my dir/note.txt': 'a' });
    const oldSha = git(instance, 'rev-parse', 'HEAD');
    publish('1.1.0');

    withReadOnly(path.join(instance, 'my dir'), 0o555, () => {
      const r = update();

      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain('my dir');
      expect(git(instance, 'rev-parse', 'HEAD')).toBe(oldSha);
    });
  }, 60000);

  itNotRoot('refuses a directory it can write but not search', () => {
    track({ 'public/js/map.js': 'a' });
    const oldSha = git(instance, 'rev-parse', 'HEAD');
    publish('1.1.0');

    withReadOnly(path.join(instance, 'public/js'), 0o666, () => {
      const r = update();

      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain('public/js');
      expect(git(instance, 'rev-parse', 'HEAD')).toBe(oldSha);
    });
  }, 60000);

  itNotRoot.each([
    ['the root package-lock.json', 'package-lock.json'],
    ['the root package.json', 'package.json'],
    ['an addon package-lock.json', 'addons/forms/package-lock.json'],
    ['an addon package.json', 'addons/forms/package.json']
  ])('refuses %s that is read-only inside a writable directory', (_label, rel) => {
    track({ 'package-lock.json': '{}\n', 'addons/forms/package.json': '{}\n', 'addons/forms/package-lock.json': '{}\n' });
    const oldSha = git(instance, 'rev-parse', 'HEAD');
    publish('1.1.0');

    withReadOnly(path.join(instance, rel), 0o444, () => {
      const r = update();

      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain(rel);
      expect(git(instance, 'rev-parse', 'HEAD')).toBe(oldSha);
      expect(npmCalls()).toEqual([]);
    });
  }, 60000);

  itNotRoot('refuses an existing dist/ the caller cannot write', () => {
    fs.mkdirSync(path.join(instance, 'dist'));
    const oldSha = git(instance, 'rev-parse', 'HEAD');
    publish('1.1.0');

    withReadOnly(path.join(instance, 'dist'), 0o555, () => {
      const r = update();

      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain('dist');
      expect(git(instance, 'rev-parse', 'HEAD')).toBe(oldSha);
    });
  }, 60000);

  itNotRoot('refuses an existing node_modules/ the caller cannot write', () => {
    fs.mkdirSync(path.join(instance, 'node_modules'));
    const oldSha = git(instance, 'rev-parse', 'HEAD');
    publish('1.1.0');

    withReadOnly(path.join(instance, 'node_modules'), 0o555, () => {
      const r = update();

      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain('node_modules');
      expect(git(instance, 'rev-parse', 'HEAD')).toBe(oldSha);
    });
  }, 60000);

  itNotRoot('names at most 10 paths and counts the rest', () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 12; i++) files[`d${String(i).padStart(2, '0')}/f.txt`] = 'a';
    track(files);
    publish('1.1.0');
    const dirs = Object.keys(files).map((f) => path.join(instance, path.dirname(f)));
    const before = dirs.map((d) => fs.statSync(d).mode & 0o7777);
    dirs.forEach((d) => fs.chmodSync(d, 0o555));
    try {
      const r = update();

      expect(r.status, r.out).toBe(1);
      expect((r.out.match(/\bd\d\d\b/g) ?? []).length).toBe(10);
      expect(r.out).toContain('and 2 more');
    } finally {
      dirs.forEach((d, i) => fs.chmodSync(d, before[i]));
    }
  }, 60000);

  it('passes when every tracked path is writable, and updates', () => {
    track({ 'public/js/map.js': 'a', 'my dir/note.txt': 'a', 'package-lock.json': '{}\n', 'addons/forms/package-lock.json': '{}\n' });
    fs.mkdirSync(path.join(instance, 'dist'));
    fs.mkdirSync(path.join(instance, 'node_modules'));
    const newSha = publish('1.1.0');

    const r = update();

    expect(r.status, r.out).toBe(0);
    expect(git(instance, 'rev-parse', 'HEAD')).toBe(newSha);
    expect(npmCalls()).toEqual(['install', 'run build']);
  }, 60000);
});

describe('./server.sh update takes a lock per site (#2694)', () => {
  it('refuses a second update of the same site, names the first, and runs once the first ends', async () => {
    const hold = path.join(tmp, 'hold');
    const first = startHeldUpdate(instance, hold);
    await waitForFile(`${hold}.started`);

    const second = update();

    expect(second.status, second.out).not.toBe(0);
    expect(second.out).toContain(`pid ${first.pid}`);
    expect(second.out).toMatch(/started [A-Z][a-z]{2} [A-Z][a-z]{2}/);
    expect(second.out).toContain('Nothing was updated');
    expect(npmCalls()).toEqual(['install']);

    fs.writeFileSync(`${hold}.go`, '');
    expect(await exited(first)).toBe(0);
    fs.rmSync(npmLog, { force: true });

    const third = update();

    // The first update built this commit, so the third runs and finds nothing to do.
    expect(third.status, third.out).toBe(0);
    expect(third.out).toContain('nothing to do');
  }, 120000);

  it('treats a symlinked path to the same checkout as the same site', async () => {
    const link = path.join(tmp, 'instance-link');
    fs.symlinkSync(instance, link);
    const hold = path.join(tmp, 'hold');
    const first = startHeldUpdate(instance, hold);
    await waitForFile(`${hold}.started`);

    const second = updateIn(link, 'http', {});

    expect(second.status, second.out).not.toBe(0);
    expect(second.out).toContain(`pid ${first.pid}`);
    expect(npmCalls()).toEqual(['install']);
    fs.writeFileSync(`${hold}.go`, '');
    expect(await exited(first)).toBe(0);
  }, 120000);

  it('still updates a different site while the first is held', async () => {
    const other = path.join(tmp, 'other-site');
    git(tmp, 'clone', '-q', origin, other);
    const hold = path.join(tmp, 'hold');
    const first = startHeldUpdate(instance, hold);
    await waitForFile(`${hold}.started`);

    const second = updateIn(other, 'http', {});

    expect(second.status, second.out).toBe(0);
    fs.writeFileSync(`${hold}.go`, '');
    expect(await exited(first)).toBe(0);
  }, 120000);

  it('releases the lock when an update fails and rolls back', () => {
    publish('1.1.0', 'BREAK_BUILD');

    const failed = update();

    expect(failed.status, failed.out).not.toBe(0);
    const left = fs.existsSync(path.join(xdg, 'ngdpbase')) ? fs.readdirSync(path.join(xdg, 'ngdpbase')) : [];
    expect(left.filter((name) => name.endsWith('.update.lock'))).toEqual([]);
  }, 120000);

  it('reclaims the lock of an update that was killed, and then runs', async () => {
    const hold = path.join(tmp, 'hold');
    const first = startHeldUpdate(instance, hold);
    await waitForFile(`${hold}.started`);
    process.kill(-(first.pid as number), 'SIGKILL');
    await exited(first);
    fs.rmSync(npmLog, { force: true });

    const second = update();

    expect(second.status, second.out).toBe(0);
    expect(npmCalls()).toEqual(['install', 'run build']);
  }, 120000);
});

describe('./server.sh update keeps new files group-writable on a shared checkout (#3428)', () => {
  const mode = (rel: string): number => fs.statSync(path.join(instance, rel)).mode & 0o777;

  /** Publishes a version that adds a new folder and an add-on package file. */
  function publishNewPaths(): string {
    fs.mkdirSync(path.join(seed, 'src', 'fresh'), { recursive: true });
    fs.writeFileSync(path.join(seed, 'src', 'fresh', 'a.ts'), 'export {};\n');
    fs.mkdirSync(path.join(seed, 'addons', 'demo'), { recursive: true });
    fs.writeFileSync(path.join(seed, 'addons', 'demo', 'package.json'), '{}\n');
    return publish('1.1.0');
  }

  /** Runs the update under the given umask, as an operator's shell would. */
  function updateUnder(mask: string): { status: number | null; out: string } {
    const r = spawnSync('bash', ['-c', 'umask "$1"; shift; exec bash "$@"', 'bash', mask, path.join(instance, 'server.sh'), 'update'], {
      cwd: instance,
      encoding: 'utf8',
      env: updateEnv('http')
    });
    return { status: r.status, out: [r.stdout, r.stderr].join('') };
  }

  function prependToStub(name: string, line: string): void {
    const file = path.join(stubBin, name);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('#!/bin/bash\n', '#!/bin/bash\n' + line + '\n'));
  }

  /** The stub npm logs its umask and rewrites addons/demo/package.json in place, as a real install can. */
  function npmRecordsUmask(): void {
    prependToStub('npm', 'umask >> "' + tmp + '/npm-umask.log"\nif [ "$1" = install ] && [ -f addons/demo/package.json ]; then echo "{}" > addons/demo/package.json; fi');
  }

  const npmUmasks = (): string[] => fs.readFileSync(path.join(tmp, 'npm-umask.log'), 'utf8').trim().split('\n');

  it('creates new folders 770 and files 660 when core.sharedRepository is group, under umask 022', () => {
    git(instance, 'config', 'core.sharedRepository', 'group');
    npmRecordsUmask();
    const newSha = publishNewPaths();

    const r = updateUnder('022');

    expect(r.status, r.out).toBe(0);
    expect(git(instance, 'rev-parse', 'HEAD')).toBe(newSha);
    expect(mode('src/fresh')).toBe(0o770);
    expect(mode('addons/demo')).toBe(0o770);
    expect(mode('src/fresh/a.ts')).toBe(0o660);
    expect(mode('addons/demo/package.json')).toBe(0o660);
    expect(mode('dist')).toBe(0o770);
    expect(npmUmasks().every((u) => u === '0007')).toBe(true);
  });

  it('leaves an ordinary checkout at the caller umask 022', () => {
    npmRecordsUmask();
    publishNewPaths();

    const r = updateUnder('022');

    expect(r.status, r.out).toBe(0);
    expect(mode('src/fresh')).toBe(0o755);
    expect(mode('addons/demo/package.json')).toBe(0o644);
    expect(npmUmasks().every((u) => u === '0022')).toBe(true);
  });

  it('stops and starts the site with the caller umask, not the update umask', () => {
    git(instance, 'config', 'core.sharedRepository', 'group');
    prependToStub('npx', 'echo "$3 $(umask)" >> "' + tmp + '/npx-umask.log"');
    publishNewPaths();

    const r = updateUnder('022');

    expect(r.status, r.out).toBe(0);
    const lines = fs.readFileSync(path.join(tmp, 'npx-umask.log'), 'utf8').trim().split('\n');
    const restarts = lines.filter((l) => l.startsWith('start ') || l.startsWith('delete '));
    expect(restarts.length).toBeGreaterThan(0);
    expect(restarts.every((l) => l.endsWith(' 0022'))).toBe(true);
  });

  it('rolls back with the group umask after the restart', () => {
    git(instance, 'config', 'core.sharedRepository', 'group');
    npmRecordsUmask();
    const oldSha = git(instance, 'rev-parse', 'HEAD');
    fs.mkdirSync(path.join(seed, 'addons', 'demo'), { recursive: true });
    fs.writeFileSync(path.join(seed, 'addons', 'demo', 'package.json'), '{}\n');
    publish('1.1.0', 'BREAK_BUILD');

    const r = updateUnder('022');

    expect(r.status, r.out).toBe(1);
    expect(git(instance, 'rev-parse', 'HEAD')).toBe(oldSha);
    expect(npmUmasks().length).toBeGreaterThan(2);
    expect(npmUmasks().every((u) => u === '0007')).toBe(true);
  });
});
