/**
 * The footnote add, edit and delete controls run from one static file, public/js/footnotes-crud.js (#1733).
 *
 * FootnotesPlugin used to write an inline script with the page's uuid and name
 * pasted into its text, which a strict script-src (#1705) blocks and a nonce
 * cannot cover because the HTML is cached. The file is the same for every page:
 * it reads `data-page-uuid` and `data-footnote-page` off `#footnote-list-host`.
 * These run the file against the plugin's real output in jsdom, with stand-ins
 * for fetch and csrfFetch that record the requests.
 *
 * @jest-environment node
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import FootnotesPluginModule from '../plugins/FootnotesPlugin';
import { asExecuted } from '../test-support/plugins';

const FootnotesPlugin = asExecuted(FootnotesPluginModule);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = fs.readFileSync(path.join(__dirname, '../../public/js/footnotes-crud.js'), 'utf8');

const policyDecisionPoint = { permits: vi.fn(async () => true) };

async function render(pageName: string, uuid = 'abc-123', footnotes: unknown[] = []): Promise<string> {
  const fm = {
    isEnabled: () => true,
    isAllowedOn: vi.fn().mockResolvedValue(true),
    getFootnotes: vi.fn().mockResolvedValue(footnotes),
    isCreator: vi.fn(async () => true)
  };
  const engine = { getManager: (name: string) => name === 'FootnoteManager' ? fm : name === 'PolicyDecisionPoint' ? policyDecisionPoint : null };
  return FootnotesPlugin.execute({
    engine,
    pageName,
    pageMetadata: { uuid },
    userContext: { isAuthenticated: true, username: 'alice', roles: ['editor'] }
  }, {}) as Promise<string>;
}

type Call = { url: string; method: string; body?: string; via: 'fetch' | 'csrfFetch' };

/** The page as parsed, then the file run at its tag: after the host and form, as the browser does. */
function openPage(html: string, replies: Record<string, unknown> = {}) {
  const dom = new JSDOM(`<!doctype html><body>${html}</body>`, { runScripts: 'outside-only', url: 'http://localhost/' });
  const calls: Call[] = [];
  const respond = (via: Call['via']) => (url: string, init: { method?: string; body?: string } = {}) => {
    calls.push({ url, method: init.method ?? 'GET', body: init.body, via });
    const json = replies[init.method ?? 'GET'] ?? { success: true };
    return Promise.resolve({ json: () => Promise.resolve(json), text: () => Promise.resolve('<p>fresh list</p>') });
  };
  const win = dom.window as unknown as Record<string, unknown>;
  win.fetch = respond('fetch');
  win.csrfFetch = respond('csrfFetch');
  win.confirm = () => true;
  win.alert = vi.fn();
  dom.window.eval(SCRIPT);
  return { dom, calls };
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

function submit(dom: JSDOM, display: string, url: string) {
  const form = dom.window.document.getElementById('footnote-add-form') as HTMLFormElement;
  (form.querySelector('[name=display]') as HTMLInputElement).value = display;
  (form.querySelector('[name=url]') as HTMLInputElement).value = url;
  form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
}

describe('footnotes-crud.js (#1733)', () => {
  test('adding posts to the page\'s uuid and names the page, through csrfFetch (#709, #1839)', async () => {
    const { dom, calls } = openPage(await render('Plain Page'));
    submit(dom, 'Source', 'https://example.com');
    await tick();
    expect(calls[0]).toMatchObject({ url: '/api/footnotes/abc-123?page=Plain%20Page', method: 'POST', via: 'csrfFetch' });
    expect(JSON.parse(calls[0].body as string)).toMatchObject({ display: 'Source', url: 'https://example.com' });
    // The list is then fetched again, by plain GET, naming the page.
    expect(calls[1]).toMatchObject({ url: '/api/footnotes/abc-123/html?page=Plain%20Page', method: 'GET', via: 'fetch' });
  });

  test('a page name with quotes and a script end tag reaches the request as the name, encoded (#1839)', async () => {
    const name = 'vaults/molly/phr/Lab </script> "Results"';
    const { dom, calls } = openPage(await render(name));
    submit(dom, 'Source', 'https://example.com');
    await tick();
    const sent = new URL(calls[0].url, 'http://localhost');
    expect(sent.searchParams.get('page')).toBe(name);
  });

  test('delete asks first, then sends DELETE for that footnote with the page named, through csrfFetch (#709)', async () => {
    const note = { id: '7/x', display: 'D', url: 'https://example.com', note: '', createdBy: 'alice' };
    const { dom, calls } = openPage(await render('P', 'abc-123', [note]));
    (dom.window.document.querySelector('.footnote-delete-btn') as HTMLElement).click();
    await tick();
    // An id with a slash cannot change the path it is sent to.
    expect(calls[0]).toMatchObject({ url: '/api/footnotes/abc-123/7%2Fx?page=P', method: 'DELETE', via: 'csrfFetch' });
  });

  test('delete does nothing when the reader declines the confirmation', async () => {
    const note = { id: '1', display: 'D', url: 'https://example.com', note: '', createdBy: 'alice' };
    const { dom, calls } = openPage(await render('P', 'abc-123', [note]));
    (dom.window as unknown as { confirm: () => boolean }).confirm = () => false;
    (dom.window.document.querySelector('.footnote-delete-btn') as HTMLElement).click();
    await tick();
    expect(calls).toEqual([]);
  });

  test('edit fills the form, and saving sends PUT for that footnote', async () => {
    const note = { id: '3', display: 'Old', url: 'https://example.com/old', note: 'n', createdBy: 'alice' };
    const { dom, calls } = openPage(await render('P', 'abc-123', [note]));
    (dom.window.document.querySelector('.footnote-edit-btn') as HTMLElement).click();
    const form = dom.window.document.getElementById('footnote-add-form') as HTMLFormElement;
    expect((form.querySelector('[name=display]') as HTMLInputElement).value).toBe('Old');
    expect(form.querySelector('button[type=submit]')?.textContent).toBe('Save Changes');
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();
    expect(calls[0]).toMatchObject({ url: '/api/footnotes/abc-123/3?page=P', method: 'PUT', via: 'csrfFetch' });
  });

  test('a failed add alerts with the server\'s message and does not refresh the list', async () => {
    const { dom, calls } = openPage(await render('P'), { POST: { success: false, error: 'Not allowed' } });
    submit(dom, 'Source', 'https://example.com');
    await tick();
    expect((dom.window as unknown as { alert: { mock: { calls: unknown[][] } } }).alert.mock.calls[0][0]).toBe('Not allowed');
    expect(calls).toHaveLength(1);
  });

  test('the buttons still work after the list is swapped, because the host carries the data', async () => {
    const note = { id: '1', display: 'D', url: 'https://example.com', note: '', createdBy: 'alice' };
    const { dom, calls } = openPage(await render('P', 'abc-123', [note]));
    submit(dom, 'Source', 'https://example.com');
    await tick();
    await tick();
    const host = dom.window.document.getElementById('footnote-list-host') as HTMLElement;
    expect(host.innerHTML).toBe('<p>fresh list</p>');
    expect(host.getAttribute('data-page-uuid')).toBe('abc-123');
    expect(host.getAttribute('data-footnote-page')).toBe('P');
    expect(calls.length).toBeGreaterThan(0);
  });

  test('a host with no page name does nothing: no request goes to /api/footnotes/undefined', async () => {
    const html = (await render('P')).replace(/ data-footnote-page="[^"]*"/, '');
    const { dom, calls } = openPage(html);
    submit(dom, 'Source', 'https://example.com');
    await tick();
    expect(calls).toEqual([]);
  });

  test('a host with no uuid does nothing', async () => {
    const html = (await render('P')).replace(/ data-page-uuid="[^"]*"/, '');
    const { dom, calls } = openPage(html);
    submit(dom, 'Source', 'https://example.com');
    await tick();
    expect(calls).toEqual([]);
  });

  test('a page with no host runs without error and sends nothing', () => {
    const { calls } = openPage('<p>No footnotes here.</p>');
    expect(calls).toEqual([]);
  });
});
