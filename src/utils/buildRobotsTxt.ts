/**
 * buildRobotsTxt: the body of GET /robots.txt (#2991).
 *
 * Pure functions. The route reads the configuration and sets the headers; this
 * turns the three inputs (is SEO on, the base URL, an optional Content-Signal)
 * into text, so both settings of `ngdpbase.seo.enabled` are unit-tested.
 */

/**
 * Paths a crawler is told to stay out of when SEO is on. Each is matched as a
 * prefix by crawlers.
 *
 * Routes that take a page name (`/edit/:page`, `/history/:page`, `/diff/:page`,
 * `/delete/:page`) end in a slash, as do `/api/`, `/auth/` and `/share/`, so a
 * rule only ever matches the route and what is under it. Pages themselves are
 * served at `/view/<name>`, so a page named "Edit" or "History-of-Rome" is
 * never caught by a prefix rule.
 *
 * `/admin`, `/login` and `/logout` have no trailing slash because the bare
 * path is itself a route (`/admin` dashboard, `/login` form, `/logout`).
 * Nothing public starts with those letters.
 *
 * Deliberately absent:
 * - `/attachments`: page images and banners are served there, and the read
 *   check still protects private attachments.
 * - `/profile`: whether profiles are public differs per site, decided in #2994.
 */
export const ROBOTS_DISALLOW_PATHS: readonly string[] = [
  '/admin',
  '/api/',
  '/auth/',
  '/delete/',
  '/diff/',
  '/edit/',
  '/history/',
  '/login',
  '/logout',
  '/request-link/',
  '/share/'
];

/** What a robots.txt is built from. */
export interface RobotsOptions {
  /** `ngdpbase.seo.enabled`. Off means "keep out". */
  seoEnabled: boolean;
  /** `ngdpbase.application.base-url`. A `Sitemap:` line is written only when this is a public URL. */
  baseUrl?: string;
  /** `ngdpbase.seo.robots.content-signal`, a value like `search=yes,ai-train=no`. Written only when valid. */
  contentSignal?: unknown;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);

/**
 * True for an absolute http(s) URL whose host is not loopback. Same intent as
 * the sitemap and OpenGraph rule (the default `http://localhost:3000` is "not
 * set"): a `Sitemap:` line crawlers cannot reach is worse than none.
 */
export function isPublicBaseUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const host = new URL(trimmed).hostname.toLowerCase();
    return host !== '' && !LOOPBACK_HOSTS.has(host);
  } catch {
    return false;
  }
}

/**
 * A Content-Signal value (Cloudflare's content-signals syntax: comma-separated
 * `name=yes|no`), trimmed, or undefined. Anything else is dropped, so a
 * configuration value can never add a line, such as `Disallow:`, to the file.
 */
export function normalizeContentSignal(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return /^[a-z][a-z-]*=(yes|no)(\s*,\s*[a-z][a-z-]*=(yes|no))*$/i.test(trimmed) ? trimmed : undefined;
}

/**
 * The robots.txt body.
 *
 * SEO off (the shipped default): `Disallow: /`. A 404 would mean "no rules,
 * crawl everything"; this tells well-behaved crawlers a private or intranet
 * install is closed.
 */
export function buildRobotsTxt(options: RobotsOptions): string {
  if (!options.seoEnabled) return 'User-agent: *\nDisallow: /\n';

  const lines = ['User-agent: *'];
  const signal = normalizeContentSignal(options.contentSignal);
  if (signal) lines.push(`Content-Signal: ${signal}`);
  for (const path of ROBOTS_DISALLOW_PATHS) lines.push(`Disallow: ${path}`);

  if (isPublicBaseUrl(options.baseUrl)) {
    const base = (options.baseUrl as string).trim().replace(/\/+$/, '');
    lines.push('', `Sitemap: ${base}/sitemap.xml`);
  }
  return `${lines.join('\n')}\n`;
}
