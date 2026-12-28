/**
 * The comment add and delete controls run from one static file, public/js/comments-crud.js (#1733, step 3).
 *
 * CommentsPlugin used to write an inline script with global functions that an
 * inline `onsubmit` and `onclick` called, which a strict script-src (#1705)
 * blocks and a nonce cannot cover because the HTML is cached. The file is the
 * same for every page: it reads `data-page-uuid` and `data-page-name` off
 * `#comment-list-host`. These run the file against the plugin's real output in
 * jsdom, with stand-ins for fetch and csrfFetch that record the requests.
 *
 * @jest-environment node
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';
import CommentsPluginModule from '../plugins/CommentsPlugin';
import { asExecuted } from '../test-support/plugins';

const CommentsPlugin = asExecuted(CommentsPluginModule);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = fs.readFileSync(path.join(__dirname, '../../public/js/comments-crud.js'), 'utf8');

const comment = (overrides: Partial<Record<string, unknown>> = {}) => ({
  id: 'cmt-1',
  author: 'alice',
  authorDisplayName: 'Alice',
  content: 'Great page!',
  createdAt: '2026-04-24T10:00:00Z',
  ...overrides
});

/** Policy as the shipped one answers: signed-in readers comment; `canComment: false` is the delete-only reader. */
function engineFor(comments: unknown[], canComment = true) {
  const cm = {
    isEnabled: () => true,
    isAllowedOn: vi.fn().mockResolvedValue(true),
    getComments: vi.fn().mockResolvedValue(comments),
    isAuthor: vi.fn(async (c: { author: string }, ctx: { username?: string }) => c.author === ctx.username)
  };
  const pdp = {
    permits: vi.fn(async (_s: unknown, action: string) => (action === 'comment-create' ? canComment : false))
  };
  return { getManager: (name: string) => name === 'CommentManager' ? cm : name === 'PolicyDecisionPoint' ? pdp : null, logger: { error: vi.fn() } };
}

async function render(pageName: string, uuid = 'abc-123', comments: unknown[] = [], canComment = true, user = 'alice'): Promise<string> {
  return CommentsPlugin.execute({
    engine: engineFor(comments, canComment),
    pageName,
    pageMetadata: { uuid },
    userContext: { isAuthenticated: true, username: user, displayName: user, roles: ['editor'] }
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

function submit(dom: JSDOM, text: string, index = 0) {
  const form = dom.window.document.querySelectorAll('.comment-form')[index] as HTMLFormElement;
  (form.querySelector('.comment-input') as HTMLTextAreaElement).value = text;
  form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
}

describe('CommentsPlugin output loads a static script (#1733)', () => {
  test('it writes one script tag with a src, no script body, and no inline handler', async () => {
    const html = await render('P', 'abc-123', [comment()]);
    expect(html.match(/<script\b[^>]*>/g)).toEqual(['<script src="/js/comments-crud.js">']);
    expect(html).toContain('<script src="/js/comments-crud.js"></script>');
    expect(html).not.toMatch(/<script>/);
    expect(html).not.toMatch(/\bonclick\s*=/i);
    expect(html).not.toMatch(/\bonsubmit\s*=/i);
    expect(html).not.toContain('ngdpSubmitComment');
    expect(html).not.toContain('ngdpDeleteComment');
  });

  test('the delete button carries its comment id as data-comment-id', async () => {
    const html = await render('P', 'abc-123', [comment({ id: 'cmt-9' })]);
    expect(html).toMatch(/<button class="comment-delete-btn[^>]*data-comment-id="cmt-9"/);
  });

  test('a reader who cannot comment but can delete still gets the script, and no form', async () => {
    const html = await render('P', 'abc-123', [comment()], false);
    expect(html).toContain('comment-delete-btn');
    expect(html).not.toContain('comment-form');
    expect(html).toContain('<script src="/js/comments-crud.js"></script>');
  });

  test('a reader who can neither comment nor delete gets no script', async () => {
    const html = await render('P', 'abc-123', [comment({ author: 'alice' })], false, 'bob');
    expect(html).not.toContain('comment-delete-btn');
    expect(html).not.toContain('<script');
  });

  test('a page name with quotes and a script end tag cannot break out of the attribute (#1839)', async () => {
    const name = 'vaults/molly/phr/Lab </script> "Results" onmouseover=\'x\'';
    const html = await render(name);
    const dom = new JSDOM(`<!doctype html><body>${html}</body>`);
    const host = dom.window.document.getElementById('comment-list-host') as HTMLElement;
    expect(host.getAttribute('data-page-name')).toBe(name);
    expect(host.attributes).toHaveLength(3);
    expect(dom.window.document.querySelectorAll('script')).toHaveLength(1);
  });

  test('a comment id with quotes cannot break out of data-comment-id', async () => {
    const html = await render('P', 'abc-123', [comment({ id: 'x" onfocus="y' })]);
    const dom = new JSDOM(`<!doctype html><body>${html}</body>`);
    const btn = dom.window.document.querySelector('.comment-delete-btn') as HTMLElement;
    expect(btn.getAttribute('data-comment-id')).toBe('x" onfocus="y');
    expect(btn.attributes.length).toBe(2);
  });
});

describe('comments-crud.js (#1733)', () => {
  test('adding posts to the page\'s uuid and names the page, through csrfFetch (#727, #1839)', async () => {
    const { dom, calls } = openPage(await render('Plain Page'));
    submit(dom, '  hello  ');
    await tick();
    expect(calls[0]).toMatchObject({ url: '/api/comments/abc-123?page=Plain%20Page', method: 'POST', via: 'csrfFetch' });
    expect(JSON.parse(calls[0].body as string)).toEqual({ content: 'hello' });
    expect(calls[1]).toMatchObject({ url: '/api/comments/abc-123/html?page=Plain%20Page', method: 'GET', via: 'fetch' });
  });

  test('a vault page\'s name goes in the ?page= query of every request, decoded to the name (#1839)', async () => {
    const name = 'vaults/molly/phr/Lab </script> "Results"';
    const { dom, calls } = openPage(await render(name, 'abc-123', [comment()]));
    submit(dom, 'hello');
    await tick();
    await tick();
    (dom.window.document.querySelector('.comment-delete-btn') as HTMLElement).click();
    await tick();
    expect(calls.length).toBeGreaterThanOrEqual(3);
    for (const c of calls) {
      expect(c.url).toContain('?page=' + encodeURIComponent(name));
      expect(new URL(c.url, 'http://localhost').searchParams.get('page')).toBe(name);
    }
  });

  test('an empty comment sends nothing', async () => {
    const { dom, calls } = openPage(await render('P'));
    submit(dom, '   ');
    await tick();
    expect(calls).toEqual([]);
  });

  test('delete sends DELETE for that comment, id encoded, page named, through csrfFetch (#727)', async () => {
    const { dom, calls } = openPage(await render('P', 'abc/123', [comment({ id: '7/x' })]));
    (dom.window.document.querySelector('.comment-delete-btn') as HTMLElement).click();
    await tick();
    expect(calls[0]).toMatchObject({ url: '/api/comments/abc%2F123/7%2Fx?page=P', method: 'DELETE', via: 'csrfFetch' });
    expect(calls[1]).toMatchObject({ url: '/api/comments/abc%2F123/html?page=P', method: 'GET' });
  });

  test('a click on a child of the delete button deletes that comment', async () => {
    const html = (await render('P', 'abc-123', [comment({ id: 'c5' })])).replace('>Delete</button>', '><span class="inner">Delete</span></button>');
    const { dom, calls } = openPage(html);
    (dom.window.document.querySelector('.inner') as HTMLElement).click();
    await tick();
    expect(calls[0]).toMatchObject({ url: '/api/comments/abc-123/c5?page=P', method: 'DELETE' });
  });

  test('delete does nothing when the reader declines the confirmation', async () => {
    const { dom, calls } = openPage(await render('P', 'abc-123', [comment()]));
    (dom.window as unknown as { confirm: () => boolean }).confirm = () => false;
    (dom.window.document.querySelector('.comment-delete-btn') as HTMLElement).click();
    await tick();
    expect(calls).toEqual([]);
  });

  test('a delete-only reader\'s button works', async () => {
    const { dom, calls } = openPage(await render('P', 'abc-123', [comment()], false));
    (dom.window.document.querySelector('.comment-delete-btn') as HTMLElement).click();
    await tick();
    expect(calls[0]).toMatchObject({ url: '/api/comments/abc-123/cmt-1?page=P', method: 'DELETE', via: 'csrfFetch' });
  });

  test('a swapped list still deletes, because the listener is on the host', async () => {
    const { dom, calls } = openPage(await render('P', 'abc-123', [comment()]));
    submit(dom, 'hello');
    await tick();
    await tick();
    const host = dom.window.document.getElementById('comment-list-host') as HTMLElement;
    expect(host.innerHTML).toBe('<p>fresh list</p>');
    host.innerHTML = '<button class="comment-delete-btn" data-comment-id="n2">Delete</button>';
    calls.length = 0;
    (host.querySelector('button') as HTMLElement).click();
    await tick();
    expect(calls[0]).toMatchObject({ url: '/api/comments/abc-123/n2?page=P', method: 'DELETE' });
  });

  test('a failed add alerts with the server\'s message and does not refresh the list', async () => {
    const { dom, calls } = openPage(await render('P'), { POST: { success: false, error: 'Not allowed' } });
    submit(dom, 'hello');
    await tick();
    expect((dom.window as unknown as { alert: { mock: { calls: unknown[][] } } }).alert.mock.calls[0][0]).toBe('Not allowed');
    expect(calls).toHaveLength(1);
  });

  test('a host with no page name does nothing: no request goes to /api/comments/undefined', async () => {
    const html = (await render('P', 'abc-123', [comment()])).replace(/ data-page-name="[^"]*"/, '');
    const { dom, calls } = openPage(html);
    submit(dom, 'hello');
    (dom.window.document.querySelector('.comment-delete-btn') as HTMLElement).click();
    await tick();
    expect(calls).toEqual([]);
  });

  test('a host with no uuid does nothing', async () => {
    const html = (await render('P', 'abc-123', [comment()])).replace(/ data-page-uuid="[^"]*"/, '');
    const { dom, calls } = openPage(html);
    submit(dom, 'hello');
    (dom.window.document.querySelector('.comment-delete-btn') as HTMLElement).click();
    await tick();
    expect(calls).toEqual([]);
  });

  test('a page with no host runs without error and sends nothing', () => {
    const { calls } = openPage('<p>No comments here.</p>');
    expect(calls).toEqual([]);
  });

  test('the form is the one inside section.page-comments; a second form is not bound to the first host', async () => {
    const other = '<form class="comment-form"><textarea class="comment-input" name="content"></textarea></form>';
    const { dom, calls } = openPage(await render('P') + other);
    submit(dom, 'stray', 1);
    await tick();
    expect(calls).toEqual([]);
    submit(dom, 'real', 0);
    await tick();
    expect(calls[0]).toMatchObject({ method: 'POST' });
  });

  test('a form outside the plugin section is not bound', async () => {
    const stray = '<form class="comment-form"><textarea class="comment-input" name="content"></textarea></form>';
    const { dom, calls } = openPage(stray + await render('P'));
    submit(dom, 'stray', 0);
    await tick();
    expect(calls).toEqual([]);
  });

  test('running the file twice binds once', async () => {
    const { dom, calls } = openPage(await render('P'));
    dom.window.eval(SCRIPT);
    submit(dom, 'hello');
    await tick();
    expect(calls.filter(c => c.method === 'POST')).toHaveLength(1);
  });
});
