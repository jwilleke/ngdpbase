# robots.txt

ngdpbase serves `GET /robots.txt` (#2991). It always answers, and what it says follows `ngdpbase.seo.enabled`.

## What it serves

| `ngdpbase.seo.enabled`    | Response                                                                                                                              |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `false` (default)         | `200 text/plain`, `User-agent: *` and `Disallow: /`. A private or intranet install tells well-behaved crawlers to stay out.           |
| `true`                    | `200 text/plain`, `User-agent: *` and the `Disallow:` rules below. `Sitemap:` and `Content-Signal:` lines are added as described below. |
| configuration unreadable  | `500`. Crawlers treat a 5xx robots.txt as "do not crawl yet", so a fault never turns into "crawl everything".                        |

The default answers `Disallow: /` rather than `404` because a 404 means "no rules, crawl everything", which is the wrong message from an install that is meant to be closed. `/sitemap.xml` still returns 404 when SEO is off.

The response sets no cookie (#2993), so a crawler never receives a `connect.sid` from `/robots.txt`.

## Rules when SEO is on

```text
User-agent: *
Disallow: /admin
Disallow: /api/
Disallow: /auth/
Disallow: /delete/
Disallow: /diff/
Disallow: /edit/
Disallow: /history/
Disallow: /login
Disallow: /logout
Disallow: /share/

Sitemap: https://wiki.example.com/sitemap.xml
```

- Pages are served at `/view/<name>`, so a page named "Edit" or "History-of-Rome" is never matched by a prefix rule. The routes that take a page name (`/edit/`, `/history/`, `/diff/`, `/delete/`) end in a slash so a rule reaches the route and what is under it, nothing else.
- `/admin`, `/login` and `/logout` have no trailing slash because the bare path is itself a route.
- `/attachments` is not listed. Page images and banners are served there and should be indexable; the read check still protects private attachments.
- `/profile` is not listed. Whether profiles are public differs per site and is decided with the per-site SEO settings in #2994.
- `/share/*` also carries `X-Robots-Tag: noindex` (see [sharing](sharing.md)).

The rules live in `ROBOTS_DISALLOW_PATHS` in `src/utils/buildRobotsTxt.ts`.

## Optional lines

- `Sitemap:` is written only when `ngdpbase.application.base-url` is an absolute `http(s)` URL whose host is not loopback. The shipped default `http://localhost:3000` counts as "not set", the same as for the sitemap and OpenGraph tags.
- `Content-Signal:` is written only when `ngdpbase.seo.robots.content-signal` is set, for example `search=yes,ai-train=no`. It is empty by default. A value that is not comma-separated `name=yes|no` pairs is ignored, so a configuration value cannot add a rule line.

## Cloudflare's managed robots.txt

A site behind Cloudflare may have Cloudflare's managed robots.txt switched on (the AI-crawler settings under Security, Bots). That is applied at the edge, so what a crawler fetches can differ from what ngdpbase serves:

- Cloudflare's block is a set of comment lines naming content signals (`search`, `ai-input`, `ai-train`) and, depending on its settings, `Disallow:` lines for AI crawlers. On grandpaoffuture.com (2026-12-23), before ngdpbase had a `/robots.txt`, the response was only that comment block: no `User-agent:`, `Allow:`, `Disallow:` or `Sitemap:` line.
- Cloudflare is expected to place its block ahead of the origin's file when the origin serves one. This guide was written without being able to reach Cloudflare's documentation, so confirm on the live site rather than rely on that sentence.
- Because the file is composed at the edge, check what crawlers see, not what the origin sends:

```bash
curl -s https://wiki.example.com/robots.txt
```

Compare it with the origin through the tunnel or an internal address. Our `User-agent: *` group and `Sitemap:` line should appear in the public response. If they do not, the managed robots.txt is replacing the file: turn it off in Cloudflare, or copy these rules into Cloudflare's own settings.

- To publish content signals once, use either `ngdpbase.seo.robots.content-signal` or Cloudflare's managed setting, not both, so the two do not disagree.
