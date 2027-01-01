/**
 * Unused files in your own vaults — #1517.
 *
 * A real AttachmentManager over a real BasicAttachmentProvider in a temp
 * directory. A file is unused when no current page of its vault mentions it.
 */

vi.unmock('../../providers/BasicAttachmentProvider');

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import AttachmentManager from '../AttachmentManager';
import { withFilesDoor } from '../../test-support/filesDoor';
import BasicAttachmentProvider from '../../providers/BasicAttachmentProvider';
import { storeMetaPath, storeFileIndexPath, privateStoreFilePath, formatPrivatePageName } from '../../utils/privateStorePath';
import { mayActInPrivateContainer } from '../../utils/privateStoreAccess';
import { clearUnlockedPrivateStores } from '../../utils/privateStoreUnlock';
import type { ActorContext } from '../../context/ActorContext';

const MOLLY = { username: 'molly', isAuthenticated: true, roles: ['editor'] } as ActorContext;
const BOB = { username: 'bob', isAuthenticated: true, roles: ['editor'] } as ActorContext;
const DIARY = formatPrivatePageName('molly', 'default', 'Diary');
const DIARY_UUID = '5c1f6a3e-8d2b-4e7a-9b0c-2f4d6a8c1e30';

describe('AttachmentManager.listOwnUnusedVaultFiles (#1517)', () => {
  let tmp: string;
  let pagesDir: string;
  let storageDir: string;
  let manager: AttachmentManager;
  let vaultPages: Record<string, string[]>;
  let pageInfo: Record<string, { title: string; uuid: string }>;
  let held: Set<string>;

  function makeEngine() {
    const configManager = {
      getProperty: (key: string, def: unknown) => (key === 'ngdpbase.attachment.maxsize' ? 10485760 : key === 'ngdpbase.attachment.allowedtypes' ? '' : def),
      getResolvedDataPath: (key: string, def: unknown) => {
        if (key === 'ngdpbase.attachment.provider.basic.storagedir') return storageDir;
        if (key === 'ngdpbase.attachment.metadatafile') return path.join(storageDir, 'attachment-metadata.json');
        if (key === 'ngdpbase.page.provider.filesystem.storagedir') return pagesDir;
        return def;
      }
    };
    const managers: Record<string, unknown> = {
      ConfigurationManager: configManager,
      PolicyDecisionPoint: { permits: () => Promise.resolve(true), decide: () => Promise.resolve({ permit: true }) },
      AuditManager: { logAuditEvent: vi.fn().mockResolvedValue('evt'), flushAuditQueue: () => Promise.resolve() },
      PageManager: {
        getPrivatePageOwner: (name: string) => Promise.resolve(name === DIARY ? { creator: 'molly', store: 'default' } : null),
        listVaultPages: (_c: ActorContext, owner: string, vault: string) =>
          Promise.resolve((vaultPages[`${owner}/${vault}`] ?? []).map((name) => ({ name, title: pageInfo[name]?.title ?? name, uuid: pageInfo[name]?.uuid ?? name })))
      },
      // #2838: the add-on that owns the store says which of these ids it still holds.
      AddonsManager: {
        heldVaultFiles: (_c: ActorContext, _owner: string, _store: string, ids: string[]) => {
          const mine = new Set(ids.filter((id) => held.has(id)));
          return Promise.resolve(mine.size > 0 ? { addon: 'phr', ids: mine } : null);
        }
      },
      PolicyInformationPoint: {
        canAccessPrivateContainer: (subject: ActorContext, owner: string) => mayActInPrivateContainer(subject, owner),
        canUserAccessPage: () => Promise.resolve(true)
      }
    };
    return { getManager: (name: string) => managers[name] ?? null } as never;
  }

  let n = 0;
  const upload = (ctx: ActorContext, store: string, pageName?: string) => {
    const bytes = Buffer.from(`file ${++n}`);
    return manager.uploadAttachment(bytes, { originalName: `f${n}.txt`, mimeType: 'text/plain', size: bytes.length }, ctx,
      { place: { kind: 'vault', owner: ctx.username, vault: store }, description: 'x', ...(pageName ? { pageName } : {}) });
  };
  const idOf = (r: unknown) => (r as { identifier?: string; id?: string }).identifier ?? (r as { id: string }).id;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'unused-vault-files-'));
    pagesDir = path.join(tmp, 'pages');
    storageDir = path.join(tmp, 'attachments');
    await fs.ensureDir(storageDir);
    for (const [owner, store] of [['molly', 'default'], ['bob', 'default']]) {
      await fs.ensureDir(path.dirname(storeMetaPath(pagesDir, owner, store)));
      await fs.writeJson(storeMetaPath(pagesDir, owner, store), { kind: store, encrypt: false, created: '2026-09-30T00:00:00.000Z' });
    }
    vaultPages = { 'molly/default': [DIARY] };
    pageInfo = { [DIARY]: { title: 'Diary', uuid: DIARY_UUID } };
    held = new Set();
    clearUnlockedPrivateStores();
    const engine = makeEngine();
    manager = withFilesDoor(new AttachmentManager(engine));
    const provider = new BasicAttachmentProvider(engine);
    await provider.initialize();
    (manager as unknown as { attachmentProvider: unknown }).attachmentProvider = provider;
  });

  afterEach(async () => {
    // Only the per-test temp directory — never a live data tree.
    await fs.remove(tmp);
  });

  test('a file no current page of its vault uses is listed; one a page uses is not', async () => {
    await upload(MOLLY, 'default', DIARY);
    const unused = idOf(await upload(MOLLY, 'default'));
    const result = await manager.listOwnUnusedVaultFiles(MOLLY);
    expect(result).toHaveLength(1);
    expect(result[0].vault).toBe('default');
    expect(result[0].files.map((f) => f.id)).toEqual([unused]);
  });

  test('a file whose page is gone from the vault becomes unused', async () => {
    const used = idOf(await upload(MOLLY, 'default', DIARY));
    vaultPages['molly/default'] = [];
    expect((await manager.listOwnUnusedVaultFiles(MOLLY))[0].files.map((f) => f.id)).toEqual([used]);
  });

  test('only the requester\'s own vaults: another user\'s files are never listed', async () => {
    await upload(BOB, 'default');
    expect(await manager.listOwnUnusedVaultFiles(MOLLY)).toEqual([]);
    expect((await manager.listOwnUnusedVaultFiles(BOB))[0].files).toHaveLength(1);
  });

  test('an encrypted vault this session cannot open is reported as locked, not empty', async () => {
    await fs.ensureDir(path.dirname(storeMetaPath(pagesDir, 'molly', 'sealed')));
    await fs.writeJson(storeMetaPath(pagesDir, 'molly', 'sealed'), { encrypt: true });
    const result = await manager.listOwnUnusedVaultFiles(MOLLY);
    expect(result).toContainEqual({ vault: 'sealed', locked: true, canDelete: false, files: [] });
  });

  describe('a file an add-on still holds (#2838)', () => {
    test('is not listed as unused; an unreferenced file beside it still is', async () => {
      const kept = idOf(await upload(MOLLY, 'default'));
      const orphan = idOf(await upload(MOLLY, 'default'));
      held.add(kept);
      const result = await manager.listOwnUnusedVaultFiles(MOLLY);
      expect(result[0].files.map((f) => f.id)).toEqual([orphan]);
    });

    test('a vault whose only unused file is held is not listed at all', async () => {
      held.add(idOf(await upload(MOLLY, 'default')));
      expect(await manager.listOwnUnusedVaultFiles(MOLLY)).toEqual([]);
    });

    test('deleteAttachment refuses it, names the add-on, and leaves the file; an unreferenced file is deleted', async () => {
      const kept = idOf(await upload(MOLLY, 'default'));
      const orphan = idOf(await upload(MOLLY, 'default'));
      held.add(kept);
      await expect(manager.deleteAttachment(kept, MOLLY)).rejects.toMatchObject({
        code: 'VAULT_FILE_IN_USE',
        message: expect.stringContaining('phr')
      });
      await expect(manager.deleteAttachment(orphan, MOLLY)).resolves.toBe(true);
      held.clear();
      expect((await manager.listOwnUnusedVaultFiles(MOLLY))[0].files.map((f) => f.id)).toEqual([kept]);
    });

    test('the Delete button is not offered for it, as the delete would refuse', async () => {
      const kept = idOf(await upload(MOLLY, 'default'));
      const orphan = idOf(await upload(MOLLY, 'default'));
      held.add(kept);
      expect(await manager.mayDeleteAttachment(MOLLY, kept)).toBe(false);
      expect(await manager.mayDeleteAttachment(MOLLY, orphan)).toBe(true);
    });
  });

  // #2244: what a v4.21.2 store (0a780c05) recorded. Written straight into the
  // store's index, the way that version wrote it, so the test reads what an
  // upgraded site really holds and not what this version would write.
  describe('files recorded by v4.21.2 (#2244)', () => {
    const HASH_ID = 'a1cb7662c5049be40cf3cf80c85235bef44fa72b94f854730762b8011b44b073';
    const UUID_ID = '0ad19c1d-fe29-4c96-adae-b2aa8ebfaebe';

    async function writeV4Index(files: Array<{ id: string; fileName: string; mentions: string[] }>) {
      const index: Record<string, unknown> = {};
      for (const f of files) {
        index[f.id] = {
          id: f.id, fileName: f.fileName, name: f.fileName, encodingFormat: 'text/plain', contentSize: 12,
          fingerprint: HASH_ID, description: '', dateCreated: '2026-10-01T10:00:00.000Z', dateModified: '2026-10-01T10:00:00.000Z',
          mentions: f.mentions
        };
        await fs.outputFile(privateStoreFilePath(pagesDir, 'molly', f.fileName, 'default'), 'file bytes');
      }
      await fs.writeJson(storeFileIndexPath(pagesDir, 'molly', 'default'), { version: 1, files: index });
    }
    const listed = async () => (await manager.listOwnUnusedVaultFiles(MOLLY)).flatMap((v) => v.files.map((f) => f.id));

    test.each([
      ['the page uuid, as the shared pool kept it before a store adopted the file', DIARY_UUID],
      ['the pre-#1506 name private/{owner}/{vault}/{title}', 'private/molly/default/Diary'],
      ['the pre-#1456 name private/{owner}/{title}', 'private/molly/Diary'],
      ['the bare page title', 'Diary']
    ])('a file whose mention is %s is used by that page, not listed', async (_label, mention) => {
      await writeV4Index([
        { id: HASH_ID, fileName: `${HASH_ID}.txt`, mentions: [mention] },
        { id: UUID_ID, fileName: `${UUID_ID}.txt`, mentions: [] }
      ]);
      expect(await listed()).toEqual([UUID_ID]);
    });

    test('a file with no mention, and one naming a page that is gone, are still listed', async () => {
      await writeV4Index([
        { id: HASH_ID, fileName: `${HASH_ID}.txt`, mentions: ['vaults/molly/default/Deleted page'] },
        { id: UUID_ID, fileName: `${UUID_ID}.txt`, mentions: [] }
      ]);
      expect((await listed()).sort()).toEqual([HASH_ID, UUID_ID].sort());
    });

    test('a mention that names someone else\'s page, or a page of another vault, uses nothing here', async () => {
      await writeV4Index([
        { id: HASH_ID, fileName: `${HASH_ID}.txt`, mentions: ['private/bob/default/Diary', 'private/molly/other/Diary'] },
        { id: UUID_ID, fileName: `${UUID_ID}.txt`, mentions: ['0e8c1f2a-0000-4000-8000-000000000000'] }
      ]);
      expect((await listed()).sort()).toEqual([HASH_ID, UUID_ID].sort());
    });
  });
});
