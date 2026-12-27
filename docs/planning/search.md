# Search

How the site's search screens fit together: `/search`, `/media/search`, search across every kind of file, and the separate NAS search. Ten open issues touch search today, and two of them describe the same new `/search` screen. This page ties them together and suggests an order. It records and recommends only; it does not close or change any issue.

Tracking issue: [#3106](https://github.com/jwilleke/ngdpbase/issues/3106). Terms follow [docs/GLOSSARY.md](../GLOSSARY.md). The file layer this builds on is described in [files.md](files.md) (epic [#1851](https://github.com/jwilleke/ngdpbase/issues/1851)).

Status: planning draft for Jim's review (2026-12-26). Nothing described under "Target" is built yet. "What exists today" was checked against `master` at `95c596f9a`.

## What exists today

| Screen or service | Where it lives | What a person sees and can do |
|---|---|---|
| `/search` | `src/routes/WikiRoutes.ts` (`searchPages`, route at line 20379), rendered by `views/browse-attachments.ejs`, which includes the shared `views/_asset-picker.ejs` | A query box with Search and Upload buttons. Under it, a second row of filters: Source, file type (Images, Videos, Audio, PDF & Office, Other), year, a Full text checkbox, a Modified date range, and three multi-select lists for Category, user keywords and system keywords. The Full text, Modified, Category and keyword controls appear only when Source is Pages. Above the results: a sort menu (newest, oldest, name A to Z, name Z to A) and a List / Grid toggle that the browser remembers. A result count and pagination sit under the results. Each result offers Copy, and Delete on a local file the person may delete (#2534). |
| Editor insert picker | `views/_basicEditor.ejs` includes the same `views/_asset-picker.ejs` | The same controls as `/search`, with Insert instead of Copy. Jim decided on 2026-10-02 (#1558) that the picker follows the new `/search` layout, so both are built once. |
| `/media/search` | `src/routes/WikiRoutes.ts` (`mediaSearch`), rendered by `views/media-search.ejs` | A separate, simpler page: one query box, a line saying how many results were found, and a sort menu (date or caption, up or down). Results are a grid of the shared media card (`views/_media-card.ejs`). There are no filter menus, no view toggle and no paging. Every `/media` page needs the `media-read` permission (#1485). |
| NAS search | `addons/elasticsearch` (`routes/nasSearch.ts`, `src/nasSearch.ts`) | An API only: `GET /addons/elasticsearch/api/nas-search?q=&limit=&offset=`. There is no NAS search page and no navigation entry yet. It searches the sist2 index in Elasticsearch, and only the folders (`nas-mounts` entries) that are active and name the signed-in person by username or role. It is closed by default, and agent tokens, share grants and proxy grants are refused. Since #1449 (PR #2912) the add-on is no longer part of asset search or the asset picker. |

Who may search `/search`: the `search-page` permission (#1059). Anonymous visitors hold it by default, so anyone can search unless an administrator takes it away.

The Source menu on `/search` lists "All sources", each asset provider that can search (Local Attachments and Media Library), then Pages and Users. With nothing chosen it shows all of them, not Files.

Filters that `/search` accepts in the URL (`types`, `category`, `keywords`, `systemKeywords`, `searchIn`, `since`/`until`, `mimeCategory`) are not all shown as controls in the GitHub style yet; the code comment calls the UI controls deferred.

### Search engines and indexes today

| Engine or index | Used for | Notes |
|---|---|---|
| `MiniSearchProvider` (`src/providers/MiniSearchProvider.ts`) | Page search, the default provider (`ngdpbase.search.provider: minisearchprovider`) | Renamed from `LunrSearchProvider` by #1744; it has run MiniSearch since #1736. `searchQueryToMiniSearch.ts` translates the old Lunr query syntax, and `lunr` is kept only for its stemmer and stop words. The index is saved under `ngdpbase.search.provider.minisearch.indexdir`. |
| `ElasticsearchSearchProvider` (`src/providers/ElasticsearchSearchProvider.ts`) | Optional core page-search provider | See [elasticsearch-search-provider.md](elasticsearch-search-provider.md). |
| Each private store's own saved index (`src/utils/storeSearchIndex.ts`) | Searching pages in a private store, which are kept out of the shared index (#1458) | Saved beside the store and encrypted at rest when the store is. |
| Media index (`media-index.json`, MediaManager) | Media library browsing and `/media/search` | Built from the library scan and EXIF metadata. |
| sist2 index in Elasticsearch (`addons/elasticsearch`) | NAS search only | Read-only. Keyword search only today. |

`SearchManager` does not call `FileManager`, and `/search` still treats pages, attachments and media as separate `types`. That is the gap #1857 closes.

## Target: one GitHub-style search screen

Jim asked for a search screen that works like GitHub's issue list (#2302, #1558), and on 2026-12-26 confirmed that `/media/search` should have the same look and controls (#3105). The pieces, gathered from those issues:

- __One query box__ that holds the whole search. #1558 adds qualifiers typed in the box, for example `category:recipes keyword:holiday type:page in:body modified:>2025-01-01 sort:modified-desc soup`. Choosing a filter writes its qualifier into the box, and editing the box updates the filters.
- __One filter bar__: a single row of dropdown menus, each with a searchable list, replacing today's two rows of selects and tall multi-select lists. #2302 lists Source (Files by default, with Pages and All), Author, Editor, Keyword, Category, a Full text checkbox, and sort (newest first by default).
- __Count strip__ above the results, like GitHub's Open / Closed: Pages N, Attachments N, Media N, each clickable to narrow to that type (#1558).
- __View and density toggle__: #2302 asks for one button switching Comfortable and Compact, remembered per user. Today's List / Grid toggle stays for media.
- __Compact rows__ with the title as a link, category and keywords as chips that can be clicked to filter, and one muted line with author, modified date and size (#1558).
- __Every control changes the URL__, so a filtered search can be bookmarked or shared. Old `/search?...` links keep working.
- __Menus list only values the person may see.__ Author and Editor show display names, not account ids.
- __Works on a phone__: the filter row wraps or collapses into one Filters button.
- __Shared result cards and actions__: `/media/search` keeps the shared media card from #3099. Inline actions on a result (Edit, Delete or Replace, and Block on media) should look and behave the same on both screens. Edit on `/search` is #2561, part of rename and replace in #2536. Block and media editing are tracked under #3099, and media delete ("Delete Me", mark for deletion) under #2537.
- __The editor's insert picker__ uses the same component and gets the new layout too (#1558, decision of 2026-10-02).

Process for #2302, set by Jim on 2026-11-07: requirements, then a low-fidelity wireframe for Jim's OK, then the build, with before and after screenshots and a UI design review on the pull request. The brainstorm with Clara still comes first.

## How the engines and the file layer fit in

- __One search over every file type (#1857).__ One search returns pages, uploads and media together, marked by type, filterable by type and category, and showing only what the person may read. The first slice searches names and metadata (title, keywords, category, owner, dates), markdown bodies and media EXIF. Files in a vault are found only through that vault's own sealed index, and only by people who may open the vault. Reading the text inside PDFs was split out to #2767. Jim set the order on 2026-12-12: #1857 first, then #2302 as the filter row and Source menu on top of it.
- __MiniSearch provider cleanup (#1744).__ A rename only: `LunrSearchProvider` becomes `MiniSearchProvider`, with the old name and `lunr.*` settings kept as aliases so no site breaks on upgrade. It does not change what search finds, so it can happen at any time.
- __Elasticsearch add-on beyond keywords (#550).__ Optional vector and hybrid search over the sist2 NAS index, using embedding indexes written by the separate `es-enrichment-pipeline`. It is deferred: Jim noted on 2026-07-27 that the pipeline may be dropped, and without it there are no vectors to search. It does not affect the `/search` screen work.
- __NAS search (#1502, #2980).__ NAS search stays separate from `/search` and `/media/search`, with its own gate. Merged so far: the gated API (slice 1, PR #2899), taking sist2 out of asset search (PR #2912), and one `nas-mounts` list replacing `nas-search-shares` and `path-access` (#2953, PR #2954). Still open on #1502: the NAS search page and navigation entry, a permission-checked route for files and thumbnails, docs and the boot warning, and date display. #2980 is a small wording fix: four places still show an absolute `/mnt/tank/...` mount or the old key names. If NAS search later gets a page, it can reuse the same search bar and result layout, but it keeps its own access rules.

## Issue map

| Issue | What it asks for | Priority | Assigned | Native links | Where it fits |
|---|---|---|---|---|---|
| [#1857](https://github.com/jwilleke/ngdpbase/issues/1857) | One search over every file type | P1 | cwillecke | Parent #1851; blocked by #1852 (closed) | Foundation: results across pages, uploads and media |
| [#2302](https://github.com/jwilleke/ngdpbase/issues/2302) | Search screen like GitHub's issue list: filter menus, full-text checkbox, sort, density toggle | P1 | cwillecke | Parent #2861; blocks #3105 | The shared search screen, after #1857 |
| [#1558](https://github.com/jwilleke/ngdpbase/issues/1558) | Search page laid out like GitHub's issue list: query box with qualifiers, filter bar, count strip, compact rows | P2 | cwillecke | Parent #2861 | Same screen as #2302; see the overlap section |
| [#3105](https://github.com/jwilleke/ngdpbase/issues/3105) | `/media/search` gets the same search UI and filter bar as `/search` | P1 | cwillecke | Parent #3099; blocked by #2302 | Reuses the #2302 screen with media filters |
| [#2561](https://github.com/jwilleke/ngdpbase/issues/2561) | Edit dialog on `/search` with a shared form | P1 | cwillecke | Parent #2536 | Inline Edit action on `/search` results |
| [#2536](https://github.com/jwilleke/ngdpbase/issues/2536) | Rename or replace a local attachment from `/search` | P1 | cwillecke | Sub-issues #2558, #2559, #2560, #2561 | Parent of the rename and replace work; design merged in PR #2545 |
| [#1744](https://github.com/jwilleke/ngdpbase/issues/1744) | Rename `LunrSearchProvider` to `MiniSearchProvider` | P2 | cwillecke | Parent #2861 | Engine naming cleanup, independent |
| [#550](https://github.com/jwilleke/ngdpbase/issues/550) | Elasticsearch add-on: vector and hybrid search, config accuracy, docs | deferred | cwillecke | Parent #2861 | Optional NAS engine work, waiting on Jim |
| [#1502](https://github.com/jwilleke/ngdpbase/issues/1502) | NAS search: separate search over the sist2 index, gated by its own permission | P1 | cwillecke | Parent #2861 | Separate NAS search; page and remaining slices open |
| [#2980](https://github.com/jwilleke/ngdpbase/issues/2980) | NAS search: fix mount examples and wording left after #2953 | P2 | cwillecke | None | Docs and wording follow-up |

Issue #2861 is the triage epic for open issues older than 40 days, so it groups these issues by age, not by search.

## #1558 and #2302: overlap and recommendation

Both issues ask for the same thing: make `/search` look and work like GitHub's issue list, with one query box and one row of filter menus. They were filed five weeks apart (#1558 on 2026-10-02, #2302 on 2026-11-07), and neither is linked to the other natively.

| | #1558 (P2) | #2302 (P1) |
|---|---|---|
| Query box | One box with typed qualifiers (`category:`, `in:body`, `modified:>`) | A search box with filter menus above the results; no qualifiers named |
| Filters | Type, Category, Keywords, System keywords, Year / Modified, Source, Sort | Source (Files by default), Author, Editor, Keyword, Category, Full text, sort |
| Count strip | Yes: Pages N, Attachments N, Media N, clickable | Not named |
| Results | Compact rows with clickable chips | Density toggle, Comfortable / Compact, remembered per user |
| Editor picker | Follows the new layout (Jim, 2026-10-02) | Not named |
| Process | None stated | Wireframe for Jim's OK before any build |
| Later decisions | Lowered from P1 to P2 on 2026-12-18 because "#2302 (P1) carries the search-screen work after #1857" | Jim, 2026-12-12: this is the search bar for #1857; #1857 first, then #2302 |

Issue #3105, confirmed by Jim on 2026-12-26, describes the target as "single query bar with qualifiers, filter dropdowns, count strip, and view/density toggle", which takes pieces from both issues.

__Recommendation:__ keep #2302 as the one issue that builds the shared screen, and link #1558 natively under #2302 as a sub-issue (and note the relationship on both). Do not close #1558 until its extra pieces are either written into #2302's requirements or explicitly dropped by Jim. Those pieces are:

1. typed qualifiers in the query box, kept in step with the filter menus;
2. the clickable count strip by type;
3. compact rows with clickable category and keyword chips;
4. the editor's insert picker getting the same layout.

If Jim prefers one issue only, the other choice is to fold those four points into #2302 and then close #1558 as a duplicate, with Jim's OK. Either way, the wireframe step on #2302 should show the combined list so Jim approves one screen.

## Suggested order

1. __#1857__: one search over every file type (Jim's order of 2026-12-12).
2. __#2302__: the shared GitHub-style screen on `/search` and the editor picker, after the brainstorm and wireframe, including whichever #1558 pieces Jim keeps.
3. __#3105__: the same screen on `/media/search`, with the shared media card from #3099.
4. __Inline actions__, which can go alongside steps 2 and 3: #2536 and its slices (#2558, #2559, #2560, #2561) for Edit, rename and replace on `/search`; Block, media editing and "Delete Me" under #3099 and #2537.
5. __Any time__: #1744 (provider rename) and #2980 (NAS wording).
6. __NAS search__: finish #1502's remaining slices (page, file and thumbnail route, docs, dates).
7. __Later, if Jim keeps the embedding pipeline__: #550.

## Related

- [files.md](files.md): one file layer for pages, attachments and every stored file.
- [plan-media-manager.md](plan-media-manager.md): the media library and its index.
- [elasticsearch-search-provider.md](elasticsearch-search-provider.md): the optional Elasticsearch page-search provider.
- [#3099](https://github.com/jwilleke/ngdpbase/issues/3099): shared media card, metadata editing, Block button.
- [#2537](https://github.com/jwilleke/ngdpbase/issues/2537): delete a media item ("Delete Me", mark for deletion).
