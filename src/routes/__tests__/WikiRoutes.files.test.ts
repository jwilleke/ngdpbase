/**
 * GET /files (#2150, slice 2): the page that lists the places a user can open and
 * one place's pages and files. It asks FileManager.placesReadableBy and
 * FileManager.contents and nothing else: no permission is decided in the route.
 *
 * FileManager is a stand-in that records what it was asked, so a place that
 * reaches the page reached it because FileManager offered it, and a place it
 * did not offer is refused here before `contents` is ever asked.
 */
import ejs from 'ejs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import request from 'supertest';
import WikiRoutes from '../WikiRoutes';
import { buildTestApp } from './__fixtures__/buildTestApp';
import type { FilePlace, PlaceEntry } from '../../types/File';

const PUBLIC: FilePlace = { kind: 'public' };
const MOLLY_PHR: FilePlace = { kind: 'vault', owner: 'molly', vault: 'phr' };
const EXECUTIVE: FilePlace = { kind: 'shared-folder', folder: 'executive' };
const MOLLY_JOURNAL: FilePlace = { kind: 'vault', owner: 'molly', vault: 'journal' };

const VIEWS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../views');

interface Rendered { view: string; data: Record<string, unknown> }

describe('GET /files lists the places a user can open and what is in one (#2150)', () => {
  let offered: FilePlace[];
  let locked: Array<{ key: string; label: string; place: FilePlace }>;
  let asked: Array<{ place: FilePlace; filter: unknown }>;
  let rendered: Rendered | null;
  let user: { username: string; isAuthenticated: boolean } | null;
  let filesManager: Record<string, unknown> | null;

  const entry = (title: string, place: FilePlace, type: 'page' | 'file' = 'file'): PlaceEntry => ({
    type, title, url: `/x/${title}`, encodingFormat: type === 'page' ? 'text/markdown' : 'application/pdf', place
  });

  const appFor = () => {
    const managers: Record<string, unknown> = {
      ConfigurationManager: { getProperty: vi.fn((_key: string, def: unknown) => def) },
      FileManager: filesManager
    };
    const engine = {
      getManager: vi.fn((name: string) => managers[name] ?? null),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
    };
    const app = buildTestApp({
      userContext: () => user,
      stubRender: (view, data) => { rendered = { view, data: data as Record<string, unknown> }; return `<html>${view}</html>`; }
    });
    const routes = new WikiRoutes(engine);
    (routes as unknown as { getCommonTemplateData: () => Promise<unknown> }).getCommonTemplateData = async () => ({});
    routes.registerRoutes(app);
    return app;
  };

  beforeEach(() => {
    offered = [PUBLIC, MOLLY_PHR, EXECUTIVE];
    locked = [];
    asked = [];
    rendered = null;
    user = { username: 'molly', isAuthenticated: true };
    filesManager = {
      placesReadableBy: vi.fn(async () => offered),
      lockedPlacesFor: vi.fn(async () => locked),
      contents: vi.fn(async (_ctx: unknown, place: FilePlace, filter: unknown) => {
        asked.push({ place, filter });
        return [entry('labs.pdf', place), entry('Notes', place, 'page')];
      }),
      placeLabel: vi.fn((place: FilePlace) => (place.kind === 'public' ? 'Public files' : place.kind === 'vault' ? `Your vault: ${place.vault}` : `Shared folder: ${place.folder}`))
    };
  });

  test('a signed-in user gets the files page with every place FileManager offered', async () => {
    const res = await request(appFor()).get('/files');
    expect(res.status).toBe(200);
    expect(rendered?.view).toBe('files');
    const places = rendered?.data.places as Array<{ key: string; label: string }>;
    expect(places.map((p) => p.key)).toEqual(['public', 'vault:phr', 'folder:executive']);
    expect(places.map((p) => p.label)).toEqual(['Public files', 'Your vault: phr', 'Shared folder: executive']);
  });

  test('the first place is shown when none is asked for, and its contents come from FileManager.contents', async () => {
    await request(appFor()).get('/files');
    expect(asked).toEqual([{ place: PUBLIC, filter: { type: undefined, name: undefined } }]);
    expect((rendered?.data.entries as Array<{ title: string }>).map((e) => e.title)).toEqual(['labs.pdf', 'Notes']);
  });

  test('?place= picks an add-on vault, and ?type= and ?name= go to contents as the filter', async () => {
    await request(appFor()).get('/files').query({ place: 'vault:phr', type: 'application/pdf', name: 'lab' });
    expect(asked).toEqual([{ place: MOLLY_PHR, filter: { type: 'application/pdf', name: 'lab' } }]);
    expect((rendered?.data.place as { key: string }).key).toBe('vault:phr');
  });

  test('a place key FileManager did not offer is a 404 and contents is never asked', async () => {
    const res = await request(appFor()).get('/files').query({ place: 'vault:journal' });
    expect(res.status).toBe(404);
    expect(asked).toEqual([]);
  });

  test('a signed-out visitor is sent to sign in and FileManager is not asked', async () => {
    user = { username: 'Anonymous', isAuthenticated: false };
    const res = await request(appFor()).get('/files');
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^\/login/);
    expect(filesManager?.placesReadableBy).not.toHaveBeenCalled();
  });

  test('a user with no place gets the page saying so, not an error', async () => {
    offered = [];
    const res = await request(appFor()).get('/files');
    expect(res.status).toBe(200);
    expect(rendered?.data.place).toBeNull();
    expect(rendered?.data.entries).toEqual([]);
    expect(asked).toEqual([]);
  });

  test('without FileManager the page is 503', async () => {
    filesManager = null;
    const res = await request(appFor()).get('/files');
    expect(res.status).toBe(503);
  });

  // #2150 slice 3: a sealed vault whose key this session lacks is shown locked, with the way to unlock it.
  describe('a locked sealed vault', () => {
    beforeEach(() => {
      locked = [{ key: 'vault:journal', label: 'Your journal vault', place: MOLLY_JOURNAL }];
    });

    test('is in the place picker marked locked, after the places that are open', async () => {
      await request(appFor()).get('/files');
      const places = rendered?.data.places as Array<{ key: string; label: string; locked?: boolean }>;
      expect(places.map((p) => p.key)).toEqual(['public', 'vault:phr', 'folder:executive', 'vault:journal']);
      expect(places.filter((p) => p.locked).map((p) => p.key)).toEqual(['vault:journal']);
    });

    test('choosing it shows the unlock prompt and its link, and never a list: contents is not asked', async () => {
      const res = await request(appFor()).get('/files').query({ place: 'vault:journal' });
      expect(res.status).toBe(200);
      expect(asked).toEqual([]);
      expect(rendered?.data.entries).toEqual([]);
      expect(rendered?.data.place).toMatchObject({
        key: 'vault:journal',
        locked: true,
        unlockUrl: '/private-store/unlock?next=' + encodeURIComponent('/files?place=vault:journal')
      });
    });

    test('the page the user reads has the unlock link and no file or page name', async () => {
      await request(appFor()).get('/files').query({ place: 'vault:journal' });
      const html = await ejs.renderFile(path.join(VIEWS, 'files.ejs'), {
        ...(rendered?.data as object), pageName: '', csrfToken: 'csrf',
        jsonForScript: (v: unknown) => JSON.stringify(v), pageUrl: (n: string) => `/view/${n}`, lockedUnless: () => ''
      }, { views: [VIEWS] });
      const doc = new JSDOM(html).window.document;
      const link = doc.querySelector('[data-testid="files-unlock"]');
      expect(link?.getAttribute('href')).toBe('/private-store/unlock?next=' + encodeURIComponent('/files?place=vault:journal'));
      expect(doc.querySelector('[data-testid="files-list"]')).toBeNull();
      expect(doc.body.textContent).not.toMatch(/labs\.pdf|Notes/);
    });

    test('a place key nobody offered is still the 404, hand-made or not', async () => {
      const res = await request(appFor()).get('/files').query({ place: 'vault:nothere' });
      expect(res.status).toBe(404);
      expect(asked).toEqual([]);
    });

    test('a user with no locked vault sees no mention of one', async () => {
      locked = [];
      const res = await request(appFor()).get('/files').query({ place: 'vault:journal' });
      expect(res.status).toBe(404);
      const places = rendered?.data.places as Array<{ key: string }> | undefined;
      expect(places).toBeUndefined();
    });
  });
});
