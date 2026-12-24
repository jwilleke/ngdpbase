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
 * the config manager's `getProperty`), with the reason it is deliberately
 * unshipped. Two findings:
 *
 * 1. A key is read, not declared, and not allow-listed: declare it, fix the
 *    spelling, or allow-list it with a reason.
 * 2. An allow-listed key is declared now, or no code reads it: remove the
 *    entry, so the list only shrinks.
 *
 * The other direction (the keys #1028 found declared and unread): a key that
 * `config/app-default-config.json` declares must be read by code, or
 * `/admin/configuration` shows a setting that does nothing. "Read" is: a literal
 * key in non-test, non-comment code; a key built from a prefix constant
 * (`${KEY}.account-sid` with `KEY = 'ngdpbase.sms.transport.twilio.'`); or a
 * key that one of the run-time readers builds from a name
 * (`DYNAMIC_READS`). Any other declared key must be in
 * `scripts/config-key-unread.json` with the reason it stays, and an entry
 * that is read now or no longer declared fails, so that list only shrinks.
 *
 * Out of reach, by design: a key built at run time (`ngdpbase.addons.${slug}…`)
 * or read through a variable. The runtime warning in `getProperty` is the
 * complement; it reads the same allow-list (#1190).
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { CONFIG_KEY_ALLOWLIST, CONFIG_KEY_PROBES } from '../src/utils/configKeyAllowlist.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ALLOWLIST = 'src/utils/configKeyAllowlist.ts';
const UNREAD_LIST = 'scripts/config-key-unread.json';

/**
 * Declared keys that the code reads by building the key from a name at run
 * time, so no literal of the whole key exists: the probe patterns of the
 * run-time warning, plus the two readers that take the name from a list.
 */
const DYNAMIC_READS: readonly RegExp[] = [
  ...CONFIG_KEY_PROBES.map((probe) => probe.pattern),
  // The config manager's getManagerConfig(name): `ngdpbase.managers.${name}.enabled`.
  /^ngdpbase\.managers\.[a-z-]+\.enabled$/,
  // BaseFilter: `ngdpbase.filters.${filterType}.priority`.
  /^ngdpbase\.filters\.[a-z-]+\.priority$/,
  // An add-on is handed its own `ngdpbase.addons.<slug>` subtree and reads its names from it,
  // outside the scanned literal reads; `ngdpbase.addons` itself is the empty map those live in.
  /^ngdpbase\.addons(?:\.[a-z0-9-]+\..+)?$/
];

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The source without the lines that are only a comment. */
const codeOnly = (source: string): string =>
  source.split('\n').filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line)).join('\n');

/**
 * True when `source` builds `key` from a prefix constant: it holds the key's
 * parent (at least three segments, `ngdpbase.<a>.<b>`) as a string, with or
 * without a trailing dot or a `${` after it, and the key's last segment as a
 * name (after a dot, a `}` or a quote). A prefix of two segments is a
 * namespace, not a reader, and proves nothing.
 */
export function readsByPrefix(source: string, key: string): boolean {
  const parts = key.split('.');
  const name = parts.pop() as string;
  if (parts.length < 3) return false;
  const code = codeOnly(source);
  const prefix = new RegExp(`['"\`]${escapeRe(parts.join('.'))}\\.?(?:['"\`]|\\$\\{)`);
  const last = new RegExp(`[.}'"\`]${escapeRe(name)}(?![A-Za-z0-9_-])`);
  return prefix.test(code) && last.test(code);
}

const loadUnreadList = (repo: string): Record<string, string> =>
  existsSync(path.join(repo, UNREAD_LIST)) ? (readJson(path.join(repo, UNREAD_LIST)) as Record<string, string>) : {};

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

function ejsSources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...ejsSources(full));
    else if (name.endsWith('.ejs')) out.push(readFileSync(full, 'utf8'));
  }
  return out;
}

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
  allowed: Readonly<Record<string, string>> = CONFIG_KEY_ALLOWLIST,
  unread: Readonly<Record<string, string>> = repo === REPO_ROOT ? loadUnreadList(repo) : {}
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
  const sources: string[] = [];
  for (const file of files) {
    if (isTestFile(file)) continue;
    const text = readFileSync(file, 'utf8');
    sources.push(text);
    for (const { key, line } of keyReads(text)) {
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

  // The other direction: a key the shipped config declares and nothing reads.
  const shipped = path.join(repo, 'config/app-default-config.json');
  if (existsSync(shipped)) {
    const code = sources.map(codeOnly);
    for (const dir of ['views']) if (existsSync(path.join(repo, dir))) code.push(...ejsSources(path.join(repo, dir)));
    const isRead = (key: string): boolean =>
      reads.has(key) ||
      DYNAMIC_READS.some((pattern) => pattern.test(key)) ||
      code.some((text) => text.includes(`'${key}'`) || text.includes(`"${key}"`) || text.includes(`\`${key}\``)) ||
      sources.some((text) => readsByPrefix(text, key));
    const shippedKeys = Object.keys(readJson(shipped)).filter((key) => !key.startsWith('_comment'));
    const shippedSet = new Set(shippedKeys);
    for (const key of shippedKeys.sort()) {
      if (key in unread || isRead(key)) continue;
      findings.push({
        file: 'config/app-default-config.json',
        line: 0,
        detail: `declares "${key}", which no code reads, so changing it does nothing. Remove it, or list it in ${UNREAD_LIST} ` +
          'with the reason it stays (#1190).'
      });
    }
    for (const key of Object.keys(unread).sort()) {
      const why = !shippedSet.has(key) ? 'is not declared' : isRead(key) ? 'is read now' : '';
      if (why) findings.push({ file: UNREAD_LIST, line: 0, detail: `"${key}" ${why}; remove it from the unread list (#1190).` });
    }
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
  console.log(`✓ config keys: every key read (${keysRead}) is declared (${keysDeclared} declared) or allow-listed, and every declared key is read or listed in the unread list.`);
}
