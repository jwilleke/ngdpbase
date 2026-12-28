---
name: SEO and discoverability guide
description: How a site turns on and tunes SEO and discoverability for operators - the one switch, the sitemap and its guards, the RSS feed, link-preview tags, how to keep profiles or other pages out, the Cloudflare settings that matter, and what is planned but not built
dateModified: 2026-12-23
category: guides
relatedModules: [ConfigurationManager, PageManager, PolicyDecisionPoint, WikiRoutes]
---

# SEO and discoverability guide

How a site tells search engines, feed readers and chat apps what it has, and how an operator keeps pages out of that. Every setting, route and file named here was checked against the code on master (5e70e89e8, 2026-12-23). What is not on master is marked __planned__ and is not available.

## The one switch

`ngdpbase.seo.enabled` (ships `false`) is the master switch. While it is `false` a site exposes nothing extra: `/sitemap.xml`, `/sitemap-<n>.xml` and the RSS feed answer 404, and page views carry no OpenGraph or Twitter tags. It is read on each request, so changing it needs no restart.

There are no per-feature overrides, by decision ([#2994](https://github.com/jwilleke/ngdpbase/issues/2994), [#2260](https://github.com/jwilleke/ngdpbase/issues/2260)): a site that turns SEO on gets the sitemap, the feed and the link-preview tags together. Narrowing is done with page visibility, below.

Set `ngdpbase.application.base-url` to the real public address, with `https://`. Sitemap entries, feed links and `og:url` must be absolute. A base URL that does not start with `http://` or `https://` produces an empty sitemap and no `og:url`. The shipped value is `http://localhost:3000`, which works for a trial but advertises localhost addresses to anyone who reads the sitemap.

## What each setting turns on

| Feature | Route or output | Gate | State |
| --- | --- | --- | --- |
| Sitemap | `/sitemap.xml` (and `/sitemap-<n>.xml` past 50,000 pages) | `ngdpbase.seo.enabled` | On master |
| OpenGraph and Twitter tags | `<meta>` tags in every public page view | `ngdpbase.seo.enabled` | On master |
| RSS feed | `/rss.xml`, or `/<ngdpbase.rss.file-name>` | `ngdpbase.seo.enabled` and `ngdpbase.rss.generate` | On master |
| `robots.txt` | `/robots.txt` | always answers; the content follows `ngdpbase.seo.enabled` | On master ([#2991](https://github.com/jwilleke/ngdpbase/issues/2991)) |
| `llms.txt` | `/llms.txt` | `ngdpbase.seo.enabled` | On master ([#2992](https://github.com/jwilleke/ngdpbase/issues/2992)) |
| Bare Markdown for pages | n/a | n/a | Planned (deferred from [#2992](https://github.com/jwilleke/ngdpbase/issues/2992)) |
| Per-site excluded categories | a configured list of `system-category` values | n/a | Planned ([#2260](https://github.com/jwilleke/ngdpbase/issues/2260)) |

JSON-LD structured data is not part of this switch: it ships on every page view.

## Sitemap

`/sitemap.xml` lists the pages an anonymous visitor may read ([#885](https://github.com/jwilleke/ngdpbase/issues/885)). It answers 404 when SEO is off, so a private install does not say whether the feature exists.

How a page gets in:

1. Instance-wide checks come first (the two guards below). If either fails, the sitemap is valid and empty.
2. The page index gives candidates. A page is a candidate only when it is in the ordinary page store, is not marked `private: true`, and has no audience in the index. Private vault pages never appear.
3. A second pass reads each candidate's real frontmatter, because the index copy of `audience` is written on save and can be stale. A page with `private: true`, any non-empty `audience`, or a `system-category` that policy leaves out is dropped.
4. The second pass fails closed: a page whose frontmatter cannot be read is left out, never listed.

Pages in the `system`, `documentation` and `addon` categories are left out, because policy reserves them to `pushed-pages-edit` ([#2255](https://github.com/jwilleke/ngdpbase/issues/2255)). A site cannot yet edit that list directly: that is [#2260](https://github.com/jwilleke/ngdpbase/issues/2260), planned. What a site can do today is deny anonymous `page-read` on a category (see "Keeping pages out" below), and the sitemap then drops that category too.

The two guards, both in the route code ([`_anonymousReadIsGloballyAllowed`](https://github.com/jwilleke/ngdpbase/blob/84ef2d9d7/src/routes/WikiRoutes.ts#L2922)):

- __Guard 1.__ If any access policy has a `page` resource pattern other than `*`, the whole sitemap is empty and the log carries a `[sitemap]` warning. A page-scoped pattern makes one instance-wide answer unsound, so the code serves nothing rather than guess.
- __Guard 2.__ If no policy lets anonymous read pages, or a policy denies anonymous `page-read` in a way that is not limited to system-categories, the sitemap is empty. A deny that names only system-categories does not empty it: those categories are left out one by one.

An empty sitemap with SEO on almost always means one of these. Look for the `[sitemap]` warning in the log first.

The default FileSystemProvider works: pages are listed through its page info when there is no page index ([#2285](https://github.com/jwilleke/ngdpbase/issues/2285)).

## Link previews

With SEO on, each page view carries `og:type`, `og:title`, `og:site_name`, `og:url`, `og:description`, `og:image`, `article:modified_time`, `article:author` and `twitter:card` tags, each where the page has the data (`twitter:card` is `summary_large_image` when the page has an image, else `summary`) ([#886](https://github.com/jwilleke/ngdpbase/issues/886)). The description is the page's `description` frontmatter, or an excerpt of the text. The image is the first image on the page, made absolute with the base URL. A private page gets no tags.

## RSS feed

With SEO on and `ngdpbase.rss.generate` on (the shipped value), `/rss.xml` serves the 20 newest public pages, each with title, link and date and no body text ([#2995](https://github.com/jwilleke/ngdpbase/issues/2995)). It uses the sitemap's selection and guards, and is always built as an anonymous visitor, so every requester gets the same XML.

| Key | Effect |
| --- | --- |
| `ngdpbase.rss.generate` | `false` makes the feed answer 404. Read on each request. |
| `ngdpbase.rss.file-name` | The path, `rss.xml` by default. A name that is not letters, digits, dots, hyphens and underscores, starting with a letter or digit, falls back to `rss.xml`. Read once at startup, so changing it needs a restart. |
| `ngdpbase.rss.interval` | Seconds the built feed is kept before it is rebuilt. `0` rebuilds on every request. |
| `ngdpbase.rss.channel-title`, `ngdpbase.rss.channel-description` | The feed's title and description. |

## Keeping pages out

Leaving a page out of the sitemap does not stop anyone reading it. Visibility is the policy; the sitemap only follows it.

- __Profiles.__ `ngdpbase.user-profile` in Admin → Configuration is `anonymous` (shipped) or `private`. With `private`, only signed-in users read `Profile:` pages, and the sitemap and feed leave them out. It applies on the next request, with no restart and no edit to any page ([#2996](https://github.com/jwilleke/ngdpbase/issues/2996), [access-policies.md](../access-policies.md#profile-pages-ngdpbaseuser-profile)). A site that wants profiles public leaves it at `anonymous`, and they are then listed.
- __One page.__ `private: true` or a non-empty `audience` in the page's frontmatter. The sitemap, feed and link-preview tags all skip it.
- __A whole category.__ Add a deny of `page-read` and `asset-read` for the `anonymous` role on that `system-category` to `ngdpbase.access.policies`, as the example in [access-policies.md](../access-policies.md#profile-pages-ngdpbaseuser-profile) shows. Do not use a page-scoped resource for this: it trips Guard 1 and empties the sitemap.

Planned, not available: a user making their own profile page private ([#3004](https://github.com/jwilleke/ngdpbase/issues/3004)), and a per-site list of excluded categories read by every discovery feature ([#2260](https://github.com/jwilleke/ngdpbase/issues/2260)).

## robots.txt

`/robots.txt` always answers and never sets a cookie ([#2991](https://github.com/jwilleke/ngdpbase/issues/2991), full reference in [robots-txt.md](../robots-txt.md)). With `ngdpbase.seo.enabled` off it serves `Disallow: /`, so a private install tells well-behaved crawlers to stay out. With it on it serves `User-agent: *`, a fixed list of `Disallow:` lines for the admin, API, sign-in, edit, history, diff, delete and share routes, and a `Sitemap:` line. The `Sitemap:` line appears only when `ngdpbase.application.base-url` is an absolute `http(s)` address that is not localhost. A configuration fault answers 500, which crawlers read as "do not crawl yet".

It lists no `Disallow:` line for hidden page categories or profiles: that would advertise the paths, and a signed-in-only page already refuses an anonymous crawler. Hiding a page from the sitemap does not hide it from crawlers that find the link elsewhere; page visibility does.

`ngdpbase.seo.robots.content-signal` (empty by default) adds one `Content-Signal:` line when set to comma-separated `name=yes|no` pairs, for example `search=yes,ai-train=no`. A value in any other shape is ignored.

## llms.txt

`GET /llms.txt` (`WikiRoutes.llmsTxt`, `src/routes/WikiRoutes.ts`; [#2992](https://github.com/jwilleke/ngdpbase/issues/2992)) answers `200` with `text/markdown; charset=utf-8`: a Markdown index with the site name, a one-line description and one link per public page, built by `src/utils/buildLlmsTxt.ts`. It uses the same switch and the same page selection as the sitemap (`selectVerifiedPublicEntries`), so private, restricted and audience pages never appear, and it sets no cookie. When `ngdpbase.application.base-url` is a public address it adds an Indexes section linking the sitemap and, when the feed is served, the RSS feed. It answers 404 when `ngdpbase.seo.enabled` is false. Bare Markdown for pages was deferred from #2992 and is still planned; `/llms.txt` does not serve a page's own Markdown.

## Sessions on discovery requests

An anonymous GET, HEAD or OPTIONS request that carries no session cookie gets no session and no `connect.sid` cookie, so crawlers and probes no longer create a session file each ([#2993](https://github.com/jwilleke/ngdpbase/issues/2993)). A page with a form (sign-in, for one) still starts a session when it is rendered. Session files created before the change expire on their own after 24 hours.

## Cloudflare

These are settings in the Cloudflare dashboard, not in the application, and the application cannot check them.

- Turn on __Always Use HTTPS__, so the sitemap, feed and `og:url` addresses all resolve to one scheme.
- Leave Cloudflare's managed `robots.txt` off, so it does not prepend to or replace the application's file. If it stays on, publish content signals in one place only: either `ngdpbase.seo.robots.content-signal` or Cloudflare, not both. [robots-txt.md](../robots-txt.md) has the check to run against the public address.
- Bot and AI-crawler rules (for example for `MJ12bot`, a spoofed `Firefox/160` agent, or `Go-http-client`) are Cloudflare firewall rules. The application does not block by agent.
- Content Signals (`Content-Signal:` lines) can come from Cloudflare or from the application setting above, and only matter if the site has configured them.
- Cloudflare cannot remove a URL from the application's `/sitemap.xml`. To drop a page from the sitemap, change its visibility as above.

## Checking a site

With SEO on and the base URL set, from any machine:

- `curl -s https://<site>/sitemap.xml` lists page URLs, and none of them is a private or audience-restricted page.
- `curl -s https://<site>/rss.xml` returns an `<rss>` document with up to 20 items.
- `curl -s https://<site>/robots.txt` shows the `User-agent: *` group and, with SEO on and a real base URL, a `Sitemap:` line. If either is missing at the public address, check Cloudflare's managed `robots.txt`.
- `curl -s https://<site>/view/<a public page> | grep 'property="og:'` shows the tags.
- With `ngdpbase.seo.enabled` false, the first two answer 404.
- An empty sitemap with SEO on: check the log for `[sitemap]` and the two guards above.

## Known gaps

- Bare Markdown for pages is not served (see [llms.txt](#llmstxt)).
- The excluded-category list is fixed by policy until [#2260](https://github.com/jwilleke/ngdpbase/issues/2260) lands.
- The feed lists the 20 newest pages only and carries no page text.
