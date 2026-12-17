/**
 * Several files, a folder and a zip into a place the user chose, through the
 * import door (#1855): the receiver `core.files-in-place` over FileManager's
 * `put`, on a real SEALED vault.
 *
 * What matters: each file lands in the chosen place with its relative path
 * kept as context; a sealed vault stores each file sealed; a relative path is
 * a name only and never picks a location (#2130), so a `..` or an absolute
 * path lands nothing outside the chosen place; each file has its own status.
 *
 * The real AttachmentManager over the real BasicAttachmentProvider behind
 * FileManager's write door, in a temp directory.
 */

vi.unmock('../PageManager');
vi.unmock('../../providers/FileSystemProvider');
vi.unmock('../../providers/VersioningFileProvider');
vi.unmock('../../providers/BasicAttachmentProvider');

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import AttachmentManager from '../AttachmentManager';
import ImportManager from '../ImportManager';
import PageManager from '../PageManager';
import ValidationManager from '../ValidationManager';
import BasicAttachmentProvider from '../../providers/BasicAttachmentProvider';
import VersioningFileProvider from '../../providers/VersioningFileProvider';
import { withFilesDoor } from '../../test-support/filesDoor';
import { actor } from '../../test-support/actors';
import { MemoryIceLedger } from '../../ice/ledger';
import type { ActorContext } from '../../context/ActorContext';
import type { IceRunReport } from '../../ice/types';
import { mayActInPrivateContainer } from '../../utils/privateStoreAccess';
import { privateStoreAttachmentsDir, storeMetaPath } from '../../utils/privateStorePath';
import { TEST_PRIVATE_STORE_KDF, createEncryptedStore, createUserKeys, isSealedBytes, unwrapDek } from '../../utils/privateStoreCrypto';
import { clearUnlockedPrivateStores, setUnlockedDek, unlockPrivateStores } from '../../utils/privateStoreUnlock';
import { packZip } from '../../utils/zipArchive';

const VAULT = 'vault';
const RECEIVER = 'core.files-in-place';
const MOLLY: ActorContext = { ...actor('molly'), privateStoreHandle: 'sid' };

describe('files, a folder and a zip into a place the user chose (#1855)', () => {
  let testDir: string;
  let pagesDir: string;
  let storageDir: string;
  let provider: VersioningFileProvider;
  let attachments: AttachmentManager;
  let importer: ImportManager;
  let kek: Buffer | undefined;

  const build = async (): Promise<void> => {
    const config: Record<string, unknown> = {
      'ngdpbase.page.enabled': true,
      'ngdpbase.page.provider.filesystem.storagedir': pagesDir,
      'ngdpbase.page.provider.filesystem.requiredpagesdir': path.join(testDir, 'required-pages'),
      'ngdpbase.page.provider.filesystem.encoding': 'utf-8',
      'ngdpbase.page.provider.versioning.indexfile': path.join(testDir, 'data', 'page-index.json'),
      'ngdpbase.page.provider.versioning.deltastorage': true,
      'ngdpbase.page.provider.versioning.compression': 'none',
      'ngdpbase.system-category': { general: { label: 'general', storageLocation: { defaultstore: 'pages/' } } },
      'ngdpbase.attachment.maxsize': 10485760,
      'ngdpbase.attachment.allowedtypes': ''
    };
    const configManager = {
      getProperty: vi.fn((key: string, fallback: unknown) => (config[key] !== undefined ? config[key] : fallback)),
      getResolvedDataPath: vi.fn((key: string, fallback: string) =>
        key === 'ngdpbase.page.provider.versioning.indexfile' ? path.join(testDir, 'data', 'page-index.json')
          : key === 'ngdpbase.page.provider.filesystem.storagedir' ? pagesDir
            : key === 'ngdpbase.page.provider.filesystem.requiredpagesdir' ? path.join(testDir, 'required-pages')
              : key === 'ngdpbase.attachment.provider.basic.storagedir' ? storageDir
                : key === 'ngdpbase.attachment.metadatafile' ? path.join(storageDir, 'attachment-metadata.json')
                  : fallback),
      getInstanceDataFolder: vi.fn(() => testDir)
    };
    const managers: Record<string, unknown> = {
      ConfigurationManager: configManager,
      PolicyDecisionPoint: {
        permits: (ctx: ActorContext, permission: string) => Promise.resolve(permission !== 'admin-system' || !!ctx.roles?.includes('admin')),
        decide: () => Promise.resolve({ permit: true })
      },
      PolicyInformationPoint: {
        canUserAccessPage: vi.fn(async (_subject: unknown, name: string) => name.startsWith('vaults/molly/')),
        pageAffordanceFor: async (_subject: unknown, name: string) => name.startsWith('vaults/molly/'),
        canAccessPrivateContainer: (subject: ActorContext, owner: string) => mayActInPrivateContainer(subject, owner)
      },
      AuditManager: { logAuditEvent: vi.fn().mockResolvedValue('evt'), flushAuditQueue: () => Promise.resolve() }
    };
    const engine = { getManager: vi.fn((name: string) => managers[name] ?? null) };
    managers['ValidationManager'] = new ValidationManager(engine);
    provider = new VersioningFileProvider(engine);
    await provider.initialize();
    const pages = new PageManager(engine);
    (pages as unknown as { provider: unknown }).provider = provider;
    managers['PageManager'] = pages;

    attachments = withFilesDoor(new AttachmentManager(engine));
    const attachmentProvider = new BasicAttachmentProvider(engine);
    await attachmentProvider.initialize();
    (attachments as unknown as { attachmentProvider: unknown }).attachmentProvider = attachmentProvider;
    managers['AttachmentManager'] = attachments;

    importer = new ImportManager(engine);
    await importer.initialize();
    importer.setImportLedger(new MemoryIceLedger());
  };

  /** Make `store` an encrypted store of Molly's, unlocked in her session. */
  const seal = async (store: string): Promise<void> => {
    kek ??= (await createUserKeys('pw', { kdf: TEST_PRIVATE_STORE_KDF })).kek;
    unlockPrivateStores('sid', 'molly', kek);
    const record = createEncryptedStore(kek);
    await fs.ensureDir(path.dirname(storeMetaPath(pagesDir, 'molly', store)));
    await fs.writeJson(storeMetaPath(pagesDir, 'molly', store), record);
    setUnlockedDek('sid', store, unwrapDek(kek, record));
  };

  const text = (name: string, body: string): { name: string; bytes: Buffer; mediaType: string } =>
    ({ name, bytes: Buffer.from(body), mediaType: 'text/plain' });

  /** The upload as `POST /import` sends it: the run ends in the request for a sealed place. */
  const upload = async (files: Array<{ name: string; bytes: Buffer; mediaType?: string }>, target: string): Promise<IceRunReport> => {
    const runId = await importer.enqueueUpload({ source: { type: 'upload', files }, receiver: RECEIVER, target }, MOLLY);
    await vi.waitFor(() => expect(importer.getImportRun(runId, MOLLY)?.state).toBe('done'));
    const run = importer.getImportRun(runId, MOLLY);
    if (!run) throw new Error('no run');
    return run;
  };

  /** Every file under the temp directory whose bytes contain `needle`. */
  const filesContaining = async (needle: string): Promise<string[]> => {
    const hits: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if ((await fs.readFile(full)).includes(needle)) hits.push(path.relative(testDir, full));
      }
    };
    await walk(testDir);
    return hits;
  };

  const heldBy = async (run: IceRunReport): Promise<Array<{ name: string; description: string; text: string }>> => {
    const out: Array<{ name: string; description: string; text: string }> = [];
    for (const f of run.files) {
      const found = f.refs[0] ? await attachments.getPrivateStoreAttachment(f.refs[0], MOLLY) : null;
      if (found) out.push({ name: String(found.metadata.name), description: String(found.metadata.description ?? ''), text: found.buffer.toString() });
    }
    return out;
  };

  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ice-files-place-'));
    pagesDir = path.join(testDir, 'pages');
    storageDir = path.join(testDir, 'attachments');
    await fs.ensureDir(pagesDir);
    await fs.ensureDir(storageDir);
    clearUnlockedPrivateStores();
    kek = undefined;
    await build();
    await seal(VAULT);
  });

  afterEach(async () => {
    provider.shutdown();
    clearUnlockedPrivateStores();
    kek = undefined;
    await fs.remove(testDir);
  });

  test('is offered to a user who may upload, with the public place and each vault they may write to', async () => {
    const offered = (await importer.receiversFor(MOLLY)).find(r => r.id === RECEIVER);
    expect(offered?.targets?.map(t => t.id)).toEqual(expect.arrayContaining(['public', `vault:${VAULT}`]));
    expect(offered?.originals).toEqual({ allowed: ['none'], default: 'none' });
  });

  test('several files each land in the chosen vault with their relative path, each with its own status', async () => {
    const run = await upload([
      text('photos/2026/a.txt', 'alpha-4471'),
      text('photos/2026/trip/b.txt', 'bravo-4472'),
      text('c.txt', 'charlie-4473')
    ], `vault:${VAULT}`);

    expect(run.files.map(f => [f.name, f.status])).toEqual([
      ['photos/2026/a.txt', 'imported'],
      ['photos/2026/trip/b.txt', 'imported'],
      ['c.txt', 'imported']
    ]);
    const held = await heldBy(run);
    expect(held.map(h => h.name)).toEqual(['a.txt', 'b.txt', 'c.txt']);
    expect(held.map(h => h.text)).toEqual(['alpha-4471', 'bravo-4472', 'charlie-4473']);
    expect(held[0].description).toContain('photos/2026/a.txt');
    expect(held[1].description).toContain('photos/2026/trip/b.txt');
  });

  test('a zip lands each member with its relative path', async () => {
    const zip = await packZip([
      { path: 'docs/readme.txt', bytes: Buffer.from('readme-5501') },
      { path: 'docs/deep/notes.txt', bytes: Buffer.from('notes-5502') }
    ]);
    const run = await upload([{ name: 'bundle.zip', bytes: zip, mediaType: 'application/zip' }], `vault:${VAULT}`);

    expect(run.files.map(f => [f.name, f.status])).toEqual([
      ['bundle.zip/docs/readme.txt', 'imported'],
      ['bundle.zip/docs/deep/notes.txt', 'imported']
    ]);
    const held = await heldBy(run);
    expect(held.map(h => h.name)).toEqual(['readme.txt', 'notes.txt']);
    expect(held[1].description).toContain('docs/deep/notes.txt');
  });

  test('a sealed vault stores each file sealed: nothing readable on disk', async () => {
    await upload([text('a/one.txt', 'sealed-marker-9001'), text('a/two.txt', 'sealed-marker-9002')], `vault:${VAULT}`);

    expect(await filesContaining('sealed-marker-900')).toEqual([]);
    const dir = privateStoreAttachmentsDir(pagesDir, 'molly', VAULT);
    const stored = (await fs.readdir(dir)).filter(n => n !== 'files-index.json');
    expect(stored).toHaveLength(2);
    for (const n of stored) expect(isSealedBytes(await fs.readFile(path.join(dir, n)))).toBe(true);
  });

  test('a relative path with .. or an absolute one lands nothing outside the chosen place', async () => {
    const run = await upload([
      text('../../escape.txt', 'escape-marker-7001'),
      text('/etc/absolute.txt', 'absolute-marker-7002'),
      text('ok/../../../up.txt', 'up-marker-7003'),
      text('..\\..\\win.txt', 'win-marker-7004')
    ], `vault:${VAULT}`);

    // Nothing is written beside the temp directory or anywhere but the vault's own folder.
    expect(await fs.pathExists(path.join(os.tmpdir(), 'escape.txt'))).toBe(false);
    expect(await fs.pathExists(path.join(path.dirname(testDir), 'escape.txt'))).toBe(false);
    expect(await fs.pathExists('/etc/absolute.txt')).toBe(false);
    const written = [
      ...await filesContaining('escape-marker-7001'), ...await filesContaining('absolute-marker-7002'),
      ...await filesContaining('up-marker-7003'), ...await filesContaining('win-marker-7004')
    ];
    // Sealed: none is readable anywhere, so none was written in the clear.
    expect(written).toEqual([]);
    // Each is a stored file of the vault, named by its last segment only, or refused: never placed by its path.
    const held = await heldBy(run);
    for (const h of held) expect(h.name).not.toMatch(/[\\/]|\.\./);
    for (const f of run.files) expect(['imported', 'refused']).toContain(f.status);
    const dir = privateStoreAttachmentsDir(pagesDir, 'molly', VAULT);
    expect((await fs.readdir(dir)).every(n => !n.includes('..') && !n.includes('/'))).toBe(true);
  });

  test('a place the user was not offered takes nothing', async () => {
    await expect(upload([text('a.txt', 'x-marker-1')], 'vault:someone-elses')).rejects.toThrow(/choose one of the places/);
    expect(await filesContaining('x-marker-1')).toEqual([]);
  });

  test('into the public place the file is stored with its relative path as context', async () => {
    const run = await upload([text('docs/public-note.txt', 'public-marker-3301')], 'public');

    expect(run.files[0]).toMatchObject({ name: 'docs/public-note.txt', status: 'imported' });
    expect(await filesContaining('public-marker-3301')).not.toEqual([]);
  });
});
