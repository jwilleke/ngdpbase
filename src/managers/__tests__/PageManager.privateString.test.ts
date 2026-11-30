/**
 * #2501: front matter that says `private: 'true'` (the string) is read as
 * private, so a save keeps the marker and the page stays out of sitemap.xml.
 */
vi.unmock('../PageManager');
vi.unmock('../../providers/VersioningFileProvider');
vi.unmock('../../providers/FileSystemProvider');
vi.unmock('../../utils/PageNameMatcher');

import fs from 'fs-extra';
import path from 'path';
import { actor } from '../../test-support/actors';
import { vaultCategories } from '../../test-support/vaults';
import { authorshipSite, type AuthorshipSite } from '../../test-support/authorshipSite';
import { allowingWriteDoor } from '../../__tests__/__fixtures__/pageWriteDoor';
import { isRestrictedByMetadata } from '../../utils/buildSitemap';
import { parsePageFrontmatter } from '../../utils/pageFrontmatter';
import logger from '../../utils/logger';

describe("a page saved with private: 'true' stays private (#2501)", () => {
  let site: AuthorshipSite;

  beforeEach(async () => {
    site = await authorshipSite({ config: { 'ngdpbase.system-category': vaultCategories() } });
    for (const [name, decider] of Object.entries(allowingWriteDoor())) site.managers.set(name, decider);
  });

  afterEach(async () => {
    await site.remove();
  });

  test.each(['true', 'True', 'TRUE'])('private: %j keeps its marker and is left out of the sitemap', async (value) => {
    const uuid = 'bbbbbbbb-0000-4000-8000-000000000001';
    await site.pageManager.savePage('My Notes', 'mine', { uuid, 'system-category': 'general', private: value }, actor('jim'));
    await site.pageManager.flushWriteQueue();

    const vaultFile = path.join(site.pagesDir, 'vaults', 'jim', 'default', `${uuid}.md`);
    expect(await fs.pathExists(vaultFile)).toBe(true);
    expect(await fs.readFile(vaultFile, 'utf8')).toMatch(/^private: true$/m);

    await site.pageManager.savePage('My Notes', 'mine again', { uuid, 'system-category': 'general', private: value }, actor('jim'));
    await site.pageManager.flushWriteQueue();

    const saved = await fs.readFile(vaultFile, 'utf8');
    expect(saved).toMatch(/^private: true$/m);
    expect(isRestrictedByMetadata(parsePageFrontmatter(saved).data)).toBe(true);
  });

  test('a page with no private key still saves as public', async () => {
    const uuid = 'bbbbbbbb-0000-4000-8000-000000000002';
    await site.pageManager.savePage('Open Notes', 'open', { uuid, 'system-category': 'general' }, actor('jim'));
    await site.pageManager.flushWriteQueue();
    expect(await fs.pathExists(path.join(site.pagesDir, `${uuid}.md`))).toBe(true);
  });
});

describe('a private page saved with a text private flag keeps its titles out of the log (#2501, #2178)', () => {
  let site: AuthorshipSite;

  beforeEach(async () => {
    vi.clearAllMocks();
    site = await authorshipSite({ config: { 'ngdpbase.system-category': vaultCategories() } });
    for (const [name, decider] of Object.entries(allowingWriteDoor())) site.managers.set(name, decider);
  });

  afterEach(async () => {
    await site.remove();
  });

  test.each(['true', 'True', 'TRUE'])('private: %j with normaliseTitle logs neither the given nor the normalised title', async (value) => {
    const given = 'Hidden/Plans';
    const normalised = 'Hidden-Plans';
    await site.pageManager.savePage(
      given,
      'mine',
      { uuid: 'bbbbbbbb-0000-4000-8000-000000000003', 'system-category': 'general', private: value },
      actor('jim'),
      { normaliseTitle: true }
    );
    await site.pageManager.flushWriteQueue();

    const lines = (['debug', 'info', 'warn', 'error'] as const).flatMap((level) =>
      vi.mocked(logger[level]).mock.calls.map((c) => c.map(String).join(' ')));
    expect(lines.some((l) => l.includes('Title normalised'))).toBe(true);
    expect(lines.filter((l) => l.includes(given) || l.includes(normalised))).toEqual([]);
  });

  test.each(['true', 'True', 'TRUE', ' true '])('private: %j on a save blocked by a content rule logs no title', async (value) => {
    const title = 'Secret Plans';
    site.managers.set('ValidationManager', {
      collectContentErrors: async () => [{ rule: 'no-raw-br', message: 'no raw br' }]
    });
    await site.pageManager
      .savePage(title, 'a<br>b', { uuid: 'bbbbbbbb-0000-4000-8000-000000000004', 'system-category': 'general', private: value }, actor('jim'))
      .catch(() => undefined);
    await site.pageManager.flushWriteQueue();

    const lines = (['debug', 'info', 'warn', 'error'] as const).flatMap((level) =>
      vi.mocked(logger[level]).mock.calls.map((c) => c.map(String).join(' ')));
    expect(lines.some((l) => l.includes('blocked for'))).toBe(true);
    expect(lines.filter((l) => l.includes(title))).toEqual([]);
  });
});
