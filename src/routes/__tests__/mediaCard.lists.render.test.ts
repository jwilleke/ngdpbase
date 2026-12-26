/**
 * #3110: one shared media card for every media list, with metadata editing
 * and a Block button on the card for callers who hold asset-edit.
 *
 * Renders the real views the way the media routes do.
 */
import { describe, it, expect } from 'vitest';
import ejs from 'ejs';
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIEWS = path.join(__dirname, '../../../views');

const common = {
  user: null,
  csrfToken: 't',
  locals: { cspNonce: 'n' },
  pageName: '',
  jsonForScript: (v: unknown) => JSON.stringify(v ?? null).replace(/</g, '\\u003c'),
  pageUrl: (n: string) => '/view/' + encodeURIComponent(n),
  lockedUnless: () => '',
  can: () => false,
  currentUser: { username: 'ann', displayName: 'Ann', roles: ['reader'], isAuthenticated: true }
};

// Year and keyword lists pass MediaItem objects.
const mediaItems = [
  { id: 'img1', filename: 'dog.jpg', mimeType: 'image/jpeg', year: 2001, metadata: { title: 'Dog photo' } },
  { id: 'vid1', filename: 'clip.mov', mimeType: 'video/quicktime', year: 2002, metadata: {} }
];

// Media search passes AssetRecord objects.
const assetRecords = [
  {
    id: 'img1', filename: 'dog.jpg', encodingFormat: 'image/jpeg', name: 'Dog photo',
    thumbnailUrl: '/media/thumb/img1?size=150x150', url: '/media/file/img1',
    dateCreated: '2001:06:01 10:00:00', keywords: []
  },
  {
    id: 'vid1', filename: 'clip.mov', encodingFormat: 'video/quicktime',
    thumbnailUrl: '/media/thumb/vid1?size=150x150', url: '/media/file/vid1', keywords: []
  }
];

type ListName = 'media-year' | 'media-keyword' | 'media-search';

async function renderList(view: ListName, canEditMedia: boolean): Promise<string> {
  const data: Record<string, unknown> = { sort: 'date', order: 'asc', canEditMedia };
  if (view === 'media-year') Object.assign(data, { year: 2001, items: mediaItems });
  if (view === 'media-keyword') Object.assign(data, { keyword: 'dog', items: mediaItems });
  if (view === 'media-search') Object.assign(data, { query: 'dog', items: assetRecords });
  return ejs.renderFile(path.join(VIEWS, view + '.ejs'), { ...common, ...data }, { views: [VIEWS] });
}

const LISTS: ListName[] = ['media-year', 'media-keyword', 'media-search'];

describe('shared media card on media lists (#3110)', () => {
  it.each(LISTS)('%s renders every item through _media-card.ejs', async (view) => {
    const html = await renderList(view, false);
    expect(html.match(/class="card h-100 media-card"/g)?.length).toBe(2);
    expect(html).toContain('data-media-id="img1"');
    expect(html).toContain('data-media-id="vid1"');
  });

  it.each(LISTS)('%s shows the poster frame for videos, not only a film icon', async (view) => {
    const html = await renderList(view, false);
    expect(html).toContain('src="/media/thumb/vid1?size=300x300"');
    expect(html).toContain('src="/media/thumb/img1?size=300x300"');
  });

  it.each(LISTS)('%s links cards to the item page in the same tab and shows the title', async (view) => {
    const html = await renderList(view, false);
    expect(html).toContain('href="/media/item/img1?');
    expect(html).not.toMatch(/href="\/media\/item\/[^"]*"[^>]*target="_blank"/);
    expect(html).toContain('media-card-title">Dog photo</a>');
    expect(html).toContain('media-card-year">2001</small>');
  });

  it('keeps the keyword album context on the item link', async () => {
    const html = await renderList('media-keyword', false);
    expect(html).toContain('href="/media/item/img1?keyword=dog&amp;sort=date&amp;order=asc"');
  });

  it('keeps the image lightbox on /media/search only', async () => {
    expect(await renderList('media-search', false)).toContain('media-lightbox-trigger');
    expect(await renderList('media-year', false)).not.toContain('media-lightbox-trigger');
    expect(await renderList('media-keyword', false)).not.toContain('media-lightbox-trigger');
  });

  it('no media list keeps its own copy of the card markup', () => {
    for (const view of LISTS) {
      const src = fs.readFileSync(path.join(VIEWS, view + '.ejs'), 'utf8');
      expect(src).toContain("include('_media-card'");
      expect(src).not.toContain('card-img-top');
    }
  });

  describe('metadata editing and Block from the list', () => {
    it.each(LISTS)('%s shows Edit and Block on each card, plus the edit dialog, when permitted', async (view) => {
      const html = await renderList(view, true);
      expect(html.match(/media-card-edit"/g)?.length).toBe(2);
      expect(html.match(/media-card-block"/g)?.length).toBe(2);
      expect(html).toContain('id="mediaCardEditModal"');
      expect(html).toContain('id="mediaCardEditForm"');
    });

    it.each(LISTS)('%s hides Edit, Block and the dialog when not permitted', async (view) => {
      const html = await renderList(view, false);
      expect(html).not.toContain('media-card-edit');
      expect(html).not.toContain('media-card-block');
      expect(html).not.toContain('mediaCardEditModal');
    });

    it('the list routes pass asset-edit as canEditMedia', () => {
      const routes = fs.readFileSync(path.join(__dirname, '../WikiRoutes.ts'), 'utf8');
      for (const view of LISTS) {
        const k = routes.indexOf("return res.render('" + view + "', {");
        expect(k).toBeGreaterThan(-1);
        const block = routes.slice(k, routes.indexOf('});', k));
        expect(block).toContain('canEditMedia: await this.callerCanEditMedia(wikiContext)');
      }
      expect(routes).toMatch(/callerCanEditMedia[\s\S]*?hasPermission\('asset-edit'\)/);
    });

    it('saves through the existing PATCH endpoint with csrfFetch, and blocks with ngdpbaseignore', () => {
      const src = fs.readFileSync(path.join(VIEWS, '_media-card-actions.ejs'), 'utf8');
      expect(src).toContain("method: 'PATCH'");
      expect(src).toContain('window.csrfFetch');
      expect(src).toContain("'/media/api/item/'");
      expect(src).toContain("'ngdpbaseignore'");
      expect(src).toContain('window.confirm(');
      const open = src.indexOf('<script nonce');
      const body = src.slice(src.indexOf('%>">', open) + 4, src.indexOf('</script>', open));
      expect(() => new vm.Script(body)).not.toThrow();
    });
  });
});

