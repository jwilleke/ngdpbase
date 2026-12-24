/**
 * #2089 — views/_page-heading.ejs: the title with its icon on the left and an
 * optional "Back to …" button on the right, one partial for core and add-on views.
 *
 * Renders the real partial the way a view includes it: include('_page-heading', {...}),
 * resolved from the views folder, as `res.locals.views` makes it for an add-on view.
 */
import ejs from 'ejs';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import os from 'os';
import express from 'express';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIEWS = path.join(__dirname, '../../views');

interface Heading { icon?: string; title?: string; back?: { href?: string; label?: string } }

function render(heading: Heading): Document {
  // A view of its own, elsewhere than core's views folder, as an add-on's is:
  // the partial is found through the `views` option, as `res.locals.views` gives it.
  const html = ejs.render(
    "<%- include('_page-heading', heading) %>",
    { heading },
    { filename: path.join('/addons/example/views/example.ejs'), views: [VIEWS] }
  );
  return new JSDOM(html).window.document;
}

const text = (el: { textContent: string | null } | null): string => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

describe('#2089 views/_page-heading.ejs', () => {
  test('the partial is in views/, with the leading underscore the other partials have', () => {
    expect(fs.existsSync(path.join(VIEWS, '_page-heading.ejs'))).toBe(true);
  });

  test('renders the title with its icon on the left and the back button on the right', () => {
    const doc = render({ icon: 'fas fa-database', title: 'Backup Management', back: { href: '/admin', label: 'Back to Dashboard' } });
    const row = doc.querySelector('div.d-flex.justify-content-between.align-items-center.mb-4')!;
    expect(row).not.toBeNull();
    const [h1, link] = Array.from(row.children);
    expect(h1.tagName).toBe('H1');
    expect(h1.querySelector('i')!.className).toBe('fas fa-database');
    expect(text(h1)).toBe('Backup Management');
    expect(link.tagName).toBe('A');
    expect(link.getAttribute('href')).toBe('/admin');
    expect(link.className).toBe('btn btn-secondary');
    expect(link.querySelector('i')!.className).toBe('fas fa-arrow-left');
    expect(text(link)).toBe('Back to Dashboard');
  });

  test('back is optional: no button, the heading alone', () => {
    const doc = render({ icon: 'fas fa-clock', title: 'Scheduled Jobs' });
    expect(doc.querySelector('a')).toBeNull();
    expect(text(doc.querySelector('h1'))).toBe('Scheduled Jobs');
  });

  test('back: null says no button, even in a view that has a `back` of its own', () => {
    const html = ejs.render(
      "<%- include('_page-heading', { icon: 'fas fa-cog', title: 'Settings', back: null }) %>",
      { back: { href: '/somewhere', label: 'The including view\'s own back' } },
      { filename: '/addons/example/views/example.ejs', views: [VIEWS] }
    );
    expect(new JSDOM(html).window.document.querySelector('a')).toBeNull();
  });

  test('icon is optional too: the title alone', () => {
    const doc = render({ title: 'Roles' });
    expect(doc.querySelector('h1 i')).toBeNull();
    expect(text(doc.querySelector('h1'))).toBe('Roles');
  });

  test('markup in title, label, icon and href comes out escaped', () => {
    const doc = render({
      icon: 'fas x"><script>window.pwned=1</script>',
      title: '<script>window.pwned=2</script>',
      back: { href: '/admin"><script>window.pwned=3</script>', label: '<script>window.pwned=4</script>' }
    });
    expect(doc.querySelectorAll('script')).toHaveLength(0);
    expect(text(doc.querySelector('h1'))).toContain('<script>window.pwned=2</script>');
    expect(text(doc.querySelector('a'))).toContain('<script>window.pwned=4</script>');
    expect(doc.querySelector('a')!.getAttribute('href')).toBe('/admin"><script>window.pwned=3</script>');
  });

  test.each([
    'javascript:alert(1)',
    ' javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'java\tscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    '//evil.example/x',
    '/\\evil.example/x',
    '/\t/evil.example/x',
    '/\n/evil.example',
    '/admin\r\nx',
    'https://example.org/a b',
    'admin',
    ''
  ])('back.href %j is not rendered as a link', (href) => {
    const doc = render({ icon: 'fas fa-cog', title: 'Settings', back: { href, label: 'Back' } });
    expect(doc.querySelector('a')).toBeNull();
    expect(text(doc.querySelector('h1'))).toBe('Settings');
  });

  test.each([
    '/admin',
    '/admin/required-pages?x=1#top',
    'https://example.org/path',
    'http://example.org/'
  ])('back.href %j is a safe link and is kept', (href) => {
    const doc = render({ title: 'Settings', back: { href, label: 'Back' } });
    expect(doc.querySelector('a')!.getAttribute('href')).toBe(href);
  });

  test('a back with no label still shows a button, labelled "Back"', () => {
    const doc = render({ title: 'Settings', back: { href: '/admin' } });
    expect(text(doc.querySelector('a'))).toBe('Back');
  });
});

describe('#2089 the core admin views use the partial', () => {
  const DASHBOARD_ROW = /<div class="d-flex justify-content-between align-items-center mb-4">\s*<h1><i class="[^"]*"><\/i>[^<]*<\/h1>\s*<a href="\/admin" class="btn btn-secondary">\s*<i class="fas fa-arrow-left"><\/i> Back to Dashboard\s*<\/a>\s*<\/div>/;

  test('no view repeats the exact "Back to Dashboard" row', () => {
    const repeats = fs.readdirSync(VIEWS)
      .filter(f => f.endsWith('.ejs'))
      .filter(f => DASHBOARD_ROW.test(fs.readFileSync(path.join(VIEWS, f), 'utf8')));
    expect(repeats).toEqual([]);
  });

  test('admin-addons.ejs includes the partial with its icon, title and back link', () => {
    const src = fs.readFileSync(path.join(VIEWS, 'admin-addons.ejs'), 'utf8');
    expect(src).toContain("include('_page-heading', { icon: 'fas fa-puzzle-piece', title: 'Add-ons', back: { href: '/admin', label: 'Back to Dashboard' } })");
  });
});

describe('#2089 an add-on view reaches the partial by its bare name', () => {
  // How an add-on registers its views (addons/journal/index.ts): its folder is
  // appended to the app's `views`. Core's folder stays first.
  test("include('_page-heading', ...) from a view in an add-on's own folder, with no relative path", async () => {
    const addonViews = fs.mkdtempSync(path.join(os.tmpdir(), 'page-heading-2089-'));
    try {
      fs.writeFileSync(
        path.join(addonViews, 'example-page.ejs'),
        "<%- include('_page-heading', { icon: 'fas fa-flask', title: 'Example', back: { href: '/admin', label: 'Back to Dashboard' } }) %>"
      );
      const app = express();
      app.set('views', [VIEWS, addonViews]);
      app.set('view engine', 'ejs');
      const html = await new Promise<string>((resolve, reject) => {
        app.render('example-page', {}, (err: Error | null, out?: string) => (err ? reject(err) : resolve(out ?? '')));
      });
      const doc = new JSDOM(html).window.document;
      expect(text(doc.querySelector('h1'))).toBe('Example');
      expect(doc.querySelector('a')!.getAttribute('href')).toBe('/admin');
    } finally {
      fs.rmSync(addonViews, { recursive: true, force: true });
    }
  });
});
