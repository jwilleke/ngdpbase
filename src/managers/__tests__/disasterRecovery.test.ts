/**
 * #3404 — final acceptance test for disaster recovery (#3398):
 * an encrypted backup of a populated site is restored onto a fresh install
 * with different storage paths, using only the backup and the backup key.
 */
 
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { create } from 'tar';
import { encryptBuffer, isEncryptedBackup } from '../../utils/backupCrypto';
import { readBackupDocument } from '../../utils/backupDocument';
import { openBytes } from '../../utils/privateStoreCrypto';

const REPO = process.cwd();
const HELPER = path.join(REPO, 'src', 'managers', '__tests__', '__fixtures__', 'disasterRecovery.helper.ts');
const DOC = /\.json(\.gz)?(\.enc)?$/;
const ATTACHMENT = 'a'.repeat(64);
const ATTACHMENT_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x10, 0x20]);
const FILE_ID = '11111111-2222-4333-8444-555555555555';
const PUBLIC_FILE = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]);
const VAULT_PAGE = path.join('vaults', 'dradmin', 'private', 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.md');
const VAULT_FILE = path.join('vaults', 'dradmin', 'private', 'attachments', 'scan.pdf');

function write(file: string, data: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}
const json = (file: string): any => JSON.parse(fs.readFileSync(file, 'utf8'));
const filesUnder = (dir: string): string[] => (fs.existsSync(dir) ? (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => fs.lstatSync(path.join(dir, f)).isFile()) : []);

describe('disaster recovery acceptance (#3404)', () => {
  let root: string;
  let key: string;
  let dbKey: string;
  let transferred: string;
  let archive: string;
  let sequence = 0;
  let vaultPage: Buffer;
  let vaultFile: Buffer;
  let history: Record<string, string>;

  type Host = { fast: string; slow: string };
  const target = (): Host => {
    const base = path.join(root, 'new-host-' + ++sequence);
    return { fast: path.join(base, 'fast-volume'), slow: path.join(base, 'other', 'slow-volume') };
  };
  const restore = (input: string, h: Host, backupKey = key) => run([path.join(REPO, 'src', 'restore.ts')], h, backupKey, input);
  function run(args: string[], h: Host, backupKey?: string, input?: string, mode?: string) {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      NODE_ENV: 'test',
      FAST_STORAGE: h.fast,
      SLOW_STORAGE: h.slow,
      PUID: String(process.getuid?.() ?? 1000),
      PGID: String(process.getgid?.() ?? 1000),
      NGDPBASE_SYSTEM_USER: 'system',
      DR_ROOT: root
    };
    if (backupKey !== undefined) env.NGDPBASE_BACKUP_KEY = backupKey;
    if (mode !== undefined) env.DR_MODE = mode;
    const r = spawnSync(process.execPath, ['--import', 'tsx', ...args, ...(input ? [input] : [])], {
      cwd: REPO,
      env,
      encoding: 'utf8',
      timeout: 90000
    });
    return { status: r.status, all: (r.stdout ?? '') + (r.stderr ?? '') + (r.error ? String(r.error) : '') };
  }
  const boot = (mode: string, h: Host, backupKey?: string) => run([HELPER], h, backupKey, undefined, mode);
  const documentIn = (dir: string): string => fs.readdirSync(dir).find((n) => DOC.test(n));
  const read = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');

  beforeAll(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-3404-')));
    key = randomBytes(32).toString('base64');
    dbKey = randomBytes(32).toString('base64');
    const source = { fast: path.join(root, 'old-host', 'data'), slow: path.join(root, 'old-host', 'content') };
    const pages = path.join(source.slow, 'pages');
    fs.mkdirSync(pages, { recursive: true });

    write(
      path.join(source.fast, 'config', 'app-custom-config.json'),
      JSON.stringify({
        'ngdpbase.application-name': 'Recovered site',
        'ngdpbase.application.base-url': 'https://wiki.example.com',
        'ngdpbase.page.provider': 'versioningfileprovider',
        'ngdpbase.page.provider.default': 'versioningfileprovider',
        'ngdpbase.page.provider.filesystem.requiredpagesdir': '__SLOW__/required-pages'.replace('__SLOW__', '$' + '{SLOW_STORAGE}'),
        'ngdpbase.database.provider': 'sqlite',
        'ngdpbase.addons.forms.enabled': true
      })
    );
    write(path.join(source.fast, '.env'), 'NGDPBASE_DATABASE_KEY=' + dbKey + '\n');
    write(path.join(source.slow, 'required-pages', 'RecoveryRequired.md'), ['---', 'title: RecoveryRequired', 'uuid: 33333333-4444-4555-8666-777777777777', 'slug: recoveryrequired', 'system-category: documentation', 'author: system', '---', 'Required page content', ''].join('\n'));
    write(path.join(pages, FILE_ID + '.file'), JSON.stringify({ id: FILE_ID, name: 'report.pdf' }));
    write(path.join(pages, FILE_ID + '.bin'), PUBLIC_FILE);

    const shared = path.join(pages, 'vaults', 'shared-folders', 'board');
    write(path.join(shared, 'store.json'), JSON.stringify({ kind: 'vault', encrypt: false }));
    write(path.join(shared, 'attachments', 'minutes.txt'), 'shared minutes');
    write(path.join(shared, 'files-index.json'), '{}');

    const pool = path.join(source.slow, 'attachments');
    write(path.join(pool, ATTACHMENT + '.png'), ATTACHMENT_BYTES);
    write(
      path.join(pool, 'attachment-metadata.json'),
      JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'ItemList',
        name: 'ngdpbase Attachments',
        description: '',
        attachments: [
          {
            '@context': 'https://schema.org',
            '@type': 'CreativeWork',
            identifier: ATTACHMENT,
            name: 'logo.png',
            dateCreated: '2026-10-01T00:00:00Z',
            dateModified: '2026-10-01T00:00:00Z',
            encodingFormat: 'image/png',
            contentSize: ATTACHMENT_BYTES.length,
            mentions: [],
            storageLocation: path.join(pool, ATTACHMENT + '.png')
          }
        ]
      })
    );
    write(path.join(source.fast, 'forms', 'definitions', 'contact.json'), JSON.stringify({ id: 'contact', title: 'Contact form', fields: [{ name: 'name', type: 'text', label: 'Name', required: true }] }));

    const started = boot('source', source, key);
    expect(started.status, started.all.slice(-6000)).toBe(0);
    const result = json(path.join(root, 'source-result.json'));
    expect(result.sourcePasskey).toBe(true);
    vaultPage = fs.readFileSync(path.join(pages, VAULT_PAGE));
    vaultFile = fs.readFileSync(path.join(pages, VAULT_FILE));
    history = {};
    for (const dir of ['versions', 'deleted']) {
      for (const f of filesUnder(path.join(pages, dir))) {
        history[path.join(dir, f)] = fs.readFileSync(path.join(pages, dir, f)).toString('base64');
      }
    }

    transferred = path.join(root, 'transferred');
    fs.cpSync(path.dirname(result.backupFile), transferred, { recursive: true });
    archive = path.join(root, 'backup.tar');
    await create({ file: archive, cwd: transferred, portable: true }, fs.readdirSync(transferred));
    // The old host is gone: only the transferred backup and its key remain.
    fs.rmSync(path.join(root, 'old-host'), { recursive: true, force: true });
  }, 120000);

  afterAll(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  test('restores the whole site onto a fresh host and the restored admin can sign in with a password and a passkey', async () => {
    const backupFile = documentIn(transferred);
    expect(isEncryptedBackup(fs.readFileSync(path.join(transferred, backupFile)))).toBe(true);
    const backupDoc: any = await readBackupDocument(fs.readFileSync(path.join(transferred, backupFile)), key, backupFile);
    expect(JSON.stringify(backupDoc.managers.PageManager)).toContain('Required page content');
    const h = target();
    const r = restore(archive, h);
    expect(r.status, r.all.slice(-6000)).toBe(0);
    expect(r.all).not.toContain(key);
    // Nothing is live until the new host starts.
    expect(fs.existsSync(path.join(h.slow, 'pages', VAULT_PAGE))).toBe(false);

    const started = boot('target', h);
    expect(started.status, started.all.slice(-6000)).toBe(0);
    const out = json(path.join(root, 'target-result.json'));
    const pages = path.join(h.slow, 'pages');

    expect(out.page?.content).toContain('Second public revision');
    // The required-pages folder ships with the application and is read-only.
    // The site keeps its seeded and edited copies in the pages folder (#3405).
    expect(out.required?.content).toContain('Edited required page');
    expect(fs.existsSync(path.join(h.slow, 'required-pages', '33333333-4444-4555-8666-777777777777.md'))).toBe(false);
    expect(out.trash).toBeNull();
    expect(Object.keys(history).some((f) => f.startsWith('versions' + path.sep))).toBe(true);
    expect(Object.keys(history).some((f) => f.startsWith('deleted' + path.sep))).toBe(true);
    for (const [f, content] of Object.entries(history)) {
      expect(fs.readFileSync(path.join(pages, f)).toString('base64'), f).toBe(content);
    }

    expect(fs.readFileSync(path.join(pages, FILE_ID + '.bin'))).toEqual(PUBLIC_FILE);
    expect(fs.existsSync(path.join(pages, FILE_ID + '.file'))).toBe(true);
    expect(fs.readFileSync(path.join(pages, VAULT_PAGE))).toEqual(vaultPage);
    expect(openBytes(fs.readFileSync(path.join(root, 'vault-key')), vaultPage).toString('utf8')).toBe('sealed private page');
    expect(fs.readFileSync(path.join(pages, VAULT_FILE))).toEqual(vaultFile);
    expect(read(path.join(pages, 'vaults', 'shared-folders', 'board', 'attachments', 'minutes.txt'))).toBe('shared minutes');
    expect(out.attachment).toEqual(Array.from(ATTACHMENT_BYTES));

    expect(out.users).toEqual(expect.arrayContaining(['dradmin', 'drreader']));
    expect(out.adminRole).toBe(true);
    expect(out.password).toEqual({ success: true, username: 'dradmin' });
    expect(out.wrongPassword).toBe(false);
    expect(out.passkey).toEqual({ success: true, username: 'dradmin' });

    expect(out.config).toBe('Recovered site');
    expect(out.keywords).toMatchObject({ recovery: { label: 'Recovery keyword' } });
    expect(out.db).toEqual({ enabled: true, encrypted: true, rows: [{ body: 'restored database row' }] });
    expect(json(path.join(h.fast, 'forms', 'definitions', 'contact.json'))).toMatchObject({ title: 'Contact form' });
    expect(json(path.join(h.fast, 'config', 'app-custom-config.json'))['ngdpbase.addons.forms.enabled']).toBe(true);
    expect(read(path.join(h.fast, '.env'))).toContain('NGDPBASE_DATABASE_KEY=' + dbKey);
  }, 120000);

  test('a wrong backup key leaves the new host empty', () => {
    const h = target();
    const r = restore(archive, h, randomBytes(32).toString('base64'));
    expect(r.status, r.all.slice(-4000)).not.toBe(0);
    expect(fs.existsSync(h.fast)).toBe(false);
    expect(fs.existsSync(h.slow)).toBe(false);
  }, 60000);

  test('a page path outside the intended folder is refused before anything is restored', async () => {
    const copy = path.join(root, 'unsafe-' + ++sequence);
    fs.cpSync(transferred, copy, { recursive: true });
    const file = path.join(copy, documentIn(copy));
    const doc: any = await readBackupDocument(fs.readFileSync(file), key, path.basename(file));
    let changed = 0;
    const visit = (value: any): void => {
      if (!value || typeof value !== 'object' || changed) return;
      if (Array.isArray(value.pages) && value.pages.length > 0 && typeof value.pages[0]?.relativePath === 'string') {
        value.pages[0].relativePath = '../outside.md';
        changed++;
        return;
      }
      for (const child of Object.values(value)) visit(child);
    };
    visit(doc.managers.PageManager);
    expect(changed).toBe(1);
    fs.writeFileSync(file, await encryptBuffer(gzipSync(Buffer.from(JSON.stringify(doc))), key));

    const h = target();
    const r = restore(file, h);
    expect(r.status, r.all.slice(-4000)).not.toBe(0);
    expect(fs.existsSync(h.fast)).toBe(false);
    expect(fs.existsSync(h.slow)).toBe(false);
    expect(fs.existsSync(path.join(h.slow, 'outside.md'))).toBe(false);
  }, 60000);

  test('a restore interrupted while staging applies none of its parts at the next start', () => {
    const h = target();
    const r = restore(archive, h);
    expect(r.status, r.all.slice(-6000)).toBe(0);
    const manifestFile = path.join(h.fast, 'site-restore.json');
    const manifest = json(manifestFile);
    manifest.state = 'staging';
    fs.writeFileSync(manifestFile, JSON.stringify(manifest));

    const started = boot('interrupted', h);
    expect(started.status, started.all.slice(-6000)).toBe(0);

    expect(fs.existsSync(path.join(h.slow, 'pages', FILE_ID + '.bin'))).toBe(false);
    // Interrupted parts are set aside as *.staged.incomplete; none of them is live.
    const vaultFiles = filesUnder(path.join(h.slow, 'pages', 'vaults'));
    expect(vaultFiles.filter((f) => !f.split(path.sep).some((part) => part.endsWith('.staged.incomplete')))).toEqual([]);
    expect(read(path.join(h.fast, 'users', 'users.json'))).not.toContain('dradmin');
    expect(fs.existsSync(path.join(h.fast, 'forms', 'definitions', 'contact.json'))).toBe(false);
    expect(read(path.join(h.fast, 'config', 'app-custom-config.json'))).not.toContain('Recovered site');
  }, 120000);
});
