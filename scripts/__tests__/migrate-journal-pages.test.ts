/**
 * #2911 — migrate the imported journal pages: category, journal-date,
 * audience. Every test runs on a page store under /tmp/2911/.
 */

import fs from 'fs-extra';
import path from 'path';
import matter from 'gray-matter';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { backupStore, planJournalMigration, recheckJournalPages, run } from '../migrate-journal-pages';

const ROOT = '/tmp/2911';
let work: string;
let store: string;

beforeEach(async () => {
  await fs.ensureDir(ROOT);
  work = await fs.mkdtemp(path.join(ROOT, 'case-'));
  store = path.join(work, 'pages');
  await fs.ensureDir(store);
});
afterEach(async () => {
  await fs.remove(work);
});

// The body is odd on purpose: CRLF, a `---` rule, unicode, no final newline.
const ODD_BODY = 'Line one\r\n---\r\nStill body: yes\r\n\r\n* café — über\r\nlast line, no newline';

async function put(rel: string, front: string, body = 'Body.\n'): Promise<string> {
  const file = path.join(store, rel);
  await fs.ensureDir(path.dirname(file));
  await fs.writeFile(file, `---\n${front}\n---\n${body}`, 'utf8');
  return file;
}

async function seed(): Promise<Record<string, string>> {
  return {
    imported: await put(
      '2018-03-09-1-journal-jim.md',
      [
        'title: 2018-03-09-1-journal-jim',
        'uuid: e6477a15-3ba0-4c1a-a24a-255650829e81',
        'system-category: general',
        'author: jim',
        'audience:',
        '  - admin',
        '  - editor',
        '  - contributor',
        'user-keywords:',
        '  - journal',
        'lastModified: 2026-12-20T07:57:57.000Z'
      ].join('\n'),
      ODD_BODY
    ),
    explicit: await put(
      '2019-05-01-1-journal-jim.md',
      'title: 2019-05-01-1-journal-jim\nsystem-category: general\njournal-date: 2019-05-02\naudience:\n  - admin\n'
    ),
    midTitle: await put(
      'Journal-2026-05-24.md',
      'title: Journal — 2026-05-24\nsystem-category: journal\nauthor: jim\nuser-keywords:\n  - journal\n  - trip'
    ),
    impossible: await put('2018-13-45-1-journal-jim.md', 'title: 2018-13-45-1-journal-jim\nsystem-category: general'),
    noDate: await put('Journal-notes.md', 'title: Journal notes\nsystem-category: journal'),
    notJournal: await put('2020-01-01-meeting.md', 'title: 2020-01-01 Meeting notes\nsystem-category: general\n'),
    private: await put('private/jim/default/2017-01-01-1-journal-jim.md', 'title: 2017-01-01-1-journal-jim\nprivate: true'),
    vault: await put('vaults/jim/journal/2016-02-02-1-journal-jim.md', 'title: 2016-02-02-1-journal-jim\nsystem-category: journal')
  };
}

async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (d: string): Promise<void> => {
    for (const e of await fs.readdir(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) await walk(full);
      else out[path.relative(dir, full)] = await fs.readFile(full, 'utf8');
    }
  };
  await walk(dir);
  return out;
}

describe('planJournalMigration (the dry run)', () => {
  it('plans the imported page: category, date from the title, audience; keywords stay', async () => {
    await seed();
    const plan = await planJournalMigration(store);
    const page = plan.changes.find((c) => c.title === '2018-03-09-1-journal-jim');
    expect(page?.date).toBe('2018-03-09');
    expect(page?.fields.map((f) => f.field)).toEqual(['system-category', 'journal-date', 'audience']);
    expect(page?.fields[0]).toMatchObject({ before: 'general', after: 'journal' });
    expect(page?.fields[1]).toMatchObject({ after: '2018-03-09' });
    expect(page?.fields[2]).toMatchObject({ before: 'admin, editor, contributor', after: 'Authenticated' });
  });

  it('takes the first valid date anywhere in the title', async () => {
    await seed();
    const plan = await planJournalMigration(store);
    const page = plan.changes.find((c) => c.title === 'Journal — 2026-05-24');
    expect(page?.date).toBe('2026-05-24');
    expect(page?.fields.map((f) => f.field)).toEqual(['journal-date', 'audience']);
  });

  it('leaves a page with a journal-date alone and counts it', async () => {
    await seed();
    const plan = await planJournalMigration(store);
    expect(plan.changes.map((c) => c.title)).not.toContain('2019-05-01-1-journal-jim');
    expect(plan.totals.alreadyDated).toBe(1);
  });

  it('lists the pages it cannot date, with the reason', async () => {
    await seed();
    const plan = await planJournalMigration(store);
    const byTitle = Object.fromEntries(plan.cannotDate.map((c) => [c.title, c.reason]));
    expect(Object.keys(byTitle).sort()).toEqual(['2018-13-45-1-journal-jim', 'Journal notes']);
    expect(byTitle['2018-13-45-1-journal-jim']).toMatch(/not a calendar date/);
    expect(byTitle['Journal notes']).toMatch(/no date/);
  });

  it('ignores a non-journal page that has a date in its title', async () => {
    await seed();
    const plan = await planJournalMigration(store);
    const named = [...plan.changes.map((c) => c.title), ...plan.cannotDate.map((c) => c.title)];
    expect(named).not.toContain('2020-01-01 Meeting notes');
    expect(plan.totals.notJournal).toBe(1);
  });

  it('never plans a private or vault page: widening its audience would publish it', async () => {
    await seed();
    const plan = await planJournalMigration(store);
    const named = plan.changes.map((c) => c.title);
    expect(named).not.toContain('2017-01-01-1-journal-jim');
    expect(named).not.toContain('2016-02-02-1-journal-jim');
    expect(plan.totals.skippedPrivate).toBe(2);
  });

  it('writes nothing', async () => {
    await seed();
    const before = await snapshot(work);
    await planJournalMigration(store);
    await run(['--data', store], () => {});
    expect(await snapshot(work)).toEqual(before);
  });
});

describe('--apply', () => {
  it('refuses without a backup directory, and writes nothing', async () => {
    await seed();
    const before = await snapshot(work);
    const lines: string[] = [];
    const code = await run(['--data', store, '--apply'], (l) => lines.push(l));
    expect(code).toBe(1);
    expect(lines.join('\n')).toMatch(/--backup/);
    expect(await snapshot(work)).toEqual(before);
  });

  it('refuses a backup directory that already exists', async () => {
    await seed();
    const backup = path.join(work, 'bk');
    await fs.ensureDir(backup);
    const code = await run(['--data', store, '--apply', '--backup', backup], () => {});
    expect(code).toBe(1);
    expect(await fs.readdir(backup)).toEqual([]);
  });

  it('refuses a backup directory inside the page store', async () => {
    await seed();
    const before = await snapshot(work);
    const code = await run(['--data', store, '--apply', '--backup', path.join(store, 'bk')], () => {});
    expect(code).toBe(1);
    expect(await snapshot(work)).toEqual(before);
  });

  it('copies the store first, says where, and says when it is removed', async () => {
    await seed();
    const backup = path.join(work, 'backups', '2908-test');
    const lines: string[] = [];
    const code = await run(['--data', store, '--apply', '--backup', backup], (l) => lines.push(l));
    expect(code).toBe(0);
    const out = lines.join('\n');
    expect(out).toContain(backup);
    expect(out).toMatch(/7 days after the re-check passes/);
    const copy = await fs.readFile(path.join(backup, '2018-03-09-1-journal-jim.md'), 'utf8');
    expect(copy).toContain('system-category: general');
    expect(copy).not.toContain('journal-date');
  });

  it('changes frontmatter only: body bytes, other keys and their order stay', async () => {
    const files = await seed();
    const before = await snapshot(store);
    const raw = await fs.readFile(files.imported, 'utf8');
    const code = await run(['--data', store, '--apply', '--backup', path.join(work, 'bk')], () => {});
    expect(code).toBe(0);

    const after = await fs.readFile(files.imported, 'utf8');
    expect(after.endsWith(`\n---\n${ODD_BODY}`)).toBe(true);
    const parsed = matter(after);
    expect(parsed.content).toBe(matter(raw).content);
    expect(parsed.data['system-category']).toBe('journal');
    expect(parsed.data['journal-date']).toBe('2018-03-09');
    expect(parsed.data['audience']).toEqual(['Authenticated']);
    expect(parsed.data['user-keywords']).toEqual(['journal']);
    expect(Object.keys(parsed.data)).toEqual([
      'title', 'uuid', 'system-category', 'author', 'audience', 'user-keywords', 'lastModified', 'journal-date'
    ]);
    expect(after).toContain('lastModified: 2026-12-20T07:57:57.000Z');

    const mid = matter(await fs.readFile(files.midTitle, 'utf8'));
    expect(mid.data['journal-date']).toBe('2026-05-24');
    expect(mid.data['user-keywords']).toEqual(['journal', 'trip']);

    const afterAll = await snapshot(store);
    for (const key of ['explicit', 'impossible', 'noDate', 'notJournal', 'private', 'vault']) {
      const rel = path.relative(store, files[key]);
      expect(afterAll[rel]).toBe(before[rel]);
    }
  });

  it('leaves no temporary file in any folder', async () => {
    await seed();
    await run(['--data', store, '--apply', '--backup', path.join(work, 'bk')], () => {});
    const names = Object.keys(await snapshot(store)).map((p) => path.basename(p));
    expect(names.filter((n) => !n.endsWith('.md'))).toEqual([]);
  });

  it('is a no-op when run again', async () => {
    await seed();
    await run(['--data', store, '--apply', '--backup', path.join(work, 'bk1')], () => {});
    const once = await snapshot(store);
    await run(['--data', store, '--apply', '--backup', path.join(work, 'bk2')], () => {});
    expect(await snapshot(store)).toEqual(once);
  });
});

describe('--recheck', () => {
  it('lists the differences before the apply and reports 0 after it', async () => {
    await seed();
    const before = await recheckJournalPages(store);
    expect(before.differences.map((d) => d.title).sort()).toEqual(['2018-03-09-1-journal-jim', 'Journal — 2026-05-24']);

    await run(['--data', store, '--apply', '--backup', path.join(work, 'bk')], () => {});
    const after = await recheckJournalPages(store);
    expect(after.differences).toEqual([]);
    expect(after.journalWithDate).toBe(2);
    expect(after.datable).toBe(3);
    // Left alone on purpose (it has its own journal-date), so it is named, not counted as a difference.
    expect(after.leftAlone.map((p) => p.title)).toEqual(['2019-05-01-1-journal-jim']);
  });

  it('prints the count and exits 1 while differences remain, 0 when none', async () => {
    await seed();
    const lines: string[] = [];
    expect(await run(['--data', store, '--recheck'], (l) => lines.push(l))).toBe(1);
    expect(lines.join('\n')).toMatch(/2 differences/);

    await run(['--data', store, '--apply', '--backup', path.join(work, 'bk')], () => {});
    const again: string[] = [];
    expect(await run(['--data', store, '--recheck'], (l) => again.push(l))).toBe(0);
    expect(again.join('\n')).toMatch(/0 differences/);
    expect(again.join('\n')).toMatch(/2 of 3 pages/);
  });
});

describe('backupStore', () => {
  it('copies every file, including those in sub-folders', async () => {
    await seed();
    const backup = path.join(work, 'copy');
    await backupStore(store, backup);
    expect(await snapshot(backup)).toEqual(await snapshot(store));
  });
});
