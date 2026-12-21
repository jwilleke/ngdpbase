/**
 * #1693 — the run-as user is a setting (PUID/PGID), required, never root.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { becomeRunAsUser, runAsIdsFile } from '../runAsUser';

/** A process stand-in: starts as `uid:gid`, records the switch. */
function ids(uid: number, gid: number) {
  const calls: string[] = [];
  const p = {
    uid, gid, calls,
    getuid() { return this.uid; },
    getgid() { return this.gid; },
    setuid(id: number) { calls.push(`setuid ${id}`); this.uid = id; },
    setgid(id: number) { calls.push(`setgid ${id}`); this.gid = id; },
    setgroups(g: number[]) { calls.push(`setgroups ${g.join(',')}`); }
  };
  return p;
}

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runas-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('#1693 PUID/PGID are required', () => {
  test.each([
    [{}, /PUID is not set/],
    [{ PUID: '1000' }, /PGID is not set/],
    [{ PUID: 'abc', PGID: '1000' }, /not a numeric id/],
    [{ PUID: '0', PGID: '1000' }, /PUID=0 is root/],
    [{ PUID: '1000', PGID: '0' }, /PGID=0 is root/]
  ])('%j refuses', (env, message) => {
    expect(() => becomeRunAsUser(env as NodeJS.ProcessEnv, dir, undefined, ids(1000, 1000))).toThrow(message);
  });

  test('the refusal says what to set, and names the standard default', () => {
    expect(() => becomeRunAsUser({}, dir, undefined, ids(1000, 1000))).toThrow(/PUID=1000 and PGID=1000/);
  });

  test('no user ids on this platform: nothing to do', () => {
    expect(becomeRunAsUser({}, dir, undefined, null)).toBeNull();
  });
});

describe('#1693 started as root: switch to PUID/PGID', () => {
  test('switches group first, then user, and never stays root', () => {
    const p = ids(0, 0);
    vi.spyOn(fs, 'lchownSync').mockImplementation(() => undefined);
    const r = becomeRunAsUser({ PUID: '977', PGID: '988' }, dir, undefined, p);
    expect(p.calls).toEqual(['setgroups 988', 'setgid 988', 'setuid 977']);
    expect(r).toMatchObject({ uid: 977, gid: 988 });
    vi.restoreAllMocks();
  });

  test('re-owns the data folder when it is not PUID:PGID, and says so', () => {
    fs.writeFileSync(path.join(dir, '.env'), 'X=1');
    const chowned: string[] = [];
    vi.spyOn(fs, 'lchownSync').mockImplementation((p) => { chowned.push(String(p)); });
    const r = becomeRunAsUser({ PUID: '977', PGID: '988' }, dir, undefined, ids(0, 0));
    expect(chowned).toEqual(expect.arrayContaining([path.resolve(dir), path.join(path.resolve(dir), '.env')]));
    expect(r?.notes.join('\n')).toMatch(/Gave .* to 977:988/);
    vi.restoreAllMocks();
  });

  test('a filesystem that refuses the change (NFS) is reported, not fatal', () => {
    vi.spyOn(fs, 'lchownSync').mockImplementation(() => { throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); });
    const p = ids(0, 0);
    const r = becomeRunAsUser({ PUID: '977', PGID: '988' }, dir, undefined, p);
    expect(r?.notes.join('\n')).toMatch(/Could not give .*EPERM/);
    expect(p.calls).toContain('setuid 977');
    vi.restoreAllMocks();
  });

  test('a data folder already PUID:PGID is left alone', () => {
    const st = fs.statSync(dir);
    const lchown = vi.spyOn(fs, 'lchownSync');
    becomeRunAsUser({ PUID: String(st.uid), PGID: String(st.gid) }, dir, undefined, ids(0, 0));
    expect(lchown).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});

describe('#1695 the hand-over walks the whole folder and finishes what it started', () => {
  /** Pretend some paths already belong to `owner`; everything else keeps its real owner. */
  function ownedBy(owner: { uid: number; gid: number }, paths: string[]) {
    const real = fs.lstatSync;
    return vi.spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike) => {
      const st = real(p);
      return paths.includes(String(p)) ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, owner) : st;
    }) as typeof fs.lstatSync);
  }

  test('an entry that cannot be changed is skipped and named; the walk goes on', () => {
    const data = path.resolve(dir);
    fs.mkdirSync(path.join(data, 'organizations'));
    fs.writeFileSync(path.join(data, 'organizations', 'org.json'), '{}');
    fs.mkdirSync(path.join(data, 'users'));
    fs.writeFileSync(path.join(data, 'users', 'users.json'), '{}');
    const readOnly = path.join(data, 'organizations', 'org.json');
    const chowned: string[] = [];
    vi.spyOn(fs, 'lchownSync').mockImplementation((p) => {
      if (String(p) === readOnly) throw Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' });
      chowned.push(String(p));
    });
    const r = becomeRunAsUser({ PUID: '977', PGID: '988' }, dir, undefined, ids(0, 0));
    // The ConfigMap-style file did not stop the walk: users/ and its file were reached.
    expect(chowned).toEqual(expect.arrayContaining([path.join(data, 'users'), path.join(data, 'users', 'users.json')]));
    const notes = r?.notes.join('\n') ?? '';
    expect(notes).toMatch(/Could not give 1 entry .*org\.json \(EROFS\)/);
    expect(notes).not.toMatch(/NFS\)\. Continuing/);
    vi.restoreAllMocks();
  });

  test('a top folder already PUID:PGID does not stop an unfinished hand-over below it', () => {
    const data = path.resolve(dir);
    fs.mkdirSync(path.join(data, 'pages'));
    fs.writeFileSync(path.join(data, 'pages', 'a.md'), 'x');
    ownedBy({ uid: 977, gid: 988 }, [data]);
    const chowned: string[] = [];
    vi.spyOn(fs, 'lchownSync').mockImplementation((p) => { chowned.push(String(p)); });
    becomeRunAsUser({ PUID: '977', PGID: '988' }, dir, undefined, ids(0, 0));
    expect(chowned).not.toContain(data);
    expect(chowned).toEqual(expect.arrayContaining([path.join(data, 'pages'), path.join(data, 'pages', 'a.md')]));
    vi.restoreAllMocks();
  });

  test('a long list of failures names five and counts the rest', () => {
    for (let i = 0; i < 8; i++) fs.writeFileSync(path.join(dir, `f${i}`), 'x');
    vi.spyOn(fs, 'lchownSync').mockImplementation(() => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); });
    const r = becomeRunAsUser({ PUID: '977', PGID: '988' }, dir, undefined, ids(0, 0));
    expect(r?.notes.join('\n')).toMatch(/Could not give 9 entries .*, and 4 more\./);
    vi.restoreAllMocks();
  });
});

describe('#1693 started as non-root: must already be PUID/PGID', () => {
  test('matching ids start, with no switch', () => {
    const p = ids(977, 988);
    expect(becomeRunAsUser({ PUID: '977', PGID: '988' }, dir, undefined, p)).toMatchObject({ uid: 977, gid: 988 });
    expect(p.calls).toEqual([]);
  });

  test('different ids refuse, naming both and what to set', () => {
    expect(() => becomeRunAsUser({ PUID: '1000', PGID: '1000' }, dir, undefined, ids(977, 988)))
      .toThrow(/running as 977:988, but PUID\/PGID say 1000:1000.*PUID=977 and PGID=988/);
  });
});

describe('#2693 PUID/PGID only from the instance .env: a mismatch warns, it does not refuse', () => {
  test('different ids from the file start as the real user, and the note names the file and the real ids', () => {
    const envFile = path.join(dir, '.env');
    const p = ids(480, 501);
    const r = becomeRunAsUser({ PUID: '501', PGID: '20' }, dir, undefined, p, envFile);
    expect(r).toMatchObject({ uid: 480, gid: 501 });
    expect(p.calls).toEqual([]);
    expect(r?.notes.join('\n')).toMatch(new RegExp(`${envFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*501:20.*running as 480:501`));
  });

  test('SLOW_STORAGE is checked as the real user', () => {
    vi.spyOn(fs, 'accessSync').mockImplementation(() => { throw new Error('EACCES'); });
    expect(() => becomeRunAsUser({ PUID: '501', PGID: '20' }, dir, dir, ids(480, 501), path.join(dir, '.env')))
      .toThrow(/not writable as 480:501/);
    vi.restoreAllMocks();
  });

  test('ids also set in the process environment still refuse, even when the file has them too', () => {
    const envFile = path.join(dir, '.env');
    fs.writeFileSync(envFile, 'PUID=501\nPGID=20\n');
    const idsFile = runAsIdsFile(new Set(['PATH', 'PUID', 'PGID']), envFile);
    expect(() => becomeRunAsUser({ PUID: '501', PGID: '20' }, dir, undefined, ids(480, 501), idsFile))
      .toThrow(/Refusing to start: running as 480:501, but PUID\/PGID say 501:20/);
  });

  test('missing or root ids from the file still refuse', () => {
    expect(() => becomeRunAsUser({ PUID: '0', PGID: '20' }, dir, undefined, ids(480, 501), path.join(dir, '.env'))).toThrow(/PUID=0 is root/);
  });
});

describe('#2693 runAsIdsFile: is the instance .env the only source of PUID/PGID?', () => {
  test('neither is in the process environment and the file sets both: the file', () => {
    const envFile = path.join(dir, '.env');
    fs.writeFileSync(envFile, 'PUID=501\nPGID=20\n');
    expect(runAsIdsFile(new Set(['PATH']), envFile)).toBe(envFile);
  });

  test.each([
    [['PUID'], 'PUID=501\nPGID=20\n'],
    [['PGID'], 'PUID=501\nPGID=20\n'],
    [[], 'PUID=501\n'],
    [[], 'X=1\n']
  ])('process environment %j, file %j: not only the file', (ambient, contents) => {
    const envFile = path.join(dir, '.env');
    fs.writeFileSync(envFile, contents);
    expect(runAsIdsFile(new Set(ambient), envFile)).toBeUndefined();
  });

  test('a missing file: not the file', () => {
    expect(runAsIdsFile(new Set(), path.join(dir, 'missing.env'))).toBeUndefined();
  });
});

describe('#1693 SLOW_STORAGE is checked, never re-owned', () => {
  test('not writable refuses', () => {
    vi.spyOn(fs, 'accessSync').mockImplementation(() => { throw new Error('EACCES'); });
    const st = fs.statSync(dir);
    expect(() => becomeRunAsUser({ PUID: String(st.uid), PGID: String(st.gid) }, dir, dir, ids(st.uid, st.gid))).toThrow(/SLOW_STORAGE\) is not writable/);
    vi.restoreAllMocks();
  });
});

describe('#2917 an offline script run by a member of the site group', () => {
  /** An operator: uid 502, primary group 20, and the site group 501 as a supplementary group. */
  function operator(groups: number[] = [20, 501]) {
    return { ...ids(502, 20), getgroups() { return groups; } };
  }
  const site = { PUID: '480', PGID: '501' };

  test('without the opt-in, a non-root mismatch still refuses', () => {
    expect(() => becomeRunAsUser(site, dir, undefined, operator())).toThrow(/Refusing to start: running as 502:20, but PUID\/PGID say 480:501/);
  });

  test('with the opt-in, a group member passes with a warning and keeps its own ids', () => {
    const p = operator();
    const r = becomeRunAsUser(site, dir, undefined, p, undefined, true);
    expect(r).toMatchObject({ uid: 502, gid: 20, groupMemberRun: true });
    expect(r?.notes.join('\n')).toMatch(/offline script.*502:20.*480:501.*group 501/is);
    expect(p.calls).toEqual([]); // never switches user, never touches ownership
  });

  test('with the opt-in, the site group as primary group passes too', () => {
    const p = { ...ids(502, 501), getgroups() { return [501]; } };
    expect(becomeRunAsUser(site, dir, undefined, p, undefined, true)).toMatchObject({ uid: 502, gid: 501 });
  });

  test('with the opt-in, an account outside the site group is still refused', () => {
    expect(() => becomeRunAsUser(site, dir, undefined, operator([20, 12]), undefined, true)).toThrow(/not a member of group 501/);
  });

  test('with the opt-in, a platform that cannot list groups is still refused', () => {
    expect(() => becomeRunAsUser(site, dir, undefined, ids(502, 20), undefined, true)).toThrow(/not a member of group 501/);
  });

  test.each([
    [{ PUID: '0', PGID: '501' }, /PUID=0 is root/],
    [{ PUID: '480', PGID: '0' }, /PGID=0 is root/]
  ])('with the opt-in, %j is still refused', (env, message) => {
    expect(() => becomeRunAsUser(env, dir, undefined, operator(), undefined, true)).toThrow(message);
  });

  test('with the opt-in, a process that already is PUID:PGID is not marked as a group-member run', () => {
    const r = becomeRunAsUser(site, dir, undefined, ids(480, 501), undefined, true);
    expect(r?.groupMemberRun).toBeFalsy();
    expect(r?.notes).toEqual([]);
  });

  test('with the opt-in, root still switches to PUID:PGID as before', () => {
    const p = ids(0, 0);
    vi.spyOn(fs, 'lchownSync').mockImplementation(() => undefined);
    becomeRunAsUser(site, dir, undefined, p, undefined, true);
    expect(p.calls).toEqual(['setgroups 501', 'setgid 501', 'setuid 480']);
    vi.restoreAllMocks();
  });
});
