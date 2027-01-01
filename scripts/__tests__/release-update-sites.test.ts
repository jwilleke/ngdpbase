/**
 * `scripts/release-update-sites.sh`, the operator script that rolls a release out
 * to the six Mac sites (#2659).
 *
 * The real script runs, with four literals rewritten into a copy inside the temp
 * dir, so nothing can reach the Mac: the sites folder (`/Volumes/hd2A/...`), the
 * backup marker (`/tmp/fairways-backup-path.txt`), the add-ons repo URL (a local
 * bare repo) and the minimum add-ons commit. `npm`, `ssh`, `curl`, `pm2` and
 * `sudo` are stubs; the last four record a call and fail, and every test checks
 * that none was made. Git is real, inside the temp dir only. Only `addons-pull
 * --apply` and the dry run of `update fairways` run: `update <site> --apply`
 * would start a real `server.sh`.
 */

import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const SCRIPT = path.resolve(__dirname, '..', 'release-update-sites.sh');
const PERMISSION = 'association-event-post';
const OTHER_PERMISSION = 'association-notice-post';

let tmp: string;
let gh: string;
let stubBin: string;
let callLog: string;
let script: string;
let addonsOrigin: string;
let addonsSeed: string;
let firstSha: string;

const envWithoutGit = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));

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
  if (args[0] !== 'init' && args[0] !== 'clone') {
    const dir = String(runGit(cwd, ['rev-parse', '--absolute-git-dir']).stdout).trim();
    if (!tmp || !dir.startsWith(fs.realpathSync(tmp))) throw new Error(`refusing git ${args[0]} outside the test dir: ${dir}`);
  }
  const result = runGit(cwd, args);
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${String(result.stderr)}`);
  return String(result.stdout).trim();
}

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// The shape of addons/association/config/default-config.json: permissions are
// keys of "ngdpbase.permissions.definitions". `comment` is a free-text key, as the
// real file has, that may name a permission without defining it.
function configWith(permissions: string[], comment = ''): string {
  const definitions = Object.fromEntries(permissions.map((name) => [name, { label: name }]));
  return JSON.stringify({ _comment_calendar: comment, 'ngdpbase.permissions.definitions': definitions }, null, 2);
}

// The script with the four literals pointed into the temp dir. Each replacement
// must hit, so a change to the script cannot silently turn this into a run
// against the real paths.
function localCopy(minSha: string): string {
  const original = fs.readFileSync(SCRIPT, 'utf8');
  const swaps: Array<[string, string]> = [
    ['GH=/Volumes/hd2A/workspaces/github', `GH=${gh}`],
    ['/tmp/fairways-backup-path.txt', path.join(tmp, 'fairways-backup-path.txt')],
    ['export PATH=/Volumes/hd2A/ngdp-tools/node/bin:$GH/ngdpbase/node_modules/.bin:$PATH', `export PATH=${stubBin}:/Volumes/hd2A/ngdp-tools/node/bin:$GH/ngdpbase/node_modules/.bin:$PATH`],
    ['ADDONS_REPO_URL="https://github.com/jwilleke/ngdpbase-addons.git"', `ADDONS_REPO_URL="${addonsOrigin}"`],
    [/ADDONS_MIN_SHA="[0-9a-f]{40}"/.exec(original)?.[0] ?? 'ADDONS_MIN_SHA missing', `ADDONS_MIN_SHA="${minSha}"`]
  ];
  let text = original;
  for (const [from, to] of swaps) {
    if (!text.includes(from)) throw new Error(`release-update-sites.sh no longer contains ${from}; update the test harness`);
    text = text.split(from).join(to);
  }
  const out = path.join(tmp, 'release-update-sites.local.sh');
  fs.writeFileSync(out, text, { mode: 0o755 });
  return out;
}

function stub(name: string, body: string): void {
  const file = path.join(stubBin, name);
  fs.writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
}

interface Fixture {
  config?: string | null; // content of config/default-config.json; null means no file
  js?: string; // content of the built dist/index.js
}

// Publish a commit to the add-ons "origin" with the association add-on in the given state.
function publishAddon(fixture: Fixture): string {
  const dir = path.join(addonsSeed, 'addons', 'association');
  fs.rmSync(dir, { recursive: true, force: true });
  write(path.join(dir, 'package.json'), JSON.stringify({ name: 'association', version: '1.0.0' }));
  write(path.join(dir, 'dist', 'index.js'), fixture.js ?? '// built add-on\n');
  if (fixture.config !== null) write(path.join(dir, 'config', 'default-config.json'), fixture.config ?? configWith([PERMISSION]));
  write(path.join(dir, '__tests__', 'permissions.test.ts'), `// mentions ${PERMISSION}\n`);
  write(path.join(dir, 'docs.md'), `${PERMISSION}\n`);
  git(addonsSeed, 'add', '-A');
  git(addonsSeed, 'commit', '-q', '--allow-empty', '-m', 'add-on state');
  git(addonsSeed, 'push', '-q', 'origin', 'main');
  return git(addonsSeed, 'rev-parse', 'HEAD');
}

// A checkout that is one commit behind origin main, as the Mac's is.
function setUpAddons(fixture: Fixture): string {
  git(tmp, 'init', '-q', '--bare', '-b', 'main', addonsOrigin);
  git(tmp, 'clone', '-q', addonsOrigin, addonsSeed);
  git(addonsSeed, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  firstSha = publishAddon({ config: configWith([OTHER_PERMISSION]) });
  const checkout = path.join(gh, 'ngdpbase-addons');
  fs.mkdirSync(gh, { recursive: true });
  git(tmp, 'clone', '-q', addonsOrigin, checkout);
  publishAddon(fixture);
  return checkout;
}

function setUpFairways(): string {
  const dir = path.join(gh, 'fairways-base');
  fs.mkdirSync(dir, { recursive: true });
  git(tmp, 'init', '-q', '-b', 'master', dir);
  write(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture', version: '5.48.0' }));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'v5.48.0');
  return dir;
}

function run(args: string[], extraEnv: NodeJS.ProcessEnv = {}): { status: number | null; out: string } {
  const result = spawnSync('bash', [script, ...args], {
    cwd: tmp,
    encoding: 'utf8',
    env: {
      ...envWithoutGit,
      PATH: `${stubBin}:${process.env.PATH}`,
      HOME: tmp,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
      ...extraEnv
    }
  });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

function hostCalls(): string[] {
  return fs.existsSync(callLog) ? fs.readFileSync(callLog, 'utf8').split('\n').filter(Boolean) : [];
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdp-release-sites-'));
  gh = path.join(tmp, 'github');
  stubBin = path.join(tmp, 'bin');
  callLog = path.join(tmp, 'calls.log');
  addonsOrigin = path.join(tmp, 'addons-origin.git');
  addonsSeed = path.join(tmp, 'addons-seed');
  fs.mkdirSync(stubBin, { recursive: true });
  // npm is a no-op: the fixture add-on is already "built".
  stub('npm', 'exit 0');
  // Anything that would reach a host or a site records itself and fails.
  for (const name of ['ssh', 'curl', 'pm2', 'sudo']) stub(name, `echo "${name} $*" >> "${callLog}"\nexit 99`);
});

afterEach(() => {
  expect(hostCalls()).toEqual([]);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('release-update-sites.sh addons-pull --apply', () => {
  function pull(fixture: Fixture): { status: number | null; out: string; checkout: string } {
    const checkout = setUpAddons(fixture);
    script = localCopy(firstSha);
    return { ...run(['addons-pull', '--apply']), checkout };
  }

  test('passes when the permission is only in config/default-config.json, not in the built JS', () => {
    const result = pull({ config: configWith([OTHER_PERMISSION, PERMISSION]), js: '// built add-on without the permission name\n' });
    expect(result.out).toContain('add-ons at');
    expect(result.status).toBe(0);
  });

  test('fails when config/default-config.json lacks the permission, even if tests, docs and lockfiles name it', () => {
    const result = pull({ config: configWith([OTHER_PERMISSION]) });
    expect(result.status).toBe(1);
    expect(result.out).toMatch(/config\/default-config\.json lacks association-event-post/);
  });

  test('fails when the permission is only in the built JS (config does not have it)', () => {
    const result = pull({ config: configWith([OTHER_PERMISSION]), js: `export const p = '${PERMISSION}';\n` });
    expect(result.status).toBe(1);
    expect(result.out).toMatch(/config\/default-config\.json lacks association-event-post/);
  });

  test('fails when config/default-config.json only names the permission in a comment, without defining it', () => {
    const result = pull({ config: configWith([OTHER_PERMISSION], `held by ${PERMISSION} alone`) });
    expect(result.status).toBe(1);
    expect(result.out).toMatch(/config\/default-config\.json lacks association-event-post/);
  });

  test('fails with its own message when config/default-config.json is missing', () => {
    const result = pull({ config: null, js: `export const p = '${PERMISSION}';\n` });
    expect(result.status).toBe(1);
    expect(result.out).toMatch(/config\/default-config\.json is missing/);
    expect(result.out).not.toMatch(/lacks association-event-post/);
  });
});

describe('release-update-sites.sh backup gate on update fairways', () => {
  const marker = (): string => path.join(tmp, 'fairways-backup-path.txt');

  beforeEach(() => {
    setUpFairways();
    script = localCopy('0'.repeat(40));
  });

  test('refuses by default when no backup was checked', () => {
    const result = run(['update', 'fairways']);
    expect(result.status).toBe(1);
    expect(result.out).toMatch(/backup-fairways-check/);
  });

  test('passes the gate when the backup marker exists', () => {
    write(marker(), '/some/backup.tgz\n');
    const result = run(['update', 'fairways']);
    expect(result.status).toBe(0);
    expect(result.out).not.toMatch(/SKIPPING BACKUP/);
  });

  test('--skip-backup passes the gate and prints a loud warning', () => {
    const result = run(['update', 'fairways', '--skip-backup']);
    expect(result.status).toBe(0);
    expect(result.out).toMatch(/WARNING: SKIPPING BACKUP/);
  });

  test('an environment variable does not skip the gate', () => {
    const env = { SKIP_BACKUP: '1', FAIRWAYS_SKIP_BACKUP: '1', NO_BACKUP: '1', BACKUP_GATE: 'off', skip_backup: '1' };
    const result = run(['update', 'fairways'], env);
    expect(result.status).toBe(1);
    expect(result.out).not.toMatch(/SKIPPING BACKUP/);
  });

  test('--skip-backup does not skip the other checks (a dirty tree still stops the run)', () => {
    write(path.join(gh, 'fairways-base', 'stray.txt'), 'dirty\n');
    const result = run(['update', 'fairways', '--skip-backup']);
    expect(result.status).toBe(1);
    expect(result.out).toMatch(/working tree is dirty/);
  });
});

describe('release-update-sites.sh update keeps the merge group-writable on a shared checkout (#3428)', () => {
  const mode = (p: string): number => fs.statSync(p).mode & 0o777;

  /** accounting: a site checkout on master, one commit behind tag v5.50.0, whose ./server.sh records its umask. */
  function setUpSite(shared: boolean): string {
    const origin = path.join(tmp, 'site-origin.git');
    const seed = path.join(tmp, 'site-seed');
    const dir = path.join(gh, 'ngdpbase-accounting');
    fs.mkdirSync(gh, { recursive: true });
    git(tmp, 'init', '-q', '--bare', '-b', 'master', origin);
    git(tmp, 'clone', '-q', origin, seed);
    git(seed, 'symbolic-ref', 'HEAD', 'refs/heads/master');
    write(path.join(seed, 'package.json'), JSON.stringify({ name: 'fixture', version: '5.49.0' }));
    git(seed, 'add', '-A');
    git(seed, 'commit', '-q', '-m', 'v5.49.0');
    git(seed, 'push', '-q', 'origin', 'master');
    git(tmp, 'clone', '-q', origin, dir);
    write(path.join(seed, 'addons', 'demo', 'package.json'), '{}\n');
    write(path.join(seed, 'src', 'fresh', 'a.ts'), 'export {};\n');
    write(path.join(seed, 'package.json'), JSON.stringify({ name: 'fixture', version: '5.50.0' }));
    git(seed, 'add', '-A');
    git(seed, 'commit', '-q', '-m', 'v5.50.0');
    git(seed, 'tag', 'v5.50.0');
    git(seed, 'push', '-q', '--tags', 'origin', 'master');
    write(path.join(dir, 'server.sh'), '#!/bin/bash\numask > "' + tmp + '/server-umask.log"\nexit 0\n');
    fs.chmodSync(path.join(dir, 'server.sh'), 0o755);
    // Untracked and ignored, so the tree stays clean and the merge leaves it alone.
    fs.writeFileSync(path.join(dir, '.git', 'info', 'exclude'), 'server.sh\n', { flag: 'a' });
    if (shared) git(dir, 'config', 'core.sharedRepository', 'group');
    return dir;
  }

  function runUnder(mask: string): { status: number | null; out: string } {
    const result = spawnSync('bash', ['-c', 'umask "$1"; shift; exec bash "$@"', 'bash', mask, script, 'update', 'accounting', '--apply'], {
      cwd: tmp,
      encoding: 'utf8',
      env: { ...envWithoutGit, PATH: stubBin + ':' + process.env.PATH, HOME: tmp, TAG: 'v5.50.0' }
    });
    return { status: result.status, out: [result.stdout, result.stderr].join('') };
  }

  beforeEach(() => {
    script = localCopy('0'.repeat(40));
  });

  test('the merge creates new folders 770 and files 660, and ./server.sh still sees the caller umask', () => {
    const dir = setUpSite(true);

    const result = runUnder('022');

    // The stub ./server.sh exits 0; the script's own readiness check afterwards
    // calls the pm2 and curl stubs, which fail, so the run ends non-zero there.
    expect(result.out, result.out).toContain('Fast-forward');
    fs.rmSync(callLog, { force: true });
    expect(mode(path.join(dir, 'addons', 'demo'))).toBe(0o770);
    expect(mode(path.join(dir, 'addons', 'demo', 'package.json'))).toBe(0o660);
    expect(mode(path.join(dir, 'src', 'fresh'))).toBe(0o770);
    expect(fs.readFileSync(path.join(tmp, 'server-umask.log'), 'utf8').trim()).toBe('0022');
  });

  test('an ordinary checkout keeps the caller umask 022', () => {
    const dir = setUpSite(false);

    const result = runUnder('022');

    expect(result.out, result.out).toContain('Fast-forward');
    fs.rmSync(callLog, { force: true });
    expect(mode(path.join(dir, 'addons', 'demo'))).toBe(0o755);
    expect(mode(path.join(dir, 'addons', 'demo', 'package.json'))).toBe(0o644);
  });
});

describe('release-update-sites.sh test fixtures', () => {
  test('creates unsigned fixture tags when the developer git config signs tags (#3505)', () => {
    const dir = setUpFairways();
    git(dir, 'config', 'tag.gpgsign', 'true');
    git(dir, 'config', 'gpg.program', path.join(tmp, 'no-such-gpg'));

    git(dir, 'config', 'core.editor', 'false');
    git(dir, 'tag', 'v5.50.0');

    expect(git(dir, 'cat-file', '-t', 'v5.50.0')).toBe('commit');
  });
});
