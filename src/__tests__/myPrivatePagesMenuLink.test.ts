/**
 * #3479: the left menu shows one "My Private Pages" entry linking to
 * /my/vaults, for a signed-in person who has a vault of their own or may open
 * a shared folder. Renders the real header, as Express does, and asks the
 * real decision helper.
 */
import ejs from 'ejs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import { showMyPrivatePagesLink } from '../utils/myPrivatePagesMenuLink.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIEWS = path.join(__dirname, '../../views');

const ann = { username: 'ann', displayName: 'Ann', roles: ['reader'], isAuthenticated: true };
const anon = { username: 'anonymous', roles: [], isAuthenticated: false };
const COMMON = {
  pageName: 'Main', csrfToken: 't', jsonForScript: (v: unknown) => JSON.stringify(v), pageUrl: (n: string) => `/view/${n}`,
  lockedUnless: () => '', can: () => true, canViewAdmin: false,
  leftMenu: '<ul class="nav"><li><a href="/view/About%20You">About You</a></li></ul>'
};

const render = async (data: Record<string, unknown>): Promise<Document> =>
  new JSDOM(await ejs.renderFile(path.join(VIEWS, 'header.ejs'), { ...COMMON, ...data })).window.document;

const entries = (doc: Document): Element[] =>
  Array.from(doc.querySelectorAll('.sidebar .sidebar-sticky a[href="/my/vaults"]'));

type Opts = { vaults?: string[]; folders?: string[]; enabled?: boolean };
const engine = ({ vaults = [], folders = [], enabled = true }: Opts) => ({
  getManager: (name: string) => {
    if (name === 'PageManager') return { listOwnStoreIds: async () => vaults };
    if (name === 'SharedFolderManager') return { foldersReadableBy: async () => folders };
    if (name === 'ConfigurationManager') return { getProperty: (k: string, d: unknown) => (k === 'ngdpbase.shared-folders.enabled' ? enabled : d) };
    return null;
  }
});

describe('the left menu "My Private Pages" entry (#3479)', () => {
  test('a signed-in owner with vaults sees one entry linking to /my/vaults, below the left menu content', async () => {
    const show = await showMyPrivatePagesLink(engine({ vaults: ['journal', 'notes'] }), ann);
    expect(show).toBe(true);
    const doc = await render({ currentUser: ann, user: ann, userContext: ann, showMyPrivatePagesLink: show });
    const found = entries(doc);
    expect(found.length).toBe(1);
    expect(found[0].textContent?.trim()).toBe('My Private Pages');
    const menu = doc.querySelector('.sidebar .leftmenu-content') as Element;
    expect(menu.compareDocumentPosition(found[0]) & 4).toBeTruthy(); // Node.DOCUMENT_POSITION_FOLLOWING
    expect(found[0].closest('.my-private-pages-sidebar')).not.toBeNull();
  });

  test('a signed-in person with no vault who may open a shared folder sees the entry', async () => {
    expect(await showMyPrivatePagesLink(engine({ folders: ['default'] }), ann)).toBe(true);
  });

  test('an anonymous visitor sees nothing', async () => {
    expect(await showMyPrivatePagesLink(engine({ vaults: ['journal'], folders: ['default'] }), anon)).toBe(false);
    expect(await showMyPrivatePagesLink(engine({ vaults: ['journal'] }), null)).toBe(false);
    const doc = await render({ currentUser: anon, user: anon, userContext: anon, showMyPrivatePagesLink: false });
    expect(entries(doc)).toEqual([]);
    const missing = await render({ currentUser: anon, user: anon, userContext: anon });
    expect(entries(missing)).toEqual([]);
  });

  test('a signed-in person with no vault and no shared folder sees nothing', async () => {
    expect(await showMyPrivatePagesLink(engine({}), ann)).toBe(false);
    expect(await showMyPrivatePagesLink(engine({ folders: ['default'], enabled: false }), ann)).toBe(false);
    const doc = await render({ currentUser: ann, user: ann, userContext: ann, showMyPrivatePagesLink: false });
    expect(entries(doc)).toEqual([]);
  });

  test('nothing is shown while acting for someone else', async () => {
    const acting = { ...ann, username: 'bob', viaProxy: { grant: 'g1' } };
    expect(await showMyPrivatePagesLink(engine({ vaults: ['journal'], folders: ['default'] }), acting)).toBe(false);
  });

  test('a failure to answer hides the entry rather than breaking the page', async () => {
    const broken = { getManager: () => { throw new Error('down'); } };
    expect(await showMyPrivatePagesLink(broken, ann)).toBe(false);
  });

  test('the entry uses no inline handlers', async () => {
    const doc = await render({ currentUser: ann, user: ann, userContext: ann, showMyPrivatePagesLink: true });
    const box = doc.querySelector('.my-private-pages-sidebar') as Element;
    expect(box.querySelectorAll('[onclick],[onchange]').length).toBe(0);
  });
});
