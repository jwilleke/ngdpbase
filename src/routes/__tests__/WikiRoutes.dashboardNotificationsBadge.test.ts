/**
 * The System Notifications badge on /admin (#3103, follow-up of #3059): it shows
 * `Active <n>`, counted by the same states as the Active box on
 * /admin/notifications (`getStats().active`), not the length of the last 10 notices.
 */
import { describe, test, expect, vi } from 'vitest';
import ejs from 'ejs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import WikiRoutes from '../WikiRoutes';

const VIEWS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../views');
const admin = { username: 'admin', isAuthenticated: true, roles: ['admin'] };

const notice = (i: number) => ({
  id: `n${i}`, type: 'system', title: `Title ${i}`, message: `Message ${i}`, level: 'info', targetUsers: [],
  createdAt: new Date('2026-12-20T10:00:00Z'), expiresAt: null, dismissedBy: []
});

async function locals(stored: number, active: number): Promise<Record<string, unknown>> {
  const all = Array.from({ length: stored }, (_v, i) => notice(i));
  const notificationManager = {
    getAllNotifications: () => all,
    getStats: () => ({ total: stored, active, expired: stored - active, resolved: 0, byType: {}, byLevel: {} })
  };
  const engine = {
    maintenance: { has: () => false, reasons: () => [] },
    getManager: vi.fn((name: string) => {
      if (name === 'UserManager') return { getUsers: async () => [], hasPermission: async () => true };
      if (name === 'ConfigurationManager') return { getProperty: vi.fn((_k: string, def: unknown) => def), getResolvedDataPath: vi.fn(() => os.tmpdir()) };
      if (name === 'PageManager') return { getAllPages: async () => [] };
      if (name === 'NotificationManager') return notificationManager;
      return null;
    })
  };
  const routes = new WikiRoutes(engine) as unknown as Record<string, unknown> & { adminDashboard(req: unknown, res: unknown): Promise<void> };
  routes.createWikiContext = () => ({ userContext: admin, hasPermission: async () => true });
  routes.hasAdminViewAccess = async () => true;
  routes.getCommonTemplateData = async () => ({});
  const res = {
    status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis(),
    render: vi.fn().mockReturnThis(), redirect: vi.fn().mockReturnThis(), setHeader: vi.fn().mockReturnThis()
  };
  await routes.adminDashboard({ session: { csrfToken: 't' }, userContext: admin, query: {}, path: '/admin', originalUrl: '/admin', get: () => 'localhost' }, res);
  return res.render.mock.calls[0][1] as Record<string, unknown>;
}

async function badge(stored: number, active: number): Promise<string> {
  const data = await locals(stored, active);
  const html = await ejs.renderFile(path.join(VIEWS, 'admin-dashboard.ejs'), {
    pageName: '', title: 'Admin', csrfToken: 't', lockedUnless: () => '', currentUser: { displayName: 'Admin', username: 'admin' }, capabilities: {},
    jsonForScript: (v: unknown) => JSON.stringify(v), pageUrl: (n: string) => `/view/${n}`,
    ...data,
    can: () => true
  });
  const summary = [...new JSDOM(html).window.document.querySelectorAll('summary')].find((s) => s.textContent?.includes('System Notifications'));
  return (summary?.querySelector('.badge')?.textContent ?? '').trim();
}

describe('the System Notifications badge on /admin (#3103)', () => {
  test('shows Active <n> from the active count: 3 active of 8 stored', async () => {
    expect(await badge(8, 3)).toBe('Active 3');
  });

  test('is not capped at the 10 notices the dashboard lists: 27 active of 40 stored', async () => {
    expect(await badge(40, 27)).toBe('Active 27');
  });

  test('shows Active 0 when every stored notice is expired or resolved', async () => {
    expect(await badge(5, 0)).toBe('Active 0');
  });
});
