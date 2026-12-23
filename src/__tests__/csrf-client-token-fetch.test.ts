/**
 * #2993: a page sent to a visitor with no session cookie has an empty csrf meta tag. csrfFetch asks
 * GET /csrf-token for a token the first time a write goes out with none, then reuses it.
 */
import { readFileSync } from 'fs';
import path from 'path';
import vm from 'vm';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = readFileSync(path.resolve(__dirname, '../../public/js/csrf.js'), 'utf-8');

interface Page { csrfFetch: (input: string, init?: RequestInit) => Promise<Response>; metaContent: () => string }

function load(metaToken: string, fetchImpl: (url: string, init?: RequestInit) => Promise<Response>): Page {
  const meta = { content: metaToken, getAttribute: () => meta.content, setAttribute: (_n: string, v: string) => { meta.content = v; } };
  const win: Record<string, unknown> = {};
  vm.runInNewContext(SOURCE, { window: win, document: { querySelector: () => meta }, fetch: fetchImpl, Headers, Promise });
  return { csrfFetch: win.csrfFetch as Page['csrfFetch'], metaContent: () => meta.content };
}

const json = (body: unknown): Response => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });

describe('#2993 csrfFetch with no token on the page', () => {
  it('asks /csrf-token before the first write and sends the token it got', async () => {
    const calls: Array<{ url: string; token: string | null }> = [];
    const page = load('', async (url, init) => {
      calls.push({ url, token: new Headers(init?.headers).get('X-CSRF-Token') });
      return url === '/csrf-token' ? json({ token: 'tok-1' }) : json({ ok: true });
    });
    await page.csrfFetch('/api/comments/x', { method: 'POST' });
    expect(calls.map((c) => c.url)).toEqual(['/csrf-token', '/api/comments/x']);
    expect(calls[1].token).toBe('tok-1');
    expect(page.metaContent()).toBe('tok-1');
  });

  it('asks only once for a second write', async () => {
    const urls: string[] = [];
    const page = load('', async (url) => { urls.push(url); return url === '/csrf-token' ? json({ token: 'tok-1' }) : json({}); });
    await page.csrfFetch('/a', { method: 'POST' });
    await page.csrfFetch('/b', { method: 'DELETE' });
    expect(urls.filter((u) => u === '/csrf-token')).toHaveLength(1);
  });

  it('does not ask when the page already has a token', async () => {
    const urls: string[] = [];
    const page = load('on-page', async (url) => { urls.push(url); return json({}); });
    await page.csrfFetch('/a', { method: 'POST' });
    expect(urls).toEqual(['/a']);
  });

  it('does not ask for a GET', async () => {
    const urls: string[] = [];
    const page = load('', async (url) => { urls.push(url); return json({}); });
    await page.csrfFetch('/a');
    expect(urls).toEqual(['/a']);
  });

  it('still sends the write when the token request fails, so the server answers it', async () => {
    const urls: string[] = [];
    const page = load('', async (url) => { urls.push(url); if (url === '/csrf-token') throw new Error('offline'); return json({}); });
    await page.csrfFetch('/a', { method: 'POST' });
    expect(urls).toEqual(['/csrf-token', '/a']);
  });
});
