/**
 * #3318: the delete buttons ask the link-warning dialog before they delete.
 * Renders the real views, runs their own scripts in jsdom, and stands in a
 * recording dialog and fetch, so a button that still used the plain confirm,
 * or deleted after Cancel, fails here.
 */
import ejs from 'ejs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIEWS = path.join(__dirname, '../../views');

const COMMON = {
  title: 'T', csrfToken: 'csrf-value', jsonForScript: (v: unknown) => JSON.stringify(v),
  pageUrl: (n: string) => `/view/${n}`, lockedUnless: () => '', cspNonce: ''
};
const ADMIN = { username: 'root', displayName: 'Root', roles: ['admin'], isAuthenticated: true };

interface Calls { dialog: Array<Record<string, unknown>>; fetches: Array<{ url: string; method?: string }>; }

function open(html: string, url: string, answer: boolean): { win: any; calls: Calls } {
  const calls: Calls = { dialog: [], fetches: [] };
  const dom = new JSDOM(html, {
    url, runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(win: any) {
      win.AssetDeleteDialog = { confirmDelete: async (o: Record<string, unknown>) => { calls.dialog.push(o); return answer; } };
      win.csrfFetch = async (u: string, init?: { method?: string }) => {
        calls.fetches.push({ url: u, method: init?.method });
        return { ok: true, json: async () => ({ success: true, redirect: '/' }) };
      };
      win.confirm = () => { throw new Error('plain confirm used'); };
      win.alert = () => undefined;
    }
  });
  return { win: dom.window, calls };
}

const tick = (): Promise<void> => new Promise(r => setTimeout(r, 0));

describe('delete buttons ask the link-warning dialog (#3318)', () => {
  test('the page delete in the header asks about the page, then deletes on Confirm', async () => {
    const html = await ejs.renderFile(path.join(VIEWS, 'header.ejs'), { ...COMMON, currentUser: ADMIN, canViewAdmin: true });
    const { win, calls } = open(html, 'http://localhost/edit/Some%20Page', true);
    await win.deletePageFromNavbar();
    await tick();
    expect(calls.dialog).toHaveLength(1);
    expect(calls.dialog[0]).toMatchObject({ type: 'page', id: 'Some Page' });
    expect(calls.fetches).toEqual([{ url: '/delete/Some%20Page', method: 'POST' }]);
  });

  test('the page delete deletes nothing when the dialog is cancelled', async () => {
    const html = await ejs.renderFile(path.join(VIEWS, 'header.ejs'), { ...COMMON, currentUser: ADMIN, canViewAdmin: true });
    const { win, calls } = open(html, 'http://localhost/edit/Some%20Page', false);
    await win.deletePageFromNavbar();
    await tick();
    expect(calls.dialog).toHaveLength(1);
    expect(calls.fetches).toEqual([]);
  });

  test('the page delete outside the edit page asks nothing and deletes nothing', async () => {
    const html = await ejs.renderFile(path.join(VIEWS, 'header.ejs'), { ...COMMON, currentUser: ADMIN, canViewAdmin: true });
    const { win, calls } = open(html, 'http://localhost/view/Some%20Page', true);
    await win.deletePageFromNavbar();
    expect(calls.dialog).toEqual([]);
    expect(calls.fetches).toEqual([]);
  });
});
