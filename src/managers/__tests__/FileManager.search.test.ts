/**
 * FileManager.search (#1857, epic #1851): one search over every file the
 * requester may read, by the same door that lists them.
 *
 * Same fixture as the places test: a real FileManager over a real
 * AttachmentManager and BasicAttachmentProvider in a temp directory.
 */

vi.unmock('../../providers/BasicAttachmentProvider');

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { randomBytes } from 'crypto';
import AttachmentManager from '../AttachmentManager';
import FileManager from '../FileManager';
import { coreVetting } from '../../test-support/filesDoor';
import BasicAttachmentProvider from '../../providers/BasicAttachmentProvider';
import { formatPrivatePageName, SHARED_FOLDER_OWNER, storeMetaPath } from '../../utils/privateStorePath';
import { mayActInPrivateContainer } from '../../utils/privateStoreAccess';
import { clearUnlockedPrivateStores } from '../../utils/privateStoreUnlock';
import { permitsInSharedFolder, setSharedFolderKeySource } from '../../utils/sharedFolderAccess';
import type { ActorContext } from '../../context/ActorContext';
import { pdfWithPages } from '../../test-support/pdfFixtures';
import type { FilePlace } from '../../types/File';

const MOLLY = { username: 'molly', isAuthenticated: true, roles: ['editor'] } as ActorContext;
const BOB = { username: 'bob', isAuthenticated: true, roles: ['editor'] } as ActorContext;
const ADMIN = { username: 'admin', isAuthenticated: true, roles: ['admin'] } as ActorContext;
const NOBODY = { username: 'Anonymous', isAuthenticated: false, roles: ['anonymous'] } as ActorContext;
/** Someone holding a share link Molly issued: not Molly, and no container of their own. */
const VISITOR = { username: 'molly', isAuthenticated: false, roles: ['anonymous'], viaShare: { issuer: 'molly' } } as unknown as ActorContext;

const CATEGORIES = {
  general: { label: 'general', default: true, storageLocation: { defaultstore: 'pages/', privatestore: 'pages/vaults/{user}/default/' } },
  phr: { label: 'phr', default: false, storageLocation: { defaultstore: 'pages/', privatestore: 'pages/vaults/{user}/phr/' } },
  journal: { label: 'journal', default: false, encrypt: true, storageLocation: { defaultstore: 'pages/', privatestore: 'pages/vaults/{user}/journal/' } },
  // A vault kind an add-on declares (StoreKind.owner is the add-on's slug).
  diary: { label: 'diary', default: false, owner: 'diaryaddon', storageLocation: { defaultstore: 'pages/', privatestore: 'pages/vaults/{user}/diary/' } }
};

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('route map for the walk')]);
const PDF = Buffer.from('%PDF-1.4 lab results: cholesterol 180');
const TXT = Buffer.from('minutes of the board meeting');

const PUBLIC: FilePlace = { kind: 'public' };
const MOLLY_PHR: FilePlace = { kind: 'vault', owner: 'molly', vault: 'phr' };
const MOLLY_DEFAULT: FilePlace = { kind: 'vault', owner: 'molly', vault: 'default' };
const BOB_PHR: FilePlace = { kind: 'vault', owner: 'bob', vault: 'phr' };
const EXECUTIVE: FilePlace = { kind: 'shared-folder', folder: 'executive' };
const FINANCE: FilePlace = { kind: 'shared-folder', folder: 'finance' };

describe('FileManager.search: one search over every file a user may read (#1857)', () => {
  let tmp: string;
  let storageDir: string;
  let pagesDir: string;
  let attachments: AttachmentManager;
  let files: FileManager;
  let provider: BasicAttachmentProvider;
  /** Who the PDP grants `asset-read` to. */
  let mayRead: Set<string>;
  /** Who may read (and file in) which shared folder. */
  const folderReaders: Record<string, string[]> = { executive: ['molly'], finance: ['bob'] };
  const folderKeys: Record<string, Buffer> = {};
  /** Every page there is, by name; the stand-in PageManager answers for any place it is asked about. */
  let pages: string[];

  function makeEngine() {
    const configManager = {
      getProperty: (key: string, def: unknown) => {
        if (key === 'ngdpbase.system-category') return CATEGORIES;
        if (key === 'ngdpbase.attachment.maxsize') return 10485760;
        if (key === 'ngdpbase.attachment.allowedtypes') return '';
        return def;
      },
      getResolvedDataPath: (key: string, def: unknown) => {
        if (key === 'ngdpbase.attachment.provider.basic.storagedir') return storageDir;
        if (key === 'ngdpbase.attachment.metadatafile') return path.join(storageDir, 'attachment-metadata.json');
        if (key === 'ngdpbase.page.provider.filesystem.storagedir') return pagesDir;
        return def;
      }
    };
    // The folder decision goes through permitsInSharedFolder, as SharedFolderManager's does: a permit is what hands the context the folder's key.
    const folderPdp = {
      decide: (ctx: ActorContext, request: { resource: { id: string } }) => {
        const folder = Object.keys(folderKeys).find((f) => request.resource.id.endsWith(f)) ?? '';
        return Promise.resolve({ permit: Boolean(ctx?.isAuthenticated && (folderReaders[folder] ?? []).includes(ctx.username)) });
      }
    };
    const mayFolder = (ctx: ActorContext, folder: string) => permitsInSharedFolder(folderPdp, ctx, 'shared-folder-read', folder);
    const managers: Record<string, unknown> = {
      ConfigurationManager: configManager,
      PolicyDecisionPoint: {
        permits: (subject: ActorContext, action: string) =>
          Promise.resolve(action === 'asset-upload' || (action === 'asset-read' && mayRead.has(subject.username))),
        decide: () => Promise.resolve({ permit: true })
      },
      AuditManager: { logAuditEvent: vi.fn().mockResolvedValue('evt'), flushAuditQueue: () => Promise.resolve() },
      ImportManager: coreVetting,
      PageManager: {
        getPrivatePageOwner: () => Promise.resolve(null),
        // Every page there is, vault and folder pages too: FileManager must keep only the public ones.
        listPageRefs: () => Promise.resolve(pages.map((name, i) => ({ name, uuid: `p${i}` }))),
        // The reader's page rules: everyone here may open every public page.
        filterPagesFor: (_ctx: ActorContext, names: string[]) => Promise.resolve(names),
        // Answers for any place, whoever asks: the place check is FileManager's job here.
        listVaultPages: (_ctx: ActorContext, owner: string, vault: string) => {
          const prefix = formatPrivatePageName(owner, vault, '');
          return Promise.resolve(pages.filter((n) => n.startsWith(prefix)).map((name, i) => ({ name, title: name.slice(prefix.length), uuid: `u${i}` })));
        }
      },
      PolicyInformationPoint: {
        canAccessPrivateContainer: (subject: ActorContext, owner: string) => mayActInPrivateContainer(subject, owner),
        canUserAccessPage: () => Promise.resolve(true)
      },
      SharedFolderManager: {
        folderNames: () => Object.keys(folderKeys),
        mayInFolder: async (ctx: ActorContext, _action: string, folder: string) => folder in folderKeys && mayFolder(ctx, folder),
        foldersReadableBy: async (ctx: ActorContext) => {
          const out: string[] = [];
          for (const folder of Object.keys(folderKeys)) if (await mayFolder(ctx, folder)) out.push(folder);
          return out;
        }
      }
    };
    const engine = { getManager: (name: string) => managers[name] ?? null } as never;
    return { engine, managers };
  }

  async function vaultFor(user: string, vault: string, encrypt = false) {
    await fs.ensureDir(path.dirname(storeMetaPath(pagesDir, user, vault)));
    await fs.writeJson(storeMetaPath(pagesDir, user, vault), { kind: vault, encrypt, created: '2026-12-11T00:00:00.000Z' });
  }

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'files-places-'));
    storageDir = path.join(tmp, 'attachments');
    pagesDir = path.join(tmp, 'pages');
    await fs.ensureDir(storageDir);
    await fs.ensureDir(pagesDir);
    clearUnlockedPrivateStores();
    mayRead = new Set(['molly', 'bob', 'admin']);
    for (const folder of ['executive', 'finance']) {
      folderKeys[folder] = randomBytes(32);
      await fs.ensureDir(path.dirname(storeMetaPath(pagesDir, SHARED_FOLDER_OWNER, folder)));
      await fs.writeJson(storeMetaPath(pagesDir, SHARED_FOLDER_OWNER, folder), { kind: 'shared-folder', encrypt: true });
    }
    setSharedFolderKeySource((folder) => (folderKeys[folder] ? Buffer.from(folderKeys[folder]) : undefined));
    const { engine, managers } = makeEngine();
    attachments = new AttachmentManager(engine);
    provider = new BasicAttachmentProvider(engine);
    await provider.initialize();
    (attachments as unknown as { attachmentProvider: unknown }).attachmentProvider = provider;
    managers.AttachmentManager = attachments;
    files = new FileManager(engine);
    managers.FileManager = files;
    await files.initialize();
    for (const [user, vault] of [['molly', 'default'], ['molly', 'phr'], ['molly', 'diary'], ['bob', 'phr'], ['admin', 'phr']]) {
      await vaultFor(user, vault);
    }
    // Sealed, and its key is not in this session: locked.
    await vaultFor('molly', 'journal', true);
    pages = [
      'Walk',
      'Board Minutes Index',
      formatPrivatePageName('molly', 'phr', 'Labs 2026'),
      formatPrivatePageName('molly', 'default', 'Shopping'),
      formatPrivatePageName('molly', 'journal', 'Dear diary'),
      formatPrivatePageName('bob', 'phr', 'Bob Labs'),
      formatPrivatePageName(SHARED_FOLDER_OWNER, 'executive', 'Board minutes'),
      formatPrivatePageName(SHARED_FOLDER_OWNER, 'finance', 'Budget')
    ];
  });

  afterEach(async () => {
    clearUnlockedPrivateStores();
    setSharedFolderKeySource(null);
    await fs.remove(tmp);
  });

  const put = (ctx: ActorContext, place: FilePlace, bytes: Buffer, name: string, mimeType: string, description = name) =>
    files.put(ctx, place, { bytes, info: { originalName: name, mimeType, size: bytes.length } }, { description });
  const names = async (ctx: ActorContext, filter: Parameters<FileManager['search']>[1]) =>
    (await files.search(ctx, filter)).map((h) => h.file.filename).sort();
  const at = async (iso: string, run: () => Promise<unknown>) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(iso));
    try { await run(); } finally { vi.useRealTimers(); }
  };

  test('a public file is found by its keyword, its system category and its owner', async () => {
    const stored = await put(MOLLY, PUBLIC, PDF, 'report.pdf', 'application/pdf', 'board pack');
    await put(BOB, PUBLIC, TXT, 'notes.txt', 'text/plain', 'plain notes');
    await provider.updateMetadata(stored.identifier, { keywords: ['zebrafinch'] });

    expect(await names(MOLLY, { text: 'zebrafinch' })).toEqual(['report.pdf']);
    expect(await names(MOLLY, { category: 'general' })).toEqual(['notes.txt', 'report.pdf']);
    expect(await names(MOLLY, { owner: 'bob' })).toEqual(['notes.txt']);
    expect(await names(MOLLY, { text: 'bob' })).toEqual(['notes.txt']);
    expect(await names(MOLLY, { text: 'application/pdf' })).toEqual(['report.pdf']);
  });

  // #2302: the search bar's Author resolves one name to every account it names, and its Keyword narrows files too.
  test('owner may be several usernames, and keywords narrow to files carrying one of them', async () => {
    const report = await put(MOLLY, PUBLIC, PDF, 'report.pdf', 'application/pdf');
    await put(BOB, PUBLIC, TXT, 'notes.txt', 'text/plain');
    await put(ADMIN, PUBLIC, PNG, 'map.png', 'image/png');
    await provider.updateMetadata(report.identifier, { keywords: ['Budget', 'board'] });

    expect(await names(MOLLY, { owner: ['bob', 'MOLLY'] })).toEqual(['notes.txt', 'report.pdf']);
    expect(await names(MOLLY, { owner: [] })).toEqual(['map.png', 'notes.txt', 'report.pdf']);
    expect(await names(MOLLY, { keywords: ['budget'] })).toEqual(['report.pdf']);
    expect(await names(MOLLY, { keywords: ['nothing', 'board'] })).toEqual(['report.pdf']);
    expect(await names(MOLLY, { keywords: ['nothing'] })).toEqual([]);
  });

  test('a PDF\'s own text is found under the same rules, and an empty text lists everything readable', async () => {
    await put(MOLLY, PUBLIC, await pdfWithPages(['Quarterly zyxwvutsr reconciliation notes for the board']), 'minutes.pdf', 'application/pdf');
    await put(MOLLY, PUBLIC, TXT, 'other.txt', 'text/plain');
    expect(await names(BOB, { text: 'zyxwvutsr' })).toEqual(['minutes.pdf']);
    expect(await names(BOB, { text: 'nothingofthekind' })).toEqual([]);
    expect(await names(BOB, {})).toEqual(['minutes.pdf', 'other.txt']);
  });

  test('since and until compare the date the file was created and include both ends', async () => {
    await at('2026-01-10T12:00:00.000Z', () => put(MOLLY, PUBLIC, TXT, 'january.txt', 'text/plain'));
    await at('2026-06-10T12:00:00.000Z', () => put(MOLLY, PUBLIC, PNG, 'june.png', 'image/png'));
    await at('2026-12-10T12:00:00.000Z', () => put(MOLLY, PUBLIC, PDF, 'december.pdf', 'application/pdf'));

    expect(await names(MOLLY, { since: '2026-06-01', until: '2026-06-30' })).toEqual(['june.png']);
    expect(await names(MOLLY, { since: '2026-06-10T12:00:00.000Z', until: '2026-06-10T12:00:00.000Z' })).toEqual(['june.png']);
    // A date alone as the upper bound runs to the end of that day.
    expect(await names(MOLLY, { until: '2026-06-10' })).toEqual(['january.txt', 'june.png']);
    expect(await names(MOLLY, { since: '2026-06-11' })).toEqual(['december.pdf']);
  });

  test('type narrows to files, to one media type, or to nothing for pages', async () => {
    await put(MOLLY, PUBLIC, PDF, 'a.pdf', 'application/pdf');
    await put(MOLLY, PUBLIC, PNG, 'b.png', 'image/png');
    expect(await names(MOLLY, { type: 'file' })).toEqual(['a.pdf', 'b.png']);
    expect(await names(MOLLY, { type: 'application/pdf' })).toEqual(['a.pdf']);
    expect(await names(MOLLY, { type: 'image' })).toEqual(['b.png']);
    expect(await names(MOLLY, { type: 'page' })).toEqual([]);
    expect(await names(MOLLY, { mimeCategory: 'image' })).toEqual(['b.png']);
  });

  test('a vault file is found by its owner and by no one else, an admin included', async () => {
    await put(MOLLY, MOLLY_PHR, PDF, 'labs.pdf', 'application/pdf', 'cholesterol results');
    await put(BOB, BOB_PHR, TXT, 'bobs.txt', 'text/plain', 'cholesterol too');

    expect(await names(MOLLY, { text: 'cholesterol' })).toEqual(['labs.pdf']);
    expect(await names(BOB, { text: 'cholesterol' })).toEqual(['bobs.txt']);
    for (const who of [ADMIN, NOBODY, VISITOR]) expect(await names(who, { text: 'cholesterol' })).toEqual([]);
    expect(await names(MOLLY, { text: 'cholesterol', place: MOLLY_PHR })).toEqual(['labs.pdf']);
    expect(await names(MOLLY, { text: 'cholesterol', place: PUBLIC })).toEqual([]);
    expect(await names(MOLLY, { category: 'phr' })).toEqual(['labs.pdf']);
  });

  test('a shared-folder file is found by a reader of that folder and by no one else, and names its owner', async () => {
    await put(MOLLY, EXECUTIVE, TXT, 'minutes.txt', 'text/plain', 'board meeting');

    expect(await names(MOLLY, { text: 'board' })).toEqual(['minutes.txt']);
    expect((await files.search(MOLLY, { text: 'board' }))[0]).toMatchObject({
      file: { place: EXECUTIVE, owner: 'molly' },
      asset: { providerId: 'local', filename: 'minutes.txt' }
    });
    expect(await names(MOLLY, { owner: 'molly' })).toEqual(['minutes.txt']);
    expect(await names(MOLLY, { owner: 'bob' })).toEqual([]);
    for (const who of [BOB, ADMIN, NOBODY, VISITOR]) expect(await names(who, { text: 'board' })).toEqual([]);
  });

  test('a person who may upload but not read the public place finds no public file, and still finds their own vault', async () => {
    await put(MOLLY, PUBLIC, PNG, 'route.png', 'image/png', 'route map');
    await put(BOB, BOB_PHR, TXT, 'bobs.txt', 'text/plain', 'route notes');
    mayRead.delete('bob');
    // The fixture's PDP grants asset-upload to everyone, so only asset-read is in question.
    expect(await names(BOB, { text: 'route' })).toEqual(['bobs.txt']);
    expect(await names(MOLLY, { text: 'route' })).toEqual(['route.png']);
  });
});
