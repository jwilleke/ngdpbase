/**
 * Build check for `@jwilleke/ngdpbase-types` (#2725), run by
 * `scripts/build-types-package.ts`: from the built package alone, start
 * DatabaseManager and BackupManager over a temp folder and back up an add-on's
 * database. `createBackup` starts two worker threads by URL, so it fails with
 * `Cannot find module` when the package leaves them out.
 *
 * Usage: node scripts/types-package-backup-check.mjs <built lib folder> <temp folder>
 * Both are passed in; the temp folder is the caller's, and only it is written.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [lib, dir] = process.argv.slice(2);
if (!lib || !dir) throw new Error('usage: node types-package-backup-check.mjs <built lib folder> <temp folder>');
const load = (file) => import(pathToFileURL(path.join(lib, 'src', file)).href);

const { default: DatabaseManager, BACKUP_KEY_ENV, DATABASE_KEY_ENV } = await load('managers/DatabaseManager.js');
const { default: BackupManager } = await load('managers/BackupManager.js');
const Database = (await import('better-sqlite3-multiple-ciphers')).default;

process.env[DATABASE_KEY_ENV] = 'database-key-not-a-secret';
process.env[BACKUP_KEY_ENV] = 'backup-key-not-a-secret';

const data = path.join(dir, 'data');
const backups = path.join(dir, 'backups');
fs.mkdirSync(data, { recursive: true });
fs.mkdirSync(backups, { recursive: true });

const props = { 'ngdpbase.database.provider': 'sqlite', 'ngdpbase.database.file': path.join(data, 'ngdpbase.db'), 'ngdpbase.backup.max-backups': 10 };
const declarations = [{ owner: 'demo', ledgerTable: 'demo_schema_migrations', encrypt: 'optional', declaredBy: 'demo', enabled: true }];
const resolved = {
  'ngdpbase.backup.directory': backups,
  'ngdpbase.backup.restore-manifest': path.join(data, 'site-restore.json'),
  'ngdpbase.backup.health-file': path.join(data, 'backup-health.json')
};
const managers = {
  ConfigurationManager: {
    getProperty: (key, def) => (key in props ? props[key] : def),
    getResolvedDataPath: (key, def) => resolved[key] ?? (key === 'ngdpbase.database.file' ? props[key] : def),
    getAddonDatabaseDeclarations: () => declarations,
    getInstanceDataFolder: () => data,
    setProperty: async () => undefined
  },
  NotificationManager: { notifyAdmins: async () => 'id' },
  AuditManager: { logAuditEvent: async () => 'id', flushAuditQueue: async () => undefined }
};
const engine = {
  getManager: (name) => managers[name] ?? null,
  // Entered only when a database cannot be opened; this check wants that to throw.
  maintenance: { enter: (reason) => { throw new Error(`the site went into maintenance: ${reason}`); } },
  blockConfiguration: () => undefined,
  getRegisteredManagers: () => Object.keys(managers).filter((n) => !['ConfigurationManager', 'NotificationManager', 'AuditManager'].includes(n))
};

const database = new DatabaseManager(engine);
managers.DatabaseManager = database;
await database.initialize();
const demo = database.openAddonDatabase('demo', {
  ledgerTable: 'demo_schema_migrations',
  migrations: [{ id: '20261209090000', description: 'records', up: (db) => db.exec('CREATE TABLE demo_records (id INTEGER PRIMARY KEY, body TEXT NOT NULL)') }]
});
demo.prepare('INSERT INTO demo_records (body) VALUES (?)').run('in the backup');

const backup = new BackupManager(engine);
managers.BackupManager = backup;
await backup.initialize();
const ctx = { username: 'admin', roles: ['admin'], isAuthenticated: true, ipAddress: '203.0.113.7' };
const file = await backup.createBackup(ctx, { filename: '2026-12-09T00-00-00-000Z-ngdpbase-backup.json.gz' });

// The add-on's database is in the backup, and holds the row.
const addonCopy = fs.readdirSync(backups).find((f) => f.endsWith('.demo.db') || f.endsWith('.addon-demo.db'));
if (!file || !addonCopy) throw new Error(`the backup has no copy of the add-on database; found: ${fs.readdirSync(backups).join(', ')}`);
const copy = new Database(path.join(backups, addonCopy), { fileMustExist: true });
copy.pragma("cipher='sqlcipher'");
copy.pragma(`key='${process.env[DATABASE_KEY_ENV]}'`);
const rows = copy.prepare('SELECT body FROM demo_records').all();
copy.close();
if (rows.length !== 1 || rows[0].body !== 'in the backup') throw new Error(`the add-on database copy in the backup holds ${JSON.stringify(rows)}, expected the one row written`);

await backup.shutdown?.();
await database.shutdown?.();
console.log(`backup of an add-on database ok: ${path.basename(file)}, ${addonCopy}`);
