/**
 * FileBackupProvider - Default backup storage provider (Issue #170)
 *
 * Local-filesystem storage target for BackupManager. This is the I/O
 * behaviour BackupManager performed inline before #170 (fs-extra against
 * `ngdpbase.backup.directory`), extracted verbatim behind
 * {@link BaseBackupProvider} so the storage backend is swappable without
 * changing the orchestration/serialization logic.
 *
 * @class FileBackupProvider
 * @extends BaseBackupProvider
 */

import fs from 'fs-extra';
import path from 'path';
import { statfs } from 'node:fs/promises';
import type { WikiEngine } from '../types/WikiEngine.js';
import type ConfigurationManager from '../managers/ConfigurationManager.js';
import BaseBackupProvider, {
  BackupObjectInfo,
  BackupProviderInfo
} from './BaseBackupProvider.js';
import { chmodSecretFile, ensureSecretDir, SECRET_FILE_MODE } from '../utils/secretFileMode.js';
import logger from '../utils/logger.js';

class FileBackupProvider extends BaseBackupProvider {
  private backupDirectory = '';

  constructor(engine: WikiEngine) {
    super(engine);
  }

  async initialize(): Promise<void> {
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    if (!configManager) {
      throw new Error('FileBackupProvider requires ConfigurationManager');
    }
    // Uses getResolvedDataPath to support INSTANCE_DATA_FOLDER (same key/default
    // BackupManager used before #170).
    this.backupDirectory = configManager.getResolvedDataPath(
      'ngdpbase.backup.directory',
      './data/backups'
    );
    await this.ensureContainer();
    this.initialized = true;
  }

  getBackupDirectory(): string {
    return this.backupDirectory;
  }

  async ensureContainer(): Promise<void> {
    if (this.backupDirectory) {
      // #1560: backups hold the user store; owner-only where the filesystem allows.
      const warning = ensureSecretDir(this.backupDirectory);
      if (warning) logger.warn(warning);
    }
  }

  async writeBackup(filename: string, data: string | Buffer): Promise<string> {
    const target = path.join(this.backupDirectory, filename);
    await fs.writeFile(target, data, { mode: SECRET_FILE_MODE });
    const warning = chmodSecretFile(target); // #1560: the mode above is filtered by the umask
    if (warning) logger.warn(warning);
    return target;
  }

  async readBackup(idOrPath: string): Promise<Buffer> {
    return fs.readFile(this.resolve(idOrPath));
  }

  async backupExists(idOrPath: string): Promise<boolean> {
    return fs.pathExists(this.resolve(idOrPath));
  }

  async listBackupObjects(): Promise<BackupObjectInfo[]> {
    if (!this.backupDirectory) return [];
    const dir = this.backupDirectory;
    const files = await fs.readdir(dir);
    const objects = await Promise.all(
      files.map(async (filename: string): Promise<BackupObjectInfo | null> => {
        const filePath = path.join(dir, filename);
        let stats;
        try {
          stats = await fs.stat(filePath);
        } catch (err) {
          // #1563: a file removed between the listing and its stat (a backup
          // pruned meanwhile) is no longer there to list; anything else is a fault.
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw err;
        }
        return {
          filename,
          path: filePath,
          size: stats.size,
          // #2610: a filesystem with no birth time reports epoch 0; the modified time stands in.
          created: stats.birthtime.getTime() > 0 ? stats.birthtime : stats.mtime,
          modified: stats.mtime
        };
      })
    );
    return objects.filter((o): o is BackupObjectInfo => o !== null);
  }

  async removeBackup(idOrPath: string): Promise<void> {
    await fs.remove(this.resolve(idOrPath));
  }

  async setBackupDirectory(directory: string): Promise<void> {
    this.backupDirectory = directory;
    await this.ensureContainer();
  }

  /** Free bytes on the backup directory's filesystem for this process (#1563). */
  async freeSpace(): Promise<number | null> {
    if (!this.backupDirectory) return null;
    const stats = await statfs(this.backupDirectory);
    return Number(stats.bavail) * Number(stats.bsize);
  }

  getProviderInfo(): BackupProviderInfo {
    return {
      name: 'FileBackupProvider',
      version: '1.0.0',
      description: 'Local-filesystem backup storage (default)',
      features: ['local-fs']
    };
  }

  /** Absolute paths (from listBackupObjects / createBackup) pass through; bare
   *  names are resolved against the backup directory. */
  private resolve(idOrPath: string): string {
    return path.isAbsolute(idOrPath) ? idOrPath : path.join(this.backupDirectory, idOrPath);
  }
}

export default FileBackupProvider;
