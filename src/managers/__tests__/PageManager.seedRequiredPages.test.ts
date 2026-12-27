/**
 * @file PageManager.seedRequiredPages.test.ts
 * @description Required pages are seeded once per site, through the shared
 * shipped-page seeder (#1405, epic #1404).
 *
 * - A required page new in a release appears at the next start-up, on every site.
 * - A required page removed on the site stays removed (#954), whatever the
 *   provider: the site's seeded-pages record remembers it after the trash forgets.
 * - Pages in a system-category with no storageLocation (never stored on the site) are never seeded.
 *
 * Real PageManager and FileSystemProvider over temp directories; teardown removes
 * only the mkdtemp directory.
 */
// The real provider: the seeder's lookups and saves are what is under test.
vi.unmock('../../providers/FileSystemProvider');
vi.unmock('../../providers/VersioningFileProvider');
vi.unmock('../PageManager');

import path from 'path';
import os from 'os';
import { promises as fs } from 'fs';
import fse from 'fs-extra';
import matter from 'gray-matter';
import { pageSourceHash, REQUIRED_SOURCE_HASH_KEY } from '../../utils/addonPageSync';
import { TEST_ACTOR } from '../../test-support/actors';
import { systemContext } from '../../context/bootActions';
import { SEEDED_SHIPPED_PAGES_FILE, SeededShippedPages } from '../../utils/seededShippedPages';
import { withWriteDoorAllowing } from '../../__tests__/__fixtures__/pageWriteDoor';

vi.mock('../../utils/logger', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  }
}));

import logger from '../../utils/logger';
import PageManager from '../PageManager';
import { CORE_PAGE_PROVIDER_KEY } from '../../context/corePageProviderKey';

const SYSTEM_CATEGORIES = {
  general: { label: 'general', storageLocation: { defaultstore: 'pages/' } },
  system: { label: 'system', storageLocation: { defaultstore: 'pages/' } },
  documentation: { label: 'documentation', storageLocation: { defaultstore: 'pages/' } },
  developer: { label: 'developer' }
};

/** The system principal's job, as the boot seed and Sync run. */
const TEST_SYSTEM_JOB = systemContext({ getManager: () => null }, 'test: seed shipped pages');

const uuid = (n: number) => `aaaaaaaa-0000-0000-0000-${String(n).padStart(12, '0')}`;

describe('PageManager.seedRequiredPages() — seeded once per site (#1405)', () => {
  let tmpDir: string;
  let requiredDir: string;
  let pagesDir: string;
  let instanceDir: string;
  let notify: ReturnType<typeof vi.fn>;

  const writeSource = async (n: number, title: string, category?: string, extra: Record<string, unknown> = {}) => {
    const data: Record<string, unknown> = { title, uuid: uuid(n), slug: title.toLowerCase().replace(/\s+/g, '-'), ...extra };
    if (category) data['system-category'] = category;
    await fse.writeFile(path.join(requiredDir, `${uuid(n)}.md`), matter.stringify(`Body of ${title}.\n`, data));
  };

  const makeEngine = () => {
    notify = vi.fn().mockResolvedValue(undefined);
    const cm = {
      getProperty: vi.fn((key: string, def: unknown) => {
        const map: Record<string, unknown> = {
          'ngdpbase.page.enabled': true,
          'ngdpbase.page.provider': 'filesystemprovider',
          'ngdpbase.page.provider.filesystem.storagedir': pagesDir,
          'ngdpbase.page.provider.filesystem.requiredpagesdir': requiredDir,
          'ngdpbase.system-category': SYSTEM_CATEGORIES,
          'ngdpbase.version': '5.45.0'
        };
        return map[key] !== undefined ? map[key] : def;
      }),
      getResolvedDataPath: vi.fn((key: string, def: unknown) => (key === 'ngdpbase.page.provider.filesystem.storagedir' ? pagesDir : def)),
      getInstanceDataFolder: vi.fn(() => instanceDir)
    };
    return {
      // #1815: the write door's deciders allow; seeding is the subject here.
      getManager: vi.fn(
        withWriteDoorAllowing((name: string) => {
          if (name === 'ConfigurationManager') return cm;
          if (name === 'NotificationManager') return { notifyAdmins: notify };
          if (name === 'AddonsManager') return { getAddonVersion: (slug: string) => (slug === 'demo' ? '2.3.0' : undefined) };
          return null;
        })
      )
    };
  };

  /** A booted PageManager, seeded the way the engine does at the end of start-up. */
  const boot = async () => {
    const pm = new PageManager(makeEngine());
    await pm.initialize();
    await pm.seedRequiredPages();
    return pm;
  };

  const liveFiles = async () => (await fs.readdir(pagesDir)).filter((f) => f.endsWith('.md')).sort();

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-seed-test-'));
    requiredDir = path.join(tmpDir, 'required-pages');
    pagesDir = path.join(tmpDir, 'slow', 'pages');
    instanceDir = path.join(tmpDir, 'fast');
    await fse.ensureDir(requiredDir);
    await fse.ensureDir(pagesDir);
    await fse.ensureDir(instanceDir);
    vi.mocked(logger.warn).mockClear();
  });

  afterEach(async () => {
    // Scoped to this test's mkdtemp directory — never a project path.
    await fse.remove(tmpDir);
  });

  test('a fresh site gets every required page, stamped with its body hash', async () => {
    await writeSource(1, 'Alpha', 'documentation');
    await writeSource(2, 'Beta', 'system');

    await boot();

    expect(await liveFiles()).toEqual([`${uuid(1)}.md`, `${uuid(2)}.md`]);
    const seeded = matter(await fs.readFile(path.join(pagesDir, `${uuid(1)}.md`), 'utf8'));
    expect(seeded.data[REQUIRED_SOURCE_HASH_KEY]).toBe(pageSourceHash(seeded.content));
    expect(seeded.data['user-modified']).toBeUndefined();
  });

  test('initialize() alone seeds nothing — seeding waits for the end of engine start-up', async () => {
    await writeSource(1, 'Alpha', 'documentation');

    await new PageManager(makeEngine()).initialize();

    expect(await liveFiles()).toEqual([]);
  });

  test('the site records what it seeded, in the instance data folder', async () => {
    await writeSource(1, 'Alpha', 'documentation');

    await boot();

    const record = await fse.readJson(path.join(instanceDir, SEEDED_SHIPPED_PAGES_FILE));
    expect(Object.keys(record.sources['required-pages'].seeded)).toEqual([uuid(1)]);
  });

  test('a page new in a release appears at the next start-up', async () => {
    await writeSource(1, 'Alpha', 'documentation');
    await boot();

    await writeSource(2, 'New In Release', 'documentation');
    await boot();

    expect(await liveFiles()).toContain(`${uuid(2)}.md`);
  });

  test('#954: a page removed on the site stays removed — no trash needed', async () => {
    // filesystemprovider deletes outright; only the record remembers the page.
    await writeSource(1, 'Alpha', 'documentation');
    await writeSource(2, 'Beta', 'documentation');
    const pm = await boot();
    expect(await pm.deletePage(uuid(2), { origin: 'test', user: 'admin' })).toBe(true);

    await boot();

    expect(await liveFiles()).toEqual([`${uuid(1)}.md`]);
  });

  test('a page in the trash is not seeded, and is recorded', async () => {
    await writeSource(1, 'Alpha', 'documentation');
    const pm = new PageManager(makeEngine());
    await pm.initialize();
    const provider = pm.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY) as unknown as { isPageDeleted?: (u: string) => boolean };
    provider.isPageDeleted = (u: string) => u === uuid(1);

    const report = await pm.seedShippedPages({ id: 'required-pages', label: 'required-pages', dir: requiredDir, stampKey: REQUIRED_SOURCE_HASH_KEY }, { origin: 'test', user: 'system' });

    expect(report.seeded).toEqual([]);
    expect(report.removed).toEqual(['Alpha']);
    const record = await fse.readJson(path.join(instanceDir, SEEDED_SHIPPED_PAGES_FILE));
    expect(record.sources['required-pages'].seeded[uuid(1)]).toBeDefined();
  });

  test('an established site without a record starts it from its live pages and does not rewrite them', async () => {
    await writeSource(1, 'Alpha', 'documentation');
    const livePath = path.join(pagesDir, `${uuid(1)}.md`);
    await fse.writeFile(livePath, matter.stringify('Locally edited body.\n', { title: 'Alpha', uuid: uuid(1), slug: 'alpha' }));

    await boot();

    // Nothing rewrites it: the body is the site's own.
    const live = matter(await fs.readFile(livePath, 'utf8'));
    expect(live.content).toContain('Locally edited body.');
    expect(live.data[REQUIRED_SOURCE_HASH_KEY]).toBeUndefined();
    const record = await fse.readJson(path.join(instanceDir, SEEDED_SHIPPED_PAGES_FILE));
    expect(record.sources['required-pages'].seeded[uuid(1)]).toBeDefined();
  });

  test('the install marker no longer decides anything: an installed site still gets a new page', async () => {
    await fse.writeFile(path.join(instanceDir, '.install-complete'), '');
    await writeSource(1, 'Alpha', 'documentation');
    await fse.writeFile(path.join(pagesDir, 'existing.md'), '# existing');

    await boot();

    expect(await liveFiles()).toContain(`${uuid(1)}.md`);
  });

  test('repo-only pages are never seeded', async () => {
    await writeSource(1, 'Dev Page', 'developer');
    await writeSource(2, 'Docs', 'documentation');

    await boot();

    expect(await liveFiles()).toEqual([`${uuid(2)}.md`]);
  });

  describe('#1408 stamp backfill', () => {
    const livePath = (n: number) => path.join(pagesDir, `${uuid(n)}.md`);
    /** A live copy written before stamps existed: same frontmatter as the source, no stamp. */
    const writeUnstampedLive = async (n: number, title: string, body: string) => {
      await fse.writeFile(
        livePath(n),
        matter.stringify(body, {
          title,
          uuid: uuid(n),
          slug: title.toLowerCase(),
          'system-category': 'documentation',
          lastModified: '2026-01-01T00:00:00.000Z'
        })
      );
    };

    test('a live page with no stamp whose text matches the source is stamped, keeping lastModified', async () => {
      await writeSource(1, 'Alpha', 'documentation');
      await writeUnstampedLive(1, 'Alpha', 'Body of Alpha.\n');

      await boot();

      const live = matter(await fs.readFile(livePath(1), 'utf8'));
      expect(live.data[REQUIRED_SOURCE_HASH_KEY]).toBe(pageSourceHash(live.content));
      expect(new Date(live.data.lastModified as string).toISOString()).toBe('2026-01-01T00:00:00.000Z');
    });

    test('a live page with no stamp whose text differs is left unstamped and reported', async () => {
      await writeSource(1, 'Alpha', 'documentation');
      await writeUnstampedLive(1, 'Alpha', 'Edited on this site.\n');

      const pm = new PageManager(makeEngine());
      await pm.initialize();
      const report = await pm.seedShippedPages(pm.requiredPagesSource(), { origin: 'test', user: 'system' });

      expect(report.unstamped).toEqual(['Alpha']);
      expect(report.stamped).toEqual([]);
      const live = matter(await fs.readFile(livePath(1), 'utf8'));
      expect(live.content).toContain('Edited on this site.');
      expect(live.data[REQUIRED_SOURCE_HASH_KEY]).toBeUndefined();
    });

    test('the backfill is one-time: the next start-up stamps nothing', async () => {
      await writeSource(1, 'Alpha', 'documentation');
      await writeUnstampedLive(1, 'Alpha', 'Body of Alpha.\n');
      await boot();

      const pm = new PageManager(makeEngine());
      await pm.initialize();
      const report = await pm.seedShippedPages(pm.requiredPagesSource(), { origin: 'test', user: 'system' });

      expect(report.stamped).toEqual([]);
      expect(report.present).toBe(1);
    });
  });

  describe('#2389 slice 3 release label', () => {
    const ADMIN = { origin: 'test', user: 'admin' } as never;
    const livePath = (n: number) => path.join(pagesDir, `${uuid(n)}.md`);
    const meta = { title: 'Alpha', uuid: uuid(1), slug: 'alpha', 'system-category': 'documentation' };
    const writeLive = (body: string, extra: Record<string, unknown>) => fse.writeFile(livePath(1), matter.stringify(body, { ...meta, lastModified: '2026-01-01T00:00:00.000Z', ...extra }));
    const readLive = async () => matter(await fs.readFile(livePath(1), 'utf8'));

    test('a page seeded new carries the ngdpbase version as its release', async () => {
      await writeSource(1, 'Alpha', 'documentation');
      await boot();
      expect((await readLive()).data['required-source-release']).toBe('5.45.0');
    });

    test('an add-on page carries that add-on\'s own version, under its own key', async () => {
      const addonDir = path.join(tmpDir, 'addon-pages');
      await fse.ensureDir(addonDir);
      await fse.writeFile(path.join(addonDir, 'help.md'), matter.stringify('Addon help.\n', { title: 'Alpha', uuid: uuid(1), slug: 'alpha' }));
      const pm = await boot();
      await pm.syncShippedPages(pm.addonPagesSource('demo', addonDir), [uuid(1)], {}, ADMIN);
      const live = await readLive();
      expect(live.data['addon-source-release']).toBe('2.3.0');
      expect(live.data['required-source-release']).toBeUndefined();
    });

    test('an add-on whose version is unknown gets no label rather than a wrong one', async () => {
      const addonDir = path.join(tmpDir, 'addon-pages');
      await fse.ensureDir(addonDir);
      await fse.writeFile(path.join(addonDir, 'help.md'), matter.stringify('Addon help.\n', { title: 'Alpha', uuid: uuid(1), slug: 'alpha' }));
      const pm = await boot();
      await pm.syncShippedPages(pm.addonPagesSource('other', addonDir), [uuid(1)], {}, ADMIN);
      expect((await readLive()).data['addon-source-release']).toBeUndefined();
    });

    test('Sync replaces an older label with the current release', async () => {
      await writeSource(1, 'Alpha', 'documentation');
      const pm = await boot();
      await writeLive('Old body.\n', { [REQUIRED_SOURCE_HASH_KEY]: pageSourceHash('Old body.\n'), 'required-source-release': '5.43.0' });
      await pm.refreshPageList();
      await pm.syncShippedPages(pm.requiredPagesSource(), [uuid(1)], {}, ADMIN);
      expect((await readLive()).data['required-source-release']).toBe('5.45.0');
    });

    test('a stamped page that already matches the shipped text is backfilled, keeping lastModified and its text', async () => {
      await writeSource(1, 'Alpha', 'documentation');
      await writeLive('Body of Alpha.\n', { [REQUIRED_SOURCE_HASH_KEY]: pageSourceHash('Body of Alpha.\n') });
      await boot();
      const live = await readLive();
      expect(live.data['required-source-release']).toBe('5.45.0');
      expect(live.content).toBe('Body of Alpha.\n');
      expect(new Date(live.data.lastModified as string).toISOString()).toBe('2026-01-01T00:00:00.000Z');
    });

    test('an unstamped page that matches gets its stamp and its label together', async () => {
      await writeSource(1, 'Alpha', 'documentation');
      await writeLive('Body of Alpha.\n', {});
      await boot();
      const live = await readLive();
      expect(live.data[REQUIRED_SOURCE_HASH_KEY]).toBe(pageSourceHash('Body of Alpha.\n'));
      expect(live.data['required-source-release']).toBe('5.45.0');
    });

    test('a stamped page that is behind the shipped text gets no label, so the row says an earlier release', async () => {
      await writeSource(1, 'Alpha', 'documentation');
      await writeLive('Older body.\n', { [REQUIRED_SOURCE_HASH_KEY]: pageSourceHash('Older body.\n') });
      await boot();
      const live = await readLive();
      expect(live.data['required-source-release']).toBeUndefined();
      expect(live.content).toBe('Older body.\n');
    });

    test('a page that is relabelled is read again, so a later step sees the new label', async () => {
      await writeSource(1, 'Alpha', 'documentation');
      await writeLive('Body of Alpha.\n', { [REQUIRED_SOURCE_HASH_KEY]: pageSourceHash('Body of Alpha.\n'), 'required-source-release': '5.43.0' });
      const pm = new PageManager(makeEngine());
      await pm.initialize();
      await pm.refreshPageList();
      const seen: unknown[] = [];
      await pm.seedShippedPages({ ...pm.requiredPagesSource(), onPresent: async (page) => { seen.push((page.metadata as Record<string, unknown>)['required-source-release']); } }, { origin: 'test', user: 'system' });
      expect(seen).toEqual(['5.45.0']);
    });

    test('the label write keeps the editor, user-modified and the kept mark', async () => {
      await writeSource(1, 'Alpha', 'documentation');
      await writeLive('Body of Alpha.\n', {
        [REQUIRED_SOURCE_HASH_KEY]: pageSourceHash('Body of Alpha.\n'),
        editor: 'alice',
        'user-modified': true,
        'kept-edited': true,
        'kept-shipped-hash': pageSourceHash('Older shipped.\n'),
        'kept-working-parts': ['x']
      });
      await boot();
      const live = (await readLive()).data;
      expect(live['required-source-release']).toBe('5.45.0');
      expect(live.editor).toBe('alice');
      expect(live['user-modified']).toBe(true);
      expect(live['kept-edited']).toBe(true);
      expect(live['kept-shipped-hash']).toBe(pageSourceHash('Older shipped.\n'));
      expect(live['kept-working-parts']).toEqual(['x']);
    });

    test('a backfilled label is written once: the next start-up changes nothing', async () => {
      await writeSource(1, 'Alpha', 'documentation');
      await writeLive('Body of Alpha.\n', { [REQUIRED_SOURCE_HASH_KEY]: pageSourceHash('Body of Alpha.\n') });
      await boot();
      const before = await fs.readFile(livePath(1), 'utf8');
      const pm = new PageManager(makeEngine());
      await pm.initialize();
      const saves = vi.spyOn(pm, 'savePage');
      await pm.seedShippedPages(pm.requiredPagesSource(), { origin: 'test', user: 'system' });
      expect(saves).not.toHaveBeenCalled();
      expect(await fs.readFile(livePath(1), 'utf8')).toBe(before);
    });
  });

  describe('#1412 a site can decline a shipped page', () => {
    test('a declined page is not seeded and is not a failure', async () => {
      await writeSource(1, 'Alpha', 'documentation');
      const record = await SeededShippedPages.load(instanceDir);
      record.decline('required-pages', uuid(1), { at: 'now', by: 'admin', reason: "slug 'alpha' already exists under UUID other" });
      await record.save();

      const pm = new PageManager(makeEngine());
      await pm.initialize();
      const report = await pm.seedShippedPages(pm.requiredPagesSource(), { origin: 'test', user: 'system' });

      expect(report.declined).toEqual(['Alpha']);
      expect(report.seeded).toEqual([]);
      expect(report.failed).toEqual([]);
      expect(await liveFiles()).toEqual([]);
    });

    test('a decline of another source does not stop this one', async () => {
      await writeSource(1, 'Alpha', 'documentation');
      const record = await SeededShippedPages.load(instanceDir);
      record.decline('addon:demo', uuid(1), { at: 'now', by: 'admin', reason: 'declined for the addon' });
      await record.save();

      await boot();

      expect(await liveFiles()).toEqual([`${uuid(1)}.md`]);
    });
  });

  describe("#2255 shipped pages carry no access stamp; add-on pages are the add-on's", () => {
    const livePath = (n: number) => path.join(pagesDir, `${uuid(n)}.md`);

    test('a new required page is not stamped, and is authored by the system principal', async () => {
      await writeSource(1, 'Alpha', 'documentation');
      await writeSource(2, 'Beta', 'system');

      await boot();

      for (const n of [1, 2]) {
        const live = matter(await fs.readFile(livePath(n), 'utf8')).data;
        expect(live.access).toBeUndefined();
        expect(live.author).toBe('system');
      }
    });

    test('a live required page with no access is left as it is', async () => {
      await writeSource(1, 'Alpha', 'documentation');
      const body = 'Body of Alpha.\n';
      await fse.writeFile(
        livePath(1),
        matter.stringify(body, {
          title: 'Alpha',
          uuid: uuid(1),
          slug: 'alpha',
          'system-category': 'documentation',
          lastModified: '2026-01-01T00:00:00.000Z',
          [REQUIRED_SOURCE_HASH_KEY]: pageSourceHash(body),
          // already labelled for this release (#2389 slice 3), so nothing is written
          'required-source-release': '5.45.0'
        })
      );
      const before = await fs.readFile(livePath(1), 'utf8');

      await boot();

      expect(await fs.readFile(livePath(1), 'utf8')).toBe(before);
    });

    describe("an add-on's pages", () => {
      let addonDir: string;
      const writeAddonSource = async (n: number, title: string) => {
        await fse.writeFile(
          path.join(addonDir, `${uuid(n)}.md`),
          matter.stringify(`Body of ${title}.\n`, {
            title,
            uuid: uuid(n),
            slug: title.toLowerCase(),
            'system-category': 'documentation'
          })
        );
      };

      beforeEach(async () => {
        addonDir = path.join(tmpDir, 'addon-pages');
        await fse.ensureDir(addonDir);
      });

      test('a new copy is authored by the add-on, addon:<slug>', async () => {
        await writeAddonSource(3, 'Calendar');
        const pm = await boot();

        await pm.seedShippedPages(pm.addonPagesSource('calendar', addonDir), TEST_SYSTEM_JOB);

        const live = matter(await fs.readFile(livePath(3), 'utf8')).data;
        expect(live.author).toBe('addon:calendar');
        expect(live.addon).toBe('calendar');
        expect(live.access).toBeUndefined();
      });

      test('Sync re-stamps a copy the system principal authored, and keeps any other author', async () => {
        await writeAddonSource(3, 'Calendar');
        await writeAddonSource(4, 'Reserve');
        await fse.writeFile(livePath(3), matter.stringify('Old body.\n', { title: 'Calendar', uuid: uuid(3), slug: 'calendar', author: 'system', 'system-category': 'documentation' }));
        await fse.writeFile(livePath(4), matter.stringify('Old body.\n', { title: 'Reserve', uuid: uuid(4), slug: 'reserve', author: 'urn:uuid:11111111-1111-4111-8111-111111111111', 'system-category': 'documentation' }));
        const pm = await boot();

        await pm.syncShippedPages(pm.addonPagesSource('calendar', addonDir), [uuid(3), uuid(4)], { force: true }, TEST_SYSTEM_JOB);

        expect(matter(await fs.readFile(livePath(3), 'utf8')).data.author).toBe('addon:calendar');
        expect(matter(await fs.readFile(livePath(4), 'utf8')).data.author).toBe('urn:uuid:11111111-1111-4111-8111-111111111111');
      });

      test("shippedAuthor from anyone but the system principal's job is ignored", async () => {
        const pm = await boot();

        await pm.savePage('Mine', 'Body.\n', { title: 'Mine', uuid: uuid(5), slug: 'mine', 'system-category': 'general' }, TEST_ACTOR, { skipValidation: true, shippedAuthor: 'addon:calendar' });

        expect(matter(await fs.readFile(livePath(5), 'utf8')).data.author).not.toBe('addon:calendar');
      });
    });
  });

  test('#1406 onPresent is called for a page the site holds, and not for a removed one', async () => {
    await writeSource(1, 'Alpha', 'documentation');
    await writeSource(2, 'Beta', 'documentation');
    const pm = await boot();
    await pm.deletePage(uuid(2), { origin: 'test', user: 'admin' });
    const onPresent = vi.fn().mockResolvedValue(undefined);

    await pm.seedShippedPages({ ...pm.requiredPagesSource(), onPresent }, { origin: 'test', user: 'system' });

    expect(onPresent).toHaveBeenCalledTimes(1);
    expect(onPresent.mock.calls[0][1].data.title).toBe('Alpha');
  });

  test('#1406 each failure carries a code the addon seed reports by', async () => {
    await fse.writeFile(path.join(requiredDir, 'a.md'), matter.stringify('x\n', { title: 'No Uuid', slug: 'no-uuid' }));
    await fse.writeFile(path.join(requiredDir, 'b.md'), matter.stringify('x\n', { uuid: uuid(3), slug: 'no-title' }));
    await fse.writeFile(path.join(requiredDir, 'c.md'), matter.stringify('x\n', { uuid: uuid(4), title: 'No Slug' }));
    const pm = new PageManager(makeEngine());
    await pm.initialize();

    const report = await pm.seedShippedPages(pm.requiredPagesSource(), { origin: 'test', user: 'system' });

    expect(report.failed.map((f) => [f.file, f.code])).toEqual([
      ['a.md', 'missing-or-invalid-uuid'],
      ['b.md', 'missing-title'],
      ['c.md', 'missing-slug']
    ]);
  });

  describe('syncShippedPages — the explicit sync behind Required Pages Sync (#1406)', () => {
    const ADMIN = { origin: 'test', user: 'admin' } as never;
    const liveOf = async (n: number) => matter(await fs.readFile(path.join(pagesDir, `${uuid(n)}.md`), 'utf8'));

    test('updates an outdated live page and stamps it', async () => {
      await writeSource(1, 'Alpha', 'documentation');
      const pm = await boot();
      await fse.writeFile(path.join(requiredDir, `${uuid(1)}.md`), matter.stringify('Revised body.\n', { title: 'Alpha', uuid: uuid(1), slug: 'alpha', 'system-category': 'documentation' }));

      const report = await pm.syncShippedPages(pm.requiredPagesSource(), [uuid(1)], {}, ADMIN);

      expect(report.synced).toEqual([uuid(1)]);
      const live = await liveOf(1);
      expect(live.content).toContain('Revised body.');
      expect(live.data[REQUIRED_SOURCE_HASH_KEY]).toBe(pageSourceHash(live.content));
    });

    test('a page edited on the site is protected unless forced', async () => {
      await writeSource(1, 'Alpha', 'documentation');
      const pm = await boot();
      await pm.savePage('Alpha', 'Edited here.', { uuid: uuid(1), slug: 'alpha', 'system-category': 'documentation', [REQUIRED_SOURCE_HASH_KEY]: (await liveOf(1)).data[REQUIRED_SOURCE_HASH_KEY] }, ADMIN);
      await fse.writeFile(path.join(requiredDir, `${uuid(1)}.md`), matter.stringify('Revised body.\n', { title: 'Alpha', uuid: uuid(1), slug: 'alpha', 'system-category': 'documentation' }));

      const plain = await pm.syncShippedPages(pm.requiredPagesSource(), [uuid(1)], {}, ADMIN);
      expect(plain.protected).toEqual([uuid(1)]);
      expect((await liveOf(1)).content).toContain('Edited here.');

      const forced = await pm.syncShippedPages(pm.requiredPagesSource(), [uuid(1)], { force: true }, ADMIN);
      expect(forced.synced).toEqual([uuid(1)]);
      expect((await liveOf(1)).content).toContain('Revised body.');
    });

    test('the user-modified flag protects a page too', async () => {
      await writeSource(1, 'Alpha', 'documentation');
      const pm = await boot();
      await pm.savePage('Alpha', (await liveOf(1)).content, { ...(await liveOf(1)).data, 'user-modified': true }, ADMIN);

      const report = await pm.syncShippedPages(pm.requiredPagesSource(), [uuid(1)], {}, ADMIN);

      expect(report.protected).toEqual([uuid(1)]);
    });

    describe.each([
      ['a core page', () => ({ source: undefined, key: REQUIRED_SOURCE_HASH_KEY })],
      ['an add-on page', () => ({ source: 'addon', key: 'addon-source-hash' })]
    ])('#2389 Sync leaves what is not Update ready — %s', (_label, make) => {
      let addonDir: string;
      const livePath = (n: number) => path.join(pagesDir, `${uuid(n)}.md`);
      const sourceOf = (pm: PageManager) => (make().source === 'addon' ? pm.addonPagesSource('demo', addonDir) : pm.requiredPagesSource());
      const srcDir = () => (make().source === 'addon' ? addonDir : requiredDir);
      const writeShipped = (body: string) => fse.writeFile(path.join(srcDir(), `${uuid(1)}.md`), matter.stringify(`${body}\n`, { title: 'Alpha', uuid: uuid(1), slug: 'alpha', 'system-category': 'documentation' }));
      const writeLive = (body: string, extra: Record<string, unknown>) => fse.writeFile(livePath(1), matter.stringify(`${body}\n`, { title: 'Alpha', uuid: uuid(1), slug: 'alpha', 'system-category': 'documentation', ...extra }));

      beforeEach(async () => {
        addonDir = path.join(tmpDir, 'addon-pages');
        await fse.ensureDir(addonDir);
      });

      test('a page with no stamp and a different body is protected, never replaced', async () => {
        await writeShipped('Shipped v2.');
        const pm = await boot();
        await writeLive('Old body.', {});
        await pm.refreshPageList();
        await pm.refreshPageList();
        const report = await pm.syncShippedPages(sourceOf(pm), [uuid(1)], {}, ADMIN);
        expect(report.protected).toEqual([uuid(1)]);
        expect((await liveOf(1)).content).toContain('Old body.');
      });

      test('a flagged page whose text is unchanged is protected (Q1)', async () => {
        await writeShipped('Same body.');
        const pm = await boot();
        await writeLive('Same body.', { 'user-modified': true, title: 'My title', [make().key]: pageSourceHash('Same body.') });
        await pm.refreshPageList();
        await pm.refreshPageList();
        const report = await pm.syncShippedPages(sourceOf(pm), [uuid(1)], {}, ADMIN);
        expect(report.protected).toEqual([uuid(1)]);
        expect((await liveOf(1)).data.title).toBe('My title');
      });

      test('an Update ready page is replaced', async () => {
        await writeShipped('Shipped v2.');
        const pm = await boot();
        await writeLive('Shipped v1.', { [make().key]: pageSourceHash('Shipped v1.') });
        await pm.refreshPageList();
        await pm.refreshPageList();
        const report = await pm.syncShippedPages(sourceOf(pm), [uuid(1)], {}, ADMIN);
        expect(report.synced).toEqual([uuid(1)]);
        expect((await liveOf(1)).content).toContain('Shipped v2.');
      });
    });

    describe.each([
      ['a core page', () => ({ source: undefined, key: REQUIRED_SOURCE_HASH_KEY })],
      ['an add-on page', () => ({ source: 'addon', key: 'addon-source-hash' })]
    ])('#2389 slice 2 Keep edited version — %s', (_label, make) => {
      let addonDir: string;
      const sourceOf = (pm: PageManager) => (make().source === 'addon' ? pm.addonPagesSource('demo', addonDir) : pm.requiredPagesSource());
      const srcDir = () => (make().source === 'addon' ? addonDir : requiredDir);
      const writeShipped = (body: string) => fse.writeFile(path.join(srcDir(), `${uuid(1)}.md`), matter.stringify(`${body}\n`, { title: 'Alpha', uuid: uuid(1), slug: 'alpha', 'system-category': 'documentation' }));
      const writeLive = (body: string, extra: Record<string, unknown> = {}) => fse.writeFile(path.join(pagesDir, `${uuid(1)}.md`), matter.stringify(`${body}\n`, { title: 'Alpha', uuid: uuid(1), slug: 'alpha', 'system-category': 'documentation', ...extra }));
      const editedLive = () => writeLive('Edited here.', { 'user-modified': true, lastModified: '2026-10-01T00:00:00.000Z', [make().key]: pageSourceHash('Shipped v1.') });
      const bootWithEditedPage = async () => {
        await writeShipped('Shipped v1.');
        const pm = await boot();
        await editedLive();
        await pm.refreshPageList();
        await pm.refreshPageList();
        return pm;
      };

      beforeEach(async () => {
        addonDir = path.join(tmpDir, 'addon-pages');
        await fse.ensureDir(addonDir);
      });

      test('keeping writes the three keys and leaves the body, the stamp and the flag alone', async () => {
        const pm = await bootWithEditedPage();
        const result = await pm.keepShippedPage(sourceOf(pm), uuid(1), true, ADMIN);
        expect(result).toEqual({ ok: true, kept: true });
        const live = await liveOf(1);
        expect(live.content).toContain('Edited here.');
        expect(live.data['kept-edited']).toBe(true);
        expect(live.data['kept-shipped-hash']).toBe(pageSourceHash('Shipped v1.'));
        expect(live.data['kept-working-parts']).toEqual(['setting:slug=alpha', 'setting:system-category=documentation']);
        expect(live.data['user-modified']).toBe(true);
        expect(live.data[make().key]).toBe(pageSourceHash('Shipped v1.'));
      });

      test('keeping records the plugin calls of the shipped page the admin saw', async () => {
        await fse.writeFile(path.join(srcDir(), `${uuid(1)}.md`), matter.stringify('Shipped v1.\n[{Calendar calendars=family}]\n', { title: 'Alpha', uuid: uuid(1), slug: 'alpha', 'system-category': 'documentation' }));
        const pm = await boot();
        await editedLive();
        await pm.refreshPageList();
        await pm.refreshPageList();
        await pm.keepShippedPage(sourceOf(pm), uuid(1), true, ADMIN);
        expect((await liveOf(1)).data['kept-working-parts']).toContain('plugin:Calendar calendars="family"');
      });

      test('keeping writes no new version and keeps lastModified', async () => {
        const pm = await bootWithEditedPage();
        const filesOf = async (dir: string): Promise<string[]> => {
          const out: string[] = [];
          for (const entry of await fse.readdir(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) out.push(...(await filesOf(full)));
            else out.push(path.relative(tmpDir, full));
          }
          return out.sort();
        };
        const before = (await liveOf(1)).data.lastModified;
        const filesBefore = await filesOf(tmpDir);
        await pm.keepShippedPage(sourceOf(pm), uuid(1), true, ADMIN);
        expect((await liveOf(1)).data.lastModified).toEqual(before);
        // No new file anywhere (a version, a history entry) and no edit counted.
        expect(await filesOf(tmpDir)).toEqual(filesBefore);
        expect((await liveOf(1)).data['user-modified']).toBe(true);
      });

      test('a kept page whose text matches what shipped keeps its mark through a plain sync (R2)', async () => {
        await writeShipped('Shipped v1.');
        const pm = await boot();
        const hash = pageSourceHash('Shipped v1.');
        await writeLive('Shipped v1.', { [make().key]: hash, 'kept-edited': true, 'kept-shipped-hash': hash, 'kept-working-parts': ['setting:system-category=documentation'] });
        await pm.refreshPageList();
        await pm.refreshPageList();
        const report = await pm.syncShippedPages(sourceOf(pm), [uuid(1)], {}, ADMIN);
        expect(report.protected).toEqual([uuid(1)]);
        expect(report.synced).toEqual([]);
        const live = await liveOf(1);
        expect(live.data['kept-edited']).toBe(true);
        expect(live.data['kept-shipped-hash']).toBe(hash);
        expect(live.data['kept-working-parts']).toEqual(['setting:system-category=documentation']);
      });

      test('keep writes the page it was asked about: a title that now belongs to another page is refused', async () => {
        const pm = await bootWithEditedPage();
        const before = await fse.readFile(path.join(pagesDir, `${uuid(1)}.md`), 'utf8');
        vi.spyOn(pm, 'getPage').mockResolvedValue({ title: 'Alpha', content: 'Other.', metadata: { uuid: uuid(9), title: 'Alpha' } });
        const result = await pm.keepShippedPage(sourceOf(pm), uuid(1), true, ADMIN);
        expect(result).toEqual({ ok: false, reason: 'not-on-site' });
        expect(await fse.readFile(path.join(pagesDir, `${uuid(1)}.md`), 'utf8')).toBe(before);
      });

      test('keep applies only the three kept keys to the page as re-read, so a change made a moment earlier is not reverted', async () => {
        const pm = await bootWithEditedPage();
        const real = pm.getPage.bind(pm);
        // Another admin changed the slug and the text after the first read.
        vi.spyOn(pm, 'getPage').mockImplementation(async (...args: Parameters<typeof real>) => {
          const page = await real(...args);
          return page && { ...page, content: 'Fresher text.', metadata: { ...page.metadata, slug: 'fresher-slug' } };
        });
        const result = await pm.keepShippedPage(sourceOf(pm), uuid(1), true, ADMIN);
        expect(result).toEqual({ ok: true, kept: true });
        const live = await liveOf(1);
        expect(live.data.slug).toBe('fresher-slug');
        expect(live.content).toContain('Fresher text.');
        expect(live.data['kept-edited']).toBe(true);
      });

      test('unkeeping removes the three keys', async () => {
        const pm = await bootWithEditedPage();
        await pm.keepShippedPage(sourceOf(pm), uuid(1), true, ADMIN);
        const result = await pm.keepShippedPage(sourceOf(pm), uuid(1), false, ADMIN);
        expect(result).toEqual({ ok: true, kept: false });
        const live = await liveOf(1);
        expect(live.data['kept-edited']).toBeUndefined();
        expect(live.data['kept-shipped-hash']).toBeUndefined();
        expect(live.data['kept-working-parts']).toBeUndefined();
        expect(live.content).toContain('Edited here.');
      });

      test('ticking again rewrites the baseline from the current shipped page, which clears "needs your review"', async () => {
        const pm = await bootWithEditedPage();
        await pm.keepShippedPage(sourceOf(pm), uuid(1), true, ADMIN);
        await fse.writeFile(path.join(srcDir(), `${uuid(1)}.md`), matter.stringify('Shipped v2.\n[{Calendar}]\n', { title: 'Alpha', uuid: uuid(1), slug: 'alpha', 'system-category': 'documentation' }));
        await pm.keepShippedPage(sourceOf(pm), uuid(1), true, ADMIN);
        const live = await liveOf(1);
        expect(live.data['kept-shipped-hash']).toBe(pageSourceHash('Shipped v2.\n[{Calendar}]'));
        expect(live.data['kept-working-parts']).toEqual(['plugin:Calendar', 'setting:slug=alpha', 'setting:system-category=documentation']);
      });

      test('a page the source does not ship, or the site does not hold, is refused and nothing is written', async () => {
        const pm = await bootWithEditedPage();
        expect(await pm.keepShippedPage(sourceOf(pm), uuid(9), true, ADMIN)).toEqual({ ok: false, reason: 'not-shipped' });
        await fse.remove(path.join(pagesDir, `${uuid(1)}.md`));
        await pm.refreshPageList();
        await pm.refreshPageList();
        expect(await pm.keepShippedPage(sourceOf(pm), uuid(1), true, ADMIN)).toEqual({ ok: false, reason: 'not-on-site' });
      });

      test('Sync All leaves a kept page, whether or not a newer version shipped', async () => {
        const pm = await bootWithEditedPage();
        await pm.keepShippedPage(sourceOf(pm), uuid(1), true, ADMIN);
        await writeShipped('Shipped v2.');
        const report = await pm.syncShippedPages(sourceOf(pm), [uuid(1)], {}, ADMIN);
        expect(report.protected).toEqual([uuid(1)]);
        expect(report.synced).toEqual([]);
        expect((await liveOf(1)).content).toContain('Edited here.');
      });

      test('Use shipped version replaces a kept page and clears the kept keys and the flag', async () => {
        const pm = await bootWithEditedPage();
        await pm.keepShippedPage(sourceOf(pm), uuid(1), true, ADMIN);
        await writeShipped('Shipped v2.');
        const report = await pm.syncShippedPages(sourceOf(pm), [uuid(1)], { force: true }, ADMIN);
        expect(report.synced).toEqual([uuid(1)]);
        const live = await liveOf(1);
        expect(live.content).toContain('Shipped v2.');
        expect(live.data['kept-edited']).toBeUndefined();
        expect(live.data['kept-shipped-hash']).toBeUndefined();
        expect(live.data['kept-working-parts']).toBeUndefined();
        expect(live.data['user-modified']).toBeUndefined();
      });
    });

    test('brings back a page removed on the site — the recovery path (decision A)', async () => {
      await writeSource(1, 'Alpha', 'documentation');
      const pm = await boot();
      await pm.deletePage(uuid(1), ADMIN);
      await boot();
      expect(await liveFiles()).toEqual([]);

      const report = await pm.syncShippedPages(pm.requiredPagesSource(), [uuid(1)], {}, ADMIN);

      expect(report.synced).toEqual([uuid(1)]);
      expect(await liveFiles()).toEqual([`${uuid(1)}.md`]);
    });

    test('a page in the trash is restored from the trash, not duplicated beside it (versioning provider)', async () => {
      // Real VersioningFileProvider: the trash only exists there.
      const versioningEngine = () => {
        const engine = makeEngine();
        const cm = engine.getManager('ConfigurationManager') as { getProperty: ReturnType<typeof vi.fn>; getResolvedDataPath: ReturnType<typeof vi.fn> };
        const base = cm.getProperty.getMockImplementation();
        cm.getProperty.mockImplementation((key: string, def: unknown) => {
          if (key === 'ngdpbase.page.provider') return 'versioningfileprovider';
          if (key === 'ngdpbase.page.provider.versioning.indexfile') return path.join(instanceDir, 'page-index.json');
          return base(key, def);
        });
        cm.getResolvedDataPath.mockImplementation((key: string, def: unknown) => {
          if (key === 'ngdpbase.page.provider.filesystem.storagedir') return pagesDir;
          if (key === 'ngdpbase.page.provider.versioning.indexfile') return path.join(instanceDir, 'page-index.json');
          return def;
        });
        return engine;
      };
      await writeSource(1, 'Alpha', 'documentation');
      const pm = new PageManager(versioningEngine());
      await pm.initialize();
      await pm.seedRequiredPages();
      await pm.savePage('Alpha', 'Second version.', { ...(await liveOf(1)).data }, ADMIN);
      expect(await pm.deletePage(uuid(1), ADMIN)).toBe(true);
      const provider = pm.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY) as unknown as { isPageDeleted(u: string): boolean; getVersionHistory(n: string, ctx: unknown): Promise<unknown[]> };
      expect(provider.isPageDeleted(uuid(1))).toBe(true);

      const report = await pm.syncShippedPages(pm.requiredPagesSource(), [uuid(1)], { force: true }, ADMIN);

      expect(report.synced).toEqual([uuid(1)]);
      expect(provider.isPageDeleted(uuid(1))).toBe(false);
      expect(await fse.pathExists(path.join(pagesDir, 'deleted', `${uuid(1)}.md`))).toBe(false);
      // v1 seed, v2 local edit, v3 the source saved over the restored page
      expect(await provider.getVersionHistory('Alpha', TEST_ACTOR)).toHaveLength(3);
    });

    test('a uuid the source does not ship is reported missing', async () => {
      const pm = await boot();

      const report = await pm.syncShippedPages(pm.requiredPagesSource(), [uuid(9)], {}, ADMIN);

      expect(report.missing).toEqual([uuid(9)]);
    });

    test('an addon source writes its addon name and default category', async () => {
      const addonDir = path.join(tmpDir, 'addon-pages');
      await fse.ensureDir(addonDir);
      await fse.writeFile(path.join(addonDir, 'help.md'), matter.stringify('Addon help.\n', { title: 'Addon Help', uuid: uuid(5), slug: 'addon-help' }));
      const pm = await boot();

      const report = await pm.syncShippedPages(pm.addonPagesSource('demo', addonDir), [uuid(5)], {}, ADMIN);

      expect(report.synced).toEqual([uuid(5)]);
      const live = await liveOf(5);
      expect(live.data).toMatchObject({ addon: 'demo', 'system-category': 'addon' });
      expect(live.data['addon-source-hash']).toBe(pageSourceHash(live.content));
    });
  });

  test('a page with no uuid, or a duplicate uuid, is reported and the rest still seed', async () => {
    await writeSource(1, 'Alpha', 'documentation');
    await fse.writeFile(path.join(requiredDir, 'zz-copy-of-alpha.md'), matter.stringify('Copy.\n', { title: 'Alpha Copy', uuid: uuid(1), slug: 'alpha-copy' }));
    await fse.writeFile(path.join(requiredDir, 'no-uuid.md'), matter.stringify('x\n', { title: 'No Uuid', slug: 'no-uuid' }));

    await boot();

    expect(await liveFiles()).toEqual([`${uuid(1)}.md`]);
    const warned = vi
      .mocked(logger.warn)
      .mock.calls.map((c) => String(c[0]))
      .join('\n');
    expect(warned).toContain('zz-copy-of-alpha.md');
    expect(warned).toContain('no-uuid.md');
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: 'Required pages not seeded' }));
  });
});
