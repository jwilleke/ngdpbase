/**
 * @file src/restore.ts
 * @description Restore a site from a backup before the first start, or while
 * the site is stopped (#3402). Host access is the protection: no admin
 * account is needed.
 *
 *   NGDPBASE_BACKUP_KEY=... node dist/src/restore.js <backup.tar | backup document>
 *
 * The next start applies the staged restore.
 */
/* eslint-disable no-console -- a command-line tool prints its result to the operator */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import { applyStorageDefaults, instanceDataLocationRefusal, isSet, resolveInstanceDataFolder, STORAGE_ENV_NAMES } from './utils/instanceDataLocation.js';
import { setAmbientEnvNames } from './utils/ambientEnv.js';
import { BACKUP_KEY_ENV, currentBackupKey } from './utils/backupKey.js';

const USAGE = ['Usage: node dist/src/restore.js <backup.tar | backup-document>', '', 'Run from the application directory before the first start, or while the site is stopped.', 'Set NGDPBASE_BACKUP_KEY to the saved key of an encrypted backup; an unencrypted backup needs none.', 'The site is restored into FAST_STORAGE and SLOW_STORAGE at the next start.'].join('\n');

function readEnvFile(file: string): Record<string, string> {
  try {
    return dotenv.parse(fs.readFileSync(file));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
}

/** The same precedence as the server, without generating secrets or applying a restore. */
function loadEnvironment(): Set<string> {
  for (const name of STORAGE_ENV_NAMES) if (!isSet(process.env[name])) delete process.env[name];
  const ambient = new Set(Object.keys(process.env));
  setAmbientEnvNames(ambient);
  const root = readEnvFile(path.join(process.cwd(), '.env'));
  const dir = resolveInstanceDataFolder({
    FAST_STORAGE: isSet(process.env.FAST_STORAGE) ? process.env.FAST_STORAGE : root.FAST_STORAGE,
    INSTANCE_DATA_FOLDER: isSet(process.env.INSTANCE_DATA_FOLDER) ? process.env.INSTANCE_DATA_FOLDER : root.INSTANCE_DATA_FOLDER
  });
  if (dir) {
    for (const [name, value] of Object.entries(readEnvFile(path.join(dir, '.env')))) if (process.env[name] === undefined) process.env[name] = value;
  }
  for (const [name, value] of Object.entries(root)) if (process.env[name] === undefined) process.env[name] = value;
  const refusal = instanceDataLocationRefusal(process.env);
  if (refusal) throw new Error(refusal);
  applyStorageDefaults(process.env);
  return ambient;
}

function checkStorage(name: string, dir: string): void {
  if (dir === path.parse(dir).root) throw new Error('Unsafe ' + name + ': refusing to restore into the filesystem root');
  let current = dir;
  while (true) {
    const st = fs.lstatSync(current, { throwIfNoEntry: false });
    if (st) {
      let target = st;
      if (st.isSymbolicLink()) {
        try {
          target = fs.statSync(current);
        } catch {
          throw new Error('Unsafe ' + name + ': ' + current + ' is a broken symbolic link');
        }
      }
      if (!target.isDirectory()) throw new Error('Unsafe ' + name + ': ' + current + ' is not a directory');
      return;
    }
    current = path.dirname(current);
  }
}

/** A fresh storage folder: missing, empty, or holding only the backup being restored (and a volume's lost+found). */
function isFreshStorage(dir: string, input: string): boolean {
  if (!fs.existsSync(dir)) return true;
  const resolvedInput = path.resolve(input);
  const inputDir = path.dirname(resolvedInput);
  const isTar = resolvedInput.endsWith('.tar');
  const stem = path.basename(resolvedInput).replace(/\.json(\.gz)?(\.enc)?$/, '');
  const scan = (current: string): boolean => {
    for (const name of fs.readdirSync(current)) {
      const child = path.join(current, name);
      const st = fs.lstatSync(child);
      if (current === dir && name === 'lost+found' && st.isDirectory()) continue;
      if (st.isDirectory()) {
        if (!scan(child)) return false;
        continue;
      }
      if (child === resolvedInput) continue;
      if (!isTar && current === inputDir && name.startsWith(stem + '.') && (name.endsWith('.tar') || name.endsWith('.tar.enc') || name.endsWith('.db'))) continue;
      return false;
    }
    return true;
  };
  return scan(dir);
}

/** Remove what a failed restore created, keeping every path that was there before. */
function removeNewPaths(current: string, before: Set<string>): void {
  const st = fs.lstatSync(current, { throwIfNoEntry: false });
  if (!st) return;
  if (!before.has(current)) {
    fs.rmSync(current, { recursive: true, force: true });
    return;
  }
  if (st.isDirectory() || (st.isSymbolicLink() && fs.statSync(current, { throwIfNoEntry: false })?.isDirectory())) {
    for (const name of fs.readdirSync(current)) removeNewPaths(path.join(current, name), before);
  }
}

function snapshot(current: string, out: Set<string>, top = true): void {
  const st = fs.lstatSync(current, { throwIfNoEntry: false });
  if (!st) return;
  out.add(current);
  if (st.isDirectory() || (top && st.isSymbolicLink())) {
    for (const name of fs.readdirSync(current)) snapshot(path.join(current, name), out, false);
  }
}

function accountName(): string {
  try {
    return os.userInfo().username;
  } catch {
    return String(process.getuid?.() ?? 'operator');
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(USAGE);
    return;
  }
  if (args.length !== 1 || args[0].startsWith('-')) throw new Error(USAGE);

  const ambient = loadEnvironment();
  const fast = path.resolve(process.env.FAST_STORAGE as string);
  const slow = path.resolve(process.env.SLOW_STORAGE as string);
  checkStorage('FAST_STORAGE', fast);
  checkStorage('SLOW_STORAGE', slow);
  process.env.FAST_STORAGE = fast;
  process.env.SLOW_STORAGE = slow;
  if (!isSet(process.env.INSTANCE_DATA_FOLDER) || path.resolve(process.env.INSTANCE_DATA_FOLDER.trim()) === fast) process.env.INSTANCE_DATA_FOLDER = fast;

  const { siteRestoreFileAtBoot, envFileLine } = await import('./utils/instanceEnvBackup.js');
  const pending = path.resolve(siteRestoreFileAtBoot(fast));
  const refusePending = (): void => {
    if (fs.existsSync(pending)) throw new Error('A site restore is already staged (' + pending + '); start the site to apply it, or cancel it. Nothing was restored');
  };
  refusePending();

  const { openOfflineBackup } = await import('./utils/offlineBackup.js');
  const backup = await openOfflineBackup(args[0], fast, slow);
  let engine: import('./core/Engine.js').default | null = null;
  let backupManager: import('./managers/BackupManager.js').default | null = null;
  const roots = [...new Set([fast, slow])];
  let before: Set<string> | null = null;
  const freshRoots: string[] = [];
  const missingRoots = new Map<string, string>();
  const envFile = path.join(fast, '.env');
  let originalEnv: Buffer | null = null;
  let touched = false;
  let restored = false;

  try {
    for (const root of roots) if (isFreshStorage(root, args[0])) freshRoots.push(root);
    const fresh = freshRoots.length === roots.length;
    before = new Set<string>();
    for (const root of freshRoots) {
      snapshot(root, before);
      let top = root;
      while (!fs.existsSync(path.dirname(top)) && path.dirname(top) !== top) top = path.dirname(top);
      if (!fs.existsSync(root)) missingRoots.set(root, top);
    }
    originalEnv = fs.existsSync(envFile) ? fs.readFileSync(envFile) : null;

    const { becomeRunAsUser, runAsIdsFile } = await import('./utils/runAsUser.js');
    if (process.getuid?.() === 0 && backup.directory !== path.dirname(path.resolve(args[0]))) {
      // The scratch copy must stay readable after the process drops root.
      const uid = Number(process.env.PUID);
      const gid = Number(process.env.PGID);
      if (Number.isInteger(uid) && uid > 0 && Number.isInteger(gid) && gid > 0) {
        fs.chownSync(backup.directory, uid, gid);
        for (const name of fs.readdirSync(backup.directory)) fs.chownSync(path.join(backup.directory, name), uid, gid);
      }
    }
    touched = true;
    const runAs = becomeRunAsUser(process.env, fast, slow === fast ? undefined : slow, undefined, runAsIdsFile(ambient, envFile));
    for (const note of runAs?.notes ?? []) console.error(note);

    const loggerModule = await import('./utils/logger.js');
    loggerModule.reconfigureLogger({ level: 'error' });

    const [{ default: Engine }, configuration, database, catalogModule, organization, identity, role, userModule, auth, page, addonsModule, attachment, audit, comment, footnote, consent, channel, shared, request, jobs, backupModule, context] = await Promise.all([
      import('./core/Engine.js'),
      import('./managers/ConfigurationManager.js'),
      import('./managers/DatabaseManager.js'),
      import('./managers/CatalogManager.js'),
      import('./managers/OrganizationManager.js'),
      import('./managers/IdentityManager.js'),
      import('./managers/RoleManager.js'),
      import('./managers/UserManager.js'),
      import('./managers/AuthManager.js'),
      import('./managers/PageManager.js'),
      import('./managers/AddonsManager.js'),
      import('./managers/AttachmentManager.js'),
      import('./managers/AuditManager.js'),
      import('./managers/CommentManager.js'),
      import('./managers/FootnoteManager.js'),
      import('./managers/ConsentManager.js'),
      import('./managers/ChannelManager.js'),
      import('./managers/SharedFolderManager.js'),
      import('./managers/RequestManager.js'),
      import('./managers/BackgroundJobManager.js'),
      import('./managers/BackupManager.js'),
      import('./context/JobContext.js')
    ]);
    engine = new Engine();
    const e = engine as unknown as import('./types/WikiEngine.js').WikiEngine;
    const config = new configuration.default(e);
    engine.registerManager('ConfigurationManager', config);
    await config.initialize({});

    // Never initialize storage through a symbolic link below the storage roots.
    const { assertNoAddonSymlinks } = await import('./utils/addonRestore.js');
    const media = ['ngdpbase.backup.directory', 'ngdpbase.backup.restore-manifest'];
    const targets: string[] = [envFile, config.getCustomConfigPath()];
    for (const name of ['pages', 'users', 'attachments']) {
      targets.push(name === 'pages' ? config.getResolvedDataPath('ngdpbase.page.provider.filesystem.storagedir', './data/pages') : name === 'users' ? config.getResolvedDataPath('ngdpbase.user.provider.storagedir', './data/users') : config.getResolvedDataPath('ngdpbase.attachment.provider.basic.storagedir', './data/attachments'));
    }
    for (const key of media) targets.push(config.getResolvedDataPath(key, key === media[0] ? './data/backups' : './data/site-restore.json'));

    const Manager = <T>(C: new (engine: typeof e) => T, name: string): T => {
      const m = new C(e);
      engine!.registerManager(name, m as unknown as import('./managers/BaseManager.js').default);
      return m;
    };

    const db = Manager(database.default, 'DatabaseManager');
    Manager(jobs.default, 'BackgroundJobManager');
    const catalog = Manager(catalogModule.default, 'CatalogManager');
    Manager(organization.default, 'OrganizationManager');
    Manager(identity.default, 'IdentityManager');
    Manager(role.default, 'RoleManager');
    const users = Manager(userModule.default, 'UserManager');
    Manager(auth.default, 'AuthManager');
    const pages = Manager(page.default, 'PageManager');
    const addons = Manager(addonsModule.default, 'AddonsManager');
    const attachments = Manager(attachment.default, 'AttachmentManager');
    const auditManager = Manager(audit.default, 'AuditManager');
    Manager(comment.default, 'CommentManager');
    Manager(footnote.default, 'FootnoteManager');
    Manager(consent.default, 'ConsentManager');
    Manager(channel.default, 'ChannelManager');
    Manager(shared.default, 'SharedFolderManager');
    Manager(request.default, 'RequestManager');
    backupManager = Manager(backupModule.default, 'BackupManager');

    for (const name of engine.getRegisteredManagers()) {
      const m = engine.getManager(name);
      for (const f of m?.backupFolders?.() ?? []) {
        const live = 'file' in f ? f.file : f.folder;
        if (live) targets.push(live);
      }
    }
    for (const target of targets) {
      assertNoAddonSymlinks(target, roots);
      assertNoAddonSymlinks(target + '.staged', roots);
    }

    const dbFile = config.getResolvedDataPath('ngdpbase.database.file', './data/ngdpbase.db');
    if (fs.existsSync(dbFile + '.restore.json')) throw new Error('A database restore is already staged; nothing was restored');

    await db.initialize();
    await catalog.initialize();
    await users.initialize({ skipAccountSetup: true });
    await pages.initialize();
    await attachments.initialize();
    await auditManager.initialize();
    await backupManager.initialize();

    const ctx = context.jobContextFromOperator(accountName(), 'command-line restore');
    const manifest = await backupManager.restoreFromCommandLine(ctx, backup.document, fresh);

    // The next start must keep the key this backup was made with, rather than generate another.
    const keyNotes: string[] = [];
    if (backup.encrypted) {
      const key = currentBackupKey();
      const live = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
      const stored = dotenv.parse(live)[BACKUP_KEY_ENV]?.trim();
      const ambientKey = ambient.has(BACKUP_KEY_ENV) ? key : (readEnvFile(path.join(process.cwd(), '.env'))[BACKUP_KEY_ENV] ?? '').trim();
      if (!stored) {
        const { ENV_FILE_MODE } = await import('./utils/secretFileMode.js');
        const separator = live && !live.endsWith('\n') ? '\n' : '';
        fs.mkdirSync(fast, { recursive: true });
        fs.appendFileSync(envFile, separator + envFileLine(BACKUP_KEY_ENV, key) + '\n', { mode: ENV_FILE_MODE });
      } else if (stored !== key && !ambientKey) {
        keyNotes.push('This host keeps its own ' + BACKUP_KEY_ENV + ' for future backups; save that key as well.');
      } else if (stored !== key) {
        keyNotes.push("This host's instance .env holds a different " + BACKUP_KEY_ENV + ". Keep the supplied key in this host's environment, or change the instance file before the next start.");
      }
    }

    // Which add-ons the restored site uses are installed here, without loading their code.
    const resolver = await import('./utils/addonsPathResolver.js');
    const installed = new Set<string>();
    const dirs = resolver.splitAddonsPath(config.getProperty('ngdpbase.managers.addons-manager.addons-path', './addons')).directories.map((d) => path.resolve(d));
    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'shared') continue;
        const addonDir = path.join(dir, entry.name);
        if (fs.existsSync(path.join(addonDir, 'index.js')) || fs.existsSync(path.join(addonDir, 'index.ts'))) installed.add(resolver.resolveAddonSlug(addonDir));
      }
    }
    const missingAddons = (manifest.restoredAddons ?? []).filter((slug) => !installed.has(slug) && addons.addonRestoreInfo(slug)?.installed !== true);

    const lines = ['Site restore staged from ' + path.basename(path.resolve(args[0])) + ' (backup taken ' + manifest.backup + ').', '  FAST_STORAGE: ' + fast, '  SLOW_STORAGE: ' + slow, '  Parts: ' + manifest.parts.map((p) => p.manager).join(', '), 'Start the site to apply it.', '', 'Not restored; the operator still needs to:', '  - Restore the media library from its own copy and rescan it.', '  - Reissue or reinstall TLS certificates.', '  - Recreate share links.', '  - Recreate agent tokens and OpenID Connect grants.', '  - Have users sign in again: sessions and notifications are not restored.'];
    if (missingAddons.length > 0) lines.push('  - Install these add-ons before starting the site; their data is kept on disk: ' + missingAddons.join(', ') + '.');
    for (const notice of manifest.notices ?? []) {
      if (!notice.startsWith('Install these add-ons to use their restored data')) lines.push('  - ' + notice);
    }
    for (const note of keyNotes) lines.push('  - ' + note);
    const pageData = (backup.data.managers.PageManager as { providerBackup?: { privateOmitted?: unknown } } | undefined)?.providerBackup;
    if (pageData?.privateOmitted) lines.push('  - Restore the private stores separately: this backup omitted them.');
    if (!backup.encrypted) lines.push('  - This backup was not encrypted, so it holds no instance .env, credentials store or databases; set any of those up again if the site used them.');

    const report = fs.existsSync(path.resolve(config.getResolvedDataPath('ngdpbase.backup.restore-manifest', './data/site-restore.json')) + '.report.json') ? (JSON.parse(fs.readFileSync(path.resolve(config.getResolvedDataPath('ngdpbase.backup.restore-manifest', './data/site-restore.json')) + '.report.json', 'utf8')) as { notRestored?: string[] }) : {};
    if (report.notRestored && report.notRestored.length > 0) lines.push('  - Other parts of the backup not restored: ' + report.notRestored.join(', ') + '.');

    restored = true;
    console.log(lines.join('\n'));
  } catch (err) {
    if (!restored && touched) {
      try {
        if (engine) {
          await engine.shutdown().catch(() => undefined);
          engine = null;
        }
        // Nothing was staged before this command started (checked above).
        const stagedNow = fs.existsSync(pending);
        if (stagedNow && backupManager) backupManager.discardCommandLineRestore();
        for (const root of freshRoots) {
          if (before) removeNewPaths(root, before);
          const top = missingRoots.get(root);
          if (top) {
            let current = path.dirname(root);
            while (current.length >= top.length) {
              try {
                fs.rmdirSync(current);
              } catch {
                break;
              }
              if (current === top) break;
              current = path.dirname(current);
            }
          }
        }
        if (!freshRoots.includes(fast)) {
          const now = fs.existsSync(envFile) ? fs.readFileSync(envFile) : null;
          if (originalEnv && (!now || !originalEnv.equals(now))) fs.writeFileSync(envFile, originalEnv);
          else if (!originalEnv && now) fs.rmSync(envFile, { force: true });
        }
      } catch (cleanupError) {
        console.error('Cleanup after the failed restore did not finish: ' + (cleanupError as Error).message);
      }
    }
    throw err;
  } finally {
    if (engine) await engine.shutdown().catch((err: Error) => console.error('Shutdown: ' + err.message));
    // A scratch folder handed to another user is still removable by that user.
    backup.cleanup();
  }
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error('Restore failed: ' + (err instanceof Error ? err.message : String(err)));
    process.exit(1);
  }
);
