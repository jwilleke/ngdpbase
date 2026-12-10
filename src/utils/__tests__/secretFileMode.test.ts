/**
 * #1560 — secret files are owner-only. Works in its own temp directory and
 * removes only that.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  chmodSecretFile, ENV_FILE_MODE, ensureSecretDir, readSharedGroupSetting, secretDirMode, secretFileMode,
  secureExistingSecretFile, shareWithGroup, SHARED_GROUP_KEY
} from '../secretFileMode';

const mode = (p: string): number => fs.statSync(p).mode & 0o777;

describe('secret file modes (#1560)', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-1560-')); });
  afterEach(() => {
    vi.restoreAllMocks();
    // Only the per-test temp directory — never a live data tree.
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a world-readable secret file is tightened to 600, and says so', () => {
    const f = path.join(dir, 'users.json');
    fs.writeFileSync(f, '{}', { mode: 0o644 });
    fs.chmodSync(f, 0o644);
    expect(secureExistingSecretFile(f)).toMatch(/Tightened .*users\.json from 644 to 600/);
    expect(mode(f)).toBe(0o600);
  });

  test('an owner-only file is left alone; a missing one is fine', () => {
    const f = path.join(dir, 'ok.json');
    fs.writeFileSync(f, '{}');
    fs.chmodSync(f, 0o600);
    expect(secureExistingSecretFile(f)).toBeNull();
    expect(secureExistingSecretFile(path.join(dir, 'absent.json'))).toBeNull();
  });

  test('a file owned by another account refuses, naming both UIDs', () => {
    const f = path.join(dir, 'users.json');
    fs.writeFileSync(f, '{}');
    if (typeof process.getuid !== 'function') return; // no UIDs on this platform
    const real = fs.statSync;
    vi.spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike) => Object.assign(real(p), { uid: process.getuid() + 1 })));
    expect(() => secureExistingSecretFile(f)).toThrow(new RegExp(`owned by UID ${process.getuid() + 1}, but the server runs as UID ${process.getuid()}`));
  });

  test('a secret directory is created, and tightened, owner-only', () => {
    const d = path.join(dir, 'users');
    expect(ensureSecretDir(d)).toBeNull();
    expect(mode(d)).toBe(0o700);
    fs.chmodSync(d, 0o755);
    ensureSecretDir(d);
    expect(mode(d)).toBe(0o700);
  });

  test('chmodSecretFile makes a written file owner-only', () => {
    const f = path.join(dir, 'backup.json.gz');
    fs.writeFileSync(f, 'x');
    fs.chmodSync(f, 0o644);
    expect(chmodSecretFile(f)).toBeNull();
    expect(mode(f)).toBe(0o600);
  });

  describe('the instance .env is group-readable, never world-accessible (#2690)', () => {
    const env = (): string => path.join(dir, '.env');
    const put = (m: number): void => { fs.writeFileSync(env(), 'X=1\n'); fs.chmodSync(env(), m); };

    test('ENV_FILE_MODE is 640: owner rw, group r, other none', () => {
      expect(ENV_FILE_MODE).toBe(0o640);
    });

    test.each([0o644, 0o666, 0o777, 0o604])('%o is cut to 640, no world access left', (m) => {
      put(m);
      expect(secureExistingSecretFile(env(), ENV_FILE_MODE)).toMatch(/\.env from \d+ to 640/);
      expect(mode(env())).toBe(0o640);
    });

    test('600 is opened to 640 so a group member can read it', () => {
      put(0o600);
      expect(secureExistingSecretFile(env(), ENV_FILE_MODE)).not.toBeNull();
      expect(mode(env())).toBe(0o640);
    });

    test('group write is stripped', () => {
      put(0o660);
      secureExistingSecretFile(env(), ENV_FILE_MODE);
      expect(mode(env()) & 0o027).toBe(0);
      expect(mode(env())).toBe(0o640);
    });

    test('640 is left alone', () => {
      put(0o640);
      expect(secureExistingSecretFile(env(), ENV_FILE_MODE)).toBeNull();
      expect(mode(env())).toBe(0o640);
    });

    test('other secret files still stay owner-only: no group read without the argument', () => {
      put(0o640);
      secureExistingSecretFile(env());
      expect(mode(env())).toBe(0o600);
    });
  });

  describe('the shared-group setting (#2747)', () => {
    const on = (): void => readSharedGroupSetting((key, fallback) => (key === SHARED_GROUP_KEY ? true : fallback));
    afterEach(() => readSharedGroupSetting((_key, fallback) => fallback));

    test('it is off in the shipped defaults', () => {
      const defaults = JSON.parse(fs.readFileSync(path.join('config', 'app-default-config.json'), 'utf8')) as Record<string, unknown>;
      expect(defaults[SHARED_GROUP_KEY]).toBe(false);
    });

    test('off, the modes are owner-only, and shareWithGroup changes nothing', () => {
      expect(secretFileMode()).toBe(0o600);
      expect(secretDirMode()).toBe(0o700);
      const f = path.join(dir, 'x.json');
      fs.writeFileSync(f, '{}');
      fs.chmodSync(f, 0o600);
      shareWithGroup(f, 'file');
      expect(mode(f)).toBe(0o600);
    });

    test('on, files are 660 and folders 2770', () => {
      on();
      expect(secretFileMode()).toBe(0o660);
      expect(secretDirMode()).toBe(0o2770);
    });

    test('on, shareWithGroup sets the group mode exactly, whatever the umask took', () => {
      on();
      const f = path.join(dir, 'x.json');
      fs.writeFileSync(f, '{}', { mode: 0o600 });
      shareWithGroup(f, 'file');
      expect(mode(f)).toBe(0o660);
      const d = path.join(dir, 'folder');
      fs.mkdirSync(d, { mode: 0o700 });
      shareWithGroup(d, 'dir');
      expect(fs.statSync(d).mode & 0o7777).toBe(0o2770);
    });

    test('on, a secret folder is made 2770 and chmodSecretFile makes a file 660', () => {
      on();
      const d = path.join(dir, 'users');
      expect(ensureSecretDir(d)).toBeNull();
      expect(fs.statSync(d).mode & 0o7777).toBe(0o2770);
      const f = path.join(d, 'backup.json.gz');
      fs.writeFileSync(f, 'x', { mode: 0o600 });
      expect(chmodSecretFile(f)).toBeNull();
      expect(mode(f)).toBe(0o660);
    });

    test.each([0o660, 0o640, 0o600])('on, boot leaves %o alone: group access is not cut', (m) => {
      on();
      const f = path.join(dir, 'users.json');
      fs.writeFileSync(f, '{}');
      fs.chmodSync(f, m);
      expect(secureExistingSecretFile(f)).toBeNull();
      expect(mode(f)).toBe(m);
    });

    test('on, boot still cuts access for others, keeping the group\'s', () => {
      on();
      const f = path.join(dir, 'users.json');
      fs.writeFileSync(f, '{}');
      fs.chmodSync(f, 0o664);
      expect(secureExistingSecretFile(f)).toMatch(/users\.json from 664 to 660/);
      expect(mode(f)).toBe(0o660);
    });

    test('on, a file owned by another account still refuses', () => {
      on();
      const f = path.join(dir, 'users.json');
      fs.writeFileSync(f, '{}');
      if (typeof process.getuid !== 'function') return;
      const real = fs.statSync;
      vi.spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike) => Object.assign(real(p), { uid: process.getuid() + 1 })));
      expect(() => secureExistingSecretFile(f)).toThrow(/Refusing to start/);
    });

    test('on, the instance .env stays 640: never group-writable (#2690)', () => {
      on();
      const f = path.join(dir, '.env');
      fs.writeFileSync(f, 'X=1\n');
      fs.chmodSync(f, 0o660);
      secureExistingSecretFile(f, ENV_FILE_MODE);
      expect(mode(f)).toBe(0o640);
    });
  });
});
