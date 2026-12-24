/**
 * #1878: an instance should have its own name, favicon and site address. The admin dashboard
 * and the restore card say which of the three still hold the shipped default. Warn only.
 */
import ejs from 'ejs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { defaultSiteIdentity, DEFAULT_SITE_IDENTITY, type IdentityConfig } from '../defaultSiteIdentity';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const VIEWS = path.join(ROOT, 'views');

function config(opts: { name?: string; custom?: Record<string, unknown>; baseUrl?: string; explicit?: boolean }): IdentityConfig {
  const custom = opts.custom ?? {};
  return {
    getProperty: (key: string, fallback?: unknown) => {
      if (key === 'ngdpbase.application-name') return opts.name ?? fallback;
      if (key === 'ngdpbase.application.base-url') return opts.baseUrl ?? fallback;
      return fallback;
    },
    getCustomProperty: (key: string) => custom[key] ?? null,
    isBaseUrlExplicit: () => opts.explicit ?? true
  };
}

const own = { name: 'Fairways', custom: { 'ngdpbase.favicon-path': '/fairways.svg' }, baseUrl: 'https://fairways.example.com' };

describe('shipped defaults', () => {
  test('match config/app-default-config.json', () => {
    const shipped = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/app-default-config.json'), 'utf8')) as Record<string, string>;
    expect(DEFAULT_SITE_IDENTITY.name).toBe(shipped['ngdpbase.application-name']);
    expect(DEFAULT_SITE_IDENTITY.baseUrl).toBe(shipped['ngdpbase.application.base-url']);
  });
});

describe('defaultSiteIdentity', () => {
  test('an instance with its own name, favicon and address has none', () => {
    expect(defaultSiteIdentity(config(own))).toEqual([]);
  });

  test('the shipped name is named, with a link to its row', () => {
    const gaps = defaultSiteIdentity(config({ ...own, name: 'ngdp-instance' }));
    expect(gaps.map((g) => g.key)).toEqual(['name']);
    expect(gaps[0].href).toBe('/admin/configuration#config-ngdpbase.application-name');
  });

  test('an empty name counts as the default', () => {
    expect(defaultSiteIdentity(config({ ...own, name: '  ' })).map((g) => g.key)).toEqual(['name']);
  });

  test('a favicon not set in the custom config is the default, even though the shipped file says /favicon.svg', () => {
    expect(defaultSiteIdentity(config({ ...own, custom: {} })).map((g) => g.key)).toEqual(['favicon']);
  });

  test('a favicon set to the shipped path counts as the default', () => {
    expect(defaultSiteIdentity(config({ ...own, custom: { 'ngdpbase.favicon-path': '/favicon.svg' } })).map((g) => g.key)).toEqual(['favicon']);
  });

  test('an inline data: favicon is its own', () => {
    expect(defaultSiteIdentity(config({ ...own, custom: { 'ngdpbase.favicon-path': 'data:image/svg+xml,%3Csvg%3E' } }))).toEqual([]);
  });

  test('the shipped address is the default, set explicitly or not', () => {
    expect(defaultSiteIdentity(config({ ...own, baseUrl: 'http://localhost:3000' })).map((g) => g.key)).toEqual(['address']);
    expect(defaultSiteIdentity(config({ ...own, baseUrl: 'http://localhost:3000/' })).map((g) => g.key)).toEqual(['address']);
    expect(defaultSiteIdentity(config({ ...own, explicit: false })).map((g) => g.key)).toEqual(['address']);
  });

  test('another localhost port is its own address', () => {
    expect(defaultSiteIdentity(config({ ...own, baseUrl: 'http://localhost:2121' }))).toEqual([]);
  });

  test('all three, in the order name, favicon, address; the wording has no key names or issue numbers', () => {
    const gaps = defaultSiteIdentity(config({ name: 'ngdp-instance', baseUrl: 'http://localhost:3000' }));
    expect(gaps.map((g) => g.key)).toEqual(['name', 'favicon', 'address']);
    for (const g of gaps) expect(`${g.label} ${g.text}`).not.toMatch(/#\d|docs\/|ngdpbase\./i);
  });
});

describe('the partial', () => {
  const render = async (locals: Record<string, unknown>) =>
    new JSDOM(await ejs.renderFile(path.join(VIEWS, '_default-site-identity.ejs'), locals)).window.document;

  test('lists each default with a link to its row', async () => {
    const gaps = defaultSiteIdentity(config({ name: 'ngdp-instance', baseUrl: 'http://localhost:3000' }));
    const doc = await render({ gaps, lead: 'This site still uses the settings it shipped with.' });
    const box = doc.querySelector('#default-site-identity')!;
    expect(box).not.toBeNull();
    expect(box.querySelectorAll('li')).toHaveLength(3);
    expect(box.querySelector('a[href="/admin/configuration#config-ngdpbase.application-name"]')).not.toBeNull();
    expect(box.textContent).toContain('This site still uses the settings it shipped with.');
  });

  test('draws nothing when none is default', async () => {
    const doc = await render({ gaps: [], lead: 'x' });
    expect(doc.querySelector('#default-site-identity')).toBeNull();
  });

  test('escapes what it is given', async () => {
    const doc = await render({ gaps: [{ key: 'name', label: '<b>x</b>', text: 't', href: '/admin/configuration#a' }], lead: 'l' });
    expect(doc.querySelector('#default-site-identity b')).toBeNull();
  });
});

describe('where it is shown', () => {
  const view = (name: string) => fs.readFileSync(path.join(VIEWS, name), 'utf8');

  test('the admin dashboard includes it', () => {
    expect(view('admin-dashboard.ejs')).toMatch(/include\('_default-site-identity'/);
  });

  test('the whole-site restore card and the databases restore card include it, for the name only', () => {
    const backup = view('admin-backup.ejs');
    expect((backup.match(/include\('_default-site-identity'/g) ?? []).length).toBe(2);
    expect(backup).toMatch(/nameGaps/);
  });
});
