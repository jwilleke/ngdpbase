/**
 * #2991: GET /robots.txt route.
 *
 * Driven through a real session and CSRF stack (the pair #2993 fixed), so the
 * no-Set-Cookie assertion keeps that fix covered for this route.
 */
import { describe, test, expect } from 'vitest';
import express from 'express';
import session from 'express-session';
import request from 'supertest';
import WikiRoutes from '../WikiRoutes';
import { csrfMiddleware } from '../../middleware/csrf.js';

function makeApp(opts: { seo?: boolean; baseUrl?: string; signal?: string; throws?: boolean } = {}) {
  const configManager = {
    getProperty: (key: string, def: unknown) => {
      if (opts.throws) throw new Error('config unavailable');
      if (key === 'ngdpbase.seo.enabled') return opts.seo ?? false;
      if (key === 'ngdpbase.seo.robots.content-signal') return opts.signal ?? def;
      return def;
    },
    getBaseURL: () => opts.baseUrl ?? 'https://x.test'
  };
  const routes = Object.create(WikiRoutes.prototype);
  routes.engine = { getManager: (n: string) => (n === 'ConfigurationManager' ? configManager : null) };

  const app = express();
  // Production serves over https, so the session cookie is secure; the requests below say so
  // through the proxy header (the pattern WikiRoutes.rss.test.ts uses). A secure cookie that
  // could not be sent would make the no-Set-Cookie assertion pass for the wrong reason, so the
  // control test below proves this stack does send one.
  app.set('trust proxy', 1);
  app.use(session({
    secret: 'test-secret-2991',
    resave: false,
    saveUninitialized: false,
    proxy: true,
    cookie: { secure: true, httpOnly: true, sameSite: 'lax' }
  }));
  app.use(csrfMiddleware);
  app.get('/robots.txt', (req, res) => (routes as WikiRoutes).robotsTxt(req, res));
  app.get('/control-session', (req, res) => {
    req.session.touched = true;
    res.send('ok');
  });
  return app;
}

describe('GET /robots.txt', () => {
  test('answers Disallow: / as text/plain when ngdpbase.seo.enabled is off (the default)', async () => {
    const res = await request(makeApp({ seo: false })).get('/robots.txt');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/plain; charset=utf-8/);
    expect(res.text).toBe('User-agent: *\nDisallow: /\n');
  });

  test('answers the public rules and the Sitemap line when enabled with a public base URL', async () => {
    const res = await request(makeApp({ seo: true, baseUrl: 'https://wiki.example.com' })).get('/robots.txt');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/plain; charset=utf-8/);
    expect(res.text).toContain('Disallow: /edit/\n');
    expect(res.text).not.toContain('Disallow: /\n');
    expect(res.text).toContain('Sitemap: https://wiki.example.com/sitemap.xml\n');
  });

  test('omits the Sitemap line when enabled with the localhost default base URL', async () => {
    const res = await request(makeApp({ seo: true, baseUrl: 'http://localhost:3000' })).get('/robots.txt');
    expect(res.text).not.toMatch(/Sitemap:/);
  });

  test('writes the configured Content-Signal and no other', async () => {
    const withSignal = await request(makeApp({ seo: true, signal: 'search=yes,ai-train=no' })).get('/robots.txt');
    expect(withSignal.text).toContain('Content-Signal: search=yes,ai-train=no\n');
    const without = await request(makeApp({ seo: true })).get('/robots.txt');
    expect(without.text).not.toMatch(/Content-Signal/);
  });

  test('sets no cookie, enabled or not (#2993)', async () => {
    for (const seo of [false, true]) {
      const res = await request(makeApp({ seo })).get('/robots.txt').set('X-Forwarded-Proto', 'https');
      expect(res.headers['set-cookie'], `seo=${seo}`).toBeUndefined();
    }
  });

  test('control: this stack does send a session cookie once a route starts a session', async () => {
    const res = await request(makeApp()).get('/control-session').set('X-Forwarded-Proto', 'https');
    expect(res.headers['set-cookie']?.[0]).toMatch(/^connect\.sid=.*Secure/);
  });

  test('answers 500 rather than a permissive body when the configuration cannot be read', async () => {
    const res = await request(makeApp({ throws: true })).get('/robots.txt');
    expect(res.status).toBe(500);
    expect(res.text).not.toMatch(/Disallow|Allow/);
  });
});
