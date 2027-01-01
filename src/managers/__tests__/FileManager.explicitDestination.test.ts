/**
 * #3466: Every upload asks for its destination, like a new page; never placed
 * from a page.
 *
 * 1. Every upload path with no explicit destination is refused and writes
 *    nothing to the public pool:
 *    - FileManager.placeForPageUpload is removed
 *    - AttachmentManager.uploadAttachment (no place, even with pageName)
 *    - BasicAttachmentProvider.store / AssetProvider.store (no place)
 *    - POST /files/upload (no place -> 400 plain message)
 *    - GET /files/places (never picks a destination from pageName or defaults to public)
 *    - ImportManager importing -att/ sidecar files (no filePlace)
 *    - MCP ngdpbase_upload_attachment & ngdpbase_bulk_upload_attachments (no place)
 * 2. Uploading with a vault destination lands in that vault, writes nothing to
 *    the public pool, and mayReadAttachment for an anonymous visitor is false.
 * 3. A vault page may still link a genuinely public file, and readers can read it.
 */

vi.unmock('../../providers/BasicAttachmentProvider');
vi.unmock('../PolicyEvaluator');

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import vm from 'node:vm';
import ts from 'typescript';
import AttachmentManager from '../AttachmentManager';
import FileManager from '../FileManager';
import ImportManager from '../ImportManager';
import BasicAttachmentProvider from '../../providers/BasicAttachmentProvider';
import WikiRoutes from '../../routes/WikiRoutes';
import { storeMetaPath, formatPrivatePageName } from '../../utils/privateStorePath';
import { mayActInPrivateContainer } from '../../utils/privateStoreAccess';
import { clearUnlockedPrivateStores } from '../../utils/privateStoreUnlock';
import { pdpOver } from '../../test-support/policyDecisionPoint';
import { coreVetting } from '../../test-support/filesDoor';
import { markSubject } from '../../context/coreMint';
import type { ActorContext } from '../../context/ActorContext';
import type { FilePlace } from '../../types/File';

const shipped = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../../../config/app-default-config.json'), 'utf8')
) as Record<string, unknown>;

const who = (username: string, roles: string[]) =>
  markSubject({ username, roles, isAuthenticated: true }) as ActorContext;
const ANONYMOUS = markSubject({ username: 'Anonymous', roles: ['anonymous'], isAuthenticated: false }) as ActorContext;
const editor = () => who('ed', ['editor', 'vault-owner']);
const reader = () => who('rose', ['reader', 'vault-owner']);

const PUBLIC: FilePlace = { kind: 'public' };
const vault = (owner: string, v = 'default'): FilePlace => ({ kind: 'vault', owner, vault: v });

describe('Explicit upload destination (#3466)', () => {
  let tmp: string;
  let pagesDir: string;
  let storageDir: string;
  let files: FileManager;
  let attachments: AttachmentManager;
  let provider: BasicAttachmentProvider;
  let imports: ImportManager;
  let engine: { getManager: (name: string) => unknown };

  async function poolFileCount(): Promise<number> {
    const entries = await fs.readdir(storageDir);
    return entries.filter((e) => e !== 'attachment-metadata.json' && !e.startsWith('.')).length;
  }

  beforeEach(async () => {
    clearUnlockedPrivateStores();
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ngdp-3466-'));
    pagesDir = path.join(tmp, 'pages');
    storageDir = path.join(tmp, 'attachments');
    await fs.ensureDir(pagesDir);
    await fs.ensureDir(storageDir);

    // Create an unencrypted vault for ed so tests verify unencrypted sites too.
    await fs.ensureDir(path.dirname(storeMetaPath(pagesDir, 'ed', 'default')));
    await fs.writeJson(storeMetaPath(pagesDir, 'ed', 'default'), {
      kind: 'default',
      encrypt: false,
      created: '2027-01-01T00:00:00.000Z'
    });

    const pdp = await pdpOver(shipped);
    const configManager = {
      getProperty: (key: string, def: unknown) => {
        if (key === 'ngdpbase.attachment.maxsize') return 10485760;
        if (key === 'ngdpbase.attachment.allowedtypes') return '';
        return key in shipped ? shipped[key] : def;
      },
      getResolvedDataPath: (key: string, def: unknown) => {
        if (key === 'ngdpbase.attachment.provider.basic.storagedir') return storageDir;
        if (key === 'ngdpbase.attachment.metadatafile') return path.join(storageDir, 'attachment-metadata.json');
        if (key === 'ngdpbase.page.provider.filesystem.storagedir') return pagesDir;
        return def;
      }
    };

    const managers: Record<string, unknown> = {
      ConfigurationManager: configManager,
      PolicyDecisionPoint: pdp,
      AuditManager: { logAuditEvent: vi.fn().mockResolvedValue('evt'), flushAuditQueue: () => Promise.resolve() },
      PolicyInformationPoint: {
        canAccessPrivateContainer: (subject: ActorContext, owner: string) => mayActInPrivateContainer(subject, owner),
        canUserAccessPage: () => Promise.resolve(true)
      },
      PageManager: {
        getPrivatePageOwner: async (name: string) =>
          name === formatPrivatePageName('ed', 'default', 'SavedDiary') ? { creator: 'ed', store: 'default' } : null,
        savePage: vi.fn().mockResolvedValue({ name: 'ImportedPage' }),
        getPage: vi.fn().mockResolvedValue(null),
        pageExists: vi.fn().mockReturnValue(false)
      },
      SharedFolderManager: {
        folderNames: () => [],
        mayInFolder: async () => false,
        isEncrypted: async () => false
      },
      ImportManager: coreVetting
    };

    engine = { getManager: (name: string) => managers[name] ?? null };
    provider = new BasicAttachmentProvider(engine as never);
    await provider.initialize();
    attachments = new AttachmentManager(engine as never);
    (attachments as unknown as { attachmentProvider: BasicAttachmentProvider }).attachmentProvider = provider;
    files = new FileManager(engine as never);
    managers.AttachmentManager = attachments;
    managers.FileManager = files;
    imports = new ImportManager(engine as never);
    managers.ImportManager = Object.assign(imports, { vetFile: coreVetting.vetFile });
  });

  afterEach(async () => {
    clearUnlockedPrivateStores();
    await fs.remove(tmp);
  });

  test('FileManager.placeForPageUpload is removed', () => {
    expect('placeForPageUpload' in files).toBe(false);
  });

  test('AttachmentManager.uploadAttachment refuses when no explicit destination is given (even with a pageName) and writes nothing to the pool', async () => {
    const bytes = Buffer.from('secret lab notes');
    const info = { originalName: 'labs.txt', mimeType: 'text/plain', size: bytes.length };

    await expect(
      attachments.uploadAttachment(bytes, info, editor(), {} as never)
    ).rejects.toThrow(/where|destination|place/i);

    await expect(
      attachments.uploadAttachment(bytes, info, editor(), { pageName: formatPrivatePageName('ed', 'default', 'UnsavedDiary') } as never)
    ).rejects.toThrow(/where|destination|place/i);

    expect(await poolFileCount()).toBe(0);
  });

  test('BasicAttachmentProvider.store (AssetProvider.store) refuses when no explicit destination is given and writes nothing to the pool', async () => {
    const bytes = Buffer.from('asset without destination');
    await expect(
      provider.store(
        bytes,
        { originalName: 'orphan.txt', mimeType: 'text/plain', size: bytes.length, pageName: 'Main' } as never,
        editor()
      )
    ).rejects.toThrow(/where|destination|place/i);

    expect(await poolFileCount()).toBe(0);
  });

  test('POST /files/upload refuses with 400 and a plain message when no destination is sent, writing nothing to the pool', async () => {
    const routes = new WikiRoutes(engine as never);
    const app = buildTestApp({ user: editor(), csrf: false });
    app.post('/files/upload', (req, res) => {
      (req as unknown as { file?: Express.Multer.File }).file = {
        buffer: Buffer.from('no place here'),
        originalname: 'orphan.txt',
        mimetype: 'text/plain',
        size: 13
      } as Express.Multer.File;
      void routes.uploadFile(req, res);
    });

    const res = await request(app).post('/files/upload').send({});
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(String(res.body.error)).toMatch(/where|destination|place/i);
    expect(String(res.body.error)).not.toMatch(/#d+/);
    expect(await poolFileCount()).toBe(0);
  });

  test('GET /files/places does not pick a destination from a page and does not fall back to public', async () => {
    const routes = new WikiRoutes(engine as never);
    const app = buildTestApp({ user: editor(), csrf: false });
    app.get('/files/places', (req, res) => void routes.uploadFilePlaces(req, res));

    const res = await request(app)
      .get('/files/places')
      .query({ path: '/edit/vaults/ed/default/SavedDiary', page: 'vaults/ed/default/SavedDiary' })
      .expect(200);

    expect(res.body.success).toBe(true);
    expect(res.body.defaultKey).toBeNull();
    expect(Array.isArray(res.body.places)).toBe(true);
    expect(res.body.places.length).toBeGreaterThanOrEqual(2);
    for (const p of res.body.places as Array<{ key: string; label: string; encrypted?: boolean }>) {
      expect(typeof p.encrypted).toBe('boolean');
    }
  });

  test('ImportManager refuses to import sidecar attachments when filePlace is omitted and writes nothing to the pool', async () => {
    const srcDir = path.join(tmp, 'import-src');
    const attDir = path.join(srcDir, 'SamplePage-att', 'secret.txt-dir');
    await fs.ensureDir(attDir);
    await fs.writeFile(path.join(srcDir, 'SamplePage.txt'), 'Hello page with attachment');
    await fs.writeFile(path.join(attDir, '1.txt'), 'private sidecar content');

    const result = await (imports as unknown as {
      importPageAttachments: (
        sourceFilePath: string,
        pageName: string,
        options: Record<string, unknown>
      ) => Promise<{ imported: number; skipped: number; errors: string[] }>;
    }).importPageAttachments(path.join(srcDir, 'SamplePage.txt'), 'SamplePage', {
      sourceDir: srcDir,
      actorContext: editor()
    });

    expect(result.imported).toBe(0);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors.join(' ')).toMatch(/where|destination|place/i);
    expect(await poolFileCount()).toBe(0);
  });

  test('MCP upload tools require an explicit place and refuse without one, writing nothing to the pool', async () => {
    const sampleFile = path.join(tmp, 'mcp-sample.txt');
    const sampleDir = path.join(tmp, 'mcp-dir');
    await fs.writeFile(sampleFile, 'mcp upload test');
    await fs.ensureDir(sampleDir);
    await fs.writeFile(path.join(sampleDir, 'one.txt'), 'bulk upload test');

    const source = fs.readFileSync(path.resolve(process.cwd(), 'mcp-server.ts'), 'utf8');
    // Check that both tool schemas declare place as required
    expect(source).toMatch(/name:s*'ngdpbase_upload_attachment'[sS]*?required:s*[[^]]*'place'/);
    expect(source).toMatch(/name:s*'ngdpbase_bulk_upload_attachments'[sS]*?required:s*[[^]]*'place'/);

    const start = source.indexOf('  private async uploadAttachment(args: UploadAttachmentArgs) {');
    const end = source.indexOf('  private async createPage(args: CreatePageArgs) {');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);

    const methods = source.slice(start, end);
    const js = ts.transpileModule('class McpUpload {\n' + methods + '\n}\nMcpUpload;', {
      compilerOptions: { target: ts.ScriptTarget.ES2022 }
    }).outputText;

    const McpUpload = vm.runInNewContext(js, {
      fs,
      path,
      getMimeType: () => 'text/plain',
      matchesGlob: () => true
    }) as new () => {
      wikiEngine: unknown;
      mcpContext: (tool: string) => ActorContext;
      uploadAttachment: (args: Record<string, unknown>) => Promise<unknown>;
      bulkUploadAttachments: (args: Record<string, unknown>) => Promise<unknown>;
    };

    const server = new McpUpload();
    server.wikiEngine = engine;
    server.mcpContext = () => editor();

    await expect(
      server.uploadAttachment({ file_path: sampleFile, page_name: 'vaults/ed/default/SavedDiary' })
    ).rejects.toThrow(/where|destination|place/i);

    await expect(
      server.bulkUploadAttachments({ directory: sampleDir, page_name: 'vaults/ed/default/SavedDiary' })
    ).rejects.toThrow(/where|destination|place/i);

    expect(await poolFileCount()).toBe(0);
  });

  test('Uploading with a vault destination lands in that vault, writes nothing to the pool, and mayReadAttachment for anonymous is false', async () => {
    const bytes = Buffer.from('vault-only record');
    const stored = await files.put(
      editor(),
      vault('ed', 'default'),
      { bytes, info: { originalName: 'private-note.txt', mimeType: 'text/plain', size: bytes.length } },
      { description: 'private note' }
    );

    const id = stored.identifier as string;
    expect(id).toBeTruthy();
    expect(await poolFileCount()).toBe(0);
    expect(await attachments.mayReadAttachment(id, ANONYMOUS)).toBe(false);
    expect(await attachments.mayReadAttachment(id, reader())).toBe(false);
    expect(await attachments.mayReadAttachment(id, editor())).toBe(true);
  });

  test('A vault page can still link a genuinely public file and readers can read it', async () => {
    const bytes = Buffer.from('public brochure');
    const stored = await files.put(
      editor(),
      PUBLIC,
      { bytes, info: { originalName: 'brochure.txt', mimeType: 'text/plain', size: bytes.length } },
      {
        pageName: formatPrivatePageName('ed', 'default', 'SavedDiary'),
        description: 'public brochure referenced from a vault page'
      }
    );

    const id = stored.identifier as string;
    expect(id).toBeTruthy();
    expect(await poolFileCount()).toBe(1);
    expect(await attachments.mayReadAttachment(id, reader())).toBe(true);
    expect(await attachments.mayReadAttachment(id, ANONYMOUS)).toBe(true);
  });
});
