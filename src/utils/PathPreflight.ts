/**
 * Preflight a configured filesystem path before anything tries to write to it.
 *
 * Detects ONE thing: a macOS `/Volumes/<X>/...` path whose mount is absent,
 * where `fs.ensureDir` would otherwise crash the engine with an opaque
 * `EACCES`. A mistyped path elsewhere is not caught at all — #645 tracks
 * widening it.
 *
 * __The platform is injectable, and that is not a convenience.__ The check
 * runs only on darwin, so on Linux CI the branch was unreachable: every
 * assertion covering it was guarded by `if (process.platform === 'darwin')`
 * and silently skipped, while `managerStatus.test.ts` asserted the degraded
 * state unguarded and failed on every CI run. A test that can only pass on one
 * developer's operating system is not a test of anything CI can protect, and a
 * continuously-red check is one nobody reads.
 *
 * With the seam, the darwin logic is exercised on every platform, and the
 * production default is still `process.platform`.
 */

import * as fs from 'fs';
import { runningAccount } from './backupFolder.js';

export interface PathPreflightResult {
  ok: boolean;
  /** `missing-mount`: the mount root is not there. `unreadable-mount` (#2808): it is there, or may be, and the account was refused. */
  reason?: 'missing-mount' | 'unreadable-mount';
  missingMount?: string;
  /** The system error code that refused the mount root (#2808), e.g. `EACCES`, when it was refused rather than absent. */
  code?: string;
  message?: string;
}

/** Test seams. Production passes none of these. */
export interface PathPreflightOptions {
  /**
   * Which platform to check as. Defaults to the real one.
   *
   * Injected rather than stubbed on `process`, because mutating a global for
   * the duration of a test leaks into anything running in parallel.
   */
  platform?: NodeJS.Platform;
  /**
   * How to test for a mounted directory. Defaults to `fs.statSync`. It may
   * throw: the error's `code` (#2808) tells a mount root that is absent
   * (`ENOENT`, `ENOTDIR`) from one the account is refused (`EACCES`, ...).
   */
  isDirectory?: (path: string) => boolean;
}

function realIsDirectory(path: string): boolean {
  return fs.statSync(path).isDirectory();
}

/** The codes that mean the path is not there; any other code means it was refused. */
const ABSENT_CODES = new Set(['ENOENT', 'ENOTDIR']);

export function checkConfiguredPath(
  p: string | undefined | null,
  options: PathPreflightOptions = {}
): PathPreflightResult {
  if (!p) return { ok: true };

  const platform = options.platform ?? process.platform;
  const isDirectory = options.isDirectory ?? realIsDirectory;

  if (platform === 'darwin' && p.startsWith('/Volumes/')) {
    const segments = p.split('/').filter(Boolean);
    if (segments.length >= 2) {
      const mountRoot = `/${segments[0]}/${segments[1]}`;
      let mounted = false;
      let code: string | undefined;
      try {
        mounted = isDirectory(mountRoot);
      } catch (err) {
        code = (err as NodeJS.ErrnoException).code;
      }
      if (code && !ABSENT_CODES.has(code)) {
        const account = runningAccount();
        return {
          ok: false,
          reason: 'unreadable-mount',
          missingMount: mountRoot,
          code,
          message:
            `Configured path "${p}" is on ${mountRoot}, which this site${account ? ` (account ${account})` : ''} was refused (${code}). ` +
            'The volume may be mounted: give that account access to it, or update the configuration to point at a path it can use.'
        };
      }
      if (!mounted) {
        return {
          ok: false,
          reason: 'missing-mount',
          missingMount: mountRoot,
          message:
            `Configured path "${p}" expects ${mountRoot} to be a mounted volume, but it is not currently mounted. ` +
            'Mount the volume, or update the configuration to point at an existing path.'
        };
      }
    }
  }

  return { ok: true };
}
