---
name: AppHealthPlugin
description: "Deterministic app-health audit — lists orphan pages, orphan files, broken/undefined links, stale pages, and admin page-file compliance"
dateModified: '2026-10-11'
category: plugins
code: src/plugins/AppHealthPlugin.ts
---

# AppHealthPlugin

`AppHealthPlugin` renders a deterministic __app-health audit__ on any page. It surfaces data-quality issues that accumulate silently on a large instance, using only data the platform already has — no LLM, no new index.

## Overview

Five pure graph/text checks, composed from existing sources (`PageManager.getAllPages()`, the page link graph, `PageManager.getRecentChanges()`, `AttachmentManager.orphanFilesFor()`, and `PageManager.checkPageCompliance()`):

- __Orphan pages__ — existing pages with no inbound page-link from any other page.
- __Broken / undefined links__ — page titles that are linked to but do not exist (red-links / missing-entity). Same computation as `UndefinedPagesPlugin`; rendered as create-links.
- __Stale pages__ — existing pages not modified within `staleDays`.
- __Orphan files__ ([#3319](https://github.com/jwilleke/ngdpbase/issues/3319)) — files the viewer may read that no page they may open links to. Shown in its own section, each entry marked "File", linking to the file. A file is linked when a page names it in an `Image` or `ATTACH` reference, links its `/attachments/<id>` URL, embeds it, or links it by name as `[name]` or `[text|name]` when the page renders that as a link to the file ([#3364](https://github.com/jwilleke/ngdpbase/issues/3364); a page of the same name wins, a rename does not rewrite these links; `[text](name)` and `![alt](name)` are plain relative links, not file links); a name only in prose does not count. A file linking only to itself is still an orphan. A file whose record names a page the viewer may not open is left off the list (that page may link it, and is never named). The shared pool and the viewer's own vaults are covered; files kept as page records (`ngdpbase.files.storage=records`, off by default) are not attachments and are not covered. Where the viewer may delete a file a Delete button asks the same link warning as everywhere else and then sends the normal file delete; listing deletes nothing. The list is computed on each render from `AttachmentManager.orphanFilesFor`, which reads each page once.
- __Page file compliance__ ([#1494](https://github.com/jwilleke/ngdpbase/issues/1494)) — admin-only (`admin-system`); non-admins see neither the check nor the action. Report-only scan reusing `src/utils/pageCompliance.ts` (shared with `scripts/check-metadata-compliance.ts`) to flag missing or unparseable frontmatter, missing required fields (`title`, `uuid`, `system-category`), deprecated `category`, invalid or duplicate `uuid`, filenames not matching `{uuid}.md`, and JSPWiki/non-NCM body syntax. The number of `user-keywords` and the case of `system-category` (`General`) are not flagged. Private pages are listed only to their owner and converted only in the owner's session. Convertible rows get a checkbox, __Select all__, and __Convert to NCM__, which previews per-page fixes in a native `<dialog>` before applying through `PageManager.convertPageToNcm` + `completeNcmConversion` (with image localization off in bulk) and `PageManager.savePage` (one new version per page, audited).

Section headers always show the __true total__; the per-section list is capped at `max` with an "… and N more" line so a large result set never hides the count.

## Usage

### Basic

```wiki
[{AppHealthPlugin}]
```

All four checks (orphans, broken, stale at 365 days, files), `sections` format.

### One-line summary

```wiki
[{AppHealthPlugin format='count'}]
```

Renders e.g. `Orphans: 1405 · Orphan files: 12 · Broken links: 18806 · Stale: 0`.

### Specific checks / tuned threshold

```wiki
[{AppHealthPlugin checks='orphans,broken'}]
[{AppHealthPlugin checks='stale' staleDays='30'}]
```

### Filtering and caps

```wiki
[{AppHealthPlugin exclude='^(Main|LeftMenu)$' max='100'}]
```

## Parameters

| Parameter | Default | Description |
|---|---|---|
| `checks` | `orphans,broken,stale,files,compliance` | CSV subset of the five checks to run (`compliance` is shown only to `admin-system`) |
| `staleDays` | `365` | Age threshold (days) for the stale check; `0` disables it |
| `max` | `50` | Per-section render cap (`0` = unlimited); the header still shows the true total |
| `include` | — | Regex; only report page names matching it |
| `exclude` | — | Regex; drop page names matching it |
| `format` | `sections` | `sections` (grouped lists) or `count` (one-line summary) |

## Notes

- __`staleDays` is threshold-sensitive.__ On instances whose corpus was recently re-stamped by a migration, every page's `lastModified` may be within the last year, so the default `staleDays=365` legitimately reports `0`. Lower the threshold (e.g. `staleDays=30`) for a meaningful stale view on such instances.
- The stale check requests an explicit large limit from `getRecentChanges` — its default limit is 50 and `includeAll` only widens the privacy filter, not the count, so without the explicit limit the check would only ever see the 50 freshest pages.
- All checks are scan-on-demand. No sidecar index is written or maintained, so there is no consistency state to drift.

## Page Caching

The report (stale pages are measured against the current time) drifts with time rather than with a write, so the plugin depends on the clock topic (`CLOCK_TOPIC`): a page that shows it stays in the page cache and is re-rendered at most once a minute. Data it reads from managers is tracked as well, so a write to that data re-renders the page at once. See [caching-developer-guide.md](../guides/caching-developer-guide.md).

## Related

- `UndefinedPagesPlugin` — the broken/undefined-link list as a standalone plugin.
- `ReferringPagesPlugin` — inbound links for a single page (the inverse of the orphan check).
- Issue #730 — the feature this plugin implements.
