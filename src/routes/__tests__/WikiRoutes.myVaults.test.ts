/**
 * /my/vaults and /my/vaults/links (#2245).
 *
 * /my/vaults lists the owner's vaults, each with its pages by name and a badge
 * saying whether it is encrypted; a vault whose kind is encrypted while its
 * copy is not (#1834) says so as a warning. Its link to /my/vaults/links reads
 * "Links you've shared", and that page explains what a link does before the
 * form that shares a whole vault. The views are the real ones, rendered as
 * Express does.
 */

import ejs from 'ejs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import WikiRoutes from '../WikiRoutes';
import { TEST_PLUGIN_MANAGER } from '../../test-support/plugins';
import { pageUrl } from '../../utils/pageUrl';

const VIEWS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../views');

const MOLLY = { username: 'molly', isAuthenticated: true, roles: ['reader'], privateStoreHandle: 'sid' };

const page = (vault: string, title: string, uuid: string) => ({ name: `vaults/molly/${vault}/${title}`, title, uuid });

const VAULTS = [
  { id: 'capture', state: 'sealed', readable: true, pages: [page('capture', 'Captures — molly — 2026-09-22', 'u3')] },
  { id: 'default', state: 'unopened', readable: true, pages: [page('default', 'MollySecretDiary', 'u2'), page('default', 'Secret-Test-File', 'u1')] },
  { id: 'journal', state: 'mismatch', readable: true, pages: [page('journal', '2026-09-22-1-journal-molly', 'u4')] },
  { id: 'notes', state: 'plain', readable: true, pages: [page('notes', '<img src=x onerror=alert(1)>', 'u5')] },
  { id: 'phr', state: 'sealed', readable: false, pages: [] },
  { id: 'medical', state: 'unopened', readable: false, pages: [] }
];

const createReq = (userContext: unknown) => ({
  params: {}, query: {}, body: {}, session: { csrfToken: 'tok' },
  path: '/my/vaults', originalUrl: '/my/vaults', protocol: 'http',
  get: vi.fn().mockReturnValue('localhost:3000'),
  userContext
});

const createRes = () => ({
  status: vi.fn().mockReturnThis(),
  send: vi.fn().mockReturnThis(),
  redirect: vi.fn().mockReturnThis(),
  render: vi.fn().mockReturnThis(),
  setHeader: vi.fn().mockReturnThis()
});

/** Header locals the views need; nothing here is under test. */
const CHROME = { pageName: '', csrfToken: 'tok', pageUrl, jsonForScript: (v: unknown) => JSON.stringify(v), lockedUnless: () => '', shareEnabled: true };

async function renderMyList(locals: Record<string, unknown>): Promise<Document> {
  const html = await ejs.renderFile(path.join(VIEWS, 'my-list.ejs'), { ...CHROME, ...locals });
  return new JSDOM(html).window.document;
}

describe('GET /my/vaults (#2245)', () => {
  test('renders the requester\'s own vaults, a page count, and the renamed link', async () => {
    const listOwnVaults = vi.fn(async () => VAULTS);
    const engine = {
      getManager: vi.fn((name: string) => {
        if (name === 'PluginManager') return TEST_PLUGIN_MANAGER;
        if (name === 'PageManager') return { listOwnVaults };
        if (name === 'PolicyDecisionPoint') return { permits: vi.fn().mockResolvedValue(true) };
        return null;
      })
    };
    const routes = new WikiRoutes(engine);
    vi.spyOn(routes, 'getCommonTemplateData').mockResolvedValue({});
    const res = createRes();
    await routes.myPrivatePagesPage(createReq(MOLLY), res);

    expect(listOwnVaults).toHaveBeenCalledWith(expect.objectContaining({ username: 'molly', privateStoreHandle: 'sid' }));
    expect(res.render.mock.calls[0][0]).toBe('my-list');
    const view = res.render.mock.calls[0][1] as Record<string, unknown>;
    expect(view).toMatchObject({ listKind: 'vaults', items: VAULTS, itemCount: 5 });
    expect(view.listAction).toEqual({ href: '/my/shares', label: 'Shared links', icon: 'fa-link' });
  });
});

describe('my-list.ejs, listKind vaults (#2245)', () => {
  const locals = {
    title: 'My Private Pages', icon: 'fa-eye-slash', items: VAULTS, itemCount: 5, listKind: 'vaults',
    emptyMessage: 'none', listAction: { href: '/my/shares', label: 'Shared links', icon: 'fa-link' }
  };

  test('each vault lists its own pages, by name, linked to /vaults/<user>/<vault>/<page>', async () => {
    const doc = await renderMyList(locals);
    const sections = [...doc.querySelectorAll('section[data-vault]')];
    expect(sections.map((s) => s.getAttribute('data-vault'))).toEqual(['capture', 'default', 'journal', 'notes', 'phr', 'medical']);
    const links = (id: string) => [...doc.querySelectorAll(`section[data-vault="${id}"] a.wikipage`)]
      .map((a) => [a.textContent, a.getAttribute('href')]);
    expect(links('default')).toEqual([
      ['MollySecretDiary', '/vaults/molly/default/MollySecretDiary'],
      ['Secret-Test-File', '/vaults/molly/default/Secret-Test-File']
    ]);
    expect(links('capture')).toEqual([
      ['Captures — molly — 2026-09-22', '/vaults/molly/capture/Captures%20%E2%80%94%20molly%20%E2%80%94%202026-09-22']
    ]);
    expect(links('journal')).toEqual([['2026-09-22-1-journal-molly', '/vaults/molly/journal/2026-09-22-1-journal-molly']]);
    // A locked vault says so rather than claiming to be empty.
    expect(doc.querySelector('section[data-vault="phr"]')?.textContent).toContain('Locked. Unlock this vault to see its pages');
    // One its kind refuses to open is not "locked": unlocking would not help.
    expect(doc.querySelector('section[data-vault="medical"]')?.textContent).toContain('Its pages can\'t be shown until this is resolved.');
    expect(doc.querySelector('section[data-vault="medical"]')?.textContent).not.toContain('Locked');
    // The count is pages, not vaults.
    expect(doc.querySelector('.card-header .badge')?.textContent?.trim()).toBe('5');
  });

  test('three plain statuses: Encrypted, Not encrypted, and Needs attention, with what to do next (#3089)', async () => {
    const doc = await renderMyList(locals);
    const badge = (id: string) => doc.querySelector(`section[data-vault="${id}"] [data-vault-badge]`)?.textContent?.trim();
    const warning = (id: string) => doc.querySelector(`section[data-vault="${id}"] [data-vault-warning]`)?.textContent?.replace(/\s+/g, ' ').trim();

    expect(badge('capture')).toBe('Encrypted');
    expect(warning('capture')).toBeUndefined();

    expect(badge('notes')).toBe('Not encrypted');
    expect(warning('notes')).toBeUndefined();

    expect(badge('default')).toBe('Needs attention');
    expect(badge('medical')).toBe('Needs attention');
    expect(warning('default')).toBe('This site keeps default encrypted, and it is not yet. Open it to encrypt what is in it.');
    expect(badge('journal')).toBe('Needs attention');
    expect(warning('journal')).toBe('This site keeps journal encrypted, and it is not yet, so it stays closed. Encrypt it to open it again.');
    // No jargon in what the owner reads.
    expect(doc.body.textContent).not.toMatch(/store\.json|DEK|mismatch|unopened/);
  });

  test('one button on each vault that is not encrypted or needs opening, and none on an encrypted one (#3089)', async () => {
    const doc = await renderMyList(locals);
    const buttons = (id: string) => [...doc.querySelectorAll(`section[data-vault="${id}"] a[data-vault-encrypt]`)]
      .map((a) => [a.textContent?.trim(), a.getAttribute('href')]);

    expect(buttons('capture')).toEqual([]);
    expect(buttons('phr')).toEqual([]);
    expect(buttons('notes')).toEqual([['Encrypt this vault', '/stores/notes?encrypt=1']]);
    expect(buttons('journal')).toEqual([['Encrypt this vault', '/stores/journal?encrypt=1']]);
    expect(buttons('default')).toEqual([['Open and encrypt', '/stores/default']]);
    expect(buttons('medical')).toEqual([['Open and encrypt', '/stores/medical']]);
  });

  test('one "Make new recovery words" link while any vault is encrypted, none when none is (#1925)', async () => {
    const doc = await renderMyList(locals);
    const links = [...doc.querySelectorAll('a[data-new-recovery-words]')].map((a) => [a.textContent?.trim(), a.getAttribute('href')]);
    expect(links).toEqual([['Make new recovery words', '/my/vaults/recovery-words']]);

    const none = await renderMyList({ ...locals, items: VAULTS.filter((v) => v.state !== 'sealed') });
    expect(none.querySelectorAll('a[data-new-recovery-words]')).toHaveLength(0);
  });

  test('the list link sits in the card header with the other actions, not on a row of its own (#1925 design review)', async () => {
    const doc = await renderMyList(locals);
    const link = doc.querySelector('a[data-new-recovery-words]');
    expect(link?.closest('.card-header')).not.toBeNull();
  });

  test('with the recovery words banner showing, the link is there once: the list does not repeat it (#1925 design review)', async () => {
    const notice = { message: 'Confirm you have saved your recovery words.', link: '/consent?scope=recovery-words', newWordsLink: '/my/vaults/recovery-words' };
    const doc = await renderMyList({ ...locals, recoveryWordsNotice: notice });
    expect(doc.querySelectorAll('a[href="/my/vaults/recovery-words"]')).toHaveLength(1);
    expect(doc.querySelectorAll('a[data-new-recovery-words]')).toHaveLength(0);
  });

  test('the recovery words banner links to making new ones beside confirming (#1925)', async () => {
    const notice = { message: 'Confirm you have saved your recovery words.', link: '/consent?scope=recovery-words', newWordsLink: '/my/vaults/recovery-words' };
    const doc = await renderMyList({ ...locals, recoveryWordsNotice: notice });
    const banner = doc.querySelector('[data-recovery-words-banner]');
    expect([...banner?.querySelectorAll('a') ?? []].map((a) => a.getAttribute('href'))).toEqual(['/consent?scope=recovery-words', '/my/vaults/recovery-words']);

    const bare = await renderMyList({ ...locals, recoveryWordsNotice: { message: notice.message, link: notice.link } });
    expect([...bare.querySelector('[data-recovery-words-banner]')?.querySelectorAll('a') ?? []]).toHaveLength(1);
  });

  test('a page name is escaped, never markup', async () => {
    const doc = await renderMyList(locals);
    const a = doc.querySelector('section[data-vault="notes"] a.wikipage');
    expect(a?.textContent).toBe('<img src=x onerror=alert(1)>');
    expect(doc.querySelector('section[data-vault="notes"] img')).toBeNull();
  });

  test('the header links to /my/shares as "Shared links"', async () => {
    const doc = await renderMyList(locals);
    const a = doc.querySelector('a[href="/my/shares"]');
    expect(a?.textContent?.trim()).toBe('Shared links');
    expect(doc.body.textContent).not.toContain('Vault links');
  });
});

describe('my-vault-links.ejs (#2245)', () => {
  async function renderLinks(): Promise<{ html: string; doc: Document }> {
    const html = await ejs.renderFile(path.join(VIEWS, 'my-vault-links.ejs'), {
      ...CHROME,
      title: 'Links you\'ve shared',
      vaults: [{ id: 'default', maxDays: 15, encrypted: false }],
      pickVault: null, pickPages: [], preselected: null, links: [], titles: {},
      baseUrl: 'http://localhost:3000', createdId: null, notice: null, error: null
    });
    return { html, doc: new JSDOM(html).window.document };
  }

  test('is titled "Links you\'ve shared"', async () => {
    const { doc } = await renderLinks();
    expect(doc.querySelector('h1')?.textContent?.trim()).toBe('Links you\'ve shared');
    expect(doc.body.textContent).not.toContain('Vault links');
  });

  test('says what a link does before the form that shares a whole vault', async () => {
    const { html, doc } = await renderLinks();
    const explanation = doc.querySelector('[data-share-explanation]')?.textContent?.replace(/\s+/g, ' ') ?? '';
    expect(explanation).toContain('anyone you give the link to, without an account');
    expect(explanation).toContain('Read-only');
    expect(explanation).toContain('up to the vault\'s limit in days');
    expect(explanation).toContain('extend a working link by 1 to 24 hours at a time');
    expect(explanation).toContain('revoke it in the list below at any time, and it stops working at once');

    const explained = html.indexOf('data-share-explanation');
    const wholeForm = html.indexOf('name="scope" value="whole"');
    expect(explained).toBeGreaterThan(-1);
    expect(wholeForm).toBeGreaterThan(explained);
    // The form itself sits behind its own "Share a whole vault" disclosure.
    const details = doc.querySelector('input[name="scope"][value="whole"]')?.closest('details');
    expect(details?.querySelector('summary')?.textContent?.trim()).toBe('Share a whole vault');
    expect(details?.hasAttribute('open')).toBe(false);
  });
});

describe('admin-stores.ejs, every user\'s vaults (#3089)', () => {
  const vaults = [
    { owner: 'admin', vault: 'default', state: 'unopened' },
    { owner: 'admin', vault: 'notes', state: 'plain' },
    { owner: 'admin', vault: 'phr', state: 'sealed' },
    { owner: 'molly', vault: 'default', state: 'mismatch' },
    { owner: 'molly', vault: 'notes', state: 'plain' }
  ];

  async function renderAdmin(currentUsername: string): Promise<Document> {
    const html = await ejs.renderFile(path.join(VIEWS, 'admin-stores.ejs'), {
      ...CHROME, title: 'Private Stores', kinds: [], vaults, currentUser: { username: currentUsername, isAuthenticated: true, roles: ['admin'] }, currentUsername
    });
    return new JSDOM(html).window.document;
  }

  const row = (doc: Document, owner: string, vault: string) => doc.querySelector(`tr[data-vault-row="${owner}/${vault}"]`);

  test('shows a plain status for every user\'s vault', async () => {
    const doc = await renderAdmin('admin');
    const status = (owner: string, vault: string) => row(doc, owner, vault)?.querySelector('[data-vault-badge]')?.textContent?.trim();
    expect(status('admin', 'default')).toBe('Needs attention');
    expect(status('admin', 'notes')).toBe('Not encrypted');
    expect(status('admin', 'phr')).toBe('Encrypted');
    expect(status('molly', 'default')).toBe('Needs attention');
    expect(status('molly', 'notes')).toBe('Not encrypted');
  });

  test('a button only on the signed-in owner\'s own vaults; other users\' vaults are read-only', async () => {
    const doc = await renderAdmin('admin');
    const buttons = (owner: string, vault: string) => [...(row(doc, owner, vault)?.querySelectorAll('a[data-vault-encrypt]') ?? [])]
      .map((a) => [a.textContent?.trim(), a.getAttribute('href')]);
    expect(buttons('admin', 'default')).toEqual([['Open and encrypt', '/stores/default']]);
    expect(buttons('admin', 'notes')).toEqual([['Encrypt this vault', '/stores/notes?encrypt=1']]);
    expect(buttons('admin', 'phr')).toEqual([]);
    expect(buttons('molly', 'default')).toEqual([]);
    expect(buttons('molly', 'notes')).toEqual([]);
    expect(row(doc, 'molly', 'default')?.textContent).toContain('Only molly can encrypt it');

    const other = await renderAdmin('molly');
    expect(other.querySelector('tr[data-vault-row="admin/notes"] a[data-vault-encrypt]')).toBeNull();
    expect(other.querySelector('tr[data-vault-row="molly/notes"] a[data-vault-encrypt]')?.getAttribute('href')).toBe('/stores/notes?encrypt=1');
  });
});
