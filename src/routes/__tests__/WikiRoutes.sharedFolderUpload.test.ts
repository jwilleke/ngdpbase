/**
 * #2164: the shared folder page's Upload file button.
 *
 * - `sharedFolderPage` hands the view one boolean, `mayUpload`: true only when
 *   FileManager.placesWritableBy lists that folder for the viewer. It does not
 *   follow `mayFile` (shared-folder-file), and the list of places never goes
 *   to the view.
 * - The dialog the button opens asks `GET /files/places?path=/shared/<folder>`;
 *   a real FileManager.uploadPlaces answers with `folder:<folder>` selected for
 *   a viewer who can upload there, so the server needs no change for it.
 */
import request from 'supertest';
import WikiRoutes from '../WikiRoutes';
import FileManager from '../../managers/FileManager';
import { buildTestApp } from './__fixtures__/buildTestApp';
import type { FilePlace } from '../../types/File';

const PUBLIC: FilePlace = { kind: 'public' };
const FINANCE: FilePlace = { kind: 'shared-folder', folder: 'finance' };
const OTHER: FilePlace = { kind: 'shared-folder', folder: 'legacy' };

const ann = { username: 'ann', roles: ['reader'], isAuthenticated: true };
const newRes = () => ({ render: vi.fn(), redirect: vi.fn(), setHeader: vi.fn(), set: vi.fn(), status: vi.fn().mockReturnThis(), send: vi.fn(), json: vi.fn() });
const req = (folder: string) => ({
  method: 'GET', originalUrl: `/shared/${folder}`, params: { folder }, query: {}, userContext: ann, session: { csrfToken: 't' }, headers: {}, get: () => undefined
}) as never;

describe('shared folder page: mayUpload (#2164)', () => {
  let writable: FilePlace[];
  let mayFile: boolean;
  let routes: WikiRoutes;
  const placesWritableBy = vi.fn(async () => writable);

  beforeEach(() => {
    writable = [PUBLIC, FINANCE];
    mayFile = true;
    placesWritableBy.mockClear();
    const managers: Record<string, unknown> = {
      ConfigurationManager: { getProperty: (_k: string, d: unknown) => d },
      SharedFolderManager: {
        mayInFolder: vi.fn(async (_s: unknown, action: string) => (action === 'shared-folder-file' ? mayFile : true)),
        isEncrypted: vi.fn(async () => false)
      },
      PageManager: { listVaultPages: vi.fn(async () => []) },
      FileManager: { placesWritableBy }
    };
    routes = new WikiRoutes({ getManager: (n: string) => managers[n] ?? null });
    vi.spyOn(routes, 'getCommonTemplateData').mockResolvedValue({ csrfToken: 't' });
  });

  const rendered = async (folder: string): Promise<Record<string, unknown>> => {
    const res = newRes();
    await routes.sharedFolderPage(req(folder), res);
    expect(res.render).toHaveBeenCalledWith('shared-folder', expect.anything());
    return res.render.mock.calls[0][1] as Record<string, unknown>;
  };

  test('is true when the folder is among the places the viewer may upload to', async () => {
    expect((await rendered('finance')).mayUpload).toBe(true);
  });

  test('is false when another folder is, but not this one', async () => {
    writable = [PUBLIC, OTHER];
    expect((await rendered('finance')).mayUpload).toBe(false);
  });

  test('is false for a viewer who can file a page there (mayFile) but cannot upload', async () => {
    writable = [PUBLIC];
    mayFile = true;
    const data = await rendered('finance');
    expect(data.mayFile).toBe(true);
    expect(data.mayUpload).toBe(false);
  });

  test('is true for a viewer who can upload there but cannot file a page', async () => {
    mayFile = false;
    const data = await rendered('finance');
    expect(data.mayFile).toBe(false);
    expect(data.mayUpload).toBe(true);
  });

  test('is false for a place of the same name that is not a shared folder', async () => {
    writable = [{ kind: 'vault', owner: 'ann', vault: 'finance' }];
    expect((await rendered('finance')).mayUpload).toBe(false);
  });

  test('the list of places does not go to the view', async () => {
    const data = await rendered('finance');
    expect(Object.keys(data)).not.toContain('places');
    expect(JSON.stringify(data)).not.toContain('legacy');
  });
});

describe('GET /files/places for a shared folder page (#2164)', () => {
  let writable: FilePlace[];

  const appFor = () => {
    // A real FileManager.uploadPlaces over the places the viewer may write to.
    const files = Object.create(FileManager.prototype) as FileManager;
    files.placesWritableBy = async () => writable;
    const managers: Record<string, unknown> = {
      ConfigurationManager: { getProperty: vi.fn((_k: string, d: unknown) => d) },
      FileManager: files
    };
    const engine = {
      getManager: vi.fn((name: string) => managers[name] ?? null),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
    };
    const app = buildTestApp({ userContext: () => ann });
    const wikiRoutes = new WikiRoutes(engine);
    (wikiRoutes as unknown as { getCommonTemplateData: () => Promise<unknown> }).getCommonTemplateData = async () => ({});
    wikiRoutes.registerRoutes(app);
    return app;
  };

  test('selects folder:<folder> for a viewer who can upload there', async () => {
    writable = [PUBLIC, FINANCE];
    const res = await request(appFor()).get('/files/places').query({ path: '/shared/finance' }).expect(200);
    expect(res.body.defaultKey).toBe('folder:finance');
    expect(res.body.places.map((p: { key: string }) => p.key)).toEqual(['public', 'folder:finance']);
  });

  test('selects no folder for a viewer who cannot upload there', async () => {
    writable = [PUBLIC];
    const res = await request(appFor()).get('/files/places').query({ path: '/shared/finance' }).expect(200);
    expect(res.body.defaultKey).toBe('public');
  });
});
