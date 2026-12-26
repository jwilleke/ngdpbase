/**
 * #2191 — a notice message carries one file path per line, so the views that
 * show a notice must keep the line breaks. #3059 — the notification pages show
 * the Notifications plugin's list, and the Active / All / Expired tab row is
 * gone because the coloured boxes are the filters. The real views, rendered as Express does.
 */
import ejs from 'ejs';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import { describe, expect, test } from 'vitest';
import NotificationsPlugin from '../../plugins/NotificationsPlugin';
import { formatters } from '../../managers/PluginManager';

const VIEWS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../views');

const evil = '<a href="https://evil.example/login">x</a>.jpg';
const notification = {
  id: 'n1', level: 'error', title: 'Media files without a capture date', type: 'system', targetUsers: [], dismissedBy: [],
  message: `3 file(s) have no date.\n\n2019/a.jpg\n${evil}\nand 1 more\n\nBackfill.`,
  createdAt: new Date(), expiresAt: null, state: 'active', dismissable: true
};

async function pluginHtml(grants: string[] = ['admin-system', 'admin-read']): Promise<string> {
  const page = {
    items: [notification, { ...notification, id: 'n2', state: 'expired', dismissable: false }], scope: 'all', status: 'active', page: 1, pageSize: 25, totalPages: 1, total: 2,
    counts: { all: 601, active: 27, expired: 571, resolved: 3 }
  };
  const engine = {
    getManager: (name: string) => name === 'NotificationManager'
      ? { queryNotifications: async () => page }
      : { permits: async (_s: unknown, a: string) => grants.includes(a) }
  };
  return NotificationsPlugin.execute!({
    engine, pageName: 'n', linkGraph: {}, formatters, query: {}, userContext: { username: 'jim' }, basePath: '/admin/notifications', csrfToken: 'csrf'
  } as never, { scope: 'all', showStats: true, showClearAll: true }) as Promise<string>;
}

const renderAdmin = async (over: Record<string, unknown> = {}) => ejs.renderFile(path.join(VIEWS, 'admin-notifications.ejs'), {
  pageName: '', csrfToken: 'csrf', title: 'Notification Management', notificationsHtml: await pluginHtml(),
  successMessage: null, errorMessage: null,
  jsonForScript: (v: unknown) => JSON.stringify(v), pageUrl: (n: string) => `/view/${n}`, lockedUnless: () => '', ...over
});

describe('#3059 admin-notifications shows the plugin, with the coloured boxes as the only filters', () => {
  test('no tab row, no pane per filter, and the boxes are links with exactly one marked active', async () => {
    const doc = new JSDOM(await renderAdmin()).window.document;
    expect(doc.querySelector('#notificationTabs')).toBeNull();
    expect(doc.querySelector('.tab-content')).toBeNull();
    expect(doc.body.textContent).not.toMatch(/Active \(\d+\)/);
    const boxes = [...doc.querySelectorAll('a.stat-filter')];
    expect(boxes).toHaveLength(4);
    expect(boxes.every((b) => (b.getAttribute('href') ?? '').includes('status='))).toBe(true);
    expect(doc.querySelectorAll('[data-stat-active]')).toHaveLength(1);
  });

  test('Clear All Active comes once, above the first notice, and not in a footer after the list', async () => {
    const doc = new JSDOM(await renderAdmin()).window.document;
    const clears = doc.querySelectorAll('button[data-notifications-clear-all]');
    expect(clears).toHaveLength(1);
    expect(clears[0].compareDocumentPosition(doc.querySelector('[data-notification]')!) & 4).toBeTruthy();
    expect(doc.querySelector('.card-footer')).toBeNull();
  });

  test('the flash messages and the way back to the dashboard stay', async () => {
    const doc = new JSDOM(await renderAdmin({ successMessage: 'Dismissed 2 notifications', errorMessage: 'Nothing selected' })).window.document;
    expect(doc.querySelector('.alert-success')?.textContent).toContain('Dismissed 2 notifications');
    expect(doc.querySelector('.alert-danger')?.textContent).toContain('Nothing selected');
    expect(doc.querySelector('a[href="/admin"]')).not.toBeNull();
  });

  test('an active notice renders a checkbox named ids with its id and the CSRF field; an expired one renders none', async () => {
    const doc = new JSDOM(await renderAdmin()).window.document;
    const boxes = [...doc.querySelectorAll<HTMLInputElement>('input[type="checkbox"][name="ids"]')];
    expect(boxes.map((b) => b.value)).toEqual(['n1']);
    expect(doc.querySelector('form[data-notifications-bulk] input[name="_csrf"]')?.getAttribute('value')).toBe('csrf');
  });
});

describe('#2191 notices keep one path per line', () => {
  test('admin-notifications renders the message with line breaks preserved and names escaped', async () => {
    const doc = new JSDOM(await renderAdmin()).window.document;
    const paragraphs = [...doc.querySelectorAll('p.mb-1')].filter(p => p.textContent?.includes('2019/a.jpg'));
    expect(paragraphs.length).toBeGreaterThan(0);
    for (const p of paragraphs) {
      expect((p as HTMLElement).style.whiteSpace).toBe('pre-line');
      expect(p.textContent).toContain('\n2019/a.jpg\n<a href=');
      expect(p.querySelector('a')).toBeNull();
    }
  });

  test('every notice message paragraph in admin-dashboard.ejs is pre-line', () => {
    const src = fs.readFileSync(path.join(VIEWS, 'admin-dashboard.ejs'), 'utf8');
    const tags = src.match(/<p [^>]*>\s*<%= notification\.message %>/g) ?? [];
    expect(tags.length).toBeGreaterThan(0);
    for (const tag of tags) expect(tag).toContain('white-space: pre-line');
  });
});
