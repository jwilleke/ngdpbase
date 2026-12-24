import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const SERVER_SH = path.resolve(__dirname, '../../server.sh');

// A file mode 000 is unreadable to the invoking user, as a 600 file owned by
// another user is. Root reads it regardless, so those runs are skipped.
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

describe('server.sh data/.env readability (#2648)', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-2648-'));
    fs.copyFileSync(SERVER_SH, path.join(dir, 'server.sh'));
    fs.mkdirSync(path.join(dir, 'data'));
  });

  afterEach(() => {
    fs.chmodSync(path.join(dir, 'data', '.env'), 0o600);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function run() {
    return spawnSync('bash', ['./server.sh', 'env'], {
      cwd: dir,
      encoding: 'utf8',
      // server.sh no longer peeks at ./data/.env when no folder is set (#3038): point the legacy variable at it.
      env: { PATH: process.env.PATH, HOME: dir, INSTANCE_DATA_FOLDER: './data' }
    });
  }

  it.skipIf(isRoot)('skips an unreadable data/.env with one warning and no Permission denied', () => {
    const envFile = path.join(dir, 'data', '.env');
    fs.writeFileSync(envFile, 'PORT=4999\n');
    fs.chmodSync(envFile, 0o000);

    const result = run();

    expect(result.stderr).not.toContain('Permission denied');
    const warnings = result.stderr.split('\n').filter(l => l.includes('not readable'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('data/.env');
    expect(warnings[0]).toContain(os.userInfo().username);
    expect(result.status).toBe(0);
  });

  it('still loads a readable data/.env without a warning', () => {
    fs.writeFileSync(path.join(dir, 'data', '.env'), 'FAST_STORAGE=./loaded-from-env\n');

    const result = run();

    expect(result.stderr).not.toContain('not readable');
    expect(result.stdout).toContain('FAST_STORAGE: ./loaded-from-env');
  });
});

describe('server.sh PUID/PGID from data/.env (#2700)', () => {
  let dir: string;
  let seen: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-2700-'));
    fs.copyFileSync(SERVER_SH, path.join(dir, 'server.sh'));
    fs.mkdirSync(path.join(dir, 'data'));
    fs.mkdirSync(path.join(dir, 'bin'));
    seen = path.join(dir, 'seen.txt');
    // Stand-in npx: records the ids server.sh passes on to every child it starts.
    fs.writeFileSync(
      path.join(dir, 'bin', 'npx'),
      `#!/bin/bash\necho "PUID=\${PUID-unset} PGID=\${PGID-unset}" >> "${seen}"\n`,
      { mode: 0o755 }
    );
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function ids(files: { root?: string; data?: string }, shell: Record<string, string> = {}) {
    if (files.root !== undefined) fs.writeFileSync(path.join(dir, '.env'), files.root);
    if (files.data !== undefined) fs.writeFileSync(path.join(dir, 'data', '.env'), files.data);
    spawnSync('bash', ['./server.sh', 'status'], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, HOME: dir, ...shell }
    });
    return fs.readFileSync(seen, 'utf8').split('\n')[0];
  }

  it('does not export PUID/PGID that only data/.env sets', () => {
    expect(ids({ data: 'PUID=501\nPGID=20\nPORT=4999\n' })).toBe('PUID=unset PGID=unset');
  });

  it('still exports other data/.env values', () => {
    ids({ data: 'PORT=4999\n' });
    expect(fs.readFileSync(seen, 'utf8')).toContain('PUID=unset');
  });

  it('keeps PUID/PGID from the root .env', () => {
    expect(ids({ root: 'PUID=480\nPGID=501\n', data: 'PUID=501\nPGID=20\n' })).toBe('PUID=480 PGID=501');
  });

  it('keeps PUID/PGID from the operator shell', () => {
    expect(ids({ data: 'PUID=501\nPGID=20\n' }, { PUID: '7', PGID: '8' })).toBe('PUID=7 PGID=8');
  });
});
