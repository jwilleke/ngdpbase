/**
 * One person, one form in a file's version list (#3199, of #1853).
 *
 * Every entry of `FileManager.history` names who made it with the one form the
 * file layer stores for an actor (#2097): the identity `@id`, or the username
 * when the identity store cannot answer. These tests upload a file and edit its
 * description as the same user, through each door, and compare `by` across the
 * entries, with the identity store answering and with it down.
 *
 * Old entries are read as they were stored: a write made while the store was
 * down keeps the username, and a later write made while it is up keeps the @id.
 * Nothing rewrites an entry already in the list.
 */

vi.unmock('../../providers/BasicAttachmentProvider');

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { randomBytes } from 'crypto';
import AttachmentManager from '../AttachmentManager';
import FileManager from '../FileManager';
import { coreVetting } from '../../test-support/filesDoor';
import { fakeIdentityManager } from '../../test-support/identities';
import BasicAttachmentProvider from '../../providers/BasicAttachmentProvider';
import { SHARED_FOLDER_OWNER, storeMetaPath } from '../../utils/privateStorePath';
import { mayActInPrivateContainer } from '../../utils/privateStoreAccess';
import { clearUnlockedPrivateStores } from '../../utils/privateStoreUnlock';
import { permitsInSharedFolder, setSharedFolderKeySource } from '../../utils/sharedFolderAccess';
import type { ActorContext } from '../../context/ActorContext';
import type { FilePlace } from '../../types/File';

const MOLLY = { username: 'molly', isAuthenticated: true, roles: ['editor'] } as ActorContext;
const MOLLY_ID = 'https://example.test/identities/molly';

const CATEGORIES = {
  general: { label: 'general', default: true, storageLocation: { defaultstore: 'pages/', privatestore: 'pages/vaults/{user}/default/' } },
  phr: { label: 'phr', default: false, storageLocation: { defaultstore: 'pages/', privatestore: 'pages/vaults/{user}/phr/' } }
};

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('route map for the walk')]);
const TXT = Buffer.from('minutes of the board meeting');

const PUBLIC: FilePlace = { kind: 'public' };
const MOLLY_PHR: FilePlace = { kind: 'vault', owner: 'molly', vault: 'phr' };
const EXECUTIVE: FilePlace = { kind: 'shared-folder', folder: 'executive' };

describe('FileManager.history: one form for one person (#3199)', () => {
  let tmp: string;
  let storageDir: string;
  let pagesDir: string;
  let attachments: AttachmentManager;
  let files: FileManager;
  let managers: Record<string, unknown>;
  const folderKey = randomBytes(32);

  const identitiesUp = () => fakeIdentityManager({ molly: MOLLY_ID });
  const identitiesDown = () => fakeIdentityManager({ molly: MOLLY_ID }, { down: true });

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'files-editor-'));
    storageDir = path.join(tmp, 'attachments');
    pagesDir = path.join(tmp, 'pages');
    await fs.ensureDir(storageDir);
    await fs.ensureDir(pagesDir);
    clearUnlockedPrivateStores();
    await fs.ensureDir(path.dirname(storeMetaPath(pagesDir, SHARED_FOLDER_OWNER, 'executive')));
    await fs.writeJson(storeMetaPath(pagesDir, SHARED_FOLDER_OWNER, 'executive'), { kind: 'shared-folder', encrypt: false });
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
    const folderPdp = {
      decide: (ctx: ActorContext) => Promise.resolve({ permit: Boolean(ctx?.isAuthenticated && ctx.username === 'molly') })
    };
    managers = {
      ConfigurationManager: configManager,
      IdentityManager: identitiesUp(),
      PolicyDecisionPoint: {
        permits: (subject: ActorContext) => Promise.resolve(subject.username === 'molly'),
        decide: () => Promise.resolve({ permit: true })
      },
      AuditManager: { logAuditEvent: vi.fn().mockResolvedValue('evt'), flushAuditQueue: () => Promise.resolve() },
      ImportManager: coreVetting,
      PageManager: { getPrivatePageOwner: () => Promise.resolve(null) },
      PolicyInformationPoint: {
        canAccessPrivateContainer: (subject: ActorContext, owner: string) => mayActInPrivateContainer(subject, owner),
        canUserAccessPage: () => Promise.resolve(true)
      },
      SharedFolderManager: {
        folderNames: () => ['executive'],
        mayInFolder: (ctx: ActorContext, _action: string, folder: string) => permitsInSharedFolder(folderPdp, ctx, 'shared-folder-read', folder),
        foldersReadableBy: () => Promise.resolve(['executive'])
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
    for (const vault of ['default', 'phr']) {
      await fs.ensureDir(path.dirname(storeMetaPath(pagesDir, 'molly', vault)));
      await fs.writeJson(storeMetaPath(pagesDir, 'molly', vault), { kind: vault, encrypt: false, created: '2026-12-11T00:00:00.000Z' });
    }
  });

  afterEach(async () => {
    clearUnlockedPrivateStores();
    setSharedFolderKeySource(null);
    await fs.remove(tmp);
  });

  const put = (place: FilePlace, bytes: Buffer, name: string, mimeType: string) =>
    files.put(MOLLY, place, { bytes, info: { originalName: name, mimeType, size: bytes.length } }, { description: name });
  const idOf = (stored: { identifier?: unknown; id?: unknown }) => String(stored.identifier ?? stored.id);
  const byOf = async (id: string, place?: FilePlace) => (await files.history(id, MOLLY, place)).map((v) => v.by);

  // The two doors that edit a shared-pool file's description. Each takes the
  // identity store at the moment it writes, so each can be run before or after
  // the store changes.
  const doors: Array<[string, (id: string) => Promise<unknown>]> = [
    ['the asset door (updateAssetMetadata)', (id) => attachments.updateAssetMetadata(id, { description: 'the walk route' }, MOLLY)],
    ['the older door (updateAttachmentMetadata)', (id) => attachments.updateAttachmentMetadata(id, { description: 'the walk route' }, MOLLY)]
  ];

  describe.each(doors)('a shared-pool upload then a description edit through %s', (_name, edit) => {
    test('with the identity store answering, both entries carry the @id', async () => {
      const stored = await put(PUBLIC, PNG, 'map.png', 'image/png');
      await edit(idOf(stored));
      expect(await byOf(idOf(stored))).toEqual([MOLLY_ID, MOLLY_ID]);
    });

    test('with the identity store down for both writes, both entries carry the username', async () => {
      managers.IdentityManager = identitiesDown();
      const stored = await put(PUBLIC, PNG, 'map.png', 'image/png');
      await edit(idOf(stored));
      expect(await byOf(idOf(stored))).toEqual(['molly', 'molly']);
    });

    test('with no identity store at all, both entries carry the username', async () => {
      managers.IdentityManager = null;
      const stored = await put(PUBLIC, PNG, 'map.png', 'image/png');
      await edit(idOf(stored));
      expect(await byOf(idOf(stored))).toEqual(['molly', 'molly']);
    });

    test('an upload with the store down then an edit with it up: the old entry stays as stored, the new one is the @id', async () => {
      managers.IdentityManager = identitiesDown();
      const stored = await put(PUBLIC, PNG, 'map.png', 'image/png');
      managers.IdentityManager = identitiesUp();
      await edit(idOf(stored));
      expect(await byOf(idOf(stored))).toEqual(['molly', MOLLY_ID]);
    });

    test('an upload with the store up then an edit with it down: the old entry stays as stored, the new one is the username', async () => {
      const stored = await put(PUBLIC, PNG, 'map.png', 'image/png');
      managers.IdentityManager = identitiesDown();
      await edit(idOf(stored));
      expect(await byOf(idOf(stored))).toEqual([MOLLY_ID, 'molly']);
    });
  });

  test.each([
    ['a private store (vault)', MOLLY_PHR],
    ['a shared folder', EXECUTIVE]
  ])('an upload into %s records the same form the shared pool does', async (_name, place) => {
    const up = await put(place, TXT, 'minutes.txt', 'text/plain');
    expect(await byOf(idOf(up), place)).toEqual([MOLLY_ID]);

    managers.IdentityManager = identitiesDown();
    const down = await put(place, Buffer.from('other minutes'), 'other.txt', 'text/plain');
    expect(await byOf(idOf(down), place)).toEqual(['molly']);
  });

  test('start-up conversion rewrites the record\'s author, not the version list: version 1 keeps the username it was stored with (#2097)', async () => {
    managers.IdentityManager = identitiesDown();
    const stored = await put(PUBLIC, PNG, 'map.png', 'image/png');
    managers.IdentityManager = identitiesUp();
    await attachments.convertUploadersAtBoot();

    const raw = await fs.readJson(path.join(storageDir, 'attachment-metadata.json')) as { attachments: Array<{ author: { name: string } }> };
    expect(raw.attachments[0].author.name).toBe(MOLLY_ID);
    expect(await byOf(idOf(stored))).toEqual(['molly']);
  });
});
