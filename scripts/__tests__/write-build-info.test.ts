/**
 * #3117: scripts/write-build-info.mjs writes dist/build-info.json after tsc.
 * It must never fail `npm run build`: no git binary, a failing git, or no
 * .git falls back to GIT_COMMIT / BUILD_DATE, then to `unknown`.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
// @ts-expect-error plain .mjs script with no type declarations
import { resolveBuildInfo, writeBuildInfo } from '../write-build-info.mjs';

const NOW = new Date('2026-12-27T23:59:00Z');

describe('resolveBuildInfo', () => {
  test('uses git for the short commit and the UTC date', () => {
    const git = vi.fn(() => 'abc1234\n');
    expect(resolveBuildInfo({ git, env: {}, now: NOW })).toEqual({ commit: 'abc1234', builddate: '2026-12-27' });
    expect(git).toHaveBeenCalledWith(['rev-parse', '--short=7', 'HEAD']);
  });

  test('git wins over GIT_COMMIT; BUILD_DATE wins over the clock', () => {
    const info = resolveBuildInfo({ git: () => 'abc1234', env: { GIT_COMMIT: 'ffffff0', BUILD_DATE: '2020-01-02' }, now: NOW });
    expect(info).toEqual({ commit: 'abc1234', builddate: '2020-01-02' });
  });

  test('a missing git binary falls back to GIT_COMMIT', () => {
    const git = () => { throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }); };
    expect(resolveBuildInfo({ git, env: { GIT_COMMIT: 'def5678', BUILD_DATE: '2026-01-02' }, now: NOW }))
      .toEqual({ commit: 'def5678', builddate: '2026-01-02' });
  });

  test('a non-zero git exit with no env gives unknown commit and the UTC date', () => {
    const git = () => { throw new Error('fatal: not a git repository'); };
    expect(resolveBuildInfo({ git, env: {}, now: NOW })).toEqual({ commit: 'unknown', builddate: '2026-12-27' });
  });

  test('an env commit longer than 7 characters is shortened to 7', () => {
    const git = () => { throw new Error('no git'); };
    expect(resolveBuildInfo({ git, env: { GIT_COMMIT: '0123456789abcdef' }, now: NOW }).commit).toBe('0123456');
  });

  test('a BUILD_DATE that is not YYYY-MM-DD is ignored', () => {
    const info = resolveBuildInfo({ git: () => 'abc1234', env: { BUILD_DATE: 'yesterday' }, now: NOW });
    expect(info.builddate).toBe('2026-12-27');
  });
});

describe('writeBuildInfo', () => {
  test('writes dist/build-info.json and returns the info', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-3117-w-'));
    try {
      const info = writeBuildInfo({ root: dir, git: () => 'abc1234', env: {}, now: NOW });
      const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'dist', 'build-info.json'), 'utf8'));
      expect(onDisk).toEqual({ commit: 'abc1234', builddate: '2026-12-27' });
      expect(info).toEqual(onDisk);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('as `npm run build` runs it', () => {
    const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'write-build-info.mjs');
    let dir: string;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-3117-cli-'));
    });

    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    function run(env: NodeJS.ProcessEnv): { status: number | null; info: unknown } {
      const r = spawnSync(process.execPath, [script], { cwd: dir, env, encoding: 'utf8' });
      const file = path.join(dir, 'dist', 'build-info.json');
      return { status: r.status, info: fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null };
    }

    test('with no git binary on PATH (the Alpine builder) it exits 0 and writes the build args', () => {
      const { status, info } = run({ PATH: '', GIT_COMMIT: 'cafe123', BUILD_DATE: '2026-02-03' });
      expect(status).toBe(0);
      expect(info).toEqual({ commit: 'cafe123', builddate: '2026-02-03' });
    });

    test('with git present but no .git (git exits non-zero) it exits 0 and writes the build args', () => {
      const { status, info } = run({ PATH: process.env.PATH ?? '', GIT_CEILING_DIRECTORIES: path.dirname(dir), GIT_COMMIT: 'cafe123', BUILD_DATE: '2026-02-03' });
      expect(status).toBe(0);
      expect(info).toEqual({ commit: 'cafe123', builddate: '2026-02-03' });
    });

    test('with no git and no build args it exits 0 and writes unknown for the commit', () => {
      const { status, info } = run({ PATH: '' });
      expect(status).toBe(0);
      expect(info).toMatchObject({ commit: 'unknown', builddate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
    });
  });
});
