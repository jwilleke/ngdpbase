/**
 * A private page that links to a page is among its referring pages for the
 * page's owner, and for nobody else (#2425).
 *
 * A private page is in no shared index (#1456), the link graph included, so
 * its links are found from its store's own search index. Exercised through
 * the real PageManager, FileSystemProvider and RenderingManager, so the
 * private page is saved, indexed and read as on a running site.
 */

vi.unmock('../../managers/PageManager');
vi.unmock('../../providers/FileSystemProvider');

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import PageManager from '../../managers/PageManager';
import RenderingManager from '../../managers/RenderingManager';
import ValidationManager from '../../managers/ValidationManager';
import FileSystemProvider from '../../providers/FileSystemProvider';
import ReferringPagesPluginModule from '../referringPagesPlugin';
import { asExecuted } from '../../test-support/plugins';
import { actor } from '../../test-support/actors';
import type { ActorContext } from '../../context/ActorContext';
import { ANONYMOUS_SUBJECT } from '../../managers/UserManager';
import { formatPrivatePageName } from '../../utils/privateStorePath';
import { withWriteDoorAllowing } from '../../__tests__/__fixtures__/pageWriteDoor';

const ReferringPagesPlugin = asExecuted(ReferringPagesPluginModule);

const JIM: ActorContext = { ...actor('jim'), privateStoreHandle: 'sid' };
const BOB: ActorContext = actor('bob');
const ADMIN = { ...actor('root'), roles: ['admin'], principals: ['admin', 'Authenticated'] } as ActorContext;

const TITLE = '2026-11-18-1-journal-jim';
const JOURNAL = formatPrivatePageName('jim', 'journal', TITLE);
const JOURNAL_UUID = 'c9bf0400-877d-4d3c-bb14-5c7b1fcc7ee5';

describe('ReferringPagesPlugin and private pages (#2425)', () => {
  let testDir: string;
  let pagesDir: string;
  let pageManager: PageManager;
  let rendering: RenderingManager;
  let engine: { getManager: (name: string) => unknown };

  const referring = async (ctx: ActorContext): Promise<string> =>
    String(await ReferringPagesPlugin.execute({
      pageName: 'ModuBOX',
      linkGraph: rendering.getLinkGraph(),
      engine,
      userContext: ctx
    }, {}));

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'referring-private-'));
    pagesDir = path.join(testDir, 'pages');
    await fs.ensureDir(pagesDir);
    const configManager = {
      getProperty: vi.fn((key: string, fallback: unknown) => {
        const config: Record<string, unknown> = {
          'ngdpbase.page.provider.filesystem.storagedir': pagesDir,
          'ngdpbase.page.provider.filesystem.requiredpagesdir': path.join(testDir, 'required-pages'),
          'ngdpbase.page.provider.filesystem.encoding': 'utf-8'
        };
        return config[key] !== undefined ? config[key] : fallback;
      }),
      getResolvedDataPath: vi.fn((key: string, fallback: string) =>
        (key === 'ngdpbase.page.provider.filesystem.storagedir' ? pagesDir : fallback)),
      getInstanceDataFolder: vi.fn(() => testDir)
    };
    const managers: Record<string, unknown> = {
      ConfigurationManager: configManager,
      SearchManager: { updatePageInIndex: vi.fn(), removePageFromIndex: vi.fn() }
    };
    engine = { getManager: withWriteDoorAllowing((name: string) => managers[name] ?? null) };
    managers.ValidationManager = new ValidationManager(engine);
    const provider = new FileSystemProvider(engine);
    await provider.initialize();
    pageManager = new PageManager(engine);
    (pageManager as unknown as { provider: unknown }).provider = provider;
    managers.PageManager = pageManager;
    rendering = new RenderingManager(engine as never);
    managers.RenderingManager = rendering;

    await pageManager.savePage('ModuBOX', 'A modular box.', {}, JIM);
    await pageManager.savePage(JOURNAL, 'Looked at [ModuBOX] for Christmas.', { uuid: JOURNAL_UUID }, JIM);
  });

  afterEach(async () => {
    await fs.remove(testDir);
  });

  test('the owner sees their journal page among the referring pages', async () => {
    const html = await referring(JIM);
    expect(html).toContain(TITLE);
    expect(html).toContain('href="/vaults/jim/journal/2026-11-18-1-journal-jim"');
  });

  test('nobody else sees it, nor anything of its title', async () => {
    for (const ctx of [BOB, ADMIN, ANONYMOUS_SUBJECT as ActorContext]) {
      const html = await referring(ctx);
      expect(html).not.toContain(TITLE);
      expect(html).not.toContain('journal');
      expect(html).toContain('No pages currently refer');
    }
  });

  test('removing the link removes the reference', async () => {
    await pageManager.savePage(JOURNAL, 'Looked at boxes for Christmas.', { uuid: JOURNAL_UUID }, JIM);
    expect(await referring(JIM)).not.toContain(TITLE);
  });
});
