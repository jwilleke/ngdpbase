/**
 * #3401 (Slice 3 of #3398) — a staged site restore onto a fresh install:
 * vault and shared-folder attachments, enabling SQLite, the database key,
 * add-ons that are not installed, and environment variables that override
 * restored values. An existing site keeps its own database key.
 */
vi.unmock('../../providers/SqliteDatabaseProvider');
vi.unmock('../../providers/BasicAttachmentProvider');
vi.unmock('../../providers/VersioningFileProvider');
vi.unmock('../../providers/FileSystemProvider');

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3-multiple-ciphers';
import dotenv from 'dotenv';
import BackupManager from '../BackupManager';
import DatabaseManager, { BACKUP_KEY_ENV, DATABASE_KEY_ENV } from '../DatabaseManager';
import AttachmentManager from '../AttachmentManager';
import PageManager from '../PageManager';
import BaseManager, { type BackupData, type ManagerRestoreOptions } from '../BaseManager';
import { applyInstanceEnvAtStart, applyStagedCustomConfigAtStart, envOverrides, recordEnvOverridesAtStart } from '../../utils/instanceEnvBackup';
import { setAmbientEnvNames } from '../../utils/ambientEnv';
import { readSiteRestore } from '../../utils/siteRestore';
import { writeTreeArchive } from '../../utils/treeArchive';
import { sealBytes } from '../../utils/privateStoreCrypto';

const CTX = { username: 'admin', roles: ['admin'], isAuthenticated: true, ipAddress: '203.0.113.7' };
const OVERRIDE = 'NGDPBASE_TEST_FRESH_RESTORE_VALUE';

type Db = InstanceType<typeof Database>;

interface Host {
  name: string;
  fast: string;
  slow: string;
  pages: string;
  backups: string;
  addons: string;
  manifest: string;
  config: string;
  env: Record<string, string | undefined>;
  declareDatabases: boolean;
  defaults: Record<string, unknown>;
}

interface Site {
  host: Host;
  backup: BackupManager;
  database: DatabaseManager;
  managers: Record<string, any>;
}

/** The custom settings file, staged as ConfigurationManager stages it. */
class Settings extends BaseManager {
  constructor(engine: any, private host: Host) { super(engine); }
  override restoreIsStaged(): boolean { return true; }
  override async backup(): Promise<BackupData> {
    const customConfig = fs.existsSync(this.host.config) ? JSON.parse(fs.readFileSync(this.host.config, 'utf8')) : {};
    return { managerName: 'ConfigurationManager', timestamp: new Date().toISOString(), customConfig } as BackupData;
  }
  override async restore(data: BackupData, options?: ManagerRestoreOptions): Promise<void> {
    const staged = options!.siteRestore!.stagedPathFor(this.host.config);
    fs.mkdirSync(path.dirname(staged), { recursive: true });
    fs.writeFileSync(staged, JSON.stringify((data as unknown as { customConfig?: unknown }).customConfig ?? {}));
    options!.siteRestore!.record([{ live: this.host.config, staged }]);
  }
}

describe('staged site restore onto a fresh install (#3401)', () => {
  let root: string;
  let sites: Site[];
  let notifications: Array<{ level: string; title: string; message: string }>;
  let backupKey: string;
  let dbKey: string;
  const savedEnv = { ...process.env };

  function host(name: string, defaults: Record<string, unknown> = {}): Host {
    const base = path.join(root, name);
    const fast = path.join(base, 'fast');
    const slow = path.join(base, 'slow');
    const h: Host = {
      name, fast, slow,
      pages: path.join(slow, 'pages'),
      backups: path.join(slow, 'backups'),
      addons: path.join(base, 'addons'),
      manifest: path.join(fast, 'site-restore.json'),
      config: path.join(fast, 'config', 'app-custom-config.json'),
      env: {},
      declareDatabases: false,
      defaults
    };
    for (const d of [h.fast, h.slow, h.pages, h.backups, h.addons]) fs.mkdirSync(d, { recursive: true });
    return h;
  }

  const write = (file: string, content: string | Buffer): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  const json = (file: string): Record<string, any> => JSON.parse(fs.readFileSync(file, 'utf8'));

  function activate(h: Host): void {
    for (const name of [DATABASE_KEY_ENV, OVERRIDE, 'SLOW_STORAGE']) delete process.env[name];
    process.env[BACKUP_KEY_ENV] = backupKey;
    process.env.SLOW_STORAGE = h.slow;
    const file = path.join(h.fast, '.env');
    const fromFile = fs.existsSync(file) ? dotenv.parse(fs.readFileSync(file, 'utf8')) : {};
    for (const [k, v] of Object.entries(fromFile)) if (v !== undefined) process.env[k] = v;
    for (const [k, v] of Object.entries(h.env)) if (v !== undefined) process.env[k] = v;
    process.env[BACKUP_KEY_ENV] = backupKey;
  }

  async function start(h: Host): Promise<Site> {
    activate(h);
    const restored = applyInstanceEnvAtStart(h.fast, h.manifest);
    if (restored?.applied) {
      activate(h);
      const ambient = new Set(Object.keys(h.env));
      const overrides = envOverrides(restored.applied.after, process.env, ambient);
      if (overrides.length > 0) recordEnvOverridesAtStart(h.manifest, overrides);
    }
    applyStagedCustomConfigAtStart(h.config, h.manifest);
    setAmbientEnvNames(Object.keys(h.env));

    const custom = fs.existsSync(h.config) ? json(h.config) : {};
    const props: Record<string, unknown> = {
      'ngdpbase.backup.max-backups': 20,
      'ngdpbase.attachment.maxsize': 10485760,
      'ngdpbase.attachment.allowedtypes': '',
      'ngdpbase.managers.addons-manager.enabled': true,
      'ngdpbase.managers.addons-manager.addons-path': h.addons,
      'ngdpbase.addons': {},
      'ngdpbase.version': '99.0.0',
      'ngdpbase.page.enabled': true,
      'ngdpbase.page.provider': 'versioningfileprovider',
      'ngdpbase.page.provider.filesystem.storagedir': h.pages,
      'ngdpbase.page.provider.filesystem.requiredpagesdir': path.join(root, 'required-pages'),
      'ngdpbase.page.provider.versioning.indexfile': path.join(h.fast, 'page-index.json'),
      'ngdpbase.database.file': path.join(h.fast, 'ngdpbase.db'),
      ...h.defaults,
      ...custom
    };
    const resolved: Record<string, string> = {
      'ngdpbase.attachment.provider.basic.storagedir': path.join(h.slow, 'attachments'),
      'ngdpbase.attachment.metadatafile': path.join(h.slow, 'attachments', 'attachment-metadata.json'),
      'ngdpbase.page.provider.filesystem.storagedir': h.pages,
      'ngdpbase.page.provider.filesystem.requiredpagesdir': path.join(root, 'required-pages'),
      'ngdpbase.page.provider.versioning.indexfile': path.join(h.fast, 'page-index.json'),
      'ngdpbase.backup.directory': h.backups,
      'ngdpbase.database.file': path.join(h.fast, 'ngdpbase.db'),
      'ngdpbase.backup.restore-manifest': h.manifest
    };
    const declarations = h.declareDatabases
      ? [{ owner: 'ledger', ledgerTable: 'ledger_schema_migrations', encrypt: 'required', declaredBy: 'ledger', enabled: true }]
      : [];
    const configManager = {
      getProperty: (key: string, def: unknown) => (key in props ? props[key] : def),
      getAllProperties: () => props,
      getResolvedDataPath: (key: string, def: string) => resolved[key] ?? path.join(h.fast, path.basename(def)),
      resolveDataPath: (name: string) => path.join(h.fast, name),
      resolveTypedPath: (value: string) => value.replace(/^\$\{FAST_STORAGE\}/, h.fast).replace(/^\$\{SLOW_STORAGE\}/, h.slow),
      getInstanceDataFolder: () => h.fast,
      getCustomConfigPath: () => h.config,
      getAddonDatabaseDeclarations: () => declarations,
      getAddonDeclaredDefaults: () => ({}),
      getCustomProperty: () => null,
      setRuntimeProperty: () => undefined,
      setProperty: async () => undefined
    };
    const managers: Record<string, any> = {};
    const order: string[] = [];
    const engine = {
      getManager: (n: string) => managers[n] ?? null,
      blockConfiguration: () => undefined,
      getRegisteredManagers: () => order
    };
    managers.ConfigurationManager = configManager;
    managers.NotificationManager = {
      notifyAdmins: async (n: { level: string; title: string; message: string }) => { notifications.push(n); return 'id'; },
      getAllNotifications: () => notifications
    };
    managers.AuditManager = { logAuditEvent: async () => 'evt', flushAuditQueue: async () => undefined };
    const register = async (name: string, m: any): Promise<void> => {
      managers[name] = m;
      order.push(name);
      await m.initialize();
    };

    const settings = new Settings(engine, h);
    // Restore settings through a wrapper while keeping the configuration reads.
    const configuration = Object.assign(configManager, {
      backup: () => settings.backup(),
      restore: (data: BackupData, options?: ManagerRestoreOptions) => settings.restore(data, options),
      restoreIsStaged: () => true
    });
    managers.ConfigurationManager = configuration;
    order.push('ConfigurationManager');

    const database = new DatabaseManager(engine);
    await register('DatabaseManager', database);
    await register('PageManager', new PageManager(engine));
    await register('AttachmentManager', new AttachmentManager(engine));
    const backup = new BackupManager(engine);
    await register('BackupManager', backup);
    const { default: AddonsManager } = await import('../AddonsManager');
    await register('AddonsManager', new AddonsManager(engine));
    await backup.reportRestoreAtBoot();
    const site = { host: h, backup, database, managers };
    sites.push(site);
    return site;
  }

  async function stop(site: Site): Promise<void> {
    sites = sites.filter((s) => s !== site);
    for (const m of Object.values(site.managers)) {
      if (typeof m?.shutdown === 'function') {
        try { await m.shutdown(); } catch { /* test shutdown */ }
      }
    }
  }

  function installLedger(h: Host): void {
    const dir = path.join(h.addons, 'ledger');
    write(path.join(dir, 'package.json'), JSON.stringify({ name: 'ledger', version: '1.0.0' }));
    write(path.join(dir, 'index.js'), `
module.exports = {
  name: 'ledger',
  version: '1.0.0',
  backupFolders: () => [{ part: 'ledger-extra', folder: ${JSON.stringify(path.join(h.slow, 'ledger-extra'))} }],
  register: () => undefined
};
`);
  }

  let sealed: Buffer;

  /** Back up a populated source site and copy the backup files to the target. */
  async function sourceBackup(target: Host, options: { encrypted?: boolean } = {}): Promise<string> {
    const s = host('source-' + randomUUID(), {
      'ngdpbase.database.provider': 'sqlite',
      'ngdpbase.addons.ledger.enabled': true,
      'ngdpbase.addons.ledger.dataPath': ''
    });
    s.declareDatabases = true;
    installLedger(s);
    const encrypted = options.encrypted !== false;
    write(path.join(s.fast, '.env'), (encrypted ? DATABASE_KEY_ENV + '=' + dbKey + '\n' : '') + OVERRIDE + '=from-backup\n');
    write(path.join(s.pages, 'vaults', 'alice', 'health', 'store.json'), JSON.stringify({ kind: 'vault', encrypt: true }));
    sealed = sealBytes(randomBytes(32), Buffer.from('sealed attachment'));
    write(path.join(s.pages, 'vaults', 'alice', 'health', 'attachments', 'scan.pdf'), sealed);
    write(path.join(s.pages, 'vaults', 'shared-folders', 'board', 'store.json'), JSON.stringify({ kind: 'vault', encrypt: false }));
    write(path.join(s.pages, 'vaults', 'shared-folders', 'board', 'attachments', 'minutes.txt'), 'shared minutes');
    write(path.join(s.pages, 'vaults', 'shared-folders', 'board', 'files-index.json'), '{}');
    write(path.join(s.fast, 'ledger', 'books.json'), '{"books":1}');
    write(path.join(s.slow, 'ledger-extra', 'receipt.txt'), 'receipt');

    const site = await start(s);
    site.database.getHandle<Db>().exec("CREATE TABLE app_notes (body TEXT); INSERT INTO app_notes VALUES ('restored row');");
    if (encrypted) {
      site.database.openAddonDatabase<Db>('ledger', {
        migrations: [{ id: '20261018090000', description: 'ledger', up: (db: any) => db.exec('CREATE TABLE ledger_entries (id INTEGER)') }],
        ledgerTable: 'ledger_schema_migrations'
      });
    }
    const file = path.basename(await site.backup.createBackup(CTX));
    await stop(site);
    fs.cpSync(s.backups, target.backups, { recursive: true });
    activate(s);
    return file;
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdpbase-3401-'));
    sites = [];
    notifications = [];
    backupKey = randomBytes(32).toString('base64');
    dbKey = randomBytes(32).toString('base64');
    fs.mkdirSync(path.join(root, 'required-pages'));
  });

  afterEach(async () => {
    for (const s of [...sites]) await stop(s);
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
    setAmbientEnvNames([]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('stages vault and shared-folder attachments for folders that do not exist, and applies them after the pages', async () => {
    const t = host('target');
    const file = await sourceBackup(t);
    const site = await start(t);
    expect(fs.existsSync(path.join(t.pages, 'vaults'))).toBe(false);

    await site.backup.restoreFromFile(CTX, file);
    expect(fs.existsSync(path.join(t.pages, 'vaults', 'alice', 'health', 'attachments.staged', 'scan.pdf'))).toBe(true);
    expect(fs.existsSync(path.join(t.pages, 'vaults', 'alice', 'health', 'attachments'))).toBe(false);
    await stop(site);

    await start(t);
    expect(fs.readFileSync(path.join(t.pages, 'vaults', 'alice', 'health', 'attachments', 'scan.pdf'))).toEqual(sealed);
    expect(fs.readFileSync(path.join(t.pages, 'vaults', 'shared-folders', 'board', 'attachments', 'minutes.txt'), 'utf8')).toBe('shared minutes');
    expect(fs.readFileSync(path.join(t.pages, 'vaults', 'shared-folders', 'board', 'files-index.json'), 'utf8')).toBe('{}');
    expect(fs.existsSync(path.join(t.pages, 'vaults', 'alice', 'health', 'store.json'))).toBe(true);
  });

  test('a cancelled restore removes the empty vault folders it made, and plaintext never goes into a restored sealed vault', async () => {
    const t = host('target');
    const file = await sourceBackup(t);
    const site = await start(t);
    await site.backup.restoreFromFile(CTX, file);
    await site.backup.cancelStagedSiteRestore(CTX);
    expect(fs.existsSync(path.join(t.pages, 'vaults'))).toBe(false);

    const archive = fs.readdirSync(t.backups).filter((n) => n.includes('.vault-attachments.'))[0];
    fs.rmSync(path.join(t.backups, archive));
    const work = path.join(root, 'tampered');
    write(path.join(work, 'vaults', 'alice', 'health', 'attachments', 'scan.pdf'), 'plain text');
    await writeTreeArchive(path.join(t.backups, archive), work, { entries: ['vaults'], backupKey });
    await expect(site.backup.restoreFromFile(CTX, file)).rejects.toThrow(/must be sealed/);
    expect(fs.existsSync(t.manifest)).toBe(false);
    expect(fs.existsSync(path.join(t.pages, 'vaults'))).toBe(false);
  });

  test('enables SQLite and restores the database key when the fresh site has neither', async () => {
    const t = host('target');
    const file = await sourceBackup(t);
    const site = await start(t);
    expect(site.database.isEnabled()).toBe(false);

    await site.backup.restoreFromFile(CTX, file);
    expect(fs.existsSync(t.config)).toBe(false);
    expect(json(t.config + '.staged')['ngdpbase.database.provider']).toBe('sqlite');
    expect(fs.existsSync(path.join(t.fast, 'ngdpbase.db'))).toBe(false);
    await stop(site);

    const restarted = await start(t);
    expect(restarted.database.isEnabled()).toBe(true);
    expect(restarted.database.isEncrypted()).toBe(true);
    expect(process.env[DATABASE_KEY_ENV]).toBe(dbKey);
    expect(restarted.database.getHandle<Db>().prepare('SELECT body FROM app_notes').get()).toEqual({ body: 'restored row' });
  });

  test('a databases-only restore also enables SQLite and takes the database key, leaving other settings alone', async () => {
    const t = host('target');
    const file = await sourceBackup(t);
    write(t.config, JSON.stringify({ 'ngdpbase.application-name': 'Fresh' }));
    const site = await start(t);
    await site.backup.restoreFromFile(CTX, file, { managerFilter: ['DatabaseManager'] });
    await stop(site);

    const restarted = await start(t);
    expect(restarted.database.isEncrypted()).toBe(true);
    expect(json(t.config)).toEqual({ 'ngdpbase.application-name': 'Fresh', 'ngdpbase.database.provider': 'sqlite' });
    expect(dotenv.parse(fs.readFileSync(path.join(t.fast, '.env'), 'utf8'))[OVERRIDE]).toBeUndefined();
  });

  test('an unencrypted backup stays unencrypted on a fresh site without a key', async () => {
    const t = host('target');
    const file = await sourceBackup(t, { encrypted: false });
    const site = await start(t);
    await site.backup.restoreFromFile(CTX, file);
    await stop(site);
    const restarted = await start(t);
    expect(restarted.database.isEnabled()).toBe(true);
    expect(restarted.database.isEncrypted()).toBe(false);
    expect(process.env[DATABASE_KEY_ENV]).toBeFalsy();
  });

  test('an existing site keeps its own database key', async () => {
    const own = randomBytes(32).toString('base64');
    const t = host('target', { 'ngdpbase.database.provider': 'sqlite' });
    const file = await sourceBackup(t);
    write(path.join(t.fast, '.env'), DATABASE_KEY_ENV + '=' + own + '\n');
    const site = await start(t);
    await site.backup.restoreFromFile(CTX, file);
    expect(readSiteRestore(t.manifest)?.restoreDatabaseKey).toBeUndefined();
    await stop(site);

    const restarted = await start(t);
    expect(process.env[DATABASE_KEY_ENV]).toBe(own);
    expect(restarted.database.getHandle<Db>().prepare('SELECT body FROM app_notes').get()).toEqual({ body: 'restored row' });
  });

  test('restores files, databases and the enabled list of add-ons that are not installed, and reports them', async () => {
    const t = host('target');
    const file = await sourceBackup(t);
    const site = await start(t);
    await site.backup.restoreFromFile(CTX, file, { managerFilter: ['PageManager', 'DatabaseManager'], includeUnloadedAddons: true });
    expect(fs.existsSync(path.join(t.fast, 'ledger'))).toBe(false);
    expect(notifications.map((n) => n.message).join('\n')).toContain('ledger');
    await stop(site);

    notifications = [];
    await start(t);
    expect(fs.readFileSync(path.join(t.fast, 'ledger', 'books.json'), 'utf8')).toBe('{"books":1}');
    expect(fs.readFileSync(path.join(t.slow, 'ledger-extra', 'receipt.txt'), 'utf8')).toBe('receipt');
    expect(fs.existsSync(path.join(t.fast, 'ledger.db'))).toBe(true);
    expect(json(t.config)['ngdpbase.addons.ledger.enabled']).toBe(true);
    const notice = notifications.find((n) => n.title === 'Restored add-ons still need to be installed');
    expect(notice?.message).toContain('ledger');

    // Installing it later finds the data where the add-on reads it.
    for (const s of [...sites]) await stop(s);
    t.declareDatabases = true;
    installLedger(t);
    const installed = await start(t);
    expect(installed.managers.AddonsManager.addonRestoreInfo('ledger')).toMatchObject({ installed: true, loaded: true });
  });

  test('refuses an add-on location from the backup that leaves the storage folders', async () => {
    const t = host('target');
    const file = await sourceBackup(t);
    const site = await start(t);
    const { readBackupDocument } = await import('../../utils/backupDocument');
    const { encryptBuffer } = await import('../../utils/backupCrypto');
    const { gzipSync } = await import('node:zlib');
    const full = path.join(t.backups, file);
    const doc: any = await readBackupDocument(fs.readFileSync(full), backupKey, file);
    doc.addonLocations['addon:ledger']['ledger-extra'].relative = '../outside';
    fs.writeFileSync(full, await encryptBuffer(gzipSync(Buffer.from(JSON.stringify(doc))), backupKey));
    await expect(site.backup.restoreFromFile(CTX, file)).rejects.toThrow(/outside its storage/);
    expect(fs.existsSync(t.manifest)).toBe(false);
  });

  test('reports environment variables of the new host that override restored values, by name only', async () => {
    const t = host('target');
    const file = await sourceBackup(t);
    const ambient = randomUUID();
    t.env[OVERRIDE] = ambient;
    const site = await start(t);
    await site.backup.restoreFromFile(CTX, file);
    const staged = notifications.find((n) => n.title === 'A site restore is staged');
    expect(staged?.message).toContain(OVERRIDE + ' (process environment)');
    await stop(site);

    notifications = [];
    await start(t);
    const notice = notifications.find((n) => n.title === 'This host overrides restored environment settings');
    expect(notice?.message).toContain(OVERRIDE);
    expect(JSON.stringify(notifications)).not.toContain(ambient);
  });

  test('names overrides from the process environment and the root .env, and ignores equal values', () => {
    const restored = 'A=one\nB=two\nC=three\nD=four\n';
    expect(envOverrides(restored, { A: 'x', B: 'y', C: 'three', D: 'other' }, new Set(['A', 'B', 'C']), { B: 'y' }))
      .toEqual(['A (process environment)', 'B (root .env)']);
  });
});
