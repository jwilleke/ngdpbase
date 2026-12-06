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
      env: { PATH: process.env.PATH, HOME: dir }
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
