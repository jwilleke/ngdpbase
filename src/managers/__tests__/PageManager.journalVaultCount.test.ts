/**
 * #2889: /my/journal lists every private journal file in a vault.
 *
 * 23 hand-placed entries in `vaults/jim/journal/`, a real PageManager on a real
 * provider and JournalDataManager over them. An entry written by hand or by an
 * importer may carry `journal-date: 2026-08-02` unquoted, which YAML reads as a
 * Date, and a title with no date in it; it must still be listed under its date.
 */
vi.unmock('../../providers/VersioningFileProvider');
vi.unmock('../../providers/FileSystemProvider');
vi.unmock('../../utils/PageNameMatcher');

import fs from 'fs-extra';
import path from 'path';
import JournalDataManager from '../../../addons/journal/managers/JournalDataManager';
import { actor } from '../../test-support/actors';
import { systemContext } from '../../context/bootActions';
import { vaultKindCategories } from '../../test-support/vaults';
import { authorshipSite, type AuthorshipSite } from '../../test-support/authorshipSite';

const JIM = 'urn:uuid:11111111-1111-4111-8111-111111111111';

async function writeEntries(site: AuthorshipSite): Promise<void> {
  const dir = path.join(site.pagesDir, 'vaults', 'jim', 'journal');
  await fs.ensureDir(dir);
  for (let i = 0; i < 23; i++) {
    const date = `2026-08-${String(i + 1).padStart(2, '0')}`;
    const uuid = `aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12, '0')}`;
    await fs.writeFile(path.join(dir, `${uuid}.md`), [
      '---',
      `title: Entry ${i}`,
      `uuid: ${uuid}`,
      `slug: vaults--jim-journal-entry-${i}`,
      'system-category: journal',
      // Odd entries quote the date and the author, even ones do not.
      i % 2 ? `journal-date: '${date}'` : `journal-date: ${date}`,
      i % 2 ? `author: '${JIM}'` : `author: ${JIM}`,
      'private: true',
      '---',
      `Invented entry number ${i}.`
    ].join('\n'));
  }
}

describe('#2889 a vault of 23 private journal files', () => {
  let site: AuthorshipSite;
  beforeEach(async () => {
    site = await authorshipSite({
      accounts: { jim: JIM },
      config: { 'ngdpbase.system-category': vaultKindCategories({ default: {}, journal: {} }) }
    });
    await writeEntries(site);
    await site.restart();
    site.managers.set('SearchManager', { searchByCategory: async () => [] });
  });
  afterEach(async () => { await site.remove(); });

  test('/my/journal lists all 23, whether journal-date is quoted or not', async () => {
    const jim = actor('jim');
    const journal = new JournalDataManager(
      { getManager: (name: string) => site.managers.get(name) } as never,
      { systemContext: (reason: string) => systemContext(null, reason) }
    );
    const entries = await journal.listByAuthor('jim', jim, { limit: 1000, offset: 0 });
    expect(entries).toHaveLength(23);
    expect(entries.map((e) => e.journalDate).sort()[0]).toBe('2026-08-01');
  });
});
