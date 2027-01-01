/**
 * #1825 slice 2: a file in an unsealed vault is recorded with its owner and
 * store, as a sealed one is (#2048, #2041), so the owner's access view lists
 * it. Real AttachmentManager over a real provider, in a temp directory.
 */
vi.unmock('../../providers/BasicAttachmentProvider');

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import AttachmentManager from '../AttachmentManager';
import { withFilesDoor } from '../../test-support/filesDoor';
import BasicAttachmentProvider from '../../providers/BasicAttachmentProvider';
import { clearUnlockedPrivateStores } from '../../utils/privateStoreUnlock';
import { recordIsAbout } from '../../providers/BaseAuditProvider';
import type { ActorContext } from '../../context/ActorContext';

const STORE = 'health';
const MOLLY = { username: 'molly', isAuthenticated: true, roles: ['editor'] } as ActorContext;
const PDF = Buffer.from('%PDF-1.4 lab results');
const FILE = { originalName: 'labs.pdf', mimeType: 'application/pdf', size: PDF.length };

describe('AttachmentManager — a file in an unsealed vault names its owner (#1825)', () => {
  let tmp: string;
  let manager: AttachmentManager;
  let audit: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'att-owner-'));
    const storageDir = path.join(tmp, 'attachments');
    const pagesDir = path.join(tmp, 'pages');
    await fs.ensureDir(storageDir);
    await fs.ensureDir(pagesDir);
    clearUnlockedPrivateStores();
    audit = vi.fn().mockResolvedValue('evt');
    const managers: Record<string, unknown> = {
      ConfigurationManager: {
        getProperty: (key: string, def: unknown) => (key === 'ngdpbase.attachment.maxsize' ? 10485760 : key === 'ngdpbase.attachment.allowedtypes' ? '' : def),
        getResolvedDataPath: (key: string, def: unknown) => {
          if (key === 'ngdpbase.attachment.provider.basic.storagedir') return storageDir;
          if (key === 'ngdpbase.attachment.metadatafile') return path.join(storageDir, 'attachment-metadata.json');
          if (key === 'ngdpbase.page.provider.filesystem.storagedir') return pagesDir;
          return def;
        }
      },
      PolicyDecisionPoint: { permits: () => Promise.resolve(true), decide: () => Promise.resolve({ permit: true }) },
      AuditManager: { logAuditEvent: audit, flushAuditQueue: () => Promise.resolve() },
      IdentityManager: { identityIdOf: async (_ctx: unknown, username: string) => `urn:uuid:${username}` },
      PolicyInformationPoint: { canAccessPrivateContainer: () => true }
    };
    const engine = { getManager: (name: string) => managers[name] ?? null } as never;
    manager = withFilesDoor(new AttachmentManager(engine));
    const provider = new BasicAttachmentProvider(engine);
    await provider.initialize();
    (manager as unknown as { attachmentProvider: unknown }).attachmentProvider = provider;
  });

  afterEach(async () => {
    clearUnlockedPrivateStores();
    await fs.remove(tmp);
  });

  const rows = () => audit.mock.calls.map(c => c[0] as { eventType: string; user: string; metadata: Record<string, unknown> });
  const upload = () => manager.uploadAttachment(PDF, FILE, MOLLY, { place: { kind: 'vault', owner: 'molly', vault: STORE }, description: 'labs' });
  const expectAboutMolly = (row: { user: string; metadata: Record<string, unknown> } | undefined) => {
    expect(row?.metadata).toMatchObject({ owner: 'urn:uuid:molly', ownerUser: 'molly', store: STORE });
    expect(recordIsAbout(row, 'molly', 'urn:uuid:molly')).toBe(true);
    expect(recordIsAbout(row, 'bob', 'urn:uuid:bob')).toBe(false);
  };

  test('asset-upload', async () => {
    audit.mockClear();
    await upload();
    expectAboutMolly(rows().find(e => e.eventType === 'asset-upload'));
  });

  test('asset-delete', async () => {
    const stored = await upload();
    audit.mockClear();
    expect(await manager.deleteAttachment(stored.identifier, MOLLY)).toBe(true);
    expectAboutMolly(rows().find(e => e.eventType === 'asset-delete'));
  });

  test('asset-edit', async () => {
    const stored = await upload();
    audit.mockClear();
    await manager.updateAssetMetadata(stored.identifier, { description: 'new words' }, MOLLY);
    expectAboutMolly(rows().find(e => e.eventType === 'asset-edit'));
  });

  test('a file in the public pool records no owner', async () => {
    audit.mockClear();
    await manager.uploadAttachment(PDF, FILE, MOLLY, { place: { kind: 'public' } });
    const row = rows().find(e => e.eventType === 'asset-upload');
    expect(row?.metadata).not.toHaveProperty('owner');
  });
});
