import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * #3038: FAST_STORAGE is required, with no ./data fallback; the legacy
 * INSTANCE_DATA_FOLDER alone is accepted with a deprecation warning (Jim, 2026-12-24).
 * `server.sh start` and the PM2 ecosystem files are the launchers that used to
 * paper over both missing (PM2 would have restarted a server that exits at once).
 * They refuse early, with the same words as the server, only when both are unset
 * or blank.
 */
const ROOT = path.resolve(__dirname, '../..');

describe('launchers need FAST_STORAGE (#3038)', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-3038-'));
    for (const f of ['server.sh', 'ecosystem.config.cjs', 'ecosystem.config.js']) fs.copyFileSync(path.join(ROOT, f), path.join(dir, f));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function serverSh(args: string[], env: Record<string, string> = {}) {
    return spawnSync('bash', ['./server.sh', ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: dir, ...env }
    });
  }

  it('server.sh start with FAST_STORAGE unset exits 1 and names the variable', () => {
    const result = serverSh(['start']);
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain('FAST_STORAGE is not set');
    expect(fs.existsSync(path.join(dir, 'data'))).toBe(false);
  });

  it('server.sh start with FAST_STORAGE and INSTANCE_DATA_FOLDER both blank exits 1', () => {
    const result = serverSh(['start'], { FAST_STORAGE: '', INSTANCE_DATA_FOLDER: ' ' });
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain('FAST_STORAGE is not set');
  });

  it('server.sh start with only INSTANCE_DATA_FOLDER set is not refused', () => {
    const result = serverSh(['start'], { INSTANCE_DATA_FOLDER: path.join(dir, 'data') });
    expect(result.stdout + result.stderr).not.toContain('Refusing to start');
  });

  it('server.sh env still runs without FAST_STORAGE (it only shows paths)', () => {
    expect(serverSh(['env']).status).toBe(0);
  });

  function loadEcosystem(file: string, env: Record<string, string>) {
    return spawnSync(process.execPath, ['-e', `const c = require(${JSON.stringify(path.join(dir, file))}); process.stdout.write(JSON.stringify(c.apps[0].env));`], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ...env }
    });
  }

  it.each(['ecosystem.config.cjs', 'ecosystem.config.js'])('%s refuses to load with FAST_STORAGE and INSTANCE_DATA_FOLDER both unset or blank', (file) => {
    // The .js copy is CommonJS-readable only outside a "type: module" folder; the temp folder has no package.json.
    for (const env of [{}, { FAST_STORAGE: '', INSTANCE_DATA_FOLDER: ' ' }]) {
      const result = loadEcosystem(file, env);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('FAST_STORAGE is not set');
    }
  });

  it.each(['ecosystem.config.cjs', 'ecosystem.config.js'])('%s accepts INSTANCE_DATA_FOLDER alone as FAST_STORAGE, with one deprecation warning', (file) => {
    for (const env of [{ INSTANCE_DATA_FOLDER: '/old' }, { FAST_STORAGE: '', INSTANCE_DATA_FOLDER: '/old' }]) {
      const result = loadEcosystem(file, env);
      expect(result.status).toBe(0);
      const loaded = JSON.parse(result.stdout) as Record<string, string>;
      expect(loaded.FAST_STORAGE).toBe('/old');
      expect(loaded).not.toHaveProperty('SLOW_STORAGE');
      expect(result.stderr.match(/rename INSTANCE_DATA_FOLDER to FAST_STORAGE/gi)).toHaveLength(1);
    }
  });

  it.each(['ecosystem.config.cjs', 'ecosystem.config.js'])('%s passes FAST_STORAGE through and leaves SLOW_STORAGE out when it is unset or blank, so the server logs its one warning', (file) => {
    for (const env of [{ FAST_STORAGE: '/srv/fast' }, { FAST_STORAGE: '/srv/fast', SLOW_STORAGE: '  ' }]) {
      const result = loadEcosystem(file, env);
      expect(result.status).toBe(0);
      const loaded = JSON.parse(result.stdout) as Record<string, string>;
      expect(loaded.FAST_STORAGE).toBe('/srv/fast');
      expect(loaded).not.toHaveProperty('SLOW_STORAGE');
    }
  });

  it.each(['ecosystem.config.cjs', 'ecosystem.config.js'])('%s forwards SLOW_STORAGE only when it is set', (file) => {
    const result = loadEcosystem(file, { FAST_STORAGE: '/srv/fast', SLOW_STORAGE: '/srv/slow' });
    expect(result.status).toBe(0);
    const loaded = JSON.parse(result.stdout) as Record<string, string>;
    expect(loaded.SLOW_STORAGE).toBe('/srv/slow');
  });

  it('server.sh does not read ./data/.env when neither FAST_STORAGE nor INSTANCE_DATA_FOLDER is set', () => {
    fs.mkdirSync(path.join(dir, 'data'));
    fs.writeFileSync(path.join(dir, 'data', '.env'), 'FAST_STORAGE=/from-data-env\n');
    const result = serverSh(['env']);
    expect(result.stdout).not.toContain('/from-data-env');
  });

  it('server.sh reads <folder>/.env from INSTANCE_DATA_FOLDER when FAST_STORAGE is unset', () => {
    const folder = path.join(dir, 'legacy');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, '.env'), 'SLOW_STORAGE=/from-legacy-env\n');
    const result = serverSh(['env'], { INSTANCE_DATA_FOLDER: folder });
    expect(result.stdout).toContain('/from-legacy-env');
  });
});
