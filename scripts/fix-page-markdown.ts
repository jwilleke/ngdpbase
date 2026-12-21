#!/usr/bin/env tsx
/**
 * Run the Markdown fix steps (#1332) across a page store — the migration form
 * of Convert to NCM.
 *
 * The steps are the ones PageManager.normalizePageContent runs
 * (src/converters/ncm/fix/): every step by default, or `--steps id,id`
 * exactly the named ones. The ids are listed by `--steps
 * list`. Every step is idempotent, so pages already fixed are skipped.
 *
 * By default a DRY RUN: reads page files, never writes them, and produces a
 * report of every page that would change, with a few changed lines each.
 *
 * With `--apply` it writes the same changes through PageManager, the door
 * every page write takes (#1341): validated, versioned, audited, and the
 * search index, link graph and rendered cache reconciled. One new version per
 * page, written by the system principal, with the page's own `lastModified`
 * kept, so Recent Changes is not flooded and date-sorted lists do not
 * reshuffle. Private pages are reported and never written: a store page is
 * written with its owner's keys under its store path, which a migration run
 * does not have, and saving it by its bare title would publish it. It refuses to
 * run while the server is up — two processes writing one page store corrupts
 * the index — so stop it first (`./server.sh stop <env>`) and start it after.
 * Each page is re-read and re-converted at apply time; the dry-run report is
 * never used as input.
 * Each page is saved on its own: a page whose save is refused (the HTML policy
 * refusing text the page already carried, say) is left as it was, named on the
 * console with the reason and in the report under Failed, and the other pages
 * are still written. After the writes every page is read again from disk and
 * run through the same steps, read-only: a public page whose save did not
 * throw and that still changes is counted as "left after apply" and named. The
 * exit code is 1 when any page failed or any is left after apply.
 *
 * Usage:
 *   npx tsx scripts/fix-page-markdown.ts --data /path/to/pages \
 *     [--steps jspwiki-bullets,bullet-markers] [--report private/fix-dry-run.md] \
 *     [--base-url https://host/view/]
 *   npx tsx scripts/fix-page-markdown.ts --data /path/to/pages --apply
 *
 * `--apply` boots the engine from the same `.env` the server uses, so `--data`
 * must be that instance's page directory; the script checks they match.
 *
 * The engine's start-up guard (#1693) refuses a process that is not the
 * `.env`'s PUID:PGID. A member of that group runs the script without sudo
 * with `--apply --as-group-member` (#2917): the mismatch is a warning, an
 * account outside the group is still refused, and new files get mode 660 in
 * the page store's group. Pages the script rewrites are then owned by the
 * person who ran it, not the service user; the group keeps read and write.
 *   npx tsx scripts/fix-page-markdown.ts --data /path/to/pages --apply --as-group-member
 *
 * Current pages only: `versions/` and `deleted/` are skipped.
 */

import fs from 'fs-extra';
import path from 'path';
import matter from 'gray-matter';
import { structuredPatch } from 'diff';
import { isPrivatePageFile, openSaveThroughDoor, pageFiles, startedAs, type SaveThroughDoor } from './lib/pageMigration.js';
import { FIX_STEPS, runFixes, selectFixSteps, type RunFixesOptions } from '../src/converters/ncm/fix/index.js';

/** Up to `max` changed lines, as `before → after`, from a line diff. */
function samples(before: string, after: string, max = 3): Array<{ line: number; before: string; after: string }> {
  const out: Array<{ line: number; before: string; after: string }> = [];
  for (const hunk of structuredPatch('', '', before, after, '', '', { context: 0 }).hunks) {
    const removed = hunk.lines.filter((l) => l.startsWith('-')).map((l) => l.slice(1));
    const added = hunk.lines.filter((l) => l.startsWith('+')).map((l) => l.slice(1));
    for (let i = 0; i < Math.max(removed.length, added.length) && out.length < max; i++) {
      const b = removed[i];
      const a = added[i];
      out.push({
        line: hunk.oldStart + i,
        before: b === undefined ? '(nothing)' : b.trim() === '' ? '(empty line)' : b,
        after: a === undefined ? '(removed)' : a.trim() === '' ? '(empty line)' : a
      });
    }
    if (out.length >= max) break;
  }
  return out;
}

interface PageChange {
  title: string;
  file: string;
  author: string;
  isPrivate: boolean;
  steps: string[];
  samples: Array<{ line: number; before: string; after: string }>;
}

/** What one pass over the page files did. */
export interface FixPassResult {
  changes: PageChange[];
  failed: Array<{ title: string; error: string }>;
  skippedPrivate: string[];
  stepCounts: Map<string, number>;
}

/**
 * Run the steps over `files`. With `save`, each changed page is written on
 * its own: a page whose save throws goes to `failed` and the pass carries on.
 * Each such page is then named through `log` with the reason the save gave, so
 * the operator sees which pages were left as they were. A page whose text the
 * HTML policy already refuses is one of them: the policy is never bypassed.
 */
export async function fixPages(
  files: string[],
  dataDir: string,
  options: RunFixesOptions,
  save: SaveThroughDoor | null,
  log: (line: string) => void = console.error
): Promise<FixPassResult> {
  const failed: Array<{ title: string; error: string }> = [];
  const skippedPrivate: string[] = [];
  const changes: PageChange[] = [];
  const stepCounts = new Map<string, number>();

  for (const file of files) {
    const raw = await fs.readFile(file, 'utf8');
    let parsed: matter.GrayMatterFile<string>;
    try {
      parsed = matter(raw);
    } catch {
      continue; // unparseable frontmatter is a page problem, not this migration's
    }
    const result = runFixes(parsed.content, options);
    if (!result.changes.length) continue;
    const data = parsed.data as Record<string, unknown>;
    const isPrivate = isPrivatePageFile(dataDir, file, data);
    // A private page is written only with its owner's keys, under its store
    // path — never by its bare title, which would publish it (#1341).
    if (save && isPrivate) {
      skippedPrivate.push(String(data['title'] ?? path.basename(file, '.md')));
      continue;
    }
    if (save) {
      const title = String(data['title'] ?? '');
      try {
        if (!title) throw new Error('page has no title');
        await save(title, result.content, data);
      } catch (err) {
        failed.push({ title: title || file, error: err instanceof Error ? err.message : String(err) });
        continue;
      }
    }
    for (const c of result.changes) stepCounts.set(c.step, (stepCounts.get(c.step) ?? 0) + 1);
    changes.push({
      title: String(data['title'] ?? path.basename(file, '.md')),
      file: path.relative(dataDir, file),
      author: String(data['author'] ?? ''),
      isPrivate,
      steps: result.changes.map((c) => c.step),
      samples: samples(parsed.content.replace(/\r/g, ''), result.content.replace(/\r/g, ''))
    });
  }
  for (const f of failed) log(`✗ Not saved, left as it was: ${f.title}: ${f.error}`);
  return { changes, failed, skippedPrivate, stepCounts };
}

/**
 * After `--apply`: read every page file again and run the steps read-only.
 * Returns the public pages that still change, leaving out private pages (never
 * written) and pages whose save was refused (already reported as failed).
 */
export async function recheckAfterApply(
  files: string[],
  dataDir: string,
  options: RunFixesOptions,
  failed: Array<{ title: string }>
): Promise<PageChange[]> {
  const { changes } = await fixPages(files, dataDir, options, null);
  const failedTitles = new Set(failed.map((f) => f.title));
  return changes.filter((c) => !c.isPrivate && !failedTitles.has(c.title));
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i === -1 ? undefined : argv[i + 1];
  };
  const apply = argv.includes('--apply');
  const stepsArg = get('--steps');
  if (stepsArg === 'list') {
    for (const s of FIX_STEPS) console.log(`${s.id}: ${s.summary}`);
    return;
  }
  const dataDir = get('--data');
  if (!dataDir || !(await fs.pathExists(dataDir))) {
    console.error('✗ --data <page store directory> is required and must exist');
    process.exit(1);
  }
  const options: RunFixesOptions = stepsArg ? { steps: stepsArg.split(',').map((s) => s.trim()) } : {};
  let stepIds: string[];
  try {
    stepIds = selectFixSteps(options).map((s) => s.id);
  } catch (err) {
    console.error(`✗ ${err instanceof Error ? err.message : String(err)} (see --steps list)`);
    process.exit(1);
  }
  const reportPath = get('--report') ?? `private/fix-${apply ? 'applied' : 'dry-run'}.md`;
  const baseUrl = get('--base-url');

  const save: SaveThroughDoor | null = apply
    ? await openSaveThroughDoor(dataDir, 'Markdown fix migration (scripts/fix-page-markdown.ts)')
    : null;

  const files = (await pageFiles(dataDir)).sort();
  const { changes, failed, skippedPrivate, stepCounts } = await fixPages(files, dataDir, options, save);

  const left = apply ? await recheckAfterApply(files, dataDir, options, failed) : [];

  const link = (title: string): string =>
    baseUrl ? `[${title.replace(/([[\]])/g, '\\$1')}](${baseUrl}${encodeURIComponent(title)})` : title;
  const privateCount = changes.filter((c) => c.isPrivate).length;

  const out: string[] = [
    `# Markdown fixes: ${apply ? 'applied' : 'dry run'}`,
    '',
    `Corpus: \`${dataDir}\`. Generated ${new Date().toISOString()}. ${apply ? 'Public pages were saved through PageManager as one version each by the system principal, keeping lastModified. Private pages were not written.' : 'Nothing was written.'}`,
    '',
    `- Pages scanned: ${files.length}`,
    `- Steps: ${stepIds.join(', ')}`,
    `- Pages ${apply ? 'changed' : 'that would change'}: ${changes.length}`,
    ...stepIds.map((id) => `  - ${id}: ${stepCounts.get(id) ?? 0}`),
    ...(apply ? [`- Pages that failed: ${failed.length}`, `- Left after apply: ${left.length}`] : []),
    `- Private pages among them: ${privateCount}${apply ? ' (not written: a private page needs its owner\'s session)' : ' (--apply leaves them alone: a private page needs its owner\'s session)'}`,
    '',
    ...FIX_STEPS.filter((st) => stepIds.includes(st.id)).map((st) => `- ${st.id}: ${st.summary}.`),
    '',
    '## Pages',
    ''
  ];
  for (const c of changes) {
    out.push(`- ${link(c.title)}: ${c.steps.join(', ')}${c.isPrivate ? ` (private, ${c.author || 'unknown'})` : ''}`);
    for (const s of c.samples) {
      out.push(`  - line ${s.line}: \`${s.before.replace(/`/g, "'")}\` → \`${s.after.replace(/`/g, "'")}\``);
    }
  }
  if (skippedPrivate.length) {
    out.push('', '## Private pages not written', '', 'Each needs its owner to convert it (Convert to NCM on the page).', '');
    for (const t of skippedPrivate) out.push(`- ${t}`);
  }
  if (failed.length) {
    out.push('', '## Failed', '');
    for (const f of failed) out.push(`- ${link(f.title)}: ${f.error}`);
  }
  if (left.length) {
    out.push('', '## Left after apply', '', 'Read again from disk after the writes; each still changes under the same steps.', '');
    for (const c of left) out.push(`- ${link(c.title)}: ${c.steps.join(', ')}`);
  }
  out.push('');

  await fs.ensureDir(path.dirname(reportPath));
  await fs.writeFile(reportPath, out.join('\n'), 'utf8');

  console.log(`Scanned ${files.length} pages: ${changes.length} ${apply ? 'changed' : 'would change'} (${stepIds.map((id) => `${id} ${stepCounts.get(id) ?? 0}`).join(', ')}); ${privateCount} private.${apply ? ` Private skipped: ${skippedPrivate.length}. Failed: ${failed.length}.` : ''}`);
  if (apply) {
    for (const c of left) console.error(`✗ Still changes after apply: ${c.title} (${c.steps.join(', ')})`);
    console.log(`Left after apply: ${left.length}`);
  }
  console.log(`Report: ${reportPath}`);
  if (apply) process.exit(failed.length || left.length ? 1 : 0);
}

if (startedAs(process.argv[1], 'fix-page-markdown')) {
  main().catch((err: unknown) => {
    console.error('✗ fix-page-markdown failed:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
