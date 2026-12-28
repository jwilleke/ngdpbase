---
name: FootnotesPlugin
description: Renders footnote definitions from sidecar storage (FootnoteManager) with a CRUD UI for authorised users
dateModified: '2026-11-22'
category: plugins
code: src/plugins/FootnotesPlugin.ts
relatedModules:
  - FootnoteManager
---

# FootnotesPlugin

Renders the footnote definitions for the current page from sidecar storage. Falls back to scanning the page body for legacy pages that haven't been migrated to the sidecar.

## Storage

- Sidecar: `${SLOW_STORAGE}/footnotes/{pageUuid}.json` for a public page; a vault page's are in its vault, sealed when it is ([FootnoteManager](../managers/FootnoteManager.md), [#1839](https://github.com/jwilleke/ngdpbase/issues/1839))
- Managed by: `FootnoteManager`
- Moving definitions out of a page body: Convert to NCM, ingest and import, through `FootnoteManager.transferFromContent` (#1125)
- Tracking: #553, #557

## Usage

```wiki
[{FootnotesPlugin}]
[{FootnotesPlugin noheader='true'}]
```

## Parameters

| Parameter | Default | Description |
|---|---|---|
| `noheader` | `false` | Suppress the "Footnotes" heading |

## Links

A footnote's link becomes a link (`href`, opening in a new tab) only when it is an http or https address (`safeSourceUrl`, [#2454](https://github.com/jwilleke/ngdpbase/issues/2454)). Any other stored value, such as a `javascript:`, `data:` or `file:` address or text that is not an address, shows as plain text with no link, so a value saved before the rule, imported or restored never becomes one. The Edit button still carries the stored value, so an editor can correct it, and saving it again is refused unless it is http or https. The older list read from the page body (the legacy fallback below) follows the same rule: only http and https addresses become links, and anything else, a `javascript:` address included, shows as plain text. A footnote that points at a shared source shows the source's title and link while the source exists ([#2454](https://github.com/jwilleke/ngdpbase/issues/2454), `FootnoteManager.getFootnotes`), and its own stored copy otherwise.

The render declares `FOOTNOTE_DATA_TOPIC` (`context.dependsOn`) before it reads, so a cached page shows an edited footnote on its next view with no restart.

## Add, edit and delete

For a reader who may add footnotes, the plugin writes the page's uuid and name as `data-page-uuid` and `data-footnote-page` on `#footnote-list-host`, then the add form, then loads the static `/js/footnotes-crud.js`. No inline script is written ([#1733](https://github.com/jwilleke/ngdpbase/issues/1733)). The file sends every request through `csrfFetch` and names the page in each, and does nothing if the host or either attribute is missing.

## Legacy Body Parsing

For pages not yet migrated to sidecar storage, the plugin recognises three legacy syntaxes from page body:

- `[^id]: text` — markdown footnote definition
- `* [^N] - text` — bullet-style numeric footnote
- `* [#N] - text` — JSPWiki-style numeric footnote

Once migrated, the sidecar is authoritative.

## See Also

- [FootnoteManager](../managers/FootnoteManager.md)
