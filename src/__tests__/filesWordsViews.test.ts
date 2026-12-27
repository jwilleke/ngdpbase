/**
 * #1858 first step: the admin files page and the editor's file panel say
 * "files", not "attachments". Renders the real views and reads the DOM.
 */
import ejs from 'ejs';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';

const VIEWS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../views');
const COMMON = { cspNonce: 'n', csrfToken: 'csrf-value', jsonForScript: (v: unknown) => JSON.stringify(v ?? null), lockedUnless: () => '' };

const norm = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();

describe('admin files page (#1858)', () => {
  const file = path.join(VIEWS, 'admin-attachments.ejs');
  // Header and footer are separate views with their own tests.
  const template = fs.readFileSync(file, 'utf8').replace(/<%- include\('(header|footer)'[^%]*%>/g, '');
  const render = (attachments: unknown[]) => ejs.render(template, { ...COMMON, attachments, can: () => true }, { filename: file });

  test('the heading and the total label say files', () => {
    const doc = new JSDOM(render([])).window.document;
    expect(norm(doc.querySelector('h1')?.textContent)).toBe('Files');
    expect(norm(doc.querySelector('#stat-total')?.nextElementSibling?.textContent)).toBe('Total files');
  });

  test('the empty list says "No files found"', () => {
    const dom = new JSDOM(render([]), {
      runScripts: 'dangerously',
      url: 'http://localhost/admin/files',
      beforeParse(w: unknown) {
        const win = w as Record<string, unknown>;
        win.WikiPagination = new Proxy({}, { get: () => () => {} });
        win.csrfFetch = () => Promise.resolve({ ok: true, json: async () => ({}) });
        win.fetch = win.csrfFetch;
      }
    });
    dom.window.document.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
    expect(norm(dom.window.document.getElementById('attachments-tbody')?.textContent)).toBe('No files found');
  });
});

describe('editor file panel (#1858)', () => {
  // The whole editor needs a page, its metadata and a session; the panel is one block of it.
  const editor = fs.readFileSync(path.join(VIEWS, '_basicEditor.ejs'), 'utf8');
  const panel = editor.match(/<!-- Attachments Section -->[\s\S]*?(?=<!-- Form Submit Buttons -->)/)?.[0] ?? '';
  const render = (pageAttachments: unknown[]) =>
    ejs.render(panel, { ...COMMON, pageAttachments }, { filename: path.join(VIEWS, '_basicEditor.ejs') });

  test('the panel is "Files on this page" with the picker button "Browse files"', () => {
    const doc = new JSDOM(render([])).window.document;
    const label = Array.from(doc.querySelectorAll('label')).map(l => norm(l.textContent)).find(t => t.includes('on this page') || t.includes('Page Attachments'));
    expect(label).toMatch(/^Files on this page/);
    const buttons = Array.from(doc.querySelectorAll('button')).map(b => norm(b.textContent));
    expect(buttons).toContain('Browse files');
    expect(buttons).not.toContain('Browse Assets');
  });

  test('the help link keeps the page-attachments slug so help links do not break', () => {
    const doc = new JSDOM(render([])).window.document;
    expect(doc.querySelector('a.help-icon[href="/view/page-attachments"]')).not.toBeNull();
  });

  test('an empty panel says there are no files yet', () => {
    const doc = new JSDOM(render([])).window.document;
    expect(norm(doc.querySelector('#pageAttachments p')?.textContent)).toMatch(/^No files yet/);
  });
});
