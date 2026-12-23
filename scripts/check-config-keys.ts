/**
 * A key that code reads is a key the shipped config declares (#1190).
 *
 * `getProperty(key, fallback)` returns the fallback for a key that does not
 * exist, and says nothing. A misspelt key therefore passes review, passes a
 * unit test that mocks the config, and silently discards an operator's
 * setting: `AttachmentHandler` read six keys spelt `generate-thumbnails`
 * where the config shipped `generatethumbnails`, and it went unseen until a
 * sweep by hand.
 *
 * This check is that sweep, run on every commit. It finds each literal
 * `getProperty('ngdpbase.…')` and `getResolvedDataPath('ngdpbase.…')` in
 * `src/` and `addons/` (tests excluded) and compares it with the keys declared
 * in `config/app-default-config.json` and each add-on's
 * `config/default-config.json`. A key read but not declared must be in
 * `src/utils/configKeyAllowlist.ts` (shared with the run-time warning in
 * `ConfigurationManager.getProperty`), with the reason it is deliberately
 * unshipped. Two findings:
 *
 * 1. A key is read, not declared, and not allow-listed: declare it, fix the
 *    spelling, or allow-list it with a reason.
 * 2. An allow-listed key is declared now, or no code reads it: remove the
 *    entry, so the list only shrinks.
 *
 * Out of reach, by design: a key built at run time (`ngdpbase.addons.${slug}…`)
 * or read through a variable. The runtime warning in `getProperty` is the
 * complement; it reads the same allow-list (#1190).
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { CONFIG_KEY_ALLOWLIST } from '../src/utils/configKeyAllowlist.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ALLOWLIST = 'src/utils/configKeyAllowlist.ts';

export interface Finding { file: string; line: number; detail: string }

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git' || name === '.worktrees') continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (name.endsWith('.ts') && !name.endsWith('.d.ts')) out.push(full);
  }
}

const isTestFile = (file: string): boolean =>
  file.endsWith('.test.ts') || file.split(path.sep).includes('__tests__') || file.split(path.sep).includes('__fixtures__');

const readJson = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;

/** Every literal key read by `getProperty` or `getResolvedDataPath` in `source`, with its line. */
export function keyReads(source: string): Array<{ key: string; line: number }> {
  const out: Array<{ key: string; line: number }> = [];
  // The call may carry a type argument (`getProperty<number>(`) and be optional (`getProperty?.(`).
  const re = /\b(?:getProperty|getResolvedDataPath)(?:\?\.)?(?:<[^()]*>)?(?:\?\.)?\(\s*(['"`])(ngdpbase\.[^'"`$\s]+)\1/g;
  const lines = source.split('\n');
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    const line = source.slice(0, m.index).split('\n').length;
    // A line that is only a comment documents a key; it does not read one.
    if (/^\s*(?:\/\/|\/\*|\*)/.test(lines[line - 1])) continue;
    out.push({ key: m[2], line });
  }
  return out;
}

/** Findings for the repository at `repo` (default: this one). Exported so a test can plant a tree. */
export function scan(
  repo: string = REPO_ROOT,
  allowed: Readonly<Record<string, string>> = CONFIG_KEY_ALLOWLIST
): { findings: Finding[]; keysRead: number; keysDeclared: number } {
  const findings: Finding[] = [];

  const declared = new Set<string>();
  const configs = ['config/app-default-config.json'];
  const addons = path.join(repo, 'addons');
  if (existsSync(addons)) {
    for (const slug of readdirSync(addons)) configs.push(`addons/${slug}/config/default-config.json`);
  }
  for (const rel of configs) {
    if (existsSync(path.join(repo, rel))) for (const key of Object.keys(readJson(path.join(repo, rel)))) declared.add(key);
  }

  const files: string[] = [];
  for (const dir of ['src', 'addons']) if (existsSync(path.join(repo, dir))) walk(path.join(repo, dir), files);

  const reads = new Map<string, { file: string; line: number }>();
  for (const file of files) {
    if (isTestFile(file)) continue;
    for (const { key, line } of keyReads(readFileSync(file, 'utf8'))) {
      if (!reads.has(key)) reads.set(key, { file: path.relative(repo, file), line });
    }
  }

  for (const [key, where] of [...reads].sort(([a], [b]) => a.localeCompare(b))) {
    if (declared.has(key) || key in allowed) continue;
    findings.push({
      file: where.file,
      line: where.line,
      detail: `reads "${key}", which no shipped config declares. An operator cannot set it and a misspelling is silent. ` +
        `Declare it, fix the spelling, or add it to ${ALLOWLIST} with the reason it is deliberately unshipped (#1190).`
    });
  }

  for (const key of Object.keys(allowed).sort()) {
    const why = declared.has(key) ? 'is declared now' : !reads.has(key) ? 'is read by no code' : '';
    if (why) findings.push({ file: ALLOWLIST, line: 0, detail: `"${key}" ${why}; remove it from the allow-list (#1190).` });
  }

  return { findings, keysRead: reads.size, keysDeclared: declared.size };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { findings, keysRead, keysDeclared } = scan();
  if (findings.length > 0) {
    console.error(`✗ ${findings.length} config key finding(s):`);
    for (const f of findings) console.error(`  ${f.file}${f.line ? `:${f.line}` : ''}: ${f.detail}`);
    process.exit(1);
  }
  console.log(`✓ config keys: every key read (${keysRead}) is declared (${keysDeclared} declared) or allow-listed.`);
}
