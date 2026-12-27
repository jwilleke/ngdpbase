---
name: Plugin developer guide
description: How to write a page plugin, from [{PluginName}] markup and PluginContext to formatters, caching, viewer-scoped reads and tests
dateModified: 2026-12-26
category: guides
relatedModules: [PluginManager, CacheManager, MarkupParser]
---

# Plugin developer guide

A page plugin is the code behind a `[{PluginName param='value'}]` call in page markup. It runs while the page renders and returns the HTML that replaces the call. This guide is for anyone adding or changing a plugin in core (`src/plugins/`) or in an add-on. Each shipped plugin has its own reference in [docs/plugins/](../plugins/); this page covers what they share and points there rather than repeating it.

Code: [src/managers/PluginManager.ts](../../src/managers/PluginManager.ts) · [src/plugins/types.ts](../../src/plugins/types.ts) · [src/utils/pluginFormatters.ts](../../src/utils/pluginFormatters.ts) · [src/parsers/dom/handlers/DOMPluginHandler.ts](../../src/parsers/dom/handlers/DOMPluginHandler.ts) · [src/parsers/bodyPluginPairs.ts](../../src/parsers/bodyPluginPairs.ts)

## Standing rules

- __Formatters come from the context.__ Use `context.formatters`; do not import `src/utils/pluginFormatters.ts` by value. `import type` is the only import of that module a plugin may have ([#1820](https://github.com/jwilleke/ngdpbase/issues/1820)). `npm run lint:addons` fails on a value import from any file but `src/managers/PluginManager.ts`.
- __Every read carries the viewer.__ Pass `context.userContext` to manager reads that take a requester, and let the manager decide what that viewer may see. A parameter never widens access.
- __Escape what you interpolate.__ Text from pages, users or parameters goes through `context.formatters.escapeHtml` before it is put in HTML.
- __The page cache decides freshness.__ Fetch managers through `context.engine` so the render records them; declare anything else with `context.dependsOn(topic)`. See the [caching developer guide](caching-developer-guide.md).
- __Mutations live on routes, not in plugins.__ A plugin renders; forms, tokens and POST handling belong to a route that checks permission itself.

## Quick start

A plugin is an object with an `execute` method (`SimplePlugin`). This minimal example escapes its parameter and returns HTML:

```ts
import type { SimplePlugin, PluginContext, PluginParams } from './types.js';

const GreetingPlugin: SimplePlugin = {
  name: 'GreetingPlugin',
  description: 'Greets the name given in the who parameter',
  author: 'ngdpbase',
  version: '1.0.0',

  execute(context: PluginContext, params: PluginParams): string {
    const { escapeHtml } = context.formatters;
    const who = typeof params.who === 'string' && params.who.trim() !== '' ? params.who : 'there';
    return `<p class="greeting">Hello, ${escapeHtml(who)}!</p>`;
  }
};

export default GreetingPlugin;
```

Save it as `src/plugins/GreetingPlugin.ts`, run `npm run build`, and restart the server with `./server.sh restart`. The server loads core plugins from `./dist/src/plugins`, so a new file is picked up only after it is compiled. Then `[{Greeting who='Jim'}]` on a page renders `Hello, Jim!`. A new file in `src/plugins/` also needs its entry in [docs/Developer-Documentation.md](../Developer-Documentation.md), because `npm run lint:docs` fails on a plugin source file that is not mentioned there. Start from [docs/templates/Plugin-Template.md](../templates/Plugin-Template.md) for the per-plugin doc that goes with it, and read a small shipped plugin such as [MyLinksPlugin](../../src/plugins/MyLinksPlugin.ts) for the real shape.

`execute` may be synchronous or `async`. It returns a string of HTML; an empty string removes the call from the page.

## How a plugin is called

| Markup | Meaning |
| --- | --- |
| `[{RecentChanges}]` | A plain call with no parameters |
| `[{UndefinedPages max='25' format='table'}]` | Parameters are `key=value` pairs |
| `[{MyContributions username='alice smith'}]` | Single or double quotes hold a value with spaces |
| `[{Widget title='News'}]...[{/Widget}]` | A body plugin: the text between the tags is the body ([#2786](https://github.com/jwilleke/ngdpbase/issues/2786)) |
| `[[{RecentChanges}]` | Escaped: shown as `[{RecentChanges}]` and not run |

- __Names.__ Lookup is case-insensitive, and the `Plugin` suffix is optional: `[{Search}]` and `[{SearchPlugin}]` find the same plugin (`PluginManager.findPlugin`). A plugin that is not registered renders the text `Plugin 'Name' not found`.
- __Parameter values.__ In the DOM pipeline that renders pages, `DOMPluginHandler.parseParameters` keeps every value as a string and allows spaces around `=`. Always convert with the parsing helpers (`parseMaxParam`, `parseBoolParam`, `String(value)`) instead of assuming a number or boolean.
- __Body plugins.__ `[{Name params}]body[{/Name}]` reaches the plugin as one call. The body arrives unrendered in `context.bodyContent` (null for a plain call), and `context.renderBody(markup)` renders it the way the page is rendered, so Markdown, links and nested plugin calls inside it work. Pairs of the same name nest; the outermost pair is the call, and nested pairs stay in its body for `renderBody` to handle. Shipped examples: [WidgetPlugin](../../src/plugins/WidgetPlugin.ts) (`[{Widget}]`, [#3001](https://github.com/jwilleke/ngdpbase/issues/3001)) and [TabsPlugin](../../src/plugins/TabsPlugin.ts).

## Registration and discovery

- __Core plugins__ are files in the directories listed by `ngdpbase.managers.plugin-manager.search-paths`, which ships as `./dist/src/plugins`. `PluginManager` loads each `.js` or `.ts` file there (skipping `.test` and `.d.ts` files), takes the default export (or the module itself), and registers it under its `name` or, without one, the file name. A core plugin therefore needs no registration code.
- __Add-on plugins__ register themselves by name: `await engine.getManager('PluginManager').registerPlugin('MyUnit', MyUnitPlugin)` in the add-on's `register`. See [Register Plugins](addons-developer-guide.md#register-plugins) in the add-ons guide. Add-ons import core types only, for example `import type { PluginFormatters } from '@jwilleke/ngdpbase-types'`.
- __Lifecycle.__ `initialize(engine)` runs once when the plugin is loaded or registered. `fetch(engine)`, if present, runs before every `execute`. Do not keep the engine from `initialize` for later reads: only the engine handed to `execute` or `fetch` for this render is tracked by the page cache.

## PluginContext

`PluginManager.execute` builds the context for each call. [src/plugins/types.ts](../../src/plugins/types.ts) declares the typed fields; the handler passes more fields through, which the index signature allows.

| Field | What it is |
| --- | --- |
| `engine` | The engine, for `getManager(name)`. While the page is being cached it records each manager fetched as data this render read. `engine.logger` is for logging. |
| `pageName` | The page being rendered. Used for page links in pagination and for self-scoping parameters. |
| `linkGraph` | Link target to the pages that link to it, from `RenderingManager`. Used by [UndefinedPagesPlugin](../../src/plugins/UndefinedPagesPlugin.ts) and [ReferringPagesPlugin](../../src/plugins/referringPagesPlugin.ts). |
| `query` | Query-string parameters of the current request, for example `context.query?.['page']`. |
| `formatters` | The shared helpers `PluginManager` owns ([#1820](https://github.com/jwilleke/ngdpbase/issues/1820)). |
| `dependsOn` | `dependsOn(topic)`: this render reads `topic`'s data. |
| `markVolatile` | This render's output changes on every request; do not cache the page. |
| `bodyContent` | Raw text between `[{Name}]` and `[{/Name}]`; null for a plain call. |
| `renderBody` | Renders markup as the page is rendered, with the same viewer and cache dependencies. |
| `userContext` | The viewer: `username`, `authenticated`, `roles`, `preferences`. Pass it to manager reads. |
| `userName` | The viewer's username, or `'anonymous'`. |

Plugins that read viewer fields usually declare a local extension of `PluginContext`, as [MyContributionsPlugin](../../src/plugins/MyContributionsPlugin.ts) and [MyLinksPlugin](../../src/plugins/MyLinksPlugin.ts) do, because those fields are not declared on the shared type.

## Parameters and context.formatters

The full helper reference is [docs/plugins/plugin-formatters.md](../plugins/plugin-formatters.md). The groups:

### Standard parameters

New plugins should use the shared names so pages behave the same across plugins: `max` (0 means unlimited), `format`, `before`, `after`, `sort`, `page` and `pageSize`, and prefer `max` over a new synonym for the same cap. Some older plugins differ: [RecentChangesPlugin](../../src/plugins/RecentChangesPlugin.ts) takes `limit` (and `since`) instead of `max`.

### Parsing parameters

| Helper | Use |
| --- | --- |
| `parseMaxParam(value, defaultMax = 0)`, `applyMax(items, max)` | Bound a list |
| `splitParam(value)` | Comma-separated values, trimmed, empties dropped |
| `parseBoolParam(value, defaultVal)` | `'true'`/`'1'` and `'false'`/`'0'` |
| `parseSortParam(value, validKeys, defaultKey, defaultOrder = 'asc')` | `name`, `name-asc`, `count-desc` |
| `parsePageParam(value, defaultPage = 1)`, `parsePageSizeParam(value, defaultSize = 0)`, `applyPagination(items, page, pageSize)` | Pages of results |
| `parsePlacementParam(value, defaultPlacement = 'right')`, `placementClass(placement)` | `placement=` and its CSS class |

### Output

| Helper | Use |
| --- | --- |
| `escapeHtml(text)` | Escape `& < > " '`; null and undefined become `''` |
| `formatAsList(links, options)` | A bullet list of `PageLink` items with optional `icon`, `badge`, `trailingHtml`, `listClass` and `itemClass` |
| `formatAsTable(headers, rows, options)` | A table; headers are escaped, cells may hold HTML, `sortable` and `footer` are optional |
| `formatAsCount(n)` | A number with thousands separators |
| `formatStatFilters(stats, options)` | Summary cards that filter |
| `formatPaginationLinks(currentPage, totalPages, pageName, queryParam = 'page')`, `formatPaginationNav(...)` | The shared pagination control; `''` for a single page |

A paginated plugin reads the page from the query string first, then the parameter: `parsePageParam(context.query?.['page'] ?? opts.page)`, as [RecentChangesPlugin](../../src/plugins/RecentChangesPlugin.ts), [IndexPlugin](../../src/plugins/IndexPlugin.ts) and [UndefinedPagesPlugin](../../src/plugins/UndefinedPagesPlugin.ts) do. [NotificationsPlugin](../plugins/NotificationsPlugin.md) is the example with `formatStatFilters` boxes as server-side filters, a per-viewer list and forms that post to routes, with its parameters (`scope`, `status`, `page`, `pageSize`, `showStats`, `showClearAll`, `autoRefresh`) in its reference.

### Dates, money, durations and text

`formatDateTime(date, locale)`, `formatRelativeTime(date, locale)`, `formatDuration(seconds)`, `formatMoney(minorUnits, currency, locale)` (plain text, so escape it for HTML), `extractExcerpt(raw, maxLen)` and `shuffleArray(arr)`.

### Resolvers

- `resolveUserParam(value, context)` turns `$currentUser` into the viewer's username, and returns `undefined` when the viewer is signed out.
- `resolveCurrentKeyword(value, pageName, slugify, lookup)` resolves `current` to the page's own name or slug; `simpleSlug` is the fallback slugifier.
- `resolveManagerFetch(spec, context)` and `resolveManagerOptions(spec, context)` call only `toMarqueeText` and `toFormOptions` on a manager named in page text, with the viewer ([#1556](https://github.com/jwilleke/ngdpbase/issues/1556)).

A module-level helper in a plugin takes the formatters as a parameter from `execute`; it never imports or caches them.

## Caching and freshness

The rules are in the [caching developer guide](caching-developer-guide.md#how-to-add-a-plugin). In short:

- A manager fetched with `context.engine.getManager(name)` is recorded automatically, and the page re-renders when that manager bumps its topic.
- Data that is not reached through a manager is declared before reading: `context.dependsOn?.('LedgerManager')`.
- Output that drifts with time declares the clock: `context.dependsOn?.('Clock')` (`CLOCK_TOPIC` in [src/cache/CacheDependencies.ts](../../src/cache/CacheDependencies.ts)). The accommodation add-on's `[{MyUnit}]` declares its stores and `'Clock'` so a unit that starts or ends appears or drops out.
- Only output that differs on every request sets `volatile: true` on the plugin or calls `context.markVolatile?.()`. That page is rendered on every request.
- The page cache key includes the viewer and their roles, so a per-viewer plugin is cached per viewer. Still filter by the viewer in the manager read; the key is not an access check.

## Security and authorization

- __Viewer-scoped reads.__ Reads that take a requester receive `context.userContext`. [RecentChangesPlugin](../../src/plugins/RecentChangesPlugin.ts) throws when there is none, and [MyContributionsPlugin](../../src/plugins/MyContributionsPlugin.ts) passes the viewer to `getPagesByCreator` and `countByAuthor`. Allow and deny come from the manager's permission checks, not from the plugin.
- __Parameters do not widen access.__ A parameter such as `username='alice'` chooses what to show within what the viewer may see. MyContributionsPlugin shows a reduced card when the target is someone other than the viewer.
- __Escape.__ `escapeHtml` for text. `formatAsList` escapes `text`, `title`, `icon` and `badge`. `href`, `cssClass`, `style`, `listClass`, `itemClass`, `trailingHtml` and `before`/`after` are inserted as given, so escape or allowlist anything in them that comes from data or page parameters. MyLinksPlugin escapes the URL it puts in its remove button's `trailingHtml`. `formatAsTable` escapes headers, but its cells and footer are raw HTML.
- __Allowlist values used in markup.__ WidgetPlugin accepts an `icon` only if it matches `/^fa-[a-z0-9-]+$/i`.
- __Plugin and route split.__ Keep a plugin to display and link to a dedicated route for detail views, forms, replies and token links. The accommodation add-on's `[{MyUnit}]` shows the viewer's own units on any page and links to `/addons/accommodation/mine`, where the route checks `accommodation-self` and handles the POST actions. Follow the [security developer guide](security-developer-guide.md) for routes and permissions.

## Error handling and output

- __Hidden or not allowed:__ return `''`. MyLinksPlugin and `[{MyUnit}]` return nothing for a signed-out viewer, and the DOM handler removes the empty element.
- __Bad parameter or failure:__ return a short message in `<p class="error">`, with any echoed value escaped, as RecentChangesPlugin and UndefinedPagesPlugin do.
- __Thrown errors:__ `PluginManager` catches them, logs them, and renders `Plugin 'Name' error: <message>`, so the raw message reaches the reader. Catch expected failures inside the plugin and return a safe message. WidgetPlugin replaces such error text inside its body with "could not be read".
- __Logging:__ `context.engine?.logger?.error?.(...)`. MyContributionsPlugin logs a failed count and still renders the rest of the card.

## Testing

Plugin tests live in [src/plugins/__tests__/](../../src/plugins/__tests__/).

- Wrap the imported plugin with `asExecuted` from [src/test-support/plugins.ts](../../src/test-support/plugins.ts). It adds `context.formatters` from a real `PluginManager`, the way `PluginManager.execute` does.
- Build a small mock context with `engine.getManager`, `pageName`, `linkGraph`, `query` and `userContext`, as [UndefinedPagesPlugin.test.ts](../../src/plugins/__tests__/UndefinedPagesPlugin.test.ts) does.
- Cover the hidden cases (`''` with no user, signed out, anonymous), escaping of names and titles, and each parameter. [MyLinksPlugin.test.ts](../../src/plugins/__tests__/MyLinksPlugin.test.ts) is a short example.
- Run one file with `npm test -- src/plugins/__tests__/MyLinksPlugin.test.ts`. The regression rules are in the [testing developer guide](testing-developer-guide.md).

## Checklist for a new plugin

- [ ] Object plugin with `name`, `description`, `author`, `version` and `execute`, exported as default (core) or registered by name (add-on).
- [ ] Formatters destructured from `context.formatters`; no value import of `src/utils/pluginFormatters.ts`.
- [ ] Standard parameter names; values parsed with the helpers.
- [ ] Reads pass `context.userContext`; no parameter widens access.
- [ ] Interpolated text escaped, and every value inserted as given escaped or allowlisted: `formatAsList` `href`, `cssClass`, `style`, `listClass`, `itemClass`, `trailingHtml` and `before`/`after`; `formatAsTable` cells and footer.
- [ ] Cache dependencies covered: managers fetched through `context.engine`, other topics and the clock declared.
- [ ] `''` when hidden; safe messages for bad input and failures; errors logged.
- [ ] Tests in `src/plugins/__tests__/` using `asExecuted`.
- [ ] Developer doc in `docs/plugins/` and user page as [DOCUMENTATION-STANDARDS.md](../DOCUMENTATION-STANDARDS.md) requires, and an entry in `docs/Developer-Documentation.md`.
- [ ] `npm run lint` and `npm test` pass.

## See also

- [plugin-formatters.md](../plugins/plugin-formatters.md): every helper in detail
- [PluginManager](../managers/PluginManager.md)
- [Addons developer guide](addons-developer-guide.md)
- [Caching developer guide](caching-developer-guide.md)
- [Security developer guide](security-developer-guide.md)
- [Testing developer guide](testing-developer-guide.md)
- [Plugin template](../templates/Plugin-Template.md) and [Plugin user template](../templates/Plugin-User-Template.md)
- [docs/plugins/](../plugins/): one reference per plugin
