/**
 * FileManager writes (#2148, epic #1851): `placesWritableBy` and `put`, the
 * one write door. A file goes into the place the caller chose, never one a
 * page name decides; the permission for that place is asked first and a
 * refusal stores nothing; a sealed place seals it; the upload is recorded,
 * a sealed place's file by id only (#2048).
 *
 * A real FileManager over a real AttachmentManager and BasicAttachmentProvider
 * in a temp directory, and a real PolicyDecisionPoint over the SHIPPED
 * policies, so each role's answer is the site's own.
 *
 * Sabotaged once each (then restored):
 * - `mayPut` answering true for every place: 13 went red, every
 *   placesWritableBy test and every refusal but anonymous's, which the
 *   uploader check (#1926) still refuses after policy.
 * - `storeInPlace` choosing the vault from `options.pageName` (as the old
 *   page-tied upload did): "a page name never decides the place" went red.
 * - the sealed-store branch of the audit record (filename always recorded):
 *   the sealed vault and shared folder tests went red.
 * - #2149: `put` recording the stored record without what vetting removed:
 *   "an SVG with a script is cleaned" and "a sealed place" went red.
 */

vi.unmock('../../providers/BasicAttachmentProvider');
vi.unmock('../PolicyEvaluator');

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { randomBytes } from 'crypto';
import AttachmentManager from '../AttachmentManager';
import FileManager from '../FileManager';
import BasicAttachmentProvider from '../../providers/BasicAttachmentProvider';
import { SHARED_FOLDER_OWNER, storeMetaPath } from '../../utils/privateStorePath';
import { permitsInSharedFolder, setSharedFolderKeySource } from '../../utils/sharedFolderAccess';
import { mayActInPrivateContainer } from '../../utils/privateStoreAccess';
import {
  TEST_PRIVATE_STORE_KDF,
  createEncryptedStore,
  createUserKeys,
  isSealedBytes,
  unwrapDek
} from '../../utils/privateStoreCrypto';
import { clearUnlockedPrivateStores, setUnlockedDek, unlockPrivateStores } from '../../utils/privateStoreUnlock';
import { pdpOver } from '../../test-support/policyDecisionPoint';
import { coreVetting, vettingWith } from '../../test-support/filesDoor';
import logger from '../../utils/logger';
import type { ActorContext } from '../../context/ActorContext';
import type { FilePlace } from '../../types/File';
import { markSubject } from '../../context/coreMint';
import { packZip } from '../../utils/zipArchive';

const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../config/app-default-config.json'), 'utf8')) as Record<string, unknown>;

const who = (username: string, roles: string[], extra: Record<string, unknown> = {}) =>
  (markSubject({ username, roles, isAuthenticated: true, ...extra })) as ActorContext;
const ANONYMOUS = markSubject({ username: 'Anonymous', roles: ['anonymous'], isAuthenticated: false }) as ActorContext;
const reader = () => who('rose', ['reader', 'vault-owner']);
const editor = () => who('ed', ['editor', 'vault-owner']);
const executive = () => who('eve', ['reader', 'vault-owner', 'executive']);
const admin = () => who('ada', ['admin', 'vault-owner'], { signIn: { aal: 2 } }); // #3035: shared-folder-admin applies at AAL2

const FOLDERS = ['default', 'executive', 'finance'];
const PUBLIC: FilePlace = { kind: 'public' };
const vault = (owner: string, v = 'default'): FilePlace => ({ kind: 'vault', owner, vault: v });
const folder = (name: string): FilePlace => ({ kind: 'shared-folder', folder: name });

describe('FileManager writes (#2148)', () => {
  let tmp: string;
  let pagesDir: string;
  let storageDir: string;
  let files: FileManager;
  let audit: ReturnType<typeof vi.fn>;
  /** Extra site policies, merged over the shipped ones (a site's own config). */
  let sitePolicies: unknown[];
  /** Settings a test changes on top of the shipped ones, before `build()`. */
  let siteSettings: Record<string, unknown>;
  const keys: Record<string, Buffer> = {};
  let theAttachments: AttachmentManager;

  async function build() {
    const config: Record<string, unknown> = {
      ...shipped,
      'ngdpbase.access.policies': [...(shipped['ngdpbase.access.policies'] as unknown[]), ...sitePolicies],
      ...siteSettings
    };
    const pdp = await pdpOver(config);
    audit = vi.fn().mockResolvedValue('evt');
    const managers: Record<string, unknown> = {
      ConfigurationManager: {
        getProperty: (key: string, def: unknown) => {
          if (key === 'ngdpbase.attachment.maxsize') return 10485760;
          if (key === 'ngdpbase.attachment.allowedtypes') return '';
          return key in config ? config[key] : def;
        },
        getResolvedDataPath: (key: string, def: unknown) => {
          if (key === 'ngdpbase.attachment.provider.basic.storagedir') return storageDir;
          if (key === 'ngdpbase.attachment.metadatafile') return path.join(storageDir, 'attachment-metadata.json');
          if (key === 'ngdpbase.page.provider.filesystem.storagedir') return pagesDir;
          return def;
        }
      },
      PolicyDecisionPoint: pdp,
      // #2149: every file is vetted by the engine before it is kept.
      ImportManager: siteSettings && Object.keys(siteSettings).length > 0 ? vettingWith((key, fallback) => (key in config ? config[key] : fallback)) : coreVetting,
      AuditManager: { logAuditEvent: audit, flushAuditQueue: () => Promise.resolve() },
      PolicyInformationPoint: {
        canAccessPrivateContainer: (subject: ActorContext, owner: string) => mayActInPrivateContainer(subject, owner),
        canUserAccessPage: () => Promise.resolve(true)
      },
      PageManager: { getPrivatePageOwner: (name: string) => Promise.resolve(name === 'vaults/ed/default/Notes' ? { creator: 'ed', store: 'default' } : null) },
      SharedFolderManager: {
        folderNames: () => [...FOLDERS],
        mayInFolder: (ctx: ActorContext, action: string, name: string) =>
          Promise.resolve(FOLDERS.includes(name) ? permitsInSharedFolder(pdp, ctx, action, name) : false)
      }
    };
    const engine = { getManager: (name: string) => managers[name] ?? null } as never;
    const attachments = new AttachmentManager(engine);
    const provider = new BasicAttachmentProvider(engine);
    await provider.initialize();
    (attachments as unknown as { attachmentProvider: unknown }).attachmentProvider = provider;
    managers.AttachmentManager = attachments;
    theAttachments = attachments;
    files = new FileManager(engine);
    managers.FileManager = files;
  }

  async function plainVault(user: string, v: string) {
    await fs.ensureDir(path.dirname(storeMetaPath(pagesDir, user, v)));
    await fs.writeJson(storeMetaPath(pagesDir, user, v), { kind: v, encrypt: false, created: '2026-10-30T00:00:00.000Z' });
  }

  /** A sealed vault for `user`, unlocked in the session `handle`. */
  async function sealedVault(user: string, v: string, handle: string) {
    const { kek } = await createUserKeys('pw', { kdf: TEST_PRIVATE_STORE_KDF });
    const record = createEncryptedStore(kek);
    await fs.ensureDir(path.dirname(storeMetaPath(pagesDir, user, v)));
    await fs.writeJson(storeMetaPath(pagesDir, user, v), record);
    unlockPrivateStores(handle, user, kek);
    setUnlockedDek(handle, v, unwrapDek(kek, record));
  }

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'files-put-'));
    pagesDir = path.join(tmp, 'pages');
    storageDir = path.join(tmp, 'attachments');
    await fs.ensureDir(storageDir);
    await fs.ensureDir(pagesDir);
    clearUnlockedPrivateStores();
    sitePolicies = [];
    siteSettings = {};
    for (const name of FOLDERS) {
      keys[name] = randomBytes(32);
      await fs.ensureDir(path.dirname(storeMetaPath(pagesDir, SHARED_FOLDER_OWNER, name)));
      await fs.writeJson(storeMetaPath(pagesDir, SHARED_FOLDER_OWNER, name), { kind: 'shared-folder', encrypt: true });
    }
    setSharedFolderKeySource((name) => (keys[name] ? Buffer.from(keys[name]) : undefined));
    await build();
  });

  afterEach(async () => {
    setSharedFolderKeySource(null);
    clearUnlockedPrivateStores();
    // Only the per-test temp directory — never a live data tree.
    await fs.remove(tmp);
  });

  let n = 0;
  const aFile = () => {
    const bytes = Buffer.from(`file number ${++n}`);
    return { bytes, info: { originalName: `f${n}.txt`, mimeType: 'text/plain', size: bytes.length } };
  };
  const poolFiles = async () => (await fs.readdir(storageDir)).filter((f) => f !== 'attachment-metadata.json');
  const storeFiles = async (owner: string, v: string) =>
    fs.readdir(path.join(pagesDir, 'vaults', owner, v, 'attachments')).catch(() => [] as string[]);
  const nothingStored = async () => {
    expect(await poolFiles()).toEqual([]);
    for (const name of FOLDERS) expect(await storeFiles(SHARED_FOLDER_OWNER, name)).toEqual([]);
    for (const user of ['rose', 'ed', 'eve', 'ada']) expect(await storeFiles(user, 'default')).toEqual([]);
  };
  const uploadRecords = () => audit.mock.calls.map((c) => c[0] as Record<string, unknown>).filter((e) => e.eventType === 'asset-upload');

  describe('placesWritableBy', () => {
    test('anonymous: no place at all', async () => {
      expect(await files.placesWritableBy(ANONYMOUS)).toEqual([]);
    });

    test('a reader, shipped: their own vault and the default folder, not the public place', async () => {
      expect(await files.placesWritableBy(reader())).toEqual([vault('rose'), folder('default')]);
    });

    test('a reader on a site whose policy grants them asset-upload also gets the public place', async () => {
      sitePolicies = [{
        id: 'site-reader-uploads', effect: 'allow', priority: 61,
        subjects: [{ type: 'role', value: 'reader' }], resources: [{ type: 'page', pattern: '*' }], actions: ['asset-upload']
      }];
      await build();
      expect(await files.placesWritableBy(reader())).toEqual([PUBLIC, vault('rose'), folder('default')]);
    });

    test('an editor: public, each own vault, and the folders they may file in', async () => {
      await plainVault('ed', 'phr');
      await plainVault('someone', 'default');
      expect(await files.placesWritableBy(editor())).toEqual([PUBLIC, vault('ed'), vault('ed', 'phr'), folder('default')]);
    });

    test('an executive gets shared/executive, never finance, and no public place', async () => {
      expect(await files.placesWritableBy(executive())).toEqual([vault('eve'), folder('default'), folder('executive')]);
    });

    test('a shared-folder-file holder by a site policy gets that folder', async () => {
      sitePolicies = [{
        id: 'site-secretary-files-executive', effect: 'allow', priority: 60,
        subjects: [{ type: 'role', value: 'secretary' }], resources: [{ type: 'shared-folder', pattern: 'shared/executive' }],
        actions: ['shared-folder-read', 'shared-folder-file']
      }];
      await build();
      expect(await files.placesWritableBy(who('sam', ['reader', 'vault-owner', 'secretary'])))
        .toEqual([vault('sam'), folder('default'), folder('executive')]);
    });

    test('an admin: public, own vault, every folder — never another user\'s vault', async () => {
      await plainVault('ed', 'default');
      const places = await files.placesWritableBy(admin());
      expect(places).toEqual([PUBLIC, vault('ada'), folder('default'), folder('executive'), folder('finance')]);
    });

    test('a share visitor gets nothing', async () => {
      const visitor = who('ed', ['anonymous'], markSubject({ isAuthenticated: false, viaShare: { id: 's1', issuer: 'ed', resources: [], actions: ['page-read', 'asset-read'] } }));
      expect(await files.placesWritableBy(visitor)).toEqual([]);
    });
  });

  describe('put refuses a place it may not write, and stores nothing', () => {
    test('the public place without asset-upload', async () => {
      await expect(files.put(reader(), PUBLIC, aFile())).rejects.toThrow(/Permission denied/);
      await nothingStored();
    });

    test('another user\'s vault, even for an admin', async () => {
      await plainVault('ed', 'default');
      await expect(files.put(admin(), vault('ed'), aFile())).rejects.toThrow(/Permission denied/);
      await nothingStored();
    });

    test('a folder without shared-folder-file, and a folder that does not exist', async () => {
      await expect(files.put(executive(), folder('finance'), aFile())).rejects.toThrow(/Permission denied/);
      await expect(files.put(admin(), folder('nosuch'), aFile())).rejects.toThrow(/Permission denied/);
      await nothingStored();
    });

    test('anonymous, anywhere', async () => {
      for (const place of [PUBLIC, vault('Anonymous'), folder('default')]) {
        await expect(files.put(ANONYMOUS, place, aFile())).rejects.toThrow(/Permission denied/);
      }
      await nothingStored();
    });

    test('a vault named by the shared folders\' container is not a place', async () => {
      await expect(files.put(admin(), vault(SHARED_FOLDER_OWNER, 'default'), aFile())).rejects.toThrow(/Not a place/);
      await nothingStored();
    });

    test('nothing is recorded as uploaded', async () => {
      await expect(files.put(reader(), PUBLIC, aFile())).rejects.toThrow(/Permission denied/);
      expect(uploadRecords()).toEqual([]);
    });
  });

  describe('put stores in the chosen place', () => {
    test('the public place: in the pool, recorded with its name', async () => {
      const stored = await files.put(editor(), PUBLIC, aFile());
      expect(await poolFiles()).toHaveLength(1);
      expect(uploadRecords()).toHaveLength(1);
      expect(JSON.stringify(uploadRecords()[0])).toContain(String(stored.name));
    });

    test('a page name never decides the place: put to public with a vault page named stays public', async () => {
      await plainVault('ed', 'default');
      await files.put(editor(), PUBLIC, aFile(), { pageName: 'vaults/ed/default/Notes' });
      expect(await poolFiles()).toHaveLength(1);
      expect(await storeFiles('ed', 'default')).toEqual([]);
    });

    test('a plain vault: in the vault, not the pool, recorded with its name', async () => {
      await plainVault('ed', 'default');
      const file = aFile();
      const stored = await files.put(editor(), vault('ed'), file);
      expect(await storeFiles('ed', 'default')).toEqual([`${stored.identifier}.txt`]);
      expect(await poolFiles()).toEqual([]);
      expect(JSON.stringify(uploadRecords()[0])).toContain(file.info.originalName);
    });

    test('a sealed vault: sealed bytes, and recorded by id and vault only (#2048)', async () => {
      await sealedVault('ed', 'default', 'ed-sid');
      const file = aFile();
      const stored = await files.put(who('ed', ['editor', 'vault-owner'], { privateStoreHandle: 'ed-sid' }), vault('ed'), file);
      const onDisk = await fs.readFile(path.join(pagesDir, 'vaults', 'ed', 'default', 'attachments', `${stored.identifier}.txt`));
      expect(isSealedBytes(onDisk)).toBe(true);
      const record = JSON.stringify(uploadRecords()[0]);
      expect(record).toContain(String(stored.identifier));
      expect(record).not.toContain(file.info.originalName);
    });

    test('a sealed vault without its key in the session is refused, never written in the clear', async () => {
      await sealedVault('ed', 'default', 'ed-sid');
      await expect(files.put(editor(), vault('ed'), aFile())).rejects.toThrow();
      expect(await storeFiles('ed', 'default')).toEqual([]);
      expect(await poolFiles()).toEqual([]);
    });

    test('a shared folder: sealed with the folder\'s key, recorded by id only', async () => {
      const file = aFile();
      const stored = await files.put(executive(), folder('executive'), file);
      const onDisk = await fs.readFile(path.join(pagesDir, 'vaults', SHARED_FOLDER_OWNER, 'executive', 'attachments', `${stored.identifier}.txt`));
      expect(isSealedBytes(onDisk)).toBe(true);
      expect(await poolFiles()).toEqual([]);
      const record = JSON.stringify(uploadRecords()[0]);
      expect(record).toContain(String(stored.identifier));
      expect(record).not.toContain(file.info.originalName);
    });

    test('every place placesWritableBy offers, put accepts', async () => {
      await plainVault('ada', 'default');
      const ada = admin();
      for (const place of await files.placesWritableBy(ada)) {
        await expect(files.put(ada, place, aFile())).resolves.toBeTruthy();
      }
      expect(uploadRecords()).toHaveLength(5);
    });
  });

  describe('the page-tied upload goes through put (#2148)', () => {
    test('uploadAttachment onto a vault page lands in that vault, asked at the door', async () => {
      await plainVault('ed', 'default');
      const attachments = (files as unknown as { engine: { getManager(n: string): AttachmentManager } }).engine.getManager('AttachmentManager');
      const put = vi.spyOn(files, 'put');
      const file = aFile();
      await attachments.uploadAttachment(file.bytes, file.info, editor(), { pageName: 'vaults/ed/default/Notes' });
      expect(put).toHaveBeenCalledWith(expect.anything(), vault('ed'), expect.anything(), expect.objectContaining({ pageName: 'vaults/ed/default/Notes' }));
      expect(await storeFiles('ed', 'default')).toHaveLength(1);
    });

    test('placeForPageUpload: folder page, vault page, Private tick, otherwise public', async () => {
      const ed = editor();
      expect(await files.placeForPageUpload(ed, { pageName: 'shared/executive/Minutes' })).toEqual(folder('executive'));
      expect(await files.placeForPageUpload(ed, { pageName: 'vaults/ed/default/Notes' })).toEqual(vault('ed'));
      expect(await files.placeForPageUpload(ed, { private: true, store: 'phr' })).toEqual(vault('ed', 'phr'));
      expect(await files.placeForPageUpload(ed, { private: true })).toEqual(vault('ed'));
      expect(await files.placeForPageUpload(ed, { pageName: 'Main' })).toEqual(PUBLIC);
    });
  });

  describe('#2149: ICE vets every file put; FileManager records it', () => {
    const named = (originalName: string, mimeType: string, text: string) => {
      const bytes = Buffer.from(text);
      return { bytes, info: { originalName, mimeType, size: bytes.length } };
    };
    const SCRIPTED_SVG = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect onload="steal()" width="4"/></svg>';
    const poolText = async () => fs.readFile(path.join(storageDir, (await poolFiles())[0]), 'utf8');

    test('an SVG with a script is cleaned: the cleaned copy is kept, the caller told, the record says what', async () => {
      const stored = await files.put(editor(), PUBLIC, named('logo.svg', 'image/svg+xml', SCRIPTED_SVG));
      expect(stored.cleaned).toEqual([expect.stringMatching(/removed 1 script element/), expect.stringMatching(/removed 1 event handler/)]);
      const kept = await poolText();
      expect(kept).not.toMatch(/script|onload|steal/i);
      expect(kept).toContain('<rect width="4"></rect>');
      expect(uploadRecords()).toHaveLength(1);
      expect(uploadRecords()[0].metadata).toMatchObject({ filename: 'logo.svg', cleaned: stored.cleaned });
    });

    test('the type is read from the bytes: an SVG named .png is cleaned as an SVG and stored as one (#1624)', async () => {
      const stored = await files.put(editor(), PUBLIC, named('innocent.png', 'image/png', SCRIPTED_SVG));
      expect(stored.encodingFormat).toBe('image/svg+xml');
      expect(stored.cleaned?.length).toBe(2);
      expect(await poolText()).not.toMatch(/script/i);
    });

    test('a file that needs nothing is kept byte for byte, and neither result nor record mentions cleaning', async () => {
      const clean = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="2"/></svg>';
      const stored = await files.put(editor(), PUBLIC, named('dot.svg', 'image/svg+xml', clean));
      expect(stored.cleaned).toBeUndefined();
      expect(await poolText()).toBe(clean);
      expect(uploadRecords()[0].metadata).not.toHaveProperty('cleaned');
    });

    test('a CSV into a vault: HTML and formulas in cells are cleaned, everything else kept', async () => {
      await plainVault('ed', 'default');
      const stored = await files.put(editor(), vault('ed'), named('sheet.csv', 'text/csv', 'name,amount\n<b>Ann</b>,-5\n=HYPERLINK("x"),3\n'));
      const kept = await fs.readFile(path.join(pagesDir, 'vaults', 'ed', 'default', 'attachments', `${stored.identifier}.csv`), 'utf8');
      expect(kept).toBe('name,amount\n"Ann",-5\n"\'=HYPERLINK(""x"")",3\n');
      expect(stored.cleaned).toEqual([expect.stringMatching(/HTML from 1 cell/), expect.stringMatching(/1 cell began with a formula/)]);
    });

    test('a sealed place: the record says what was cleaned, and still never the file\'s name', async () => {
      const stored = await files.put(executive(), folder('executive'), named('secret-plan.svg', 'image/svg+xml', SCRIPTED_SVG));
      const record = uploadRecords()[0];
      expect(record.metadata).toMatchObject({ attachmentId: stored.identifier, sealed: true, cleaned: stored.cleaned });
      expect(JSON.stringify(record)).not.toContain('secret-plan');
    });

    test('a refused put vets nothing: the permission is asked first', async () => {
      const vet = vi.spyOn(coreVetting, 'vetFile');
      try {
        await expect(files.put(reader(), PUBLIC, named('logo.svg', 'image/svg+xml', SCRIPTED_SVG))).rejects.toThrow(/Permission denied/);
        expect(vet).not.toHaveBeenCalled();
      } finally {
        vet.mockRestore();
      }
    });

    test('AttachmentManager stores and records nothing itself: the record is FileManager\'s', async () => {
      const attachments = (files as unknown as { engine: { getManager(n: string): AttachmentManager } }).engine.getManager('AttachmentManager');
      const { record } = await attachments.storeInPlace(editor(), PUBLIC, aFile());
      expect(record).toMatchObject({ filename: expect.stringMatching(/^f\d+\.txt$/) });
      expect(uploadRecords()).toEqual([]);
    });
  });

  describe('#2149: the Upload file dialog\'s places', () => {
    test('only the places put allows, in the user\'s words; the public place first selected elsewhere', async () => {
      const { places, defaultKey } = await files.uploadPlaces(editor(), { path: '/view/Main', pageName: 'Main' });
      expect(places.map((p) => [p.key, p.label])).toEqual([
        ['public', 'Public files'], ['vault:default', 'Your private files'], ['folder:default', 'Shared folder: default']
      ]);
      expect(defaultKey).toBe('public');
      expect(places.map((p) => p.place)).toEqual(await files.placesWritableBy(editor()));
    });

    test('where they are working is selected: a folder\'s list, a folder\'s page, their own vault\'s page', async () => {
      expect((await files.uploadPlaces(executive(), { path: '/shared/executive' })).defaultKey).toBe('folder:executive');
      expect((await files.uploadPlaces(executive(), { path: '/view/x', pageName: 'shared/executive/Minutes' })).defaultKey).toBe('folder:executive');
      expect((await files.uploadPlaces(editor(), { pageName: 'vaults/ed/default/Notes' })).defaultKey).toBe('vault:default');
    });

    test('a place they may not upload to is never selected, even where they are working', async () => {
      // A reader holds no asset-upload and no shared-folder-file on executive: their own vault is first.
      expect((await files.uploadPlaces(reader(), { path: '/shared/executive' })).defaultKey).toBe('vault:default');
      // Another user's vault page selects nothing of theirs.
      expect((await files.uploadPlaces(editor(), { pageName: 'vaults/rose/default/Diary' })).defaultKey).toBe('public');
      expect(await files.uploadPlaces(ANONYMOUS)).toEqual({ places: [], defaultKey: null });
    });

    test('placeForKey answers only a key the dialog would offer this user', async () => {
      expect(await files.placeForKey(editor(), 'vault:default')).toEqual(vault('ed'));
      expect(await files.placeForKey(executive(), 'folder:executive')).toEqual(folder('executive'));
      expect(await files.placeForKey(reader(), 'public')).toBeNull();
      expect(await files.placeForKey(reader(), 'folder:executive')).toBeNull();
      expect(await files.placeForKey(editor(), 'vault:../rose')).toBeNull();
      expect(await files.placeForKey(editor(), '')).toBeNull();
    });
  });

  describe('#3246: a name is held once in a place', () => {
    const named = (name: string, content: string) => {
      const bytes = Buffer.from(content);
      return { bytes, info: { originalName: name, mimeType: 'text/plain', size: bytes.length } };
    };
    const taken = (place: string) => new RegExp(`already in ${place}\\.? .*[Rr]ename or delete`);

    test('(a) a second public Policy.pdf with other bytes is refused, naming the place, and nothing more is stored', async () => {
      await files.put(editor(), PUBLIC, named('Policy.txt', 'first'));
      const before = await poolFiles();
      const err = await files.put(editor(), PUBLIC, named('Policy.txt', 'second')).catch((e: unknown) => e as Error);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).name).toBe('FileNameTaken');
      expect((err as Error).message).toMatch(taken('the public place'));
      expect(await poolFiles()).toEqual(before);
      expect(uploadRecords()).toHaveLength(1);
    });

    test('a refusal is logged by place only, never the file name', async () => {
      const warn = vi.spyOn(logger, 'warn');
      await files.put(editor(), PUBLIC, named('Secret-Plan.txt', 'first'));
      await files.put(editor(), PUBLIC, named('Secret-Plan.txt', 'second')).catch(() => undefined);
      const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('File name taken'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('the public place');
      expect(lines[0]).not.toContain('Secret-Plan');
      warn.mockRestore();
    });

    test('(b) policy.txt is refused against Policy.txt, and the message does not give the held spelling', async () => {
      await files.put(editor(), PUBLIC, named('Policy.txt', 'first'));
      const err = await files.put(editor(), PUBLIC, named('policy.txt', 'second')).catch((e: unknown) => e as Error);
      expect((err as Error).name).toBe('FileNameTaken');
      expect((err as Error).message).not.toContain('Policy.txt');
      expect(await poolFiles()).toHaveLength(1);
    });

    test('(b) a name that differs only in Unicode form is refused too', async () => {
      await files.put(editor(), PUBLIC, named('Café.txt', 'first'));
      const err = await files.put(editor(), PUBLIC, named('Café.txt', 'second')).catch((e: unknown) => e as Error);
      expect((err as Error).name).toBe('FileNameTaken');
    });

    test('(b) a vault and a shared folder refuse their own repeats, in their own words', async () => {
      await plainVault('ed', 'default');
      await files.put(editor(), vault('ed'), named('Policy.txt', 'first'));
      const inVault = await files.put(editor(), vault('ed'), named('Policy.txt', 'second')).catch((e: unknown) => e as Error);
      expect((inVault as Error).name).toBe('FileNameTaken');
      expect((inVault as Error).message).toContain('your vault');
      expect(await storeFiles('ed', 'default')).toHaveLength(1);

      await files.put(admin(), folder('default'), named('Minutes.txt', 'first'));
      const inFolder = await files.put(admin(), folder('default'), named('Minutes.txt', 'second')).catch((e: unknown) => e as Error);
      expect((inFolder as Error).name).toBe('FileNameTaken');
      expect(await storeFiles(SHARED_FOLDER_OWNER, 'default')).toHaveLength(1);
    });

    test('(c) the same name in two vaults, and in a vault and the public place, is accepted', async () => {
      await plainVault('ed', 'default');
      await plainVault('ed', 'phr');
      await files.put(editor(), PUBLIC, named('Policy.txt', 'public'));
      await files.put(editor(), vault('ed'), named('Policy.txt', 'in default'));
      await files.put(editor(), vault('ed', 'phr'), named('Policy.txt', 'in phr'));
      await files.put(admin(), folder('default'), named('Policy.txt', 'in folder'));
      expect(await poolFiles()).toHaveLength(1);
      expect(await storeFiles('ed', 'default')).toHaveLength(1);
      expect(await storeFiles('ed', 'phr')).toHaveLength(1);
    });

    test('(d) the same bytes under the same name are not refused: the existing record comes back', async () => {
      const first = await files.put(editor(), PUBLIC, named('Policy.txt', 'same'));
      const again = await files.put(editor(), PUBLIC, named('Policy.txt', 'same'));
      expect(again.identifier).toBe(first.identifier);
      expect(await poolFiles()).toHaveLength(1);
      await plainVault('ed', 'default');
      const inVault = await files.put(editor(), vault('ed'), named('Policy.txt', 'same'));
      expect((await files.put(editor(), vault('ed'), named('Policy.txt', 'same'))).identifier).toBe(inVault.identifier);
    });

    test('(e) two files of one name already in the store still come back newest first, and other names still upload', async () => {
      const provider = (theAttachments as unknown as { attachmentProvider: { storeAttachment: (b: Buffer, i: object, m: object, u: { username: string }) => Promise<unknown> } }).attachmentProvider;
      const seed = (content: string) => provider.storeAttachment(Buffer.from(content), { originalName: 'Policy.txt', mimeType: 'text/plain', size: content.length }, {}, { username: 'ed' });
      await seed('older');
      await new Promise((resolve) => setTimeout(resolve, 20));
      await seed('newer');
      const found = await files.findByName('Policy.txt', editor(), PUBLIC);
      expect(found).toHaveLength(2);
      expect(new Date(found[0].dateCreated as string).getTime()).toBeGreaterThan(new Date(found[1].dateCreated as string).getTime());
      await expect(files.put(editor(), PUBLIC, named('Other.txt', 'x'))).resolves.toBeDefined();
      await expect(files.put(editor(), PUBLIC, named('Policy.txt', 'third'))).rejects.toMatchObject({ name: 'FileNameTaken' });
    });

    test('(g) an uploader with asset-upload and no asset-read is still refused on a duplicate public name', async () => {
      sitePolicies = [{
        id: 'site-dropbox-uploads', effect: 'allow', priority: 61,
        subjects: [{ type: 'role', value: 'dropbox' }], resources: [{ type: 'page', pattern: '*' }], actions: ['asset-upload']
      }];
      await build();
      const dropbox = who('drew', ['dropbox']);
      expect(await files.list(dropbox, { place: PUBLIC })).toEqual([]);
      await files.put(editor(), PUBLIC, named('Policy.txt', 'first'));
      const err = await files.put(dropbox, PUBLIC, named('Policy.txt', 'second')).catch((e: unknown) => e as Error);
      expect((err as Error).name).toBe('FileNameTaken');
      expect((err as Error).message).toMatch(taken('the public place'));
      expect((err as Error).message).not.toMatch(/by ed|uploaded|\d{4}-\d{2}/);
      expect(await poolFiles()).toHaveLength(1);
    });
  });
  describe('#2166: a spreadsheet the cleaner cannot check is kept, and the uploader is told', () => {
    const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    const LOCKED = Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(64, 7)]);
    const asXlsx = (name: string, bytes: Buffer) => ({ bytes, info: { originalName: name, mimeType: XLSX, size: bytes.length } });

    test('a password-protected .xlsx is stored as given; the caller is warned, nothing is said to be cleaned', async () => {
      const stored = await files.put(editor(), PUBLIC, asXlsx('locked.xlsx', LOCKED));
      expect(stored.cleaned).toBeUndefined();
      expect(stored.warnings).toEqual([expect.stringMatching(/^Its formulas were not checked: it is password-protected, so it could not be opened\. The file was kept as it is/)]);
      expect((await fs.readFile(path.join(storageDir, (await poolFiles())[0]))).equals(LOCKED)).toBe(true);
    });

    test('the upload record carries the warning, so the audit trail says the file was not checked', async () => {
      const stored = await files.put(editor(), PUBLIC, asXlsx('locked.xlsx', LOCKED));
      expect(uploadRecords()).toHaveLength(1);
      expect(uploadRecords()[0].metadata).toMatchObject({ filename: 'locked.xlsx', warnings: stored.warnings });
      expect(uploadRecords()[0].metadata).not.toHaveProperty('cleaned');
    });

    test('a sealed place: the record carries the warning and still never the file\'s name', async () => {
      const stored = await files.put(executive(), folder('executive'), asXlsx('secret-budget.xlsx', LOCKED));
      expect(uploadRecords()[0].metadata).toMatchObject({ attachmentId: stored.identifier, sealed: true, warnings: stored.warnings });
      expect(JSON.stringify(uploadRecords()[0])).not.toContain('secret-budget');
    });

    test('a file that was checked has no warnings in the result or the record', async () => {
      const bytes = await packZip([{ path: 'xl/worksheets/sheet1.xml', bytes: Buffer.from('<worksheet><sheetData><row><c r="A1"><v>1</v></c></row></sheetData></worksheet>') }]);
      const stored = await files.put(editor(), PUBLIC, asXlsx('plain.xlsx', bytes));
      expect(stored.warnings).toBeUndefined();
      expect(uploadRecords()[0].metadata).not.toHaveProperty('warnings');
    });
  });

  describe('#2166: the site decides whether .xlsx and .ods formulas are cleaned, and whether the original is kept', () => {
    const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    const CLEAN = 'ngdpbase.import.engine.spreadsheet.clean-formulas';
    const KEEP = 'ngdpbase.import.engine.spreadsheet.keep-original';
    const workbook = () => packZip([{
      path: 'xl/worksheets/sheet1.xml',
      bytes: Buffer.from('<worksheet><sheetData><row r="1"><c r="A1"><f>HYPERLINK("http://x.example","go")</f><v>3</v></c></row></sheetData></worksheet>')
    }]);
    const upload = (name: string, bytes: Buffer, place: FilePlace = PUBLIC, ctx: ActorContext = editor()) =>
      files.put(ctx, place, { bytes, info: { originalName: name, mimeType: XLSX, size: bytes.length } });
    const storedBytes = async () => Promise.all((await poolFiles()).map((f) => fs.readFile(path.join(storageDir, f))));

    test('cleaning off: the file is stored byte for byte, with no cleaned note and no warning in the answer or the record', async () => {
      siteSettings = { [CLEAN]: false };
      await build();
      const bytes = await workbook();
      const stored = await upload('Budget.xlsx', bytes);
      expect((await storedBytes()).map((b) => b.equals(bytes))).toEqual([true]);
      expect(stored).not.toHaveProperty('cleaned');
      expect(stored).not.toHaveProperty('warnings');
      expect(uploadRecords()[0].metadata).not.toHaveProperty('cleaned');
      expect(uploadRecords()[0].metadata).not.toHaveProperty('warnings');
    });

    test('cleaning on (as shipped): the stored file has no formula', async () => {
      const bytes = await workbook();
      const stored = await upload('Budget.xlsx', bytes);
      expect(stored.cleaned).toHaveLength(1);
      expect((await storedBytes()).map((b) => b.equals(bytes))).toEqual([false]);
    });

    test('keep-original on: both the cleaned copy and the untouched upload are stored, and both are recorded', async () => {
      siteSettings = { [KEEP]: true };
      await build();
      const bytes = await workbook();
      const stored = await upload('Budget.xlsx', bytes);
      const held = await storedBytes();
      expect(held).toHaveLength(2);
      expect(held.filter((b) => b.equals(bytes))).toHaveLength(1);
      expect(stored.originalKept).toBe('Budget (original).xlsx');
      expect(uploadRecords().map((r) => (r.metadata as { filename: string }).filename).sort()).toEqual(['Budget (original).xlsx', 'Budget.xlsx']);
    });

    test('keep-original on, into a sealed place: the original is sealed with the cleaned copy and its name is never recorded', async () => {
      siteSettings = { [KEEP]: true };
      await build();
      const bytes = await workbook();
      await upload('secret-budget.xlsx', bytes, folder('executive'), executive());
      const sealed = await storeFiles(SHARED_FOLDER_OWNER, 'executive');
      expect(sealed).toHaveLength(2);
      expect(JSON.stringify(uploadRecords())).not.toContain('secret-budget');
    });

    test('keep-original off (the default): one file is stored', async () => {
      await upload('Budget.xlsx', await workbook());
      expect(await poolFiles()).toHaveLength(1);
    });
  });
});
