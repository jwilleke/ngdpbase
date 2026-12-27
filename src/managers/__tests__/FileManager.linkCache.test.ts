/**
 * #1854: a cached page that links a public file by name stops linking it when
 * the file is deleted or moved into a vault. The page's render depends on the
 * file and attachment topics; the delete and the move are attachment writes
 * that bump the attachment topic, so the next read re-renders.
 *
 * Exercised through the real AttachmentManager, BasicAttachmentProvider,
 * FileManager, CacheManager (versions kept in memory), RegionCache and
 * LinkParserHandler, so what is asserted is what a reader's second request gets.
 */

vi.unmock('../PageManager');
vi.unmock('../../providers/FileSystemProvider');
vi.unmock('../../providers/BasicAttachmentProvider');
vi.unmock('../../providers/NodeCacheProvider');

import crypto from 'crypto';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import PageManager from '../PageManager';
import AttachmentManager from '../AttachmentManager';
import CacheManager from '../CacheManager';
import ValidationManager from '../ValidationManager';
import LinkParserHandler from '../../parsers/handlers/LinkParserHandler';
import FileSystemProvider from '../../providers/FileSystemProvider';
import BasicAttachmentProvider from '../../providers/BasicAttachmentProvider';
import { withFilesDoor } from '../../test-support/filesDoor';
import { actor } from '../../test-support/actors';
import type CacheDependencies from '../../cache/CacheDependencies';
import type { ActorContext } from '../../context/ActorContext';
import { mayActInPrivateContainer } from '../../utils/privateStoreAccess';

const UUID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const MOLLY: ActorContext = { ...actor('molly'), privateStoreHandle: 'sid' };
const READER: ActorContext = actor('reader', ['reader']);
const BYTES = Buffer.from('quarterly numbers');
const ID = crypto.createHash('sha256').update(BYTES).digest('hex');
const FILE = { originalName: 'labs.txt', mimeType: 'text/plain', size: BYTES.length };
const PAGE_BODY = "See [labs.txt]. [{ATTACH src='labs.txt'}]";

const SYSTEM_CATEGORIES = {
  general: { label: 'general', default: true, storageLocation: { defaultstore: 'pages/', privatestore: 'pages/vaults/{user}/default/' } },
  notes: { label: 'notes', encrypt: false, storageLocation: { defaultstore: 'pages/', privatestore: 'pages/vaults/{user}/notes/' } }
};

describe('a cached page drops a file link when the file goes (#1854)', () => {
  let testDir: string;
  let pagesDir: string;
  let storageDir: string;
  let pages: PageManager;
  let attachments: AttachmentManager;
  let pool: BasicAttachmentProvider;
  let cache: CacheManager;
  let handler: LinkParserHandler;
  let renders: number;

  const build = async (): Promise<void> => {
    const configManager = {
      getProperty: vi.fn((key: string, fallback: unknown) => {
        const config: Record<string, unknown> = {
          'ngdpbase.page.provider.filesystem.storagedir': pagesDir,
          'ngdpbase.page.provider.filesystem.requiredpagesdir': path.join(testDir, 'required-pages'),
          'ngdpbase.page.provider.filesystem.encoding': 'utf-8',
          'ngdpbase.page.provider': 'filesystemprovider',
          'ngdpbase.system-category': SYSTEM_CATEGORIES,
          'ngdpbase.attachment.maxsize': 10485760,
          'ngdpbase.attachment.allowedtypes': '',
          'ngdpbase.cache.enabled': true,
          'ngdpbase.cache.provider': 'nodecacheprovider',
          'ngdpbase.cache.defaultttl': 300,
          'ngdpbase.cache.maxkeys': 1000,
          'ngdpbase.cache.checkperiod': 120
        };
        return config[key] !== undefined ? config[key] : fallback;
      }),
      getResolvedDataPath: vi.fn((key: string, fallback: string) => {
        if (key === 'ngdpbase.page.provider.filesystem.storagedir') return pagesDir;
        if (key === 'ngdpbase.attachment.provider.basic.storagedir') return storageDir;
        if (key === 'ngdpbase.attachment.metadatafile') return path.join(storageDir, 'attachment-metadata.json');
        return fallback;
      }),
      getInstanceDataFolder: vi.fn(() => testDir)
    };
    const managers: Record<string, unknown> = {
      ConfigurationManager: configManager,
      SearchManager: { updatePageInIndex: vi.fn(), removePageFromIndex: vi.fn() },
      NotificationManager: { notifyAdmins: vi.fn(async () => 'id') },
      PolicyDecisionPoint: { decide: () => Promise.resolve({ permit: true }), permits: () => Promise.resolve(true), holds: () => Promise.resolve(true) },
      PolicyInformationPoint: {
        canAccessPrivateContainer: (subject: ActorContext, owner: string) => mayActInPrivateContainer(subject, owner),
        canUserAccessPage: () => Promise.resolve(true)
      }
    };
    const engine = { getManager: vi.fn((name: string) => managers[name] ?? null) };
    managers.ValidationManager = new ValidationManager(engine);
    cache = new CacheManager(engine as never);
    await cache.initialize();
    managers.CacheManager = cache;
    const provider = new FileSystemProvider(engine);
    await provider.initialize();
    pages = new PageManager(engine);
    pages.__setProviderForTest(provider as never);
    attachments = withFilesDoor(new AttachmentManager(engine));
    pool = new BasicAttachmentProvider(engine);
    await pool.initialize();
    (attachments as unknown as { attachmentProvider: unknown }).attachmentProvider = pool;
    managers.PageManager = pages;
    managers.AttachmentManager = attachments;
    handler = new LinkParserHandler();
    await (handler as unknown as { onInitialize: (c: unknown) => Promise<void> }).onInitialize({ engine });
  };

  /** What a reader's request gets: the stored render while its versions are current, else a fresh one. */
  const read = async (): Promise<string> => cache.region('rendered').getOrSetVersioned('Lab Results', async (deps: CacheDependencies) => {
    renders++;
    return handler.process(PAGE_BODY, {
      wikiContext: { pageName: 'Lab Results', userContext: READER },
      pageContext: { userContext: READER },
      cacheDependencies: deps
    } as never);
  });

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'link-cache-'));
    pagesDir = path.join(testDir, 'pages');
    storageDir = path.join(testDir, 'attachments');
    renders = 0;
    await fs.ensureDir(pagesDir);
    await fs.ensureDir(storageDir);
    await build();
    await pages.savePage('Lab Results', PAGE_BODY, { uuid: UUID, author: 'molly' }, MOLLY);
    await pool.storeAttachment(BYTES, FILE, {}, { username: 'molly' });
    await pool.setPoolMentions(ID, ['Lab Results']);
  });

  afterEach(async () => {
    await cache.shutdown();
    await fs.remove(testDir);
  });

  test('the first read links the public file, and the second is served from the cache', async () => {
    expect(await read()).toContain(`/attachments/${ID}`);
    expect(await read()).toContain(`/attachments/${ID}`);
    expect(renders).toBe(1);
  });

  test('a delete removes the link on the next read', async () => {
    expect(await read()).toContain(`/attachments/${ID}`);

    await expect(attachments.deleteAttachment(ID, MOLLY)).resolves.toBe(true);

    expect(await read()).not.toContain(`/attachments/${ID}`);
    expect(renders).toBe(2);
  });

  test('a move into a vault removes the link on the next read', async () => {
    expect(await read()).toContain(`/attachments/${ID}`);

    await pages.savePage('Lab Results', PAGE_BODY, { uuid: UUID, author: 'molly', private: true, store: 'notes' }, MOLLY);
    expect(await attachments.isOwnPrivateStoreFile(ID, MOLLY)).toBe(true);

    expect(await read()).not.toContain(`/attachments/${ID}`);
    expect(renders).toBe(2);
  });
});
