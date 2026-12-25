/**
 * #3063: media results in the shared search / asset list link to the item page.
 *
 * Renders the real _asset-picker.ejs, runs its script in jsdom with a stubbed
 * search response, and reads the links it draws in both list and grid views.
 *
 * @jest-environment jsdom
 */
import { describe, it, expect } from 'vitest';
import ejs from 'ejs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PARTIAL = path.join(__dirname, '../../../views/_asset-picker.ejs');

const MEDIA_ID = 'd41d880786749e5d5729bc9550eca0fd';
const SEARCH = '/search?q=dog&types=page';
const ITEM = '/media/item/' + MEDIA_ID;
const ITEM_WITH_RETURN = ITEM + '?returnTo=' + encodeURIComponent(SEARCH);

const results = [
  {
    id: MEDIA_ID, providerId: 'media-library', filename: 'dog.jpg',
    encodingFormat: 'image/jpeg', url: '/media/file/' + MEDIA_ID,
    thumbnailUrl: '/media/thumb/' + MEDIA_ID + '?size=150x150'
  },
  {
    id: 'page-1', providerId: 'page', name: 'Dog Care', filename: 'Dog Care',
    url: '/view/Dog%20Care'
  },
  {
    id: 'att-1', providerId: 'local', filename: 'notes.pdf',
    encodingFormat: 'application/pdf', url: '/attachments/att-1'
  }
];

async function renderPicker(mode: 'page' | 'modal', view: 'list' | 'grid'): Promise<Document> {
  const html = await ejs.renderFile(PARTIAL, {
    assetPickerMode: mode,
    locals: { cspNonce: 'n' },
    jsonForScript: (v: unknown) => JSON.stringify(v ?? '').replace(/</g, '\\u003c')
  });
  const dom = new JSDOM('<!doctype html><body>' + html + '</body>', {
    runScripts: 'outside-only',
    url: 'https://wiki.test' + SEARCH
  });
  const w = dom.window as unknown as Record<string, any>;
  w.localStorage.setItem('ap-view', view);
  const ok = { ok: true, json: async () => ({ success: true, results, total: results.length }) };
  w.csrfFetch = async () => ok;
  w.fetch = async () => ok;
  w.WikiPagination = new Proxy({}, { get: () => () => {} });
  for (const s of Array.from(dom.window.document.querySelectorAll('script'))) {
    if (s.textContent && s.textContent.includes('_apRow')) dom.window.eval(s.textContent);
  }
  await new Promise(r => setTimeout(r, 50));
  return dom.window.document;
}

describe('#3063 media results link to /media/item/<id>', () => {
  for (const view of ['list', 'grid'] as const) {
    it('page mode (/search), ' + view + ' view: media opens its item page in the same tab with returnTo', async () => {
      const doc = await renderPicker('page', view);
      const res = doc.getElementById('ap-results')!;
      expect(res.innerHTML).not.toContain('Search failed');
      const media = Array.from(res.querySelectorAll('a')).filter(a => (a.getAttribute('href') || '').startsWith(ITEM));
      expect(media.length).toBeGreaterThan(0);
      for (const a of media) {
        expect(a.getAttribute('href')).toBe(ITEM_WITH_RETURN);
        expect(a.hasAttribute('target')).toBe(false);
      }
      expect(res.innerHTML).not.toContain('/media/file/' + MEDIA_ID);
      // Non-media results keep their links and tab behaviour.
      const page = res.querySelector('a[href="/view/Dog%20Care"]');
      const att = res.querySelector('a[href="/attachments/att-1"]');
      expect(page).not.toBeNull();
      expect(page!.hasAttribute('target')).toBe(false);
      expect(att).not.toBeNull();
      expect(att!.getAttribute('target')).toBe('_blank');
      // Thumbnails still load the thumbnail, not the item page.
      expect(res.innerHTML).toContain('src="/media/thumb/' + MEDIA_ID + '?size=150x150"');
    });

    it('modal mode (editor picker), ' + view + ' view: media opens its item page in a new tab without returnTo', async () => {
      const doc = await renderPicker('modal', view);
      const res = doc.getElementById('ap-results')!;
      expect(res.innerHTML).not.toContain('Search failed');
      const media = Array.from(res.querySelectorAll('a')).filter(a => (a.getAttribute('href') || '').startsWith(ITEM));
      expect(media.length).toBeGreaterThan(0);
      for (const a of media) {
        expect(a.getAttribute('href')).toBe(ITEM);
        expect(a.getAttribute('target')).toBe('_blank');
      }
      expect(res.innerHTML).not.toContain('returnTo');
      expect(res.innerHTML).not.toContain('/media/file/' + MEDIA_ID);
      expect(res.querySelector('a[href="/view/Dog%20Care"]')).not.toBeNull();
      const att = res.querySelector('a[href="/attachments/att-1"]');
      expect(att).not.toBeNull();
      expect(att!.getAttribute('target')).toBe('_blank');
      expect(res.innerHTML).toContain('src="/media/thumb/' + MEDIA_ID + '?size=150x150"');
    });
  }
});
