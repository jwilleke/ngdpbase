/**
 * GET /files/vault/:owner/:vault/:name (#1854) through a real FileManager over
 * a real AttachmentManager and BasicAttachmentProvider in a temp directory.
 * WikiRoutes.fileByName.test.ts pins the route's shape over a stand-in; here
 * the vault read rule is the managers' own, so a file served is one the
 * container rule let through, and a refused reader gets the 404 a missing
 * name gets.
 */

vi.unmock('../../providers/BasicAttachmentProvider');

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import request from 'supertest';
import WikiRoutes from '../WikiRoutes';
import AttachmentManager from '../../managers/AttachmentManager';
import FileManager from '../../managers/FileManager';
import BasicAttachmentProvider from '../../providers/BasicAttachmentProvider';
import { buildTestApp } from './__fixtures__/buildTestApp';
import { coreVetting } from '../../test-support/filesDoor';
import { storeMetaPath } from '../../utils/privateStorePath';
import { mayActInPrivateContainer } from '../../utils/privateStoreAccess';
import { clearUnlockedPrivateStores } from '../../utils/privateStoreUnlock';
import type { ActorContext } from '../../context/ActorContext';
import type { FilePlace } from '../../types/File';

vi.mock('../../utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const MOLLY = { username: 'molly', isAuthenticated: true, roles: ['editor'] } as ActorContext;
const BOB = { username: 'bob', isAuthenticated: true, roles: ['editor'] } as ActorContext;
const MOLLY_PHR: FilePlace = { kind: 'vault', owner: 'molly', vault: 'phr' };
const PDF = Buffer.from('%PDF-1.4 lab results: cholesterol 180');
const CATEGORIES = {
  general: { label: 'general', default: true, storageLocation: { defaultstore: 'pages/', privatestore: 'pages/vaults/{user}/default/' } },
  phr: { label: 'phr', default: false, storageLocation: { defaultstore: 'pages/', privatestore: 'pages/vaults/{user}/phr/' } }
};

describe('a vault file by name, through the real FileManager and AttachmentManager (#1854)', () => {
  let tmp: string;
  let user: ActorContext;
  let app: ReturnType<typeof buildTestApp>;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'files-by-name-vault-'));
    const storageDir = path.join(tmp, 'attachments');
    const pagesDir = path.join(tmp, 'pages');
    await fs.ensureDir(storageDir);
    clearUnlockedPrivateStores();
    const managers: Record<string, unknown> = {
      ConfigurationManager: {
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
      },
      PolicyDecisionPoint: {
        permits: (_subject: ActorContext, action: string) => Promise.resolve(action === 'asset-upload' || action === 'asset-read'),
        decide: () => Promise.resolve({ permit: true })
      },
      AuditManager: { logAuditEvent: vi.fn().mockResolvedValue('evt'), flushAuditQueue: () => Promise.resolve() },
      ImportManager: coreVetting,
      PageManager: {
        getPrivatePageOwner: () => Promise.resolve(null),
        listPageRefs: () => Promise.resolve([]),
        filterPagesFor: (_ctx: ActorContext, names: string[]) => Promise.resolve(names),
        listVaultPages: () => Promise.resolve([])
      },
      PolicyInformationPoint: {
        canAccessPrivateContainer: (subject: ActorContext, owner: string) => mayActInPrivateContainer(subject, owner),
        canUserAccessPage: () => Promise.resolve(true)
      },
      SharedFolderManager: { folderNames: () => [], mayInFolder: async () => false, foldersReadableBy: async () => [] }
    };
    const engine = { getManager: (name: string) => managers[name] ?? null } as never;
    const attachments = new AttachmentManager(engine);
    const provider = new BasicAttachmentProvider(engine);
    await provider.initialize();
    (attachments as unknown as { attachmentProvider: unknown }).attachmentProvider = provider;
    managers.AttachmentManager = attachments;
    const files = new FileManager(engine);
    managers.FileManager = files;
    await files.initialize();
    await fs.ensureDir(path.dirname(storeMetaPath(pagesDir, 'molly', 'phr')));
    await fs.writeJson(storeMetaPath(pagesDir, 'molly', 'phr'), { kind: 'phr', encrypt: false, created: '2026-12-28T00:00:00.000Z' });
    await files.put(MOLLY, MOLLY_PHR, { bytes: PDF, info: { originalName: 'labs.pdf', mimeType: 'application/pdf', size: PDF.length } }, { description: 'labs' });

    app = buildTestApp({ userContext: () => user });
    new WikiRoutes(engine).registerRoutes(app);
  });

  afterEach(async () => {
    clearUnlockedPrivateStores();
    await fs.remove(tmp);
  });

  test('the owner gets the bytes', async () => {
    user = MOLLY;
    const res = await request(app).get('/files/vault/molly/phr/labs.pdf');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(Buffer.from(res.body as Buffer).equals(PDF)).toBe(true);
  });

  test('another user gets the same 404 status and body as for a missing name', async () => {
    user = BOB;
    const refused = await request(app).get('/files/vault/molly/phr/labs.pdf');
    user = MOLLY;
    const missing = await request(app).get('/files/vault/molly/phr/no-such.pdf');
    expect(refused.status).toBe(404);
    expect([refused.status, refused.text]).toEqual([missing.status, missing.text]);
    expect(refused.text).not.toContain('labs');
  });
});
