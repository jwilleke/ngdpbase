#!/usr/bin/env node
/**
 * Writes dist/build-info.json: the short commit and the UTC build date that
 * `[{$commit}]` and `[{$builddate}]` show on /view/SystemInfo (#3117).
 *
 * Runs as the step after `tsc` in `npm run build`, because `prebuild` cleans
 * dist/ and would delete an earlier write.
 *
 * It must never fail the build. The Docker builder is Alpine without `git`, so
 * a missing binary or a non-zero exit (no .git) is the normal case there and
 * falls back to the GIT_COMMIT and BUILD_DATE build args, then to `unknown`.
 *
 *   commit    git rev-parse --short=7 HEAD, else GIT_COMMIT (first 7 characters), else "unknown"
 *   builddate BUILD_DATE (YYYY-MM-DD), else the UTC date now
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SHORT = 7;
const UNKNOWN = 'unknown';

/**
 * @param {string[]} args
 * @returns {string}
 */
function defaultGit(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 });
}

function shortCommit(value) {
  const hex = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return /^[0-9a-f]{4,40}$/.test(hex) ? hex.slice(0, SHORT) : null;
}

/**
 * @param {{git?: (args: string[]) => string, env?: Record<string, string | undefined>, now?: Date}} [opts]
 * @returns {{commit: string, builddate: string}}
 */
export function resolveBuildInfo({ git = defaultGit, env = process.env, now = new Date() } = {}) {
  let commit = null;
  try {
    commit = shortCommit(git(['rev-parse', `--short=${SHORT}`, 'HEAD']));
  } catch {
    // No git binary, or git exited non-zero (no .git): use the build arg.
  }
  commit = commit ?? shortCommit(env.GIT_COMMIT) ?? UNKNOWN;

  const envDate = typeof env.BUILD_DATE === 'string' ? env.BUILD_DATE.trim() : '';
  const builddate = /^\d{4}-\d{2}-\d{2}$/.test(envDate) ? envDate : now.toISOString().slice(0, 10);
  return { commit, builddate };
}

/**
 * Resolve the build info and write it to <root>/dist/build-info.json.
 * @param {{root?: string, git?: (args: string[]) => string, env?: Record<string, string | undefined>, now?: Date}} [opts]
 */
export function writeBuildInfo({ root = process.cwd(), ...rest } = {}) {
  const info = resolveBuildInfo(rest);
  const dir = path.join(root, 'dist');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'build-info.json'), `${JSON.stringify(info, null, 2)}\n`);
  return info;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    const info = writeBuildInfo();
    console.log(`build info: commit ${info.commit}, built ${info.builddate} (dist/build-info.json)`);
  } catch (err) {
    // A missing build-info.json shows `unknown` on SystemInfo; the build goes on.
    console.warn(`build info not written (${err instanceof Error ? err.message : String(err)}); SystemInfo will show "unknown". Check that dist/ is writable.`);
  }
}
