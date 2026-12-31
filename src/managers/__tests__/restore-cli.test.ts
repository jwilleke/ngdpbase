/**
 * #3402 — the command-line restore onto a fresh host, run as a separate
 * process the way an operator runs it.
 */
vi.unmock('../../providers/SqliteDatabaseProvider');
vi.unmock('../../providers/BasicAttachmentProvider');
vi.unmock('../../providers/VersioningFileProvider');
vi.unmock('../../providers/FileSystemProvider');
vi.unmock('../../providers/FileUserProvider');
vi.unmock('../../providers/FileAuditProvider');

import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { create } from 'tar';
import { encryptBuffer, isEncryptedBackup } from '../../utils/backupCrypto';
import { readBackupDocument } from '../../utils/backupDocument';

const REPO = process.cwd();
const CLI = path.join(REPO, 'src', 'restore.ts');
const DOC = /\.json(\.gz)?(\.enc)?$/;

describe('command-line restore (#3402)', () => {
  let root: string;
  let key: string;
  let encrypted: string;
  let plain: string;
  let sequence = 0;
  const savedEnv = { ...process.env };

  function hostEnv(fast: string, slow: string, backupKey?: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      NODE_ENV: 'test',
      FAST_STORAGE: fast,
      SLOW_STORAGE: slow,
      PUID: String(process.getuid?.() ?? 1000),
      PGID: String(process.getgid?.() ?? 1000)
    };
    if (backupKey !== undefined) env.NGDPBASE_BACKUP_KEY = backupKey;
    return env;
  }

  function cli(args: string[], fast: string, slow: string, backupKey?: string, extra: Record<string, string> = {}) {
    const result = spawnSync(process.execPath, ['--import', 'tsx', CLI, ...args], {
      cwd: REPO,
      env: { ...hostEnv(fast, slow, backupKey), ...extra },
      encoding: 'utf8',
      timeout: 60000
    });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', all: (result.stdout ?? '') + (result.stderr ?? '') };
  }

  function target(): { fast: string; slow: string } {
    const base = path.join(root, 'target-' + ++sequence);
    return { fast: path.join(base, 'new-fast'), slow: path.join(base, 'different', 'new-slow') };
  }

  function documentIn(dir: string): string {
    return fs.readdirSync(dir).find((n) => DOC.test(n));
  }

  function copyBackup(dir: string): string {
    const copy = path.join(root, 'copy-' + ++sequence);
    fs.cpSync(dir, copy, { recursive: true });
    return copy;
  }

  async function tarOf(dir: string): Promise<string> {
    const out = path.join(root, 'download-' + ++sequence + '.tar');
    await create({ file: out, cwd: dir, portable: true }, fs.readdirSync(dir));
    return out;
  }

  async function changeDocument(dir: string, change: (doc: any, dir: string) => Promise<void> | void): Promise<void> {
    const file = path.join(dir, documentIn(dir));
    const bytes = fs.readFileSync(file);
    const doc: any = await readBackupDocument(bytes, key, path.basename(file));
    await change(doc, dir);
    const next = gzipSync(Buffer.from(JSON.stringify(doc)));
    fs.writeFileSync(file, isEncryptedBackup(bytes) ? await encryptBuffer(next, key) : next);
  }

  /** One tar entry with an arbitrary name or type, as a hostile archive may hold. */
  function hostileTar(name: string, type = '0'): Buffer {
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, 'utf8');
    header.write('0000600\0', 100);
    header.write('0000000\0', 108);
    header.write('0000000\0', 116);
    header.write('00000000000\0', 124);
    header.write('00000000000\0', 136);
    header.fill(32, 148, 156);
    header.write(type, 156);
    if (type === '2') header.write('/tmp', 157);
    header.write('ustar\0', 257);
    header.write('00', 263);
    let sum = 0;
    for (const b of header) sum += b;
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    return Buffer.concat([header, Buffer.alloc(1024)]);
  }

  async function makeSource(encryptedBackup: boolean): Promise<string> {
    const base = path.join(root, encryptedBackup ? 'source-encrypted' : 'source-plain');
    const fast = path.join(base, 'fast');
    const slow = path.join(base, 'slow');
    fs.mkdirSync(path.join(fast, 'config'), { recursive: true });
    fs.mkdirSync(path.join(fast, 'users'), { recursive: true });
    fs.mkdirSync(path.join(fast, 'roles'), { recursive: true });
    fs.mkdirSync(path.join(slow, 'pages'), { recursive: true });
    fs.writeFileSync(path.join(slow, 'pages', 'restored-page.md'), '---\ntitle: Restored page\n---\nRestored page content\n');
    fs.writeFileSync(path.join(fast, 'users', 'users.json'), JSON.stringify({ alice: { username: 'alice', roles: ['admin'] } }));
    fs.writeFileSync(path.join(fast, 'roles', 'roles.json'), '{}');
    fs.writeFileSync(path.join(fast, 'config', 'app-custom-config.json'), JSON.stringify({ 'ngdpbase.application.name': 'Restored site' }));
    fs.writeFileSync(path.join(fast, '.env'), 'NGDPBASE_RESTORE_TEST=from-backup\n');

    for (const name of ['NGDPBASE_BACKUP_KEY', 'NGDPBASE_DATABASE_KEY', 'INSTANCE_DATA_FOLDER']) delete process.env[name];
    Object.assign(process.env, hostEnvForSource(fast, slow, encryptedBackup));
    const { default: Engine } = await import('../../core/Engine');
    const engine: any = new Engine();
    const add = async (name: string, initialize = false): Promise<any> => {
      const mod: any = await import('../../managers/' + name + '.ts');
      const m = new mod.default(engine);
      engine.registerManager(name, m);
      if (initialize) await m.initialize();
      return m;
    };
    await add('ConfigurationManager', true);
    await add('DatabaseManager', true);
    await add('CatalogManager', true);
    await add('RoleManager');
    const users = await add('UserManager');
    const { default: FileUserProvider } = await import('../../providers/FileUserProvider');
    users.provider = new FileUserProvider(engine);
    users.providerClass = 'FileUserProvider';
    await users.provider.initialize();
    await add('PageManager', true);
    await add('AttachmentManager', true);
    await add('AddonsManager');
    const backup = await add('BackupManager', true);
    const { jobContextFromOperator } = await import('../../context/JobContext');
    const file = await backup.createBackup(jobContextFromOperator('test', 'source backup'));
    await engine.shutdown();
    return path.dirname(file);
  }

  function hostEnvForSource(fast: string, slow: string, encryptedBackup: boolean): Record<string, string> {
    return { FAST_STORAGE: fast, SLOW_STORAGE: slow, ...(encryptedBackup ? { NGDPBASE_BACKUP_KEY: key } : {}) };
  }

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-3402-'));
    key = randomBytes(32).toString('base64');
    encrypted = await makeSource(true);
    plain = await makeSource(false);
  }, 60000);

  afterAll(() => {
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  function expectNothingRestored(t: { fast: string; slow: string }): void {
    expect(fs.existsSync(t.fast)).toBe(false);
    expect(fs.existsSync(t.slow)).toBe(false);
  }

  test("restores a downloaded .tar into the new host's FAST_STORAGE and SLOW_STORAGE and prints what the operator still has to do", async () => {
    const dir = copyBackup(encrypted);
    await changeDocument(dir, (doc) => {
      doc.managers.AddonsManager = { managerName: 'AddonsManager', timestamp: doc.timestamp, data: { addonStates: { ledger: { enabled: true } } } };
    });
    const archive = await tarOf(dir);
    const t = target();
    const r = cli([archive], t.fast, t.slow, key, { NGDPBASE_RESTORE_TEST: 'host-value' });
    expect(r.status, r.all).toBe(0);
    expect(r.stdout).toContain(t.fast);
    expect(r.stdout).toContain(t.slow);
    for (const text of ['media library', 'TLS', 'share links', 'agent tokens', 'ledger', 'NGDPBASE_RESTORE_TEST']) expect(r.stdout.toLowerCase()).toContain(text.toLowerCase());
    expect(r.all).not.toContain(key);
    expect(r.all).not.toContain('host-value');

    const manifest = JSON.parse(fs.readFileSync(path.join(t.fast, 'site-restore.json'), 'utf8'));
    expect(manifest.state).toBe('staged');
    for (const part of manifest.parts) {
      for (const swap of part.swaps) expect(swap.live.startsWith(t.fast + path.sep) || swap.live.startsWith(t.slow + path.sep)).toBe(true);
    }
    expect(fs.readFileSync(path.join(t.fast, '.env'), 'utf8')).toContain('NGDPBASE_BACKUP_KEY=');

    const second = cli([archive], t.fast, t.slow, key);
    expect(second.status).not.toBe(0);
    expect(second.all).toMatch(/already staged/);
  }, 60000);

  test('restores an unencrypted backup document and its companions without a key', () => {
    const t = target();
    const r = cli([path.join(plain, documentIn(plain))], t.fast, t.slow);
    expect(r.status, r.all).toBe(0);
    expect(fs.readFileSync(path.join(t.slow, 'pages.staged', 'restored-page.md'), 'utf8')).toContain('Restored page content');
    expect(JSON.parse(fs.readFileSync(path.join(t.fast, 'users', 'users.json.staged'), 'utf8'))).toHaveProperty('alice');
    const env = path.join(t.fast, '.env');
    expect(fs.existsSync(env) ? fs.readFileSync(env, 'utf8') : '').not.toContain('NGDPBASE_DATABASE_KEY');
  }, 60000);

  test('refuses a wrong or missing key and leaves no site', async () => {
    const archive = await tarOf(encrypted);
    const t = target();
    const wrong = cli([archive], t.fast, t.slow, randomBytes(32).toString('base64'));
    expect(wrong.status).not.toBe(0);
    expect(wrong.all).toMatch(/different backup key/);
    expectNothingRestored(t);
    const missing = cli([archive], t.fast, t.slow);
    expect(missing.status).not.toBe(0);
    expect(missing.all).toContain('NGDPBASE_BACKUP_KEY');
    expectNothingRestored(t);
  }, 60000);

  test('refuses a corrupt archive or a corrupt or missing companion', async () => {
    const t = target();
    const corrupt = path.join(root, 'corrupt.tar');
    fs.writeFileSync(corrupt, Buffer.alloc(2048, 7));
    expect(cli([corrupt], t.fast, t.slow, key).status).not.toBe(0);
    expectNothingRestored(t);

    const dir = copyBackup(encrypted);
    const companion = fs.readdirSync(dir).find((n) => n.endsWith('.roles.tar.enc'));
    const file = path.join(dir, companion);
    const bytes = fs.readFileSync(file);
    bytes[bytes.length - 1] ^= 0xff;
    fs.writeFileSync(file, bytes);
    const r = cli([path.join(dir, documentIn(dir))], t.fast, t.slow, key);
    expect(r.status).not.toBe(0);
    expectNothingRestored(t);

    fs.rmSync(file);
    expect(cli([path.join(dir, documentIn(dir))], t.fast, t.slow, key).status).not.toBe(0);
    expectNothingRestored(t);
  }, 60000);

  test('refuses unsafe archive entries, companion names and inner paths', async () => {
    const t = target();
    for (const [name, type] of [
      ['../escaped.json', '0'],
      ['/tmp/ngdpbase-escaped.json', '0'],
      ['link', '2']
    ]) {
      const archive = path.join(root, 'hostile-' + ++sequence + '.tar');
      fs.writeFileSync(archive, hostileTar(name, type));
      const r = cli([archive], t.fast, t.slow, key);
      expect(r.status, r.all).not.toBe(0);
      expect(r.all).toMatch(/unsafe/i);
      expectNothingRestored(t);
    }

    const named = copyBackup(encrypted);
    await changeDocument(named, (doc) => {
      doc.managers.RoleManager.data = findAndChange(doc.managers.RoleManager.data);
    });
    let r = cli([path.join(named, documentIn(named))], t.fast, t.slow, key);
    expect(r.status).not.toBe(0);
    expect(r.all).toMatch(/unsafe/i);
    expectNothingRestored(t);

    const inner = copyBackup(plain);
    const companion = fs.readdirSync(inner).find((n) => n.endsWith('.roles.tar'));
    fs.writeFileSync(path.join(inner, companion), hostileTar('../escape.json'));
    r = cli([path.join(inner, documentIn(inner))], t.fast, t.slow);
    expect(r.status).not.toBe(0);
    expect(r.all).toMatch(/unsafe/i);
    expectNothingRestored(t);
  }, 60000);

  function findAndChange(value: any): any {
    if (value && typeof value === 'object') {
      if (typeof value.archive === 'string') value.archive = '../outside.tar.enc';
      else for (const child of Object.values(value)) findAndChange(child);
    }
    return value;
  }

  test('leaves no partial site when staging fails, and keeps an existing site as it was', async () => {
    const dir = copyBackup(encrypted);
    await changeDocument(dir, (doc) => {
      doc.managers.UserManager.providerBackup = { users: 'not a user store' };
    });
    const t = target();
    const r = cli([path.join(dir, documentIn(dir))], t.fast, t.slow, key);
    expect(r.status, r.all).not.toBe(0);
    expectNothingRestored(t);

    fs.mkdirSync(path.join(t.fast, 'users'), { recursive: true });
    fs.writeFileSync(path.join(t.fast, 'users', 'users.json'), JSON.stringify({ bob: { username: 'bob' } }));
    const before = fs.readFileSync(path.join(t.fast, 'users', 'users.json'), 'utf8');
    const existing = cli([path.join(dir, documentIn(dir))], t.fast, t.slow, key);
    expect(existing.status).not.toBe(0);
    expect(fs.readFileSync(path.join(t.fast, 'users', 'users.json'), 'utf8')).toBe(before);
    expect(fs.existsSync(path.join(t.fast, 'site-restore.json'))).toBe(false);
  }, 60000);

  test('refuses a storage target that is not a directory or is the filesystem root', () => {
    const t = target();
    fs.mkdirSync(path.dirname(t.fast), { recursive: true });
    fs.writeFileSync(t.fast, 'a file');
    const doc = path.join(plain, documentIn(plain));
    expect(cli([doc], t.fast, t.slow).status).not.toBe(0);
    expect(cli([doc], '/', t.slow).status).not.toBe(0);
    expect(fs.readFileSync(t.fast, 'utf8')).toBe('a file');
  }, 60000);

  test('applies the staged restore at the next start and keeps the restored backup key', () => {
    const t = target();
    const r = cli([path.join(encrypted, documentIn(encrypted))], t.fast, t.slow, key);
    expect(r.status, r.all).toBe(0);
    const url = (name: string): string => JSON.stringify(pathToFileURL(path.join(REPO, 'src', name)).href);
    const code = ['await import(' + url('bootstrap-env.ts') + ');', 'const { default: WikiEngine } = await import(' + url('WikiEngine.ts') + ');', 'const engine = new WikiEngine();', 'await engine.initialize();', 'await engine.initializeAddons();', 'await engine.shutdown();', 'process.exit(0);'].join('\n');
    const boot = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      cwd: REPO,
      env: { ...hostEnv(t.fast, t.slow), NGDPBASE_SYSTEM_USER: 'system' },
      encoding: 'utf8',
      timeout: 60000
    });
    expect(boot.status, (boot.stdout ?? '').slice(-3000) + (boot.stderr ?? '').slice(-3000)).toBe(0);
    expect(fs.readFileSync(path.join(t.slow, 'pages', 'restored-page.md'), 'utf8')).toContain('Restored page content');
    expect(JSON.parse(fs.readFileSync(path.join(t.fast, 'users', 'users.json'), 'utf8'))).toHaveProperty('alice');
    expect(dotenv.parse(fs.readFileSync(path.join(t.fast, '.env'))).NGDPBASE_BACKUP_KEY).toBe(key);
  }, 60000);

  test('restores an unencrypted backup onto a stopped site that already has data, keeping a safety backup', () => {
    const t = target();
    fs.mkdirSync(t.fast, { recursive: true });
    fs.mkdirSync(path.join(t.slow, 'pages'), { recursive: true });
    fs.writeFileSync(path.join(t.slow, 'pages', 'old.md'), 'old page');
    const r = cli([path.join(plain, documentIn(plain))], t.fast, t.slow);
    expect(r.status, r.all).toBe(0);
    const manifest = JSON.parse(fs.readFileSync(path.join(t.fast, 'site-restore.json'), 'utf8'));
    expect(manifest.safetyBackup).toBeTruthy();
    expect(fs.existsSync(path.join(t.slow, 'backups', manifest.safetyBackup))).toBe(true);
    expect(fs.readFileSync(path.join(t.slow, 'pages', 'old.md'), 'utf8')).toBe('old page');
  }, 60000);
});
