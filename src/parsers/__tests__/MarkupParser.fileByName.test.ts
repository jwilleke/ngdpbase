/**
 * #3231: a bracket link to a public file's name renders as a link to the file
 * through the page render pipeline, not as a red page-create link. #3216 put
 * the lookup in LinkParserHandler, which the page render does not call; the
 * links are built by DOMLinkHandler.
 *
 * Exercised through the real MarkupParser (parse cache included), PageManager,
 * AttachmentManager, FileManager and CacheManager, so what is asserted is what
 * a reader's request gets, first and second.
 */

vi.unmock('../../managers/PageManager');
vi.unmock('../../providers/FileSystemProvider');
vi.unmock('../../providers/BasicAttachmentProvider');
vi.unmock('../../providers/NodeCacheProvider');

import crypto from 'crypto';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import MarkupParser from '../MarkupParser';
import PageManager from '../../managers/PageManager';
import AttachmentManager from '../../managers/AttachmentManager';
import CacheManager from '../../managers/CacheManager';
import ValidationManager from '../../managers/ValidationManager';
import FileSystemProvider from '../../providers/FileSystemProvider';
import BasicAttachmentProvider from '../../providers/BasicAttachmentProvider';
import { withFilesDoor } from '../../test-support/filesDoor';
import { actor } from '../../test-support/actors';
import type { ActorContext } from '../../context/ActorContext';
import { mayActInPrivateContainer } from '../../utils/privateStoreAccess';

interface FileDoor { put(ctx: ActorContext, place: { kind: 'public' }, file: { bytes: Buffer; info: typeof FILE }): Promise<unknown> }

const UUID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const MOLLY: ActorContext = { ...actor('molly'), privateStoreHandle: 'sid' };
const READER: ActorContext = actor('reader', ['reader']);
const BYTES = Buffer.from('quarterly numbers');
const ID = crypto.createHash('sha256').update(BYTES).digest('hex');
const FILE = { originalName: 'labs.txt', mimeType: 'text/plain', size: BYTES.length };

const SYSTEM_CATEGORIES = {
  general: { label: 'general', default: true, storageLocation: { defaultstore: 'pages/', privatestore: 'pages/vaults/{user}/default/' } },
  notes: { label: 'notes', encrypt: false, storageLocation: { defaultstore: 'pages/', privatestore: 'pages/vaults/{user}/notes/' } }
};

describe('a bracket link to a file name in the page render (#3231)', () => {
  let testDir: string;
  let pagesDir: string;
  let storageDir: string;
  let pages: PageManager;
  let attachments: AttachmentManager;
  let pool: BasicAttachmentProvider;
  let cache: CacheManager;
  let parser: MarkupParser;
  let listCalls: number;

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
      getAllProperties: vi.fn(() => ({})),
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
    const engine = { getManager: vi.fn((name: string) => managers[name] ?? null), logger: { info() {}, warn() {}, debug() {}, error() {} } };
    managers.ValidationManager = new ValidationManager(engine);
    cache = new CacheManager(engine);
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
    const files = engine.getManager('FileManager') as { list: (...a: unknown[]) => Promise<unknown> };
    const list = files.list.bind(files);
    files.list = (...a: unknown[]) => { listCalls++; return list(...a); };
    parser = new MarkupParser(engine);
    managers.MarkupParser = parser;
    await parser.initialize();
  };

  /** What a reader's request gets: the stored render while its versions are current, else a fresh one. */
  const read = (body: string, user: ActorContext = READER, pageName = 'Lab Results'): Promise<string> =>
    parser.parse(body, { pageName, userContext: user });

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dom-file-link-'));
    pagesDir = path.join(testDir, 'pages');
    storageDir = path.join(testDir, 'attachments');
    listCalls = 0;
    await fs.ensureDir(pagesDir);
    await fs.ensureDir(storageDir);
    await build();
    await pages.savePage('Lab Results', 'See [labs.txt]', { uuid: UUID, author: 'molly' }, MOLLY);
    await pool.storeAttachment(BYTES, FILE, {}, { username: 'molly' });
    await pool.setPoolMentions(ID, ['Lab Results']);
    await parser.domLinkHandler.refreshPageNames();
  });

  afterEach(async () => {
    await cache.shutdown();
    await fs.remove(testDir);
  });

  test('[labs.txt] links to the public file, not to a new page', async () => {
    const html = await read('See [labs.txt].');
    expect(html).toContain(`href="/attachments/${ID}"`);
    expect(html).not.toContain('/edit/labs.txt');
    expect(html).not.toContain('redlink');
  });

  test('[the labs|labs.txt] shows the text it was given and links to the file', async () => {
    const html = await read('[the labs|labs.txt]');
    expect(html).toContain(`href="/attachments/${ID}"`);
    expect(html).toContain('>the labs</a>');
  });

  test('a page of the same name wins over the file', async () => {
    await pages.savePage('labs.txt', 'a page', { uuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', author: 'molly' }, MOLLY);
    await parser.domLinkHandler.refreshPageNames();
    const html = await read('[labs.txt]');
    expect(html).toContain('href="/view/labs.txt"');
    expect(html).not.toContain(`/attachments/${ID}`);
  });

  test('a markdown link or image to a file name is a plain relative link, not a link to the file (#3364)', async () => {
    const html = await read('[the labs](labs.txt) and ![a pic](labs.txt)');
    expect(html).toContain('<a href="labs.txt">the labs</a>');
    expect(html).toContain('<img src="labs.txt" alt="a pic">');
    expect(html).not.toContain(`/attachments/${ID}`);
  });

  test('every link on the page is answered by one file read, not one per link', async () => {
    await read('[a.pdf] [b.pdf] [c.pdf] [labs.txt] [the labs|labs.txt]');
    expect(listCalls).toBe(1);
  });

  test('a link with no dot in it never asks for the files', async () => {
    await read('[Nowhere] [Lab Results]');
    expect(listCalls).toBe(0);
  });

  test('a private [store/Title] link does not look a file up', async () => {
    const html = await read('[notes/labs.txt]', MOLLY, 'vaults/molly/default/Notes');
    expect(listCalls).toBe(0);
    expect(html).not.toContain(`/attachments/${ID}`);
  });

  test('a second read is served from the cache', async () => {
    expect(await read('See [labs.txt].')).toContain(`/attachments/${ID}`);
    expect(await read('See [labs.txt].')).toContain(`/attachments/${ID}`);
    expect(listCalls).toBe(1);
  });

  test('a delete takes the link out of the cached page on the next read', async () => {
    expect(await read('See [labs.txt].')).toContain(`/attachments/${ID}`);
    await expect(attachments.deleteAttachment(ID, MOLLY)).resolves.toBe(true);
    const html = await read('See [labs.txt].');
    expect(html).not.toContain(`/attachments/${ID}`);
    expect(html).toContain('File not found: labs.txt.');
  });

  test('an upload puts the link into a cached page that showed the not-found marker', async () => {
    await attachments.deleteAttachment(ID, MOLLY);
    expect(await read('See [labs.txt].')).toContain('File not found: labs.txt.');
    const files = (attachments as unknown as { engine: { getManager: (n: string) => FileDoor } }).engine.getManager('FileManager');
    await files.put(MOLLY, { kind: 'public' }, { bytes: BYTES, info: FILE });
    expect(await read('See [labs.txt].')).toContain(`href="/attachments/${ID}"`);
  });

  test('a file in a vault reads as not found, even for the vault member', async () => {
    await pages.savePage('Lab Results', 'private', { uuid: UUID, author: 'molly', private: true, store: 'notes' }, MOLLY);
    expect(await attachments.isOwnPrivateStoreFile(ID, MOLLY)).toBe(true);
    const html = await read('See [labs.txt].', MOLLY);
    expect(html).not.toContain(`/attachments/${ID}`);
    expect(html).toContain('File not found: labs.txt.');
    expect(html).not.toContain('/edit/labs.txt');
  });

  test('[Missing.pdf] on the page shows the not-found marker, signed in and signed out (#1854)', async () => {
    for (const user of [READER, { username: 'anonymous', roles: ['anonymous'], isAuthenticated: false } as ActorContext]) {
      const html = await read('See [Missing.pdf] and [Scan.PDF].', user);
      expect(html).toContain('<span class="error file-not-found">File not found: Missing.pdf. Use the name of an uploaded file.</span>');
      expect(html).toContain('File not found: Scan.PDF.');
      expect(html).not.toContain('/edit/Missing.pdf');
    }
  });
});
