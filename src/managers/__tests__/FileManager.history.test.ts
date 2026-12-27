/**
 * FileManager.history (#1853, epic #1851): a file's list of versions, kept in
 * its own metadata record, written at the doors that already write files.
 *
 * Same fixture as the search test: a real FileManager over a real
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
import { SHARED_FOLDER_OWNER, storeMetaPath } from '../../utils/privateStorePath';
import { mayActInPrivateContainer } from '../../utils/privateStoreAccess';
import { clearUnlockedPrivateStores } from '../../utils/privateStoreUnlock';
import { permitsInSharedFolder, setSharedFolderKeySource } from '../../utils/sharedFolderAccess';
import type { ActorContext } from '../../context/ActorContext';
import type { FilePlace } from '../../types/File';

const MOLLY = { username: 'molly', isAuthenticated: true, roles: ['editor'] } as ActorContext;
const BOB = { username: 'bob', isAuthenticated: true, roles: ['editor'] } as ActorContext;

const CATEGORIES = {
  general: { label: 'general', default: true, storageLocation: { defaultstore: 'pages/', privatestore: 'pages/vaults/{user}/default/' } },
  phr: { label: 'phr', default: false, storageLocation: { defaultstore: 'pages/', privatestore: 'pages/vaults/{user}/phr/' } },
  journal: { label: 'journal', default: false, encrypt: true, storageLocation: { defaultstore: 'pages/', privatestore: 'pages/vaults/{user}/journal/' } }
};

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('route map for the walk')]);
const TXT = Buffer.from('minutes of the board meeting');

const PUBLIC: FilePlace = { kind: 'public' };
const MOLLY_PHR: FilePlace = { kind: 'vault', owner: 'molly', vault: 'phr' };
const MOLLY_JOURNAL: FilePlace = { kind: 'vault', owner: 'molly', vault: 'journal' };
const EXECUTIVE: FilePlace = { kind: 'shared-folder', folder: 'executive' };

describe('FileManager.history: a file keeps a list of versions (#1853)', () => {
  let tmp: string;
  let storageDir: string;
  let pagesDir: string;
  let attachments: AttachmentManager;
  let files: FileManager;
  let provider: BasicAttachmentProvider;
  const folderKey = randomBytes(32);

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
    const folderPdp = {
      decide: (ctx: ActorContext) => Promise.resolve({ permit: Boolean(ctx?.isAuthenticated && ctx.username === 'molly') })
    };
    const managers: Record<string, unknown> = {
      ConfigurationManager: configManager,
      PolicyDecisionPoint: {
        // Molly and Bob may upload, edit and read; a stranger may do none of it.
        permits: (subject: ActorContext) => Promise.resolve(['molly', 'bob'].includes(subject.username)),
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
    return { engine: { getManager: (name: string) => managers[name] ?? null } as never, managers };
  }

  async function vaultFor(user: string, vault: string, encrypt = false) {
    await fs.ensureDir(path.dirname(storeMetaPath(pagesDir, user, vault)));
    await fs.writeJson(storeMetaPath(pagesDir, user, vault), { kind: vault, encrypt, created: '2026-12-11T00:00:00.000Z' });
  }

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'files-history-'));
    storageDir = path.join(tmp, 'attachments');
    pagesDir = path.join(tmp, 'pages');
    await fs.ensureDir(storageDir);
    await fs.ensureDir(pagesDir);
    clearUnlockedPrivateStores();
    await fs.ensureDir(path.dirname(storeMetaPath(pagesDir, SHARED_FOLDER_OWNER, 'executive')));
    await fs.writeJson(storeMetaPath(pagesDir, SHARED_FOLDER_OWNER, 'executive'), { kind: 'shared-folder', encrypt: true });
    setSharedFolderKeySource((folder) => (folder === 'executive' ? Buffer.from(folderKey) : undefined));
    const { engine, managers } = makeEngine();
    attachments = new AttachmentManager(engine);
    provider = new BasicAttachmentProvider(engine);
    await provider.initialize();
    (attachments as unknown as { attachmentProvider: unknown }).attachmentProvider = provider;
    managers.AttachmentManager = attachments;
    files = new FileManager(engine);
    managers.FileManager = files;
    await files.initialize();
    await vaultFor('molly', 'default');
    await vaultFor('molly', 'phr');
    await vaultFor('molly', 'journal', true);
  });

  afterEach(async () => {
    clearUnlockedPrivateStores();
    setSharedFolderKeySource(null);
    await fs.remove(tmp);
  });

  const put = (ctx: ActorContext, place: FilePlace, bytes: Buffer, name: string, mimeType: string) =>
    files.put(ctx, place, { bytes, info: { originalName: name, mimeType, size: bytes.length } }, { description: name });
  const idOf = (stored: { identifier?: unknown; id?: unknown }) => String(stored.identifier ?? stored.id);

  test('an upload and a caption edit make 2 versions, with who and what changed', async () => {
    const stored = await put(MOLLY, PUBLIC, PNG, 'map.png', 'image/png');
    await attachments.updateAssetMetadata(idOf(stored), { description: 'the walk route' }, MOLLY);

    const list = await files.history(idOf(stored), MOLLY);
    expect(list.map((v) => v.version)).toEqual([1, 2]);
    expect(list[0]).toMatchObject({ kind: 'upload', by: 'molly' });
    expect(list[0].synthesized).toBeUndefined();
    expect(list[1]).toMatchObject({ kind: 'metadata', by: 'molly', fields: ['description'] });
  });

  test('the older edit door, updateAttachmentMetadata, records through the same recorder', async () => {
    const stored = await put(MOLLY, PUBLIC, PNG, 'map.png', 'image/png');
    await attachments.updateAttachmentMetadata(idOf(stored), { description: 'via the older door' }, BOB);

    const list = await files.history(idOf(stored), MOLLY);
    expect(list.map((v) => [v.version, v.kind, v.by])).toEqual([[1, 'upload', 'molly'], [2, 'metadata', 'bob']]);
    expect(list[1].fields).toEqual(['description']);
  });

  test('a page linking or unlinking a file is the system, not a version', async () => {
    const stored = await put(MOLLY, PUBLIC, PNG, 'map.png', 'image/png');
    const inVault = await put(MOLLY, MOLLY_PHR, TXT, 'minutes.txt', 'text/plain');
    await attachments.attachToPage(idOf(stored), 'Walk', MOLLY);
    await attachments.detachFromPage(idOf(stored), 'Walk', MOLLY);
    await attachments.attachToPage(idOf(inVault), 'Walk', MOLLY);
    await attachments.detachFromPage(idOf(inVault), 'Walk', MOLLY);

    expect((await files.history(idOf(stored), MOLLY)).map((v) => v.version)).toEqual([1]);
    expect((await files.history(idOf(inVault), MOLLY, MOLLY_PHR)).map((v) => v.version)).toEqual([1]);
  });

  test('two edits at once get 2 numbers apart and neither is lost', async () => {
    const stored = await put(MOLLY, PUBLIC, PNG, 'map.png', 'image/png');
    await Promise.all([
      attachments.updateAssetMetadata(idOf(stored), { description: 'first' }, MOLLY),
      attachments.updateAssetMetadata(idOf(stored), { keywords: ['walk'] }, BOB),
      attachments.updateAttachmentMetadata(idOf(stored), { description: 'third' }, MOLLY)
    ]);

    const list = await files.history(idOf(stored), MOLLY);
    expect(list.map((v) => v.version)).toEqual([1, 2, 3, 4]);
    expect(list.slice(1).map((v) => v.by).sort()).toEqual(['bob', 'molly', 'molly']);
    // And on disk: the same list, written once per edit.
    const onDisk = await fs.readJson(path.join(storageDir, 'attachment-metadata.json')) as Record<string, unknown>;
    expect(JSON.stringify(onDisk).match(/"kind":"metadata"/g)).toHaveLength(3);
  });

  test('a file stored before versions were kept shows a version 1 marked synthesized, and it is not written back', async () => {
    const stored = await put(MOLLY, PUBLIC, PNG, 'map.png', 'image/png');
    const metadataFile = path.join(storageDir, 'attachment-metadata.json');
    // The record as an earlier release wrote it: no list.
    const raw = await fs.readJson(metadataFile) as Record<string, unknown>;
    const text = JSON.stringify(raw).replace(/"versions":\[[^\]]*\],?/g, '');
    await fs.writeFile(metadataFile, text);
    await provider.initialize();
    const before = await fs.readFile(metadataFile, 'utf8');
    expect(before).not.toContain('"versions"');

    const list = await files.history(idOf(stored), MOLLY);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ version: 1, kind: 'upload', by: 'molly', synthesized: true });
    expect(await fs.readFile(metadataFile, 'utf8')).toBe(before);

    // The first edit is version 2; the list on disk still holds no version 1.
    await attachments.updateAssetMetadata(idOf(stored), { description: 'now edited' }, MOLLY);
    const after = await files.history(idOf(stored), MOLLY);
    expect(after.map((v) => [v.version, v.synthesized ?? false])).toEqual([[1, true], [2, false]]);
  });

  test('a vault file keeps its list in its own index, and its owner reads it', async () => {
    const stored = await put(MOLLY, MOLLY_PHR, TXT, 'minutes.txt', 'text/plain');
    const list = await files.history(idOf(stored), MOLLY, MOLLY_PHR);
    expect(list).toMatchObject([{ version: 1, kind: 'upload', by: 'molly' }]);
    // Nothing about it is in the shared index.
    const shared = path.join(storageDir, 'attachment-metadata.json');
    expect(await fs.pathExists(shared) ? await fs.readFile(shared, 'utf8') : '').not.toContain('"versions"');
  });

  test('a sealed place keeps its list inside the sealed index: no plain file holds it', async () => {
    await put(MOLLY, MOLLY_PHR, TXT, 'minutes.txt', 'text/plain');
    await put(MOLLY, EXECUTIVE, TXT, 'board.txt', 'text/plain');
    const plain: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (!entry.name.endsWith('.txt')) plain.push(`${full}\n${(await fs.readFile(full, 'latin1'))}`);
      }
    };
    await walk(pagesDir);
    const holders = plain.filter((p) => p.includes('"versions"')).map((p) => p.split('\n')[0]);
    // The unsealed vault's index holds a list (so this search can find one); the sealed folder's holds none in the clear.
    expect(holders.some((h) => h.includes(`${path.sep}phr${path.sep}`))).toBe(true);
    expect(holders.some((h) => h.includes('executive'))).toBe(false);
  });

  test('a locked vault refuses its history: an error, never an empty list', async () => {
    await expect(files.history('any-id', MOLLY, MOLLY_JOURNAL)).rejects.toThrow(/locked/);
  });

  test('someone who may not read the file is refused, as is an id that is not there', async () => {
    const stored = await put(MOLLY, MOLLY_PHR, TXT, 'minutes.txt', 'text/plain');
    const pub = await put(MOLLY, PUBLIC, PNG, 'map.png', 'image/png');
    const STRANGER = { username: 'eve', isAuthenticated: true, roles: ['editor'] } as ActorContext;
    await expect(files.history(idOf(stored), BOB)).rejects.toThrow(/Permission denied/);
    await expect(files.history(idOf(pub), STRANGER)).rejects.toThrow(/Permission denied/);
    await expect(files.history('no-such-id', MOLLY)).rejects.toThrow(/Permission denied/);
  });
});
