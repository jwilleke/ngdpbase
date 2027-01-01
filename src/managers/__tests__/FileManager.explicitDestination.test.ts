/**
 * #3466: Every upload asks for its destination, like a new page; never placed
 * from a page.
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
import { withRealPageConvert } from '../../routes/__tests__/__fixtures__/realPageConvert';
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
        foldersReadableBy: async () => [],
        mayInFolder: async () => false,
        isEncrypted: async () => false
      },
      ImportManager: coreVetting
    };

    engine = { getManager: (name: string) => managers[name] ?? null };
    provider = new BasicAttachmentProvider(engine);
    await provider.initialize();
    attachments = new AttachmentManager(engine);
    (attachments as unknown as { attachmentProvider: BasicAttachmentProvider }).attachmentProvider = provider;
    files = new FileManager(engine);
    managers.AttachmentManager = attachments;
    managers.FileManager = files;
    imports = new ImportManager(engine);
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
      attachments.uploadAttachment(bytes, info, editor(), {})
    ).rejects.toThrow(/where|destination|place/i);

    await expect(
      attachments.uploadAttachment(bytes, info, editor(), { pageName: formatPrivatePageName('ed', 'default', 'UnsavedDiary') })
    ).rejects.toThrow(/where|destination|place/i);

    expect(await poolFileCount()).toBe(0);
  });

  test('BasicAttachmentProvider.store (AssetProvider.store) refuses when no explicit destination is given and writes nothing to the pool', async () => {
    const bytes = Buffer.from('asset without destination');
    await expect(
      provider.store(
        bytes,
        { originalName: 'orphan.txt', mimeType: 'text/plain', size: bytes.length, pageName: 'Main' },
        editor()
      )
    ).rejects.toThrow(/where|destination|place/i);

    expect(await poolFileCount()).toBe(0);
  });

  test('POST /files/upload refuses with 400 and a plain message when no destination is sent, writing nothing to the pool', async () => {
    const routes = new WikiRoutes(engine);
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis() };
    const req = {
      params: {}, session: {}, path: '/files/upload', headers: {}, query: {}, get: vi.fn(),
      userContext: editor(),
      body: {},
      file: { buffer: Buffer.from('no place here'), originalname: 'orphan.txt', mimetype: 'text/plain', size: 13 }
    };

    await routes.uploadFile(req, res);
    expect(res.status).toHaveBeenCalledWith(400);
    const body = res.json.mock.calls[0]?.[0] as { success: boolean; error: string };
    expect(body.success).toBe(false);
    expect(String(body.error)).toMatch(/where|destination|place/i);
    expect(String(body.error)).not.toMatch(/#\d+/);
    expect(await poolFileCount()).toBe(0);
  });

  test('GET /files/places does not pick a destination from a page and does not fall back to public', async () => {
    const routes = new WikiRoutes(engine);
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis() };
    const req = {
      params: {}, session: {}, path: '/files/places', headers: {}, get: vi.fn(),
      userContext: editor(),
      query: { path: '/edit/vaults/ed/default/SavedDiary', page: 'vaults/ed/default/SavedDiary' }
    };

    await routes.uploadFilePlaces(req, res);
    const body = res.json.mock.calls[0]?.[0] as {
      success: boolean;
      defaultKey: string | null;
      places: Array<{ key: string; label: string; encrypted?: boolean }>;
    };
    expect(body.success).toBe(true);
    expect(body.defaultKey).toBeNull();
    expect(Array.isArray(body.places)).toBe(true);
    expect(body.places.length).toBeGreaterThanOrEqual(2);
    for (const p of body.places) {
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
    expect(source).toMatch(/name:\s*'ngdpbase_upload_attachment'[\s\S]*?required:\s*\[[^\]]*'place'/);
    expect(source).toMatch(/name:\s*'ngdpbase_bulk_upload_attachments'[\s\S]*?required:\s*\[[^\]]*'place'/);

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
      matchesPattern: () => true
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

  describe('import routes require an explicit file destination', () => {
    afterEach(() => vi.restoreAllMocks());

    async function setupImport() {
      const srcDir = path.join(tmp, 'route-import');
      const attDir = path.join(srcDir, 'SamplePage-att', 'secret.txt-dir');
      await fs.ensureDir(attDir);
      await fs.writeFile(path.join(srcDir, 'SamplePage.md'), '---\ntitle: SamplePage\n---\n\nPage with attachment');
      await fs.writeFile(path.join(attDir, '1.txt'), 'private sidecar content');
      await imports.initialize();
      const cfg = engine.getManager('ConfigurationManager') as { getProperty: (key: string, def: unknown) => unknown };
      const originalGet = cfg.getProperty;
      cfg.getProperty = (key: string, def: unknown) => {
        if (key === 'ngdpbase.page.provider.filesystem.storagedir') return pagesDir;
        if (key === 'ngdpbase.import.runs-dir') return path.join(tmp, 'runs');
        return originalGet(key, def);
      };
      const pm = engine.getManager('PageManager') as Record<string, unknown>;
      pm.getPageMetadata = vi.fn().mockResolvedValue(null);
      const routes = new WikiRoutes(engine);
      const user = editor();
      (routes as unknown as { createWikiContext: () => unknown }).createWikiContext =
        () => ({ userContext: user, hasPermission: vi.fn().mockResolvedValue(true) });
      const callable = routes as unknown as Record<string, (q: unknown, r: unknown) => Promise<unknown>>;
      const call = async (method: string, extra: Record<string, unknown> = {}) => {
        const chunks: string[] = [];
        const res = {
          status: vi.fn().mockReturnThis(),
          json: vi.fn().mockReturnThis(),
          send: vi.fn().mockReturnThis(),
          setHeader: vi.fn(),
          flushHeaders: vi.fn(),
          write: vi.fn((chunk: string) => { chunks.push(chunk); return true; }),
          end: vi.fn()
        };
        await callable[method]({
          params: {}, query: {}, headers: {}, session: {}, path: '/admin/import/execute',
          body: { sourceDir: srcDir, format: 'markdown', ...extra }
        }, res);
        return { status: res.status.mock.calls[0]?.[0] as number | undefined, data: res.json.mock.calls[0]?.[0], events: chunks.join(''), chunks: res };
      };
      return { call, pm, srcDir };
    }

    test.each(['adminImportExecute', 'adminImportExecuteStream'])('%s refuses a missing or unwritable destination before importing anything', async (method) => {
      const t = await setupImport();
      const put = vi.spyOn(files, 'put');
      for (const extra of [{}, { filePlace: '' }, { filePlace: '   ' }, { filePlace: ['public'] }]) {
        const r = await t.call(method, extra);
        expect(r.status).toBe(400);
        expect(String((r.data as { error: string }).error)).toContain('/admin/import');
        expect(String((r.data as { error: string }).error)).not.toMatch(/#\d+/);
      }
      const forbidden = await t.call(method, { filePlace: 'vault:someone-else' });
      expect(forbidden.status).toBe(403);
      expect(put).not.toHaveBeenCalled();
      expect(t.pm.savePage).not.toHaveBeenCalled();
      expect(await poolFileCount()).toBe(0);
    });

    test.each([
      ['adminImportExecute', 'vault:default'],
      ['adminImportExecuteStream', 'vault:default'],
      ['adminImportExecute', 'public']
    ])('%s stores imported files in the chosen destination %s', async (method, destination) => {
      const t = await setupImport();
      const put = vi.spyOn(files, 'put');
      const r = await t.call(method, { filePlace: destination });
      expect(put).toHaveBeenCalledTimes(1);
      const stored = await put.mock.results[0].value as { identifier: string };
      expect(stored.identifier).toBeTruthy();
      if (method === 'adminImportExecute') {
        expect(r.data).toMatchObject({ success: true, converted: 1, failed: 0 });
      } else {
        expect(r.events).toContain('"type":"complete"');
        expect(r.events).toContain('"converted":1');
      }
      if (destination === 'public') {
        expect(await poolFileCount()).toBe(1);
        expect(await attachments.mayReadAttachment(stored.identifier, ANONYMOUS)).toBe(true);
      } else {
        expect(await poolFileCount()).toBe(0);
        expect(await attachments.mayReadAttachment(stored.identifier, ANONYMOUS)).toBe(false);
        expect(await attachments.mayReadAttachment(stored.identifier, editor())).toBe(true);
      }
    });
  });

  describe('Convert to NCM stores images in an explicit destination', () => {
    afterEach(() => vi.restoreAllMocks());

    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

    function setupConvert(content = '![pixel](' + png + ')') {
      const pm = engine.getManager('PageManager') as Record<string, unknown>;
      pm.getPage = vi.fn().mockResolvedValue({ content, metadata: { title: 'Target', uuid: 'uuid-t', 'system-category': 'general' } });
      withRealPageConvert(pm, engine);
      const pip = engine.getManager('PolicyInformationPoint') as Record<string, unknown>;
      pip.checkPagePermissionWithContext = vi.fn().mockResolvedValue(true);
      const routes = new WikiRoutes(engine);
      const user = editor();
      (routes as unknown as { createWikiContext: () => unknown }).createWikiContext =
        () => ({ userContext: user, hasPermission: vi.fn().mockResolvedValue(true) });
      const callable = routes as unknown as Record<string, (q: unknown, r: unknown) => Promise<unknown>>;
      const call = async (method: string, extra: Record<string, unknown> = {}) => {
        const res = {
          status: vi.fn().mockReturnThis(),
          json: vi.fn().mockReturnThis(),
          send: vi.fn().mockReturnThis(),
          set: vi.fn().mockReturnThis(),
          setHeader: vi.fn(),
          type: vi.fn().mockReturnThis()
        };
        await callable[method]({
          params: {}, query: {}, headers: {}, session: {}, path: '/admin/convert/execute',
          body: { page: 'Target', ...extra }
        }, res);
        return { status: res.status.mock.calls[0]?.[0] as number | undefined, data: (res.json.mock.calls[0]?.[0] ?? {}) as Record<string, unknown> };
      };
      return { call, pm };
    }

    test('preview asks for a destination only when the page has images to store', async () => {
      const t = setupConvert();
      const preview = await t.call('adminConvertPreview');
      expect(preview.data.success).toBe(true);
      expect(preview.data.needsFilePlace).toBe(true);
      expect(await poolFileCount()).toBe(0);
      const plain = setupConvert('See [the docs](https://example.org/docs) here.');
      expect((await plain.call('adminConvertPreview')).data.needsFilePlace).toBe(false);
    });

    test('execute refuses missing and unwritable destinations without changing the page or storing images', async () => {
      const t = setupConvert();
      const put = vi.spyOn(files, 'put');
      for (const extra of [{}, { filePlace: '' }, { filePlace: ['public'] }]) {
        const r = await t.call('adminConvertExecute', extra);
        expect(r.status).toBe(400);
        expect(String(r.data.error)).toContain('/admin/convert');
      }
      expect((await t.call('adminConvertExecute', { filePlace: 'vault:someone-else' })).status).toBe(403);
      expect(put).not.toHaveBeenCalled();
      expect(t.pm.savePage).not.toHaveBeenCalled();
      expect(await poolFileCount()).toBe(0);
    });

    test.each(['vault:default', 'public'])('execute stores the image in %s and links the converted page to it', async (destination) => {
      const t = setupConvert();
      const put = vi.spyOn(files, 'put');
      const r = await t.call('adminConvertExecute', { filePlace: destination });
      expect(r.data.success).toBe(true);
      expect(put).toHaveBeenCalledTimes(1);
      const stored = await put.mock.results[0].value as { identifier: string; url: string };
      const saved = (t.pm.savePage as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(String(saved[1])).toContain(stored.url);
      expect(String(saved[1])).not.toContain('data:image');
      expect(await poolFileCount()).toBe(destination === 'public' ? 1 : 0);
      expect(await attachments.mayReadAttachment(stored.identifier, ANONYMOUS)).toBe(destination === 'public');
    });

    test('execute converts a page without remote images and needs no destination', async () => {
      const t = setupConvert('See [the docs](https://example.org/docs) here.');
      const r = await t.call('adminConvertExecute');
      expect(r.data.success).toBe(true);
      expect(await poolFileCount()).toBe(0);
    });
  });
});
