/**
 * FileManager's read side for /files (#2150, slice 1): the places a user
 * can open, and one place's pages and files in one list.
 *
 * A real FileManager over a real AttachmentManager and BasicAttachmentProvider
 * in a temp directory. PageManager is a stand-in that answers for any place it
 * is asked about, so a place that leaks into a list here leaks because
 * FileManager asked for it, not because the page door let it through.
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

describe('FileManager: the places a user can open, and what is in one (#2150)', () => {
  let tmp: string;
  let storageDir: string;
  let pagesDir: string;
  let attachments: AttachmentManager;
  let files: FileManager;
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
    const provider = new BasicAttachmentProvider(engine);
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

  const put = (ctx: ActorContext, place: FilePlace, bytes: Buffer, name: string, mimeType: string) =>
    files.put(ctx, place, { bytes, info: { originalName: name, mimeType, size: bytes.length } }, { description: name });
  const titles = (entries: Array<{ type: string; title: string }>) => entries.map((e) => `${e.type}:${e.title}`).sort();

  test('a user is offered exactly the places they can open: public, their own vaults, the folders they read', async () => {
    expect(await files.placesReadableBy(MOLLY)).toEqual([PUBLIC, MOLLY_DEFAULT, { kind: 'vault', owner: 'molly', vault: 'diary' }, MOLLY_PHR, EXECUTIVE]);
    expect(await files.placesReadableBy(BOB)).toEqual([PUBLIC, BOB_PHR, FINANCE]);
  });

  test('another user\'s vault is never a place, for an admin neither', async () => {
    for (const who of [BOB, ADMIN]) {
      const places = await files.placesReadableBy(who);
      expect(places.filter((p) => p.kind === 'vault' && p.owner !== who.username)).toEqual([]);
    }
  });

  test('a place the user cannot open shows nothing, even when asked for by name', async () => {
    await put(MOLLY, MOLLY_PHR, PDF, 'labs.pdf', 'application/pdf');
    await put(MOLLY, EXECUTIVE, TXT, 'minutes.txt', 'text/plain');

    for (const who of [BOB, ADMIN, NOBODY, VISITOR]) {
      expect(await files.contents(who, MOLLY_PHR)).toEqual([]);
      expect(await files.contents(who, EXECUTIVE)).toEqual([]);
    }
    // A place that is not well formed, or a folder that does not exist, is no place.
    expect(await files.contents(MOLLY, { kind: 'shared-folder', folder: 'nowhere' })).toEqual([]);
    expect(await files.contents(MOLLY, { kind: 'vault', owner: 'shared-folders', vault: 'executive' } as FilePlace)).toEqual([]);
  });

  // #2150 slice 3: the locked vault is named to its owner, never read, and named to no one else.
  test('a locked sealed vault is not listed and not read, and is named locked to its owner only', async () => {
    const JOURNAL: FilePlace = { kind: 'vault', owner: 'molly', vault: 'journal' };
    expect((await files.placesReadableBy(MOLLY)).some((p) => p.kind === 'vault' && p.vault === 'journal')).toBe(false);
    expect(await files.contents(MOLLY, JOURNAL)).toEqual([]);

    // Its owner is told it is there and locked: its key and the words for it, nothing about what is inside.
    const locked = await files.lockedPlacesFor(MOLLY);
    expect(locked).toEqual([{ key: 'vault:journal', label: files.placeLabel(JOURNAL), place: JOURNAL, encrypted: true }]);
    expect(JSON.stringify(locked)).not.toMatch(/Dear diary|\.pdf|\.png/);

    // No one else is told, an admin and a share visitor included.
    for (const who of [BOB, ADMIN, NOBODY, VISITOR]) expect(await files.lockedPlacesFor(who)).toEqual([]);
  });

  test('only a sealed vault is ever locked: plain vaults and shared folders are not', async () => {
    const locked = await files.lockedPlacesFor(MOLLY);
    expect(locked.map((l) => l.key)).toEqual(['vault:journal']);
    expect(await files.lockedPlacesFor(BOB)).toEqual([]);
  });

  test('an anonymous visitor and a share visitor get no vault and no folder', async () => {
    mayRead.delete('Anonymous');
    expect(await files.placesReadableBy(NOBODY)).toEqual([]);
    expect((await files.placesReadableBy(VISITOR)).filter((p) => p.kind !== 'public')).toEqual([]);
  });

  test('without asset-read the public place is not offered and shows nothing', async () => {
    await put(MOLLY, PUBLIC, PNG, 'route.png', 'image/png');
    mayRead.delete('bob');
    expect(await files.placesReadableBy(BOB)).toEqual([BOB_PHR, FINANCE]);
    expect(await files.contents(BOB, PUBLIC)).toEqual([]);
  });

  test('a place shows its pages and its files in one list', async () => {
    await put(MOLLY, MOLLY_PHR, PDF, 'labs.pdf', 'application/pdf');
    await put(MOLLY, MOLLY_PHR, PNG, 'xray.png', 'image/png');
    await put(MOLLY, EXECUTIVE, TXT, 'minutes.txt', 'text/plain');
    await put(MOLLY, PUBLIC, PNG, 'route.png', 'image/png');

    const phr = await files.contents(MOLLY, MOLLY_PHR);
    expect(titles(phr)).toEqual(['file:labs.pdf', 'file:xray.png', 'page:Labs 2026']);
    expect(phr.find((e) => e.type === 'page')).toMatchObject({
      title: 'Labs 2026', url: '/vaults/molly/phr/Labs%202026', encodingFormat: 'text/markdown', place: MOLLY_PHR
    });
    expect(phr.find((e) => e.title === 'labs.pdf')).toMatchObject({ encodingFormat: 'application/pdf', place: MOLLY_PHR });

    expect(titles(await files.contents(MOLLY, EXECUTIVE))).toEqual(['file:minutes.txt', 'page:Board minutes']);
    // The public place lists public pages only, never a vault's or a folder's.
    expect(titles(await files.contents(MOLLY, PUBLIC))).toEqual(['file:route.png', 'page:Board Minutes Index', 'page:Walk']);
    // A vault's file never shows in the public place, nor a folder's in a vault.
    expect(titles(await files.contents(BOB, PUBLIC))).toEqual(['file:route.png', 'page:Board Minutes Index', 'page:Walk']);
  });

  test('filter by type: pages, files, or a kind of file', async () => {
    await put(MOLLY, MOLLY_PHR, PDF, 'labs.pdf', 'application/pdf');
    await put(MOLLY, MOLLY_PHR, PNG, 'xray.png', 'image/png');

    expect(titles(await files.contents(MOLLY, MOLLY_PHR, { type: 'page' }))).toEqual(['page:Labs 2026']);
    expect(titles(await files.contents(MOLLY, MOLLY_PHR, { type: 'file' }))).toEqual(['file:labs.pdf', 'file:xray.png']);
    expect(titles(await files.contents(MOLLY, MOLLY_PHR, { type: 'image' }))).toEqual(['file:xray.png']);
    expect(titles(await files.contents(MOLLY, MOLLY_PHR, { type: 'application/pdf' }))).toEqual(['file:labs.pdf']);
  });

  test('filter by name: any part of the title or file name, any case', async () => {
    await put(MOLLY, MOLLY_PHR, PDF, 'labs.pdf', 'application/pdf');
    await put(MOLLY, MOLLY_PHR, PNG, 'xray.png', 'image/png');

    expect(titles(await files.contents(MOLLY, MOLLY_PHR, { name: 'LABS' }))).toEqual(['file:labs.pdf', 'page:Labs 2026']);
    expect(titles(await files.contents(MOLLY, MOLLY_PHR, { name: 'labs', type: 'page' }))).toEqual(['page:Labs 2026']);
    expect(await files.contents(MOLLY, MOLLY_PHR, { name: 'nothing like it' })).toEqual([]);
  });

  // Operator, 2026-12-11 15:30 ET (#2150): an add-on's vault (phr on yourPHR) is a place like any other.
  test('a vault kind an add-on declares is a place, for its owner only', async () => {
    const DIARY: FilePlace = { kind: 'vault', owner: 'molly', vault: 'diary' };
    await put(MOLLY, DIARY, PDF, 'entry.pdf', 'application/pdf');
    expect(await files.placesReadableBy(MOLLY)).toContainEqual(DIARY);
    expect(titles(await files.contents(MOLLY, DIARY))).toEqual(['file:entry.pdf']);
    expect(await files.contents(BOB, DIARY)).toEqual([]);
  });
});
