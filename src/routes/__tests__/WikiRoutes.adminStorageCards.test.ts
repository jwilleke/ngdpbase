import { describe, test, expect, vi } from 'vitest';
import ejs from 'ejs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import WikiRoutes from '../WikiRoutes';

const VIEWS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../views');
const admin = { username: 'admin', isAuthenticated: true, roles: ['admin'] };

interface Setup {
  permissions?: string[];
  confirmed?: boolean;
  unavailable?: string | null;
  off?: boolean;
}

async function page(method: 'adminDashboard' | 'adminStores' | 'adminSharedFolders', setup: Setup = {}): Promise<Document> {
  const permissions = setup.permissions ?? ['admin-system'];
  const folders = {
    folderNames: () => [],
    folderAccess: async () => ({}),
    grantableRoles: () => [],
    unavailableReason: () => setup.unavailable ?? null,
    recoveryWordsConfirmed: async () => setup.confirmed ?? false
  };
  const engine = {
    maintenance: { has: () => false, reasons: () => [] },
    getManager: vi.fn((name: string) => {
      if (name === 'SharedFolderManager') return folders;
      if (name === 'UserManager') return { getUsers: async () => [], hasPermission: async () => true };
      if (name === 'ConfigurationManager') return {
        getProperty: (k: string, def: unknown) => k === 'ngdpbase.shared-folders.enabled' && setup.off ? false : def,
        getAllProperties: () => ({}),
        getResolvedDataPath: () => path.join(os.tmpdir(), 'ngdp-admin-storage-test-no-pages')
      };
      if (name === 'PageManager') return { getAllPages: async () => [] };
      return null;
    })
  };
  const routes = new WikiRoutes(engine) as unknown as Record<string, unknown>;
  routes.createWikiContext = () => ({ userContext: admin, hasPermission: async (p: string) => permissions.includes(p) });
  routes.hasAdminViewAccess = async () => true;
  routes.permitted = async () => true;
  const can = (p: string) => permissions.includes(p);
  routes.getCommonTemplateData = async () => ({ can });
  const res = {
    status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis(),
    render: vi.fn().mockReturnThis(), redirect: vi.fn().mockReturnThis(), setHeader: vi.fn().mockReturnThis()
  };
  routes.renderError = vi.fn();
  await (routes[method] as (req: unknown, res: unknown) => Promise<void>).call(routes,
    { session: { csrfToken: 't' }, userContext: admin, query: {}, path: '/admin', originalUrl: '/admin', get: () => 'localhost' }, res);
  expect(routes.renderError).not.toHaveBeenCalled();
  expect(res.render).toHaveBeenCalled();
  const [view, data] = res.render.mock.calls[0] as [string, Record<string, unknown>];
  const html = await ejs.renderFile(path.join(VIEWS, view + '.ejs'), {
    pageName: '', title: 'Admin', csrfToken: 't', lockedUnless: () => '', currentUser: { displayName: 'Admin', username: 'admin' },
    capabilities: {}, jsonForScript: (v: unknown) => JSON.stringify(v), pageUrl: (n: string) => '/view/' + n,
    ...data, can
  });
  return new JSDOM(html).window.document;
}

describe('admin storage cards and links (#3483)', () => {
  test('the dashboard shows both storage cards outside the collapsed Add-ons section', async () => {
    const doc = await page('adminDashboard');
    const stores = doc.querySelector('[data-testid="admin-private-stores-card"]');
    const shared = doc.querySelector('[data-testid="admin-shared-folders-card"]');
    expect(stores?.querySelector('h2')?.textContent).toContain('Private stores');
    expect(shared?.querySelector('h2')?.textContent).toContain('Shared folders');
    expect(stores?.querySelector('a')?.getAttribute('href')).toBe('/admin/stores');
    expect(shared?.querySelector('a')?.getAttribute('href')).toBe('/admin/shared-folders');
    expect(stores?.closest('details')).toBeNull();
    expect(shared?.closest('details')).toBeNull();
  });

  test('a read-only admin sees Private stores but not the Shared folders card', async () => {
    const doc = await page('adminDashboard', { permissions: ['admin-read'] });
    expect(doc.querySelector('[data-testid="admin-private-stores-card"]')).not.toBeNull();
    expect(doc.querySelector('[data-testid="admin-shared-folders-card"]')).toBeNull();
  });

  test('each storage page links to the other', async () => {
    const stores = await page('adminStores');
    const shared = await page('adminSharedFolders');
    expect(stores.querySelector('nav a[href="/admin/shared-folders"]')).not.toBeNull();
    expect(shared.querySelector('nav a[href="/admin/stores"]')).not.toBeNull();
  });

  test('both pages say what to do first when recovery words are not confirmed', async () => {
    const stores = await page('adminStores', { confirmed: false });
    const shared = await page('adminSharedFolders', { confirmed: false });
    for (const selector of ['#shared-folders-recovery-needed']) {
      for (const doc of [stores, shared]) {
        const notice = doc.querySelector(selector);
        expect(notice?.textContent).toContain('recovery words');
        expect(notice?.querySelector('a')?.getAttribute('href')).toBe('/admin/backup#shared-folders-key');
      }
    }
    expect(shared.querySelector('#shared-folders-words-needed a')?.getAttribute('href')).toBe('/admin/backup#shared-folders-key');
    expect(shared.getElementById('shared-folders-make')).toBeNull();
  });

  test('no recovery notice appears when words are confirmed or shared folders are off', async () => {
    for (const setup of [{ confirmed: true }, { confirmed: false, off: true }]) {
      expect((await page('adminStores', setup)).getElementById('shared-folders-recovery-needed')).toBeNull();
      expect((await page('adminSharedFolders', setup)).getElementById('shared-folders-recovery-needed')).toBeNull();
    }
    expect((await page('adminSharedFolders', { confirmed: true })).getElementById('shared-folders-make')).not.toBeNull();
  });

  test('unavailable shared folders show a plain explanation and where to check', async () => {
    const shared = await page('adminSharedFolders', { unavailable: 'TECHNICAL_KEY_ENV fingerprint detail' });
    const notice = shared.getElementById('shared-folders-unavailable');
    expect(notice?.textContent).toContain('Shared folders cannot be opened right now.');
    expect(notice?.textContent).not.toContain('TECHNICAL_KEY_ENV');
    expect(notice?.querySelector('a')?.getAttribute('href')).toBe('/admin/backup#shared-folders-key');
  });

  test('a read-only admin is not sent from Private stores to Shared folders', async () => {
    const stores = await page('adminStores', { permissions: ['admin-read'] });
    expect(stores.querySelector('nav a[href="/admin/shared-folders"]')).toBeNull();
    expect(stores.getElementById('shared-folders-recovery-needed')).toBeNull();
  });
});

