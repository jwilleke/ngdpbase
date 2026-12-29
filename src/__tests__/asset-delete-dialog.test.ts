/**
 * @vitest-environment jsdom
 *
 * #3318: the warning before a page or file that other assets link to is
 * deleted, from the shipped `public/js/asset-delete-dialog.js` and
 * `themes/core.css` (not copies of them), in a DOM.
 *
 * jsdom has no <dialog>.showModal()/close(), so a stand-in with the
 * browser's semantics is installed: showModal opens it, close(value) closes
 * it, sets returnValue and fires `close`. Escape in a browser fires `cancel`
 * and then closes the dialog; the Escape test does the same.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (p: string): string => readFileSync(path.resolve(__dirname, '../..', p), 'utf8');
const CODE = read('public/js/asset-delete-dialog.js');
const CSS = read('themes/core.css');

interface Referrers { count: number; referrers: Array<{ title: string; url: string }>; hidden: number }
type Answer = { status: number; body: unknown } | Error;
type Api = { confirmDelete(o: { type: string; id: string; name: string; plainText: string }): Promise<boolean> };

let calls: string[];
let confirmSpy: ReturnType<typeof vi.fn>;

function install(answer: Answer, plain = true): Api {
  document.head.innerHTML = '';
  document.body.innerHTML = '';
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.appendChild(style);

  const proto = window.HTMLDialogElement.prototype as unknown as Record<string, unknown>;
  proto.showModal = function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
  proto.close = function (this: HTMLDialogElement, value?: string) {
    if (!this.hasAttribute('open')) return;
    this.removeAttribute('open');
    if (value !== undefined) this.returnValue = value;
    this.dispatchEvent(new window.Event('close'));
  };

  calls = [];
  const fetchStub = async (url: string, init?: RequestInit) => {
    calls.push(String(url));
    expect(init?.method ?? 'GET').toBe('GET');
    if (answer instanceof Error) throw answer;
    return { ok: answer.status < 400, status: answer.status, json: async () => answer.body };
  };
  (window as unknown as Record<string, unknown>).fetch = fetchStub;
  (window as unknown as Record<string, unknown>).csrfFetch = fetchStub;
  confirmSpy = vi.fn(() => plain);
  (window as unknown as Record<string, unknown>).confirm = confirmSpy;
  delete (window as unknown as Record<string, unknown>).AssetDeleteDialog;
  new Function('window', 'document', CODE)(window, document);
  return (window as unknown as { AssetDeleteDialog: Api }).AssetDeleteDialog;
}

const ok = (body: Referrers): Answer => ({ status: 200, body: { success: true, ...body } });
const open = (api: Api, over: Partial<{ type: string; id: string; name: string }> = {}) =>
  api.confirmDelete({ type: 'file', id: 'att/1', name: 'report.pdf', plainText: 'Delete "report.pdf"?', ...over });
const tick = () => new Promise((r) => setTimeout(r, 0));
const dlg = () => document.querySelector('dialog') as HTMLDialogElement | null;
const button = (label: string) => [...document.querySelectorAll('dialog button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;

describe('asset delete warning (#3318)', () => {
  beforeEach(() => { document.body.innerHTML = ''; });

  describe('an asset other assets link to', () => {
    const linked = ok({ count: 3, referrers: [{ title: 'Home', url: '/view/Home' }, { title: 'Garden Notes', url: '/view/Garden%20Notes' }], hidden: 1 });

    it('asks the server about that asset, then opens one native modal dialog saying "linked from N assets"', async () => {
      const api = install(linked);
      void open(api);
      await tick();
      expect(calls).toEqual(['/api/assets/referrers?type=file&id=att%2F1']);
      expect(document.querySelectorAll('dialog')).toHaveLength(1);
      expect(dlg()!.hasAttribute('open')).toBe(true);
      expect(dlg()!.textContent).toContain('linked from 3 assets');
      expect(dlg()!.textContent).toContain('report.pdf');
    });

    it('lists each readable linking asset by title with a working link, and counts the hidden ones without naming them', async () => {
      const api = install(linked);
      void open(api);
      await tick();
      const links = [...dlg()!.querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href')]);
      expect(links).toEqual([['Home', '/view/Home'], ['Garden Notes', '/view/Garden%20Notes']]);
      expect(dlg()!.textContent).toMatch(/1 more you can.t open/);
    });

    it('says "1 asset" for a single linking asset', async () => {
      const api = install(ok({ count: 1, referrers: [{ title: 'Home', url: '/view/Home' }], hidden: 0 }));
      void open(api);
      await tick();
      expect(dlg()!.textContent).toContain('linked from 1 asset');
      expect(dlg()!.textContent).not.toContain('1 assets');
    });

    it('when every linking asset is hidden it still warns, with no list and no names', async () => {
      const api = install(ok({ count: 2, referrers: [], hidden: 2 }));
      void open(api);
      await tick();
      expect(dlg()!.textContent).toContain('linked from 2 assets');
      expect(dlg()!.querySelectorAll('a')).toHaveLength(0);
      expect(dlg()!.textContent).toMatch(/2 more you can.t open|2 you can.t open/);
    });

    it('Confirm delete resolves true and removes the dialog', async () => {
      const api = install(linked);
      const answer = open(api);
      await tick();
      button('Confirm delete')!.click();
      expect(await answer).toBe(true);
      expect(dlg()).toBeNull();
    });

    it('Cancel resolves false and removes the dialog', async () => {
      const api = install(linked);
      const answer = open(api);
      await tick();
      button('Cancel')!.click();
      expect(await answer).toBe(false);
      expect(dlg()).toBeNull();
    });

    it('Escape (cancel, then the browser closes the dialog) resolves false', async () => {
      const api = install(linked);
      const answer = open(api);
      await tick();
      dlg()!.dispatchEvent(new window.Event('cancel', { cancelable: true }));
      dlg()!.close();
      expect(await answer).toBe(false);
      expect(dlg()).toBeNull();
    });

    it('closing the dialog any other way resolves false', async () => {
      const api = install(linked);
      const answer = open(api);
      await tick();
      dlg()!.close();
      expect(await answer).toBe(false);
    });

    it('does not use the plain confirm box', async () => {
      const api = install(linked);
      const answer = open(api);
      await tick();
      button('Cancel')!.click();
      await answer;
      expect(confirmSpy).not.toHaveBeenCalled();
    });

    it('a link that is not a path on this site is shown as text, never as a link', async () => {
      const api = install(ok({ count: 2, referrers: [{ title: 'Evil', url: 'javascript:alert(1)' }, { title: 'Other', url: '//evil.example/x' }], hidden: 0 }));
      void open(api);
      await tick();
      expect(dlg()!.querySelectorAll('a')).toHaveLength(0);
      expect(dlg()!.textContent).toContain('Evil');
    });

    it('titles are text, never markup', async () => {
      const api = install(ok({ count: 1, referrers: [{ title: '<img src=x>', url: '/view/x' }], hidden: 0 }));
      void open(api);
      await tick();
      expect(dlg()!.querySelector('img')).toBeNull();
      expect(dlg()!.textContent).toContain('<img src=x>');
    });
  });

  describe('an asset nothing links to', () => {
    it('shows no warning and the normal confirm decides', async () => {
      const api = install(ok({ count: 0, referrers: [], hidden: 0 }), true);
      expect(await open(api)).toBe(true);
      expect(dlg()).toBeNull();
      expect(confirmSpy).toHaveBeenCalledWith('Delete "report.pdf"?');
    });

    it('declining the normal confirm cancels', async () => {
      const api = install(ok({ count: 0, referrers: [], hidden: 0 }), false);
      expect(await open(api)).toBe(false);
    });
  });

  describe('a link check that fails', () => {
    it.each([
      ['a server error', { status: 500, body: { success: false, error: 'x' } } as Answer],
      ['a refusal', { status: 403, body: { success: false } } as Answer],
      ['a network error', new Error('offline')],
      ['an answer that is not a count', { status: 200, body: { success: true } } as Answer]
    ])('%s says the check failed, offers no delete and deletes nothing', async (_name, answer) => {
      const api = install(answer);
      const result = open(api);
      await tick();
      expect(dlg()!.textContent).toMatch(/could not check/i);
      expect(dlg()!.textContent).toContain('Nothing was deleted');
      expect(button('Confirm delete')).toBeUndefined();
      expect(confirmSpy).not.toHaveBeenCalled();
      button('Close')!.click();
      expect(await result).toBe(false);
      expect(dlg()).toBeNull();
    });

    it('Escape on the failure dialog also resolves false', async () => {
      const api = install(new Error('offline'));
      const result = open(api);
      await tick();
      dlg()!.dispatchEvent(new window.Event('cancel', { cancelable: true }));
      dlg()!.close();
      expect(await result).toBe(false);
    });
  });

  describe('mobile-first markup (#3309)', () => {
    it('has no inline on* handler anywhere in the dialog, in either state', async () => {
      for (const answer of [ok({ count: 1, referrers: [{ title: 'Home', url: '/view/Home' }], hidden: 1 }), new Error('offline')]) {
        const api = install(answer);
        void open(api);
        await tick();
        const attrs = [dlg()!, ...dlg()!.querySelectorAll('*')].flatMap((el) => [...el.attributes].map((a) => a.name));
        expect(attrs.filter((n) => n.toLowerCase().startsWith('on'))).toEqual([]);
        dlg()!.close();
        await tick();
      }
    });

    it('its buttons are at least 44px tall and its text at least 16px, as the stylesheet computes them', async () => {
      const api = install(ok({ count: 1, referrers: [{ title: 'Home', url: '/view/Home' }], hidden: 0 }));
      void open(api);
      await tick();
      for (const label of ['Confirm delete', 'Cancel']) {
        const style = window.getComputedStyle(button(label)!);
        expect(parseFloat(style.minHeight)).toBeGreaterThanOrEqual(44);
        expect(parseFloat(style.minWidth)).toBeGreaterThanOrEqual(44);
        expect(parseFloat(style.fontSize)).toBeGreaterThanOrEqual(16);
      }
      for (const a of dlg()!.querySelectorAll('a')) {
        expect(parseFloat(window.getComputedStyle(a).minHeight)).toBeGreaterThanOrEqual(44);
      }
    });
  });
});
