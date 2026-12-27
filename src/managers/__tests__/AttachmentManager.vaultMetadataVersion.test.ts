/**
 * A vault file's metadata edit records a version (#3200, step of #1853).
 *
 * A real FileManager over a real AttachmentManager and BasicAttachmentProvider
 * in a temp directory. A file in a vault or shared folder is listed only in its
 * store's own index, so its edit has to be recorded there: the list never
 * reaches the shared index, and a sealed store's list stays sealed.
 *
 * The edit takes a description or a filename. `title`, `keywords` and the
 * original date have no field in a store's entry (a storage change, #3211), so
 * a vault edit of those is refused.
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
import { TEST_PRIVATE_STORE_KDF, createEncryptedStore, createUserKeys, unwrapDek } from '../../utils/privateStoreCrypto';
import { SHARED_FOLDER_OWNER, storeFileIndexPath, storeMetaPath } from '../../utils/privateStorePath';
import { mayActInPrivateContainer } from '../../utils/privateStoreAccess';
import { clearUnlockedPrivateStores, setUnlockedDek, unlockPrivateStores } from '../../utils/privateStoreUnlock';
import { permitsInSharedFolder, setSharedFolderKeySource } from '../../utils/sharedFolderAccess';
import type { ActorContext } from '../../context/ActorContext';
import type { FilePlace } from '../../types/File';

const MOLLY = { username: 'molly', isAuthenticated: true, roles: ['editor'], privateStoreHandle: 'molly-sid' } as ActorContext;
const BOB = { username: 'bob', isAuthenticated: true, roles: ['editor'], privateStoreHandle: 'bob-sid' } as ActorContext;

const CATEGORIES = {
  general: { label: 'general', default: true, storageLocation: { defaultstore: 'pages/', privatestore: 'pages/vaults/{user}/default/' } },
  phr: { label: 'phr', default: false, storageLocation: { defaultstore: 'pages/', privatestore: 'pages/vaults/{user}/phr/' } },
  journal: { label: 'journal', default: false, encrypt: true, storageLocation: { defaultstore: 'pages/', privatestore: 'pages/vaults/{user}/journal/' } }
};

const TXT = Buffer.from('minutes of the board meeting');

const MOLLY_PHR: FilePlace = { kind: 'vault', owner: 'molly', vault: 'phr' };
const MOLLY_JOURNAL: FilePlace = { kind: 'vault', owner: 'molly', vault: 'journal' };
const EXECUTIVE: FilePlace = { kind: 'shared-folder', folder: 'executive' };

describe('a vault file\'s metadata edit records a version (#3200)', () => {
  let tmp: string;
  let storageDir: string;
  let pagesDir: string;
  let attachments: AttachmentManager;
  let files: FileManager;
  let journalDek: Buffer;
  const folderKey = randomBytes(32);

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vault-edit-version-'));
    storageDir = path.join(tmp, 'attachments');
    pagesDir = path.join(tmp, 'pages');
    await fs.ensureDir(storageDir);
    await fs.ensureDir(pagesDir);
    clearUnlockedPrivateStores();
    await fs.ensureDir(path.dirname(storeMetaPath(pagesDir, SHARED_FOLDER_OWNER, 'executive')));
    await fs.writeJson(storeMetaPath(pagesDir, SHARED_FOLDER_OWNER, 'executive'), { kind: 'shared-folder', encrypt: true });
    setSharedFolderKeySource((folder) => (folder === 'executive' ? Buffer.from(folderKey) : undefined));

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
    const pdp = {
      // Site-wide, Molly and Bob may upload, edit and read.
      permits: (subject: ActorContext) => Promise.resolve(['molly', 'bob'].includes(subject.username)),
      // A shared folder: Molly and Bob may read it, only Molly may file in it (and so edit).
      decide: (ctx: ActorContext, req: { action: string }) => Promise.resolve({
        permit: req.action === 'shared-folder-read'
          ? ['molly', 'bob'].includes(ctx.username)
          : req.action === 'shared-folder-file' ? ctx.username === 'molly' : true
      })
    };
    const managers: Record<string, unknown> = {
      ConfigurationManager: configManager,
      PolicyDecisionPoint: pdp,
      AuditManager: { logAuditEvent: vi.fn().mockResolvedValue('evt'), flushAuditQueue: () => Promise.resolve() },
      ImportManager: coreVetting,
      PageManager: { getPrivatePageOwner: () => Promise.resolve(null) },
      PolicyInformationPoint: {
        canAccessPrivateContainer: (subject: ActorContext, owner: string) => mayActInPrivateContainer(subject, owner),
        canUserAccessPage: () => Promise.resolve(true)
      },
      SharedFolderManager: {
        folderNames: () => ['executive'],
        recordRead: () => Promise.resolve(),
        mayInFolder: (ctx: ActorContext, action: string, folder: string) => permitsInSharedFolder(pdp, ctx, action, folder),
        foldersReadableBy: async (ctx: ActorContext) => (await permitsInSharedFolder(pdp, ctx, 'view', 'executive')) ? ['executive'] : []
      }
    };
    const engine = { getManager: (name: string) => managers[name] ?? null } as never;
    attachments = new AttachmentManager(engine);
    const provider = new BasicAttachmentProvider(engine);
    await provider.initialize();
    (attachments as unknown as { attachmentProvider: unknown }).attachmentProvider = provider;
    managers.AttachmentManager = attachments;
    files = new FileManager(engine);
    managers.FileManager = files;
    await files.initialize();

    await fs.ensureDir(path.dirname(storeMetaPath(pagesDir, 'molly', 'phr')));
    await fs.writeJson(storeMetaPath(pagesDir, 'molly', 'phr'), { kind: 'phr', encrypt: false, created: '2026-12-11T00:00:00.000Z' });
    // A sealed vault, unlocked in Molly's session.
    const { kek } = await createUserKeys('pw', { kdf: TEST_PRIVATE_STORE_KDF });
    const record = createEncryptedStore(kek);
    await fs.ensureDir(path.dirname(storeMetaPath(pagesDir, 'molly', 'journal')));
    await fs.writeJson(storeMetaPath(pagesDir, 'molly', 'journal'), record);
    journalDek = unwrapDek(kek, record);
    unlockPrivateStores('molly-sid', 'molly', kek);
    setUnlockedDek('molly-sid', 'journal', journalDek);
  });

  afterEach(async () => {
    clearUnlockedPrivateStores();
    setSharedFolderKeySource(null);
    await fs.remove(tmp);
  });

  const put = (place: FilePlace) =>
    files.put(MOLLY, place, { bytes: TXT, info: { originalName: 'minutes.txt', mimeType: 'text/plain', size: TXT.length } }, { description: 'minutes' });
  const idOf = (stored: { identifier?: unknown; id?: unknown }) => String(stored.identifier ?? stored.id);
  const sharedIndex = async () => {
    const file = path.join(storageDir, 'attachment-metadata.json');
    return (await fs.pathExists(file)) ? fs.readFile(file, 'utf8') : '';
  };
  const descriptionOf = async (id: string) => (await attachments.getPrivateStoreAttachment(id, MOLLY))?.metadata.description;

  test('a description edit of a file in an unlocked vault is version 2, and the shared index holds nothing of it', async () => {
    const id = idOf(await put(MOLLY_PHR));

    expect(await attachments.updateAttachmentMetadata(id, { description: 'the board minutes' }, MOLLY)).toBe(true);

    const list = await files.history(id, MOLLY, MOLLY_PHR);
    expect(list.map((v) => v.version)).toEqual([1, 2]);
    expect(list[1]).toMatchObject({ kind: 'metadata', by: 'molly', fields: ['description'] });
    expect(await descriptionOf(id)).toBe('the board minutes');
    expect(await sharedIndex()).not.toContain(id);
  });

  test('the asset door records the same version and returns the refreshed record', async () => {
    const id = idOf(await put(MOLLY_PHR));

    const record = await attachments.updateAssetMetadata(id, { description: 'the board minutes' }, MOLLY);

    expect(record).toMatchObject({ id, description: 'the board minutes' });
    expect((await files.history(id, MOLLY, MOLLY_PHR)).map((v) => [v.version, v.kind, v.fields])).toEqual([[1, 'upload', undefined], [2, 'metadata', ['description']]]);
    expect(await sharedIndex()).not.toContain(id);
  });

  test('a filename edit renames the entry and records it; the bytes on disk keep their name', async () => {
    const id = idOf(await put(MOLLY_PHR));
    const dir = path.join(pagesDir, 'vaults', 'molly', 'phr', 'attachments');
    const before = await fs.readdir(dir);

    expect(await attachments.updateAttachmentMetadata(id, { filename: 'board-minutes.txt' }, MOLLY)).toBe(true);

    expect((await attachments.getPrivateStoreAttachment(id, MOLLY))?.metadata.name).toBe('board-minutes.txt');
    expect((await files.history(id, MOLLY, MOLLY_PHR))[1]).toMatchObject({ version: 2, kind: 'metadata', fields: ['filename'] });
    expect(await fs.readdir(dir)).toEqual(before);
  });

  test('title, keywords and the original date are refused for a vault file: no version, nothing changed', async () => {
    const id = idOf(await put(MOLLY_PHR));

    await expect(attachments.updateAssetMetadata(id, { keywords: ['walk'] }, MOLLY)).rejects.toThrow(/description or filename/);
    await expect(attachments.updateAssetMetadata(id, { description: 'kept?', title: 'A title' }, MOLLY)).rejects.toThrow(/description or filename/);

    expect((await files.history(id, MOLLY, MOLLY_PHR)).map((v) => v.version)).toEqual([1]);
    expect(await descriptionOf(id)).toBe('minutes');
  });

  test('a sealed vault keeps its edited description and list inside the sealed index', async () => {
    const id = idOf(await put(MOLLY_JOURNAL));

    expect(await attachments.updateAttachmentMetadata(id, { description: 'a private entry about the harbour' }, MOLLY)).toBe(true);

    expect((await files.history(id, MOLLY, MOLLY_JOURNAL)).map((v) => v.version)).toEqual([1, 2]);
    const onDisk = await fs.readFile(storeFileIndexPath(pagesDir, 'molly', 'journal'), 'latin1');
    expect(onDisk).not.toContain('harbour');
    expect(onDisk).not.toContain('versions');
    expect(onDisk).not.toContain('metadata');
    expect(await sharedIndex()).not.toContain(id);
  });

  test('a shared folder file is edited and recorded in the folder\'s own sealed index by someone who may file in it', async () => {
    const id = idOf(await put(EXECUTIVE));

    expect(await attachments.updateAssetMetadata(id, { description: 'agenda for the board' }, MOLLY)).toMatchObject({ id });

    expect((await files.history(id, MOLLY, EXECUTIVE)).map((v) => v.version)).toEqual([1, 2]);
    const onDisk = await fs.readFile(storeFileIndexPath(pagesDir, SHARED_FOLDER_OWNER, 'executive'), 'latin1');
    expect(onDisk).not.toContain('agenda');
    expect(await sharedIndex()).not.toContain(id);
  });

  test('two edits at once and a page link at once lose nothing and number apart', async () => {
    const id = idOf(await put(MOLLY_PHR));

    await Promise.all([
      attachments.updateAttachmentMetadata(id, { description: 'first' }, MOLLY),
      attachments.updateAssetMetadata(id, { description: 'second' }, MOLLY),
      attachments.attachToPage(id, 'Walk', MOLLY)
    ]);

    expect((await files.history(id, MOLLY, MOLLY_PHR)).map((v) => v.version)).toEqual([1, 2, 3]);
    expect((await attachments.getPrivateStoreAttachment(id, MOLLY))?.metadata.mentions?.map((m) => m.name)).toEqual(['Walk']);
  });

  test('a locked vault: the edit is not made, answered as the shared pool answers a file it does not hold', async () => {
    const id = idOf(await put(MOLLY_JOURNAL));
    clearUnlockedPrivateStores();

    // Real behaviour: the vault is not among the stores the caller can open, so the edit
    // falls through to the shared pool, which has no such file. No error, and no write.
    expect(await attachments.updateAttachmentMetadata(id, { description: 'while locked' }, MOLLY)).toBe(false);
    expect(await attachments.updateAssetMetadata(id, { description: 'while locked' }, MOLLY)).toBeNull();

    const { kek } = await createUserKeys('pw', { kdf: TEST_PRIVATE_STORE_KDF });
    unlockPrivateStores('molly-sid', 'molly', kek);
    setUnlockedDek('molly-sid', 'journal', journalDek);
    expect((await files.history(id, MOLLY, MOLLY_JOURNAL)).map((v) => v.version)).toEqual([1]);
    expect(await descriptionOf(id)).toBe('minutes');
    expect(await sharedIndex()).not.toContain(id);
  });

  test('another user\'s vault file is not found for them: no edit, no version', async () => {
    const id = idOf(await put(MOLLY_PHR));

    expect(await attachments.updateAttachmentMetadata(id, { description: 'bob was here' }, BOB)).toBe(false);
    expect(await attachments.updateAssetMetadata(id, { description: 'bob was here' }, BOB)).toBeNull();

    expect((await files.history(id, MOLLY, MOLLY_PHR)).map((v) => v.version)).toEqual([1]);
    expect(await descriptionOf(id)).toBe('minutes');
  });

  test('a shared folder file Bob may read but not file in is refused for him: no edit, no version', async () => {
    const id = idOf(await put(EXECUTIVE));
    // He can read it ...
    expect((await attachments.getPrivateStoreAttachment(id, BOB))?.metadata.name).toBe('minutes.txt');

    // ... and the edit is refused, by both doors.
    await expect(attachments.updateAttachmentMetadata(id, { description: 'bob was here' }, BOB)).rejects.toThrow(/Permission denied/);
    await expect(attachments.updateAssetMetadata(id, { description: 'bob was here' }, BOB)).rejects.toThrow(/Permission denied/);

    expect((await files.history(id, MOLLY, EXECUTIVE)).map((v) => v.version)).toEqual([1]);
    expect(await descriptionOf(id)).toBe('minutes');
  });
});
