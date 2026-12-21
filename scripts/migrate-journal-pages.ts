#!/usr/bin/env tsx
/**
 * Make the imported journal pages journal pages (#2911, part of #2908 and
 * #1463): `system-category: journal`, `journal-date` from the title, and the
 * audience set to the value of the required `--audience <name>`. `user-keywords`, the
 * body and every other key stay as they are.
 *
 * Which pages: public pages whose title contains `journal` (any case) or that
 * are already `system-category: journal`, with no `journal-date` of their own,
 * and a valid calendar `YYYY-MM-DD` in the title. The first valid one anywhere
 * in the title wins: the rule of `journalDateOf` in the journal add-on, which
 * this script calls. A page that already has a `journal-date` is never
 * touched. A private page (a `private` folder, a vault, or `private: true`) is
 * never touched either: widening its audience would publish it.
 *
 * By default a DRY RUN: reads the page files, writes NOTHING, prints each page
 * with its title, the date taken and each field change, then the pages it
 * cannot date with the reason, then totals.
 *
 * It never boots the engine, so the PUID/PGID start-up guard (#1693) does not apply:
 * a member of the site's group runs it without sudo (#2917). A rewritten page keeps its
 * mode (660); the person who ran it owns it, and the group keeps read and write.
 *
 * `--recheck` reads the pages again and reports how many are journal pages
 * with a `journal-date`, and lists every page that still differs. Exit 1 when
 * any does.
 *
 * `--apply --backup <dir>` copies the page store to <dir> first (it must not
 * exist yet and must sit outside the page store), then edits only the
 * frontmatter of each page: the new file is written beside the page and
 * renamed over it, so a page is never half written. The page body is carried
 * over byte for byte. It refuses to run while the server is up. The backup is
 * removed 7 days after the re-check passes.
 *
 * The pages are edited as files, not saved through PageManager: the page index
 * and the search index do not know the new values until the server runs a
 * Directory Scan and a Search Index Rebuild afterwards.
 *
 * Usage, from the repo root:
 *   npx tsx scripts/migrate-journal-pages.ts --data <pages dir> --audience <name>
 *   npx tsx scripts/migrate-journal-pages.ts --data <pages dir> --audience <name> --apply --backup <new dir outside the page store>
 *   npx tsx scripts/migrate-journal-pages.ts --data <pages dir> --audience <name> --recheck
 *
 * Current pages only: `versions/` and `deleted/` are skipped.
 */

import fs from 'fs-extra';
import path from 'path';
import matter from 'gray-matter';
import { journalDateOf } from '../addons/journal/managers/JournalDataManager.js';
import { pageFiles, serverRunning, startedAs } from './lib/pageMigration.js';

const DATE_SHAPE = /(?<!\d)\d{4}-\d{2}-\d{2}(?!\d)/;

export interface FieldChange {
  field: 'system-category' | 'journal-date' | 'audience';
  before: string;
  after: string;
}

export interface PageChange {
  title: string;
  file: string;
  date: string;
  fields: FieldChange[];
}

export interface Plan {
  changes: PageChange[];
  cannotDate: Array<{ title: string; file: string; reason: string }>;
  totals: { scanned: number; alreadyDated: number; notJournal: number; skippedPrivate: number; unreadable: number; alreadyDone: number };
}

export interface Recheck {
  differences: PageChange[];
  /** Public journal-looking pages with a date: their own `journal-date` or one from the title. */
  datable: number;
  /** Of those, the ones that are `system-category: journal` and have a `journal-date`. */
  journalWithDate: number;
  /** Pages with their own `journal-date` that are not `system-category: journal`: never touched. */
  leftAlone: Array<{ title: string; file: string }>;
}

const isJournal = (v: unknown): boolean => String(v ?? '').toLowerCase() === 'journal';
const hasValue = (v: unknown): boolean => v !== undefined && v !== null && v !== '';
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : hasValue(v) ? [String(v)] : []);
const audienceIsSet = (v: unknown, audience: string): boolean => list(v).length === 1 && list(v)[0] === audience;

function isPrivateFile(dataDir: string, file: string, data: Record<string, unknown>): boolean {
  const parts = path.relative(dataDir, file).split(path.sep);
  return data['private'] === true || parts.includes('private') || parts.includes('vaults');
}

/** Page files are UUID-named, so an unparsable page is judged by its text: a `title:` with journal in it, or `system-category: journal`. */
function rawLooksJournal(raw: string): boolean {
  const head = /^---[ \t]*\r?\n([\s\S]*?)(?:\r?\n---[ \t]*(?:\r?\n|$)|$)/.exec(raw)?.[1] ?? '';
  return /^title:.*journal/im.test(head) || /^system-category:\s*['"]?journal['"]?\s*$/im.test(head);
}

type Page = { title: string; file: string; data: Record<string, unknown> };

/** The pages to look at, read once: private and unreadable ones are counted out here. */
async function readPages(dataDir: string): Promise<{ pages: Page[]; skippedPrivate: number; unreadable: string[]; scanned: number }> {
  const pages: Page[] = [];
  const unreadable: string[] = [];
  let skippedPrivate = 0;
  const files = (await pageFiles(dataDir)).sort();
  for (const file of files) {
    const raw = await fs.readFile(file, 'utf8');
    let data: Record<string, unknown>;
    try {
      data = { ...(matter(raw).data as Record<string, unknown>) };
    } catch {
      if (rawLooksJournal(raw)) unreadable.push(path.relative(dataDir, file));
      continue;
    }
    const title = hasValue(data['title']) ? String(data['title']) : path.basename(file, '.md');
    const looksJournal = /journal/i.test(title) || isJournal(data['system-category']);
    if (looksJournal && isPrivateFile(dataDir, file, data)) {
      skippedPrivate++;
      continue;
    }
    pages.push({ title, file, data });
  }
  return { pages, skippedPrivate, unreadable, scanned: files.length };
}

const looksJournal = (p: Page): boolean => /journal/i.test(p.title) || isJournal(p.data['system-category']);

function fieldChanges(data: Record<string, unknown>, date: string, audience: string): FieldChange[] {
  const out: FieldChange[] = [];
  if (!isJournal(data['system-category'])) {
    out.push({ field: 'system-category', before: String(data['system-category'] ?? '(none)'), after: 'journal' });
  }
  out.push({ field: 'journal-date', before: '(none)', after: date });
  if (!audienceIsSet(data['audience'], audience)) {
    out.push({ field: 'audience', before: list(data['audience']).join(', ') || '(none)', after: audience });
  }
  return out;
}

/** The dry run: reads the store, writes nothing. */
export async function planJournalMigration(dataDir: string, audience: string): Promise<Plan> {
  const { pages, skippedPrivate, unreadable, scanned } = await readPages(dataDir);
  const plan: Plan = {
    changes: [],
    cannotDate: unreadable.map((file) => ({ title: file, file, reason: 'the frontmatter does not parse' })),
    totals: { scanned, alreadyDated: 0, notJournal: 0, skippedPrivate, unreadable: unreadable.length, alreadyDone: 0 }
  };
  for (const page of pages) {
    const rel = path.relative(dataDir, page.file);
    if (!looksJournal(page)) {
      plan.totals.notJournal++;
      continue;
    }
    if (hasValue(page.data['journal-date'])) {
      plan.totals.alreadyDated++;
      continue;
    }
    const date = journalDateOf({}, page.title);
    if (!date) {
      plan.cannotDate.push({
        title: page.title,
        file: rel,
        reason: DATE_SHAPE.test(page.title) ? 'the date in the title is not a calendar date' : 'no date in the title'
      });
      continue;
    }
    const fields = fieldChanges(page.data, date, audience);
    plan.changes.push({ title: page.title, file: rel, date, fields });
  }
  return plan;
}

/** Reads the pages again: how many are journal pages with a `journal-date`, and which still differ. */
export async function recheckJournalPages(dataDir: string, audience: string): Promise<Recheck> {
  const { pages } = await readPages(dataDir);
  const plan = await planJournalMigration(dataDir, audience);
  const result: Recheck = { differences: plan.changes, datable: 0, journalWithDate: 0, leftAlone: [] };
  for (const page of pages.filter(looksJournal)) {
    const own = hasValue(page.data['journal-date']);
    if (!own && !journalDateOf({}, page.title)) continue;
    result.datable++;
    if (isJournal(page.data['system-category']) && own) result.journalWithDate++;
    else if (own) result.leftAlone.push({ title: page.title, file: path.relative(dataDir, page.file) });
  }
  return result;
}

/**
 * The frontmatter with the new fields, everything else as it was. A field the
 * page has is replaced where it stands; a missing one is added after the last
 * key. The text after the closing fence is never read, so it cannot change.
 */
export function editFrontmatter(raw: string, date: string, audience: string): string {
  const m = /^(---[ \t]*\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/.exec(raw);
  if (!m) throw new Error('no frontmatter block');
  const eol = m[1].endsWith('\r\n') ? '\r\n' : '\n';
  const data = { ...(matter(raw).data as Record<string, unknown>) };
  const lines = m[2].split(/\r?\n/);

  const blocks: string[][] = [];
  for (const line of lines) {
    if (/^[A-Za-z0-9_][\w.-]*:(\s|$)/.test(line) || blocks.length === 0) blocks.push([line]);
    else blocks[blocks.length - 1].push(line);
  }
  const keyOf = (b: string[]): string => b[0].slice(0, b[0].indexOf(':'));
  const set = (key: string, text: string[]): void => {
    const at = blocks.findIndex((b) => keyOf(b) === key);
    if (at !== -1) {
      // A replaced block keeps the blank or comment lines that trailed it.
      const trail: string[] = [];
      for (let i = blocks[at].length - 1; i > 0 && /^\s*(#.*)?$/.test(blocks[at][i]); i--) trail.unshift(blocks[at][i]);
      blocks[at] = [...text, ...trail];
      return;
    }
    blocks.push(text);
  };

  if (!isJournal(data['system-category'])) set('system-category', ['system-category: journal']);
  set('journal-date', [`journal-date: '${date}'`]);
  if (!audienceIsSet(data['audience'], audience)) set('audience', ['audience:', `  - ${audience}`]);

  return m[1] + blocks.flat().join(eol) + m[3] + raw.slice(m[0].length);
}

/** Writes `content` beside `file` and renames it over `file`; the temporary file never outlives the call. */
async function writeAtomically(file: string, content: string): Promise<void> {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.2911-${process.pid}.tmp`);
  try {
    const { mode } = await fs.stat(file);
    await fs.writeFile(tmp, content, { encoding: 'utf8', mode });
    // open() filters the mode by the umask; a page that was 660 must stay 660 (#2917).
    await fs.chmod(tmp, mode & 0o7777);
    await fs.rename(tmp, file);
  } finally {
    await fs.remove(tmp);
  }
}

async function nearestRealPath(p: string): Promise<string> {
  const rest: string[] = [];
  let cur = path.resolve(p);
  while (!(await fs.pathExists(cur))) {
    rest.unshift(path.basename(cur));
    cur = path.dirname(cur);
  }
  return path.join(await fs.realpath(cur), ...rest);
}

/** Copies the page store to `backupDir`, which must not exist and must lie outside the store. */
export async function backupStore(dataDir: string, backupDir: string): Promise<void> {
  if (await fs.pathExists(backupDir)) throw new Error(`the backup directory ${backupDir} already exists`);
  const rel = path.relative(await fs.realpath(dataDir), await nearestRealPath(backupDir));
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) throw new Error(`the backup directory ${backupDir} is inside the page store`);
  await fs.copy(dataDir, backupDir, { errorOnExist: true });
}

function printChange(c: PageChange, out: (line: string) => void): void {
  out(`- ${c.title}  [${c.file}]`);
  out(`    date taken: ${c.date}`);
  for (const f of c.fields) out(`    ${f.field}: ${f.before} → ${f.after}`);
}

function printRecheck(r: Recheck, out: (line: string) => void): void {
  out(`${r.journalWithDate} of ${r.datable} pages are journal pages with a journal-date.`);
  for (const p of r.leftAlone) out(`  left alone, has its own journal-date but is not system-category journal: ${p.title}  [${p.file}]`);
  for (const d of r.differences) printChange(d, out);
  out(`Re-check: ${r.differences.length} differences.`);
}

/** Runs the script on `argv`, printing through `out`; returns the exit code. */
export async function run(argv: string[], out: (line: string) => void = console.log): Promise<number> {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i === -1 ? undefined : argv[i + 1];
  };
  const dataDir = get('--data');
  if (!dataDir || !(await fs.pathExists(dataDir))) {
    out('✗ --data <page store directory> is required and must exist');
    return 1;
  }
  const audience = get('--audience');
  if (!audience || audience.startsWith('--')) {
    out('✗ --audience <name> is required: the audience written to each page. There is no default.');
    return 1;
  }
  const apply = argv.includes('--apply');
  const backupDir = get('--backup');

  if (argv.includes('--recheck')) {
    const result = await recheckJournalPages(dataDir, audience);
    printRecheck(result, out);
    return result.differences.length ? 1 : 0;
  }

  if (apply) {
    if (!backupDir) {
      out('✗ --apply needs --backup <dir>: a directory that does not exist yet, outside the page store');
      return 1;
    }
    const pid = serverRunning();
    if (pid) {
      out(`✗ The server is running (PID ${pid}). Stop it first, then re-run.`);
      return 1;
    }
    try {
      await backupStore(dataDir, backupDir);
    } catch (err) {
      out(`✗ ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    out(`Backup written to ${backupDir}. Remove it 7 days after the re-check passes.`);
  }

  const plan = await planJournalMigration(dataDir, audience);
  out(`# Journal pages: ${apply ? 'apply' : 'dry run, nothing is written'}`);
  out(`Audience it ${apply ? 'writes' : 'would write'}: ${audience}`);
  out('');
  const failed: Array<{ title: string; error: string }> = [];
  let written = 0;
  for (const c of plan.changes) {
    printChange(c, out);
    if (!apply) continue;
    try {
      const file = path.join(dataDir, c.file);
      await writeAtomically(file, editFrontmatter(await fs.readFile(file, 'utf8'), c.date, audience));
      written++;
    } catch (err) {
      failed.push({ title: c.title, error: err instanceof Error ? err.message : String(err) });
      out(`✗ Not written, left as it was: ${c.title}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (plan.cannotDate.length) {
    out('');
    out('## Pages it cannot date (not changed)');
    for (const c of plan.cannotDate) out(`- ${c.title}  [${c.file}]: ${c.reason}`);
  }
  const t = plan.totals;
  out('');
  out(
    `Scanned ${t.scanned} pages: ${plan.changes.length} ${apply ? `changed (${written} written, ${failed.length} failed)` : 'would change'}, ` +
      `${plan.cannotDate.length} cannot be dated, ${t.alreadyDated} already have a journal-date, ` +
      `${t.skippedPrivate} private journal-looking pages left alone, ${t.notJournal} not journal pages.`
  );

  if (!apply) {
    out('Nothing was written. Apply with --audience <name> --apply --backup <new dir outside the page store>.');
    return 0;
  }
  const after = await recheckJournalPages(dataDir, audience);
  printRecheck(after, out);
  out('Next: start the server, run a Directory Scan and a Search Index Rebuild so the page index and search find the new values.');
  out(`The backup at ${backupDir} is removed 7 days after the re-check passes.`);
  return failed.length || after.differences.length ? 1 : 0;
}

if (startedAs(process.argv[1], 'migrate-journal-pages')) {
  run(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      console.error('✗ migrate-journal-pages failed:', err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
