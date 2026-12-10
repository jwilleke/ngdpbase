/**
 * #1560 — the user store holds password hashes: written 0600 in a 0700
 * directory, and an existing world-readable users.json is tightened at boot.
 * A temp directory only, removed afterwards.
 */
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
vi.unmock('../../providers/FileUserProvider');
vi.unmock('./src/providers/FileUserProvider');

const { default: FileUserProvider } = await vi.importActual<{ default: typeof import('../FileUserProvider').default }>('../FileUserProvider');

let dir: string;
const engine = () => ({
  getManager: (name: string) => (name === 'ConfigurationManager'
    ? {
      getResolvedDataPath: () => dir,
      getProperty: (key: string, fallback: unknown) =>
        key === 'ngdpbase.user.provider.files.users' ? 'users.json'
          : key === 'ngdpbase.user.provider.files.sessions' ? 'sessions.json' : fallback
    }
    : null)
}) as never;
const mode = async (p: string): Promise<number> => (await fs.stat(p)).mode & 0o777;

describe('FileUserProvider keeps the user store owner-only (#1560)', () => {
  beforeEach(async () => { dir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'ngdpbase-1560-u-')), 'users'); });
  afterEach(async () => {
    // Only the per-test temp directory — never a live data tree.
    await fs.rm(path.dirname(dir), { recursive: true, force: true });
  });

  test('a new store: directory 700, users.json written 600', async () => {
    const p = new FileUserProvider(engine());
    await p.initialize();
    await p.createUser({ username: 'molly', password: 'scrypt$x', displayName: 'Molly' });
    expect(await mode(dir)).toBe(0o700);
    expect(await mode(path.join(dir, 'users.json'))).toBe(0o600);
  });

  test('an existing world-readable users.json is tightened at boot', async () => {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'users.json'), '{}');
    await fs.chmod(path.join(dir, 'users.json'), 0o644);
    await new FileUserProvider(engine()).initialize();
    expect(await mode(path.join(dir, 'users.json'))).toBe(0o600);
  });
});

describe('a data folder shared with its group opens the user store folder to it (#2746)', () => {
  beforeEach(async () => { dir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'ngdpbase-2746-u-')), 'users'); });
  afterEach(async () => {
    // Only the per-test temp directory — never a live data tree.
    await fs.rm(path.dirname(dir), { recursive: true, force: true });
  });
  const fullMode = async (p: string): Promise<number> => (await fs.stat(p)).mode & 0o7777;
  const closedStore = async (): Promise<void> => {
    await fs.mkdir(dir, { recursive: true });
    await fs.chmod(dir, 0o700);
    for (const file of ['users.json', 'credentials.json']) {
      await fs.writeFile(path.join(dir, file), '{}');
      await fs.chmod(path.join(dir, file), 0o600);
    }
  };

  test('at start, users gets the data folder\'s group mode: group rwx, setgid', async () => {
    await fs.chmod(path.dirname(dir), 0o2770);
    await closedStore();
    await new FileUserProvider(engine()).initialize();
    expect(await fullMode(dir)).toBe(0o2770);
  });

  test('users.json and credentials.json are never group-writable', async () => {
    await fs.chmod(path.dirname(dir), 0o2770);
    await closedStore();
    await fs.chmod(path.join(dir, 'users.json'), 0o660);
    await new FileUserProvider(engine()).initialize();
    for (const file of ['users.json', 'credentials.json']) expect(await mode(path.join(dir, file)) & 0o022).toBe(0);
  });

  test('a single-account data folder keeps users owner-only', async () => {
    await fs.chmod(path.dirname(dir), 0o700);
    await closedStore();
    await fs.chmod(dir, 0o2770);
    await new FileUserProvider(engine()).initialize();
    expect(await mode(dir)).toBe(0o700);
  });
});

describe('the five leftover copies in the user store folder are removed by name (#2746)', () => {
  const leftovers = [
    'users.json.backup-1775468157626',
    'users.json.backup-1791449490',
    'users.json.backup-1791449505',
    'users.json.bak-20261128-claraall',
    'merge-backup-jim-20261027'
  ];
  beforeEach(async () => { dir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'ngdpbase-2746-c-')), 'users'); });
  afterEach(async () => {
    // Only the per-test temp directory — never a live data tree.
    await fs.rm(path.dirname(dir), { recursive: true, force: true });
  });

  test('each is removed and named in the log; any other copy is left', async () => {
    const { default: logger } = await import('../../utils/logger');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'users.json'), '{}');
    for (const name of leftovers) await fs.writeFile(path.join(dir, name), '{}');
    await fs.writeFile(path.join(dir, 'users.json.backup-1700000000000'), '{}');
    await new FileUserProvider(engine()).initialize();
    expect((await fs.readdir(dir)).sort()).toEqual(['users.json', 'users.json.backup-1700000000000']);
    const logged = JSON.stringify([...vi.mocked(logger.info).mock.calls, ...vi.mocked(logger.warn).mock.calls]);
    for (const name of leftovers) expect(logged).toContain(name);
  });

  test('a start with none of them there removes nothing', async () => {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'users.json.backup-1700000000000'), '{}');
    await new FileUserProvider(engine()).initialize();
    expect(await fs.readdir(dir)).toEqual(['users.json.backup-1700000000000']);
  });
});
