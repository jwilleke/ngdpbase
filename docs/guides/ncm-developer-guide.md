# NCM developer guide

Status: Phase 1 + Phase 2 shipped (v3.18.0; [#728](https://github.com/jwilleke/ngdpbase/issues/728) closed).

## Standing rules

- NCM is the only on-disk page-content format. Import, MCP, paste, convert, and ingest emit NCM. Nothing writes HTML or a bespoke format into pages.
- The editor `/save` path is outside the NCM funnel, and a save writes exactly what was typed: no fix steps, no normalizer (decision 2026-09-12 on [#1332](https://github.com/jwilleke/ngdpbase/issues/1332); saves must stay fast, [#1333](https://github.com/jwilleke/ngdpbase/issues/1333)). JSPWiki syntax and every other conversion happen only in the funnel. `funnelCoverage.test.ts` fails if `PageManager.savePage` calls them.
- A new ingestion path must go through the normalizer and be added to `src/converters/ncm/__tests__/funnelCoverage.test.ts`.
- `jspwikiCorpus.test.ts` ([#1340](https://github.com/jwilleke/ngdpbase/issues/1340)) runs a corpus of JSPWiki constructs (`src/converters/ncm/__tests__/__fixtures__/jspwikiCorpus.ts`) through the entry points and fails when a JSPWiki-only construct survives. A construct not converted yet is listed in its `KNOWN_GAPS` with the issue that closes it; once converted, the test fails until the entry is removed. Add a construct you convert to the corpus.
- Conversion has one door with two halves on `PageManager` (#1486): `convertPageToNcm` (pure) and `completeNcmConversion` (image localization, footnote transfer). Every path takes both; none reaches a side effect around them (§3.5).
Code: `src/converters/ncm/` · `src/utils/ncmNotify.ts` · wired into `ImportManager`, the `/admin/convert` tool, and `mcp-server.ts`.
Related: [#501](https://github.com/jwilleke/ngdpbase/issues/501) (JSON→NCM serializer — consumer) · [#685](https://github.com/jwilleke/ngdpbase/issues/685) (data-ingestion framework — consumer) · [#599](https://github.com/jwilleke/ngdpbase/issues/599) (the showdown ReDoS, gone with showdown in [#1274](https://github.com/jwilleke/ngdpbase/issues/1274) — why no raw-HTML sink) · [#737](https://github.com/jwilleke/ngdpbase/issues/737) (Phase-2 image transcoding — open follow-up) · [#738](https://github.com/jwilleke/ngdpbase/issues/738) (conversion metrics — shipped: per-kind counts and the trend card on `/admin/import`).

---

## 1. Purpose & contract

__NCM is the single canonical on-disk page-content format.__ Any path that produces page content — import, MCP, paste, JSON conversion (#501), scheduled feed ingestion (#685), "convert an existing page" — emits NCM. Nothing writes HTML or a bespoke format into pages.

```
import / paste / MCP   ─┐
JSON source   (#501)   ─┼─► normalize ─► ngdp Compatible Markdown ─► the ONE sanitized render pipeline ─► HTML
external feed (#685)   ─┘
```

Why one format:

- __Security/consistency__ — one renderer, one sanitizer; no parallel raw-HTML injection sink (the lesson of the showdown ReDoS #599, which went away when showdown was removed in #1274, and the XSS/CSRF posture).
- __Round-trippable__ — every page can be re-emitted as NCM: "convert existing page", deterministic re-serialization, clean versioned-page diffs.
- __One consumer contract__ — plugin/import/ingestion authors target one format, not N.

NCM is a *profile* + a *normalization pass* layered on the existing machinery (`src/converters/` `IContentConverter` registry, `turndown`/`markdown-it`, the `MarkupParser` 7-phase render pipeline, `gray-matter` frontmatter, `AttachmentManager`). The render pipeline is __unchanged__ by NCM — NCM is the write-side normalizer.

## 2. What NCM is

NCM = __CommonMark/GFM core__ (as rendered by the markdown-it `page` profile, `src/rendering/markdownConverter.ts`) __plus__ the ngdp wiki extensions supported by `MarkupParser`, constrained to a sanitizable, deterministic subset.

The author-facing summary of what renders, and the house style NCM output follows, is the shipped help page __Markdown as we use it__ ([`required-pages/960066eb-27b4-4fac-a016-a4e1d64b645c.md`](../../required-pages/960066eb-27b4-4fac-a016-a4e1d64b645c.md)). The reasons behind each rule are in the [#1271 decision log](https://github.com/jwilleke/ngdpbase/issues/1271#issuecomment-5617541677).

### 2.1 Constructs

| Construct | NCM form | Backed by |
|---|---|---|
| Headings, emphasis, lists, code | CommonMark, written in the house style: `#` headings, `__bold__` / `*italic*`, hyphen bullets, 2-space nesting (3 under a numbered item), numbered steps as `- 1 words`, ```` ```lang ```` fences. Output does not follow it everywhere yet ([#1332](https://github.com/jwilleke/ngdpbase/issues/1332)). Code is lifted out before markdown-it parses (`MarkupParser` Step 0), so a link, plugin or fence written in a fenced block, an indented block or a code span stays literal text ([#1726](https://github.com/jwilleke/ngdpbase/issues/1726)) | markdown-it (`page` profile) |
| Line breaks | A single newline is a break; `\\` forces one mid-line and is one break at a line end (not two), `\\\` also clears floats. Inside a one-line `%%` run `\\` breaks too. The JSPWiki import leaves all of them as typed. Raw `<br>` is refused on save | `MarkupParser` (Step 0.6), `SecurityFilter` `no-raw-br` |
| Strikethrough, sub/superscript | `~~text~~`; `H~2~O`, `X^2^` (no spaces inside), `%%sub … /%` / `%%sup … /%` for longer spans | markdown-it (`~~`), `markdown-it-sub` / `markdown-it-sup`, `MarkupParser` inline styles |
| Emoji | `:shortcode:` | `MarkupParser` (Step 0.7) |
| GitHub alerts | `> [!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`, `[!CAUTION]` alone on a quote's first line, in capitals; stored as written, rendered in GitHub's shape (`div.markdown-alert`, title and Octicon). Text after the marker on the same line is not an alert, and is never written out as HTML ([#1493](https://github.com/jwilleke/ngdpbase/issues/1493)) | `src/rendering/githubAlerts.ts` (page profile), `NOT_ALERT_MARKER` in `LinkParser`, `themes/core.css` |
| Older notice boxes | `%%information`, `%%warning`, `%%error` … `/%`: old. They still render on user pages until the operator removes them. Write alerts instead (information is NOTE, warning is WARNING, error is CAUTION); no page ngdpbase ships uses them except a test page ([#2817](https://github.com/jwilleke/ngdpbase/issues/2817)). The JSPWiki import writes alerts instead | `MarkupParser`, `JSPWikiPreprocessor`, `JSPWikiConverter` |
| Style blocks | `%%class … /%` blocks, `%%(css) … /%` inline | `MarkupParser`, `JSPWikiPreprocessor` |
| Section links | `[Text\|Page#section=Heading Text]`; heading IDs come from the plain heading text (`SectionUtils.headingSlug`) | `LinkParser`, `DOMLinkHandler` |
| __Tables__ | __Up-convert (NCM v2).__ GFM pipe tables are rewritten on normalization to the rich JSPWiki canonical form — `\|\|Header\|\|`/`\|cell\|` rows wrapped in the configured style blocks (default `%%table-fit`/`-bordered`/`-striped`/`-hover`/`sortable`), giving imported tables fit/border/zebra/hover + client-side sorting. Style classes are operator-configurable via `ngdpbase.markdown.ncm.table.default-classes` (set `[]` for no wrapper). Up-convert only — there is no down-convert. Idempotent: the styled form has no GFM separator row, so re-normalizing converts nothing. Existing JSPWiki tables in a body are never matched/re-wrapped. *(v1 left both forms as passthrough; the v1→v2 profile bump is applied to new normalizations only — existing pages migrate explicitly, never silently on read.)* | `src/converters/ncm/tables.ts`, `JSPWikiPreprocessor`, `public/js/tableSort.js` |
| __Links__ | Internal `[Display\|PageName]`, InterWiki `[Display\|Site:Ref]` (JSPWiki forms, see §2.4); external __CommonMark `[text](https://url)`__ is the house form, rendered with `target="_blank"`, `rel="noopener noreferrer"` and the `wiki-link external-link` classes. The stored `[Display\|https://url\|target="_blank"]` form keeps rendering the same ([#1492](https://github.com/jwilleke/ngdpbase/issues/1492)) | `LinkParserHandler`, `externalLinksInNewTab` in `src/rendering/markdownConverter.ts` |
| __Footnotes__ | `[^id]` reference + `[^id]: text` definition (single- and multi-paragraph). __Conversion transfers definitions to the sidecar footnote list__ ([#1125](https://github.com/jwilleke/ngdpbase/issues/1125)): the convert-existing path moves `[^id]: text` into `FootnoteManager` records (id preserved verbatim — refs must keep resolving), leaves the refs in the body, and appends `[{FootnotesPlugin}]` when absent. A colliding sidecar id keeps the body definition and warns. On a page whose footnotes are turned off (its own `footnotes: false`, or its system-category's, [#1951](https://github.com/jwilleke/ngdpbase/issues/1951)) nothing moves: the definitions stay in the body, with a `footnotes-off` warning. The extraction (`src/converters/ncm/footnotes.ts`) is pure; the sidecar write happens in `PageManager.completeNcmConversion` through `FootnoteManager.transferFromContent`, on every path, when the page has a uuid (#1486). | `FootnoteManager`, `FootnotesPlugin`, `MarkupParser` footnote extraction |
| __Embedded images__ | `![alt](attachment-ref)` — image downloaded and stored as an attachment; the source URL / `data:` URI is replaced with the local attachment ref. Remote images are localized by Convert to NCM only (preview shows it, apply stores it); file import, ingest and MCP leave them as links today. A file import's own image files are uploaded by the importer | `AttachmentManager.localizeRemoteImages`, `ImportManager.importPageAttachments()` |
| Plugins / variables | `[{PluginName param='…'}]`, `[{$variable}]` | `PluginManager`, `VariableManager` |
| Frontmatter | YAML via `gray-matter`, incl. the taxonomy fields (§3.2) | existing page contract |

> Category badges and keyword "chips" are __not__ NCM body constructs. They are *rendered product* produced by the view/plugin layer (`header.ejs`, `view.ejs`, `SearchPlugin`) from the three taxonomy __frontmatter__ fields. NCM has no badge/chip syntax; its only obligation is to preserve those fields faithfully (§3.2).

### 2.2 Image → attachment rule

When a conversion localizes images (Convert to NCM, the only path that asks for it today — see §3.5), for every embedded image whose source is a remote URL or a `data:` URI. The code is `AttachmentManager.localizeRemoteImages`, reached through `PageManager.completeNcmConversion`:

- 1 __Fetch__ with the global outbound timeout `ngdpbase.fetch-timeout-ms` (default `30000`; governs *our own* outbound HTTP, not third-party clients like ES/OTLP).
- 2 __Magic-byte sniff__ the fetched bytes — classify by content, not the URL extension or `Content-Type` (polyglot/spoof defense).
- 3 __Strict raster allowlist__ (tighter than the attachment store's `image/*`): accept only `image/jpeg, image/png, image/gif, image/webp`. `image/svg+xml` is __excluded__ (XSS vector); RAW/HEIC excluded (not browser-renderable). NCM tightens, never loosens, the attachment policy.
- 4 __Size cap__ reuses `ngdpbase.attachment.maxsize` (default 10 MB) — no parallel image-limit namespace.
- 5 __Ad/tracker deny-list__ — a fetch whose URL matches `ngdpbase.markdown.ncm.image.ad-deny-list` (a map of entries set to `true`, or an array of names; an entry is a host, matched with its subdomains, or a host+path substring; seeded with a sane default) is dropped, not attached.
- 6 __Accepted__ → stored via `AttachmentManager`; the Markdown is rewritten to the local attachment ref.
- 7 __Any drop__ (over cap, type not allowed, sniff/Content-Type mismatch, ad host) → a structured `warnings[]` entry (§3) __and__ an in-body placeholder (§3.3). Nothing vanishes silently.

Transcoding/re-encoding fetched images (decode-bomb defense, EXIF/payload stripping, format normalization) is __out of MVP__ — tracked as __#737__ (config-gated, default off).

> Config note: `ngdpbase.attachment.*` is the enforced policy NCM builds on. `ngdpbase.features.images.*` is __out of NCM scope__. `ImagePlugin` reads `default-alt` and `default-class`; `VariableManager` also reads `ngdpbase.features.images.enabled` for `[{$inlinedimages}]`. The rest of that namespace is config-hygiene debt, neither used nor fixed by NCM.

### 2.3 Explicitly OUT of NCM

- __Raw/embedded HTML__ in page body — converted or stripped at conversion time (§5); the stored page never depends on `ngdpbase.translator-reader.allow-html`.
- __Remote-hosted images / `data:` URIs__ as the goal: converted to attachments (§2.2) or dropped. Gap: only Convert to NCM localizes today; file import, ingest and MCP still leave remote images as links (#1486).
- `<script>`, `<style>`, `<iframe>`, event-handler attributes — never.
- Anything that triggers a render-time outbound fetch.
- __LaTeX math__ — not typeset; TeX stays text. See [Math in the rendering pipeline](../rendering-pipeline.md#math).

### 2.4 Links (internal vs external)

External links are written as CommonMark `[text](url)`; internal and InterWiki links use the `LinkParserHandler` JSPWiki forms ([#1492](https://github.com/jwilleke/ngdpbase/issues/1492)):

| Kind | NCM form | Render behaviour |
|---|---|---|
| Internal (wiki) | `[Display\|PageName]` (or `[PageName]`) | resolves to `/view/<page>`; red-link if absent |
| External | `[Display](https://example.com)` | new tab; `class="wiki-link external-link"`, `target="_blank"`, `rel="noopener noreferrer"` |
| External, stored form | `[Display\|https://example.com\|target="_blank"]` | renders the same link; still valid, never rewritten |
| InterWiki | `[Display\|Wikipedia:Article]` | expands via `ngdpbase.interwiki.*` |

The renderer adds the external attributes to every absolute `http(s)` link markdown-it renders in the `page` and `fallback` profiles (`externalLinksInNewTab`, `src/rendering/markdownConverter.ts`): CommonMark inline links, reference links and `<https://…>` autolinks. Relative, protocol-relative, `mailto:` and `#anchor` links are left as markdown-it writes them, and in the `untrusted` profile (comments) only a link made from a bare address gets the attributes. The href is exactly what markdown-it produced: escaped as before, and `javascript:` is still not a link. Bare web addresses in text are links too ([#2443](https://github.com/jwilleke/ngdpbase/issues/2443), `linkify` on): a bare `https://example.com`, or one inside quotation marks, renders with the same attributes as a written link. Only `http(s)` addresses link: not bare domains, mail addresses or `ftp:`. An address in code (a backtick span, a fenced or an indented block) stays text, and so does one written with a backslash, `\https://example.com` (the backslash shows, as CommonMark has it). Rendering never rewrites the stored text. Comments (the `untrusted` profile) link bare `http(s)` addresses the same way (`renderUntrustedInline` puts `target` and `rel` back after the filter, on those links only: the converter marks each with a class only the running server knows, and a link an author wrote in HTML never carries it); links an author wrote in a comment, `javascript:`, `data:` and other schemes, and raw HTML are handled as before. The address is shown as written: `~~https://a.com~~` keeps its strikethrough, `_` and `*` inside an address stay as written (`https://example.com/_foo_` is one link, not a link and an emphasis; the reverse side of the same trade-off is that `_see https://a.com/x_` renders as an underscore plus a link whose address ends in `_`), and `...` inside an address stays three dots. An address ends at white space or at `~~`, and each match reads only up to there, and at most 4,096 characters (a longer unbroken address is left as text). A host name of more than 253 characters, 32 labels or more than 3 `xn--` (punycode) labels is left as text. The host name is the part after `://` (and after a user part of up to 50 characters before an `@`) that runs to the first `/`, `?`, `#`, `@`, `:`, `[`, `]`, `(`, `)`, `<`, `>`, `｜`, control character or white space. The text shown for a link leaves out direction marks, direction controls and line breaks decoded from `%…`; the href stays encoded. In a comment the href of a bare address is escaped once, as typed. The CommonMark form carries no `data-link-type` or `data-target` attribute (only the pipe form, through `DOMLinkHandler`, does), and a CommonMark link in a table cell renders as a link like the rest of the cell's inline Markdown.

Normalizer rules: an absolute `http(s)://` link is kept as written (no rewrite, no `link-externalized` warning — the kind stays in `NcmWarningKind` for stored reports); a relative `[text](Page)` becomes `[text|Page]`; a target resolving to a wiki page → `[Display|PageName]` (never hardcode `/view/…`); other schemes (`mailto:`, `ftp:`) are left alone; `[{$pagename}]` etc. are variables, not links.

## 3. The normalizer contract

NCM extends the __existing__ `IContentConverter` registry — no parallel system. Binary sources ([#1131](https://github.com/jwilleke/ngdpbase/issues/1131)) join through the optional `convertBuffer(Buffer)` contract: the converter produces intermediate HTML (a full document, not a fragment) and `ImportManager` routes it through the same html→NCM path as any HTML import — `DocxConverter` (mammoth) is the first. Known docx limitation: Word footnotes arrive as mammoth's anchor/list HTML, not `[^id]` markdown, so they survive as ordinary links rather than sidecar records. Public API (`src/converters/ncm/`, barrel `index.ts`; `runFixes` and `FIX_STEPS` live in `fix/` and are not on the barrel):

| Export | Role |
|---|---|
| `normalizeToNcm` | Normalize content in a registered source format (HTML, JSPWiki, raw Markdown, JSON-via-#501) to NCM. |
| `normalizeExistingPageToNcm` | Convert an already-stored page to NCM (the "convert existing page" / MCP path). |
| `normalizeLinks` | §2.4 link normalization: relative `[…](Page)` → `[…\|Page]`; absolute and other-scheme links untouched (matches only `[…](…)`, never `\|\|`/`%%`). |
| `localizeNcmImages` | §2.2 image→attachment localization. |
| `ncmToConversionResult` | Bridge NCM warnings → the `ConversionResult` contract (lossless). |
| `formatDroppedPlaceholder` / `isDroppedPlaceholderLine` | Build / recognise the §3.3 placeholder. |
| `src/converters/ncm/fix/` (`runFixes`, `FIX_STEPS`) | The Markdown fix steps (§3.5). Not re-exported by the NCM barrel; `PageManager.normalizePageContent` imports them from `fix/index.ts`. |

- __Structured warnings.__ `ConversionResult.warnings` is `Array<{ kind: string; detail: string }>`. `kind` is a stable code (`NcmWarningKind`: `html-dropped`, `img-attached`, `img-rejected`, `link-externalized` (no longer emitted since [#1492](https://github.com/jwilleke/ngdpbase/issues/1492); kept so stored reports still read), `placeholder-inserted`, `converter-note`, `source-unsupported`), and `detail` carries the specifics (the dropped tag; for a rejected image `adhost`, `fetch`, `decode`, `type` (the sniff found no allowed raster), `size` or `store`, then its source) — the basis of the conversion metrics (__#738__) and of §3.1 determinism (enum > prose).
- __`ncmVersion` stamp.__ The normalizer writes integer `ncmVersion` to frontmatter (__current value: `NCM_VERSION = 2`__ — v2 added the §2.1 GFM-table up-convert). Idempotent within a version. A profile change bumps the version; existing pages are re-normalized __only__ via an explicit, opt-in migration — __never__ silently on read/edit. Protects versioned-page git history and gives provenance for free.
- __Interactive single-item ops (single-page import, convert-existing-page) preview-and-confirm before write__ — the user sees exactly what will change/drop, then confirms. Never a silent in-place rewrite of authored content.
- __Bulk import, #685 ingestion, MCP__ cannot gate on a human → they rely on structured `warnings[]` + the in-body placeholder (§3.3) __plus__ a `NotificationManager.addNotification(...)` summary surfaced in `/admin/notifications` as the durable signal.
- __Actionable notices (#2009).__ `notifyNcmConversion` writes one plain-language line per warning, chosen by its `NcmWarningKind`: what happened, why it matters, what to do, and the page as a `/view/<title>` path. A kind without an entry falls back to the raw detail plus the page link. When you add a kind to `NcmWarningKind`, add its line to `NOTICES` in `src/utils/ncmNotify.ts` and a row to the per-kind test in `src/utils/__tests__/ncmNotify.test.ts`. The HTML converter raises "No article/main element found" only when the original body held `<nav>`, `<header>`, `<footer>` or `<aside>` (checked before those are stripped), so content-only HTML raises no notice.
- __Hookup points:__ `ImportManager` (all html/jspwiki/markdown/docx file imports and Import from URL normalize to NCM, and pages into the live store save through PageManager — [#1337](https://github.com/jwilleke/ngdpbase/issues/1337) moved the URL import off its raw file write), the `/admin/convert` admin tool + the per-page editor entry ([#1127](https://github.com/jwilleke/ngdpbase/issues/1127)), `POST /api/page/ingest` (agent ingest), and `mcp-server.ts` (MCP tools `ngdpbase_create_page` / `ngdpbase_update_page` normalize to NCM, returning `ncmVersion` + `ncmWarnings`; notification text still says `create_page` / `update_page`). __The funnel is enforced by test__ ([#1126](https://github.com/jwilleke/ngdpbase/issues/1126), `src/converters/ncm/__tests__/funnelCoverage.test.ts`): each route and MCP entry point must reach NCM through `PageManager.convertPageToNcm`, `ImportManager` runs `normalizeToNcm` and the fix steps through `PageManager.normalizePageContent`, and no route or MCP tool may call the normalizer or the fix module itself, the footnote transfer must keep its one implementation (`FootnoteManager.transferFromContent`) and the image localization its own (`AttachmentManager.localizeRemoteImages`), both reached only through `PageManager.completeNcmConversion` (#1486), which every path calls, and adding a new ingestion path means adding it to the enumeration — the review moment the funnel needs. The editor `/save` path is deliberately outside the funnel: it converts nothing.

### 3.1 Determinism (hard requirement — for #685)

`normalizeToNcm` is __deterministic__: identical input ⇒ byte-identical output, with stable ordering (frontmatter keys, footnote numbering, attachment naming). NCM-in ⇒ NCM-out is a fixed point (idempotent). #685's change-detection hashes the normalized record, so unstable serialization would churn versioned-page git history.

### 3.2 Taxonomy frontmatter preservation

The normalizer carries these three fields through every path without corrupting human intent:

| Field | Origin | Rule |
|---|---|---|
| `user-keywords` | Human-authored | __Never overwrite or drop.__ Preserve verbatim. #501/#685 must not write this field. |
| `system-keywords` | Machine / ES auto-tags | Ingestion (#685/#501) may populate/replace. Convert-existing-page preserves it. |
| `system-category` | Single admin-controlled value | Preserve. Ingestion must not fabricate a category; an implied one goes to `system-keywords`. |

Absent fields stay absent (never empty-string or guessed). Convert-existing-page reproduces all three byte-identically (part of §3.1).

### 3.3 Dropped-content placeholder

When the normalizer drops content (stripped HTML, rejected/over-cap/ad image, anything lossy) it replaces it with a deterministic, explanatory in-body marker so a later reader sees *that* and *why* something was removed — the durable signal where there is no preview (bulk import, #685, MCP).

- __Form:__ a fixed NCM-valid blockquote — `> ⚠️ NCM-DROPPED [<tag>]: <reason>` (regex `^> ⚠️ NCM-DROPPED \[[^\]\r\n]*\]: .+$`, trailing-space tolerant). Built by `formatDroppedPlaceholder`, recognised by `isDroppedPlaceholderLine`. __Not__ an HTML comment (stripped by the no-HTML rule), __not__ a plugin (no new render path).
- Always paired with a structured `warnings[]` entry of matching `kind`.
- __Idempotence (hard rule):__ the normalizer recognises its own placeholder and passes it through byte-identical on re-run — re-converting/re-ingesting a page that already contains one must not re-wrap, duplicate, or mutate it.

## 3.4 Render profiles — trust decides composition (#1123)

The render pipeline was designed for __page authors__: raw HTML is held to the [HTML policy](../html-policy.md) at save and render, and `[{Plugin}]` and `[{$variable}]` execute. Content from authors who are __not__ trusted — comments today; any user-of-user surface tomorrow — must not be piped through that composition, and must never get a parallel renderer either (the #599/#1032 lesson). So one engine, two profiles:

| Profile | Used for | Composition |
|---|---|---|
| `trusted-page` | Page bodies | Full pipeline: MarkupParser (plugins, variables, wiki links), markdown-it (`page` profile) with author HTML held to the HTML policy, filter chain per site config |
| `untrusted-inline` | Comments (`renderUntrustedInline`, `src/utils/renderUntrustedInline.ts`) | Same markdown-it core, `untrusted` profile of `src/rendering/markdownConverter.ts` (CommonMark plus breaks, tables, fences and `<del>`; no heading ids, task lists or sub/superscript — plugin/variable/wiki-link syntax inert __by construction__, MarkupParser never runs); SecurityFilter's whole-document pass with its config __forced on__ (not site-configurable) and a tightened tag list (no `iframe`, `img`, `figure`, `figcaption`, `details` or `summary`); escape-everything fallback on any failure — degraded is safe, never open |

A future surface with untrusted authors adopts `untrusted-inline` rather than re-deciding; wiki-link support inside it (with viewer-context resolution, per the #1116 rule) is a possible extension, deliberately not in the first cut — a red-link in a comment is a page-creation lure and an existence probe.

### 3.5 Markdown fix steps (#1332)

Every rewrite of page text toward the house style lives in `src/converters/ncm/fix/`, one small step per file. Each step is pure and idempotent, reads the page through a block map built from markdown-it's parser (`buildBlockMap`: code and HTML lines, lists and their items, from the source line range on every block token), and edits only the lines it must. Code lines are the union of markdown-it's code and MarkupParser Step 0's fenced blocks, so a step never edits what either treats as code.

- Steps convert JSPWiki syntax that is never Markdown (`{{{ }}}`, `!` headings, `''italic''`, `[{INSERT}]`, `;:`, `;term:def`, bare `%%` closers, `**` bullets), remove the JSPWiki "More Information" footer, and bring valid Markdown to the house style (`-` markers, tight lists). They run only in the NCM funnel, never on an ordinary save.
- Registry order (`FIX_STEPS`): `jspwiki-code-markers`, `jspwiki-headings`, `jspwiki-italic`, `jspwiki-link-leftovers`, `jspwiki-insert`, `jspwiki-indent`, `jspwiki-definitions`, `style-closers`, `haddock-tabbed-section`, `more-information-footer`, `jspwiki-bullets`, `bullet-markers`, `tighten-lists`. Order matters: code first, so later steps see examples as code; headings before the footer step, which looks for a `#` "More Information" heading; bullets before the list steps.
- A construct that is also valid Markdown with another meaning is converted only where the source is known to be JSPWiki, never in the funnel (#1343). The `{{text}}` monospace rule below lives in `JSPWikiConverter`; `#` lists, `~` escapes, `[1]` footnotes, `*text` bullets and text above `----` are source steps in `JSPWIKI_SOURCE_STEPS` (next entry).
- Source steps (#1343): `jspwiki-footnotes`, `jspwiki-star-bullets`, `jspwiki-ordered-lists`, `jspwiki-rule-spacing`, `jspwiki-tilde-escapes`, in that order. They are not in `FIX_STEPS`. A normal save never runs them; ingest, the MCP tools and Convert to NCM run them only for a declared JSPWiki source (#3167), described below. Otherwise a `#` in a stored page stays a heading. `runFixes(body, { source: 'jspwiki' })` runs them first and then the selected shared steps. A caller passes the source only when it knows it (an import of a JSPWiki file, or an explicit `format: 'jspwiki'` or `importedFrom: jspwiki`), never a guess from the content (#879). `JSPWikiConverter.convert` is the one caller for an import: it runs them right after `{{{ }}}` becomes a fence, so a `#`, `~` or `[1]` inside a code block stays as written, and before `!` headings become `#` headings. `ImportManager.applyFixSteps` passes no source, so they run once. `[1]` and `[#1]` become `[^1]` and `[^1]: text` before any link step reads the page. `~[x]` becomes `[[x]` (the link escape) and `~` before `_ * # ! ' { } ] % ~ -` becomes a backslash before each character of the run, since NCM has no `~` escape (`~x~` is subscript); the `~` of `~|` (table) and `~\` (line break) and a `~` before any other character stay. `*text*` at the start of a line is a bullet holding `text*`, as in JSPWiki. Each step is idempotent, `~~x` included (it becomes `\~x`, never `x`).
- Declared JSPWiki source (#3167): `POST /api/page/ingest` and the MCP create and update tools accept `format: 'jspwiki'`; any other value is refused. Without it they do not run the source steps, whatever the content or the page's frontmatter. Convert to NCM (preview, apply and bulk) runs them for a stored page with `importedFrom: jspwiki` that has not had them, and the editor can turn them on or off in the preview (`format` `'jspwiki'` or `'markdown'`). `PageManager.convertPageToNcm` converts `{{{ }}}` to code first, so code stays as written. The conversion, like a JSPWiki file import, writes `jspwikiConverted: true`, so converting the stored page again leaves its Markdown alone. Pages from a JSPWiki file import between [#3168](https://github.com/jwilleke/ngdpbase/pull/3168) and this marker have no marker and are recognised by `importedAt` on or after 2026-12-27T02:45:54Z.
- `{{text}}` monospace is the case today (#1342, operator decision 2026-09-26): `{{name}}` is template syntax in Markdown from anywhere else. The converter matches braces balanced, reads `[[`, `&#91;` and `&#124;` inside as the reader saw them, and leaves a span in a table row that would hold a `|`.
- `jspwiki-code-markers` runs first, so later steps see the examples inside a `{{{ }}}` block as code. A ```` ``` ```` block opened right under a `%%` style line and ended by `}}}` plus `/%` (an old import's half-converted `%%prettify` block) is closed at the `}}}`; any other `}}}` inside ```` ``` ```` code is left alone. Inside a new inline code span, `[[{` becomes `[{`, which is what the reader saw between the braces. It leaves alone a `{{{` that opens mid-line and closes on a later line; a page with an unclosed `{{{` block is not changed at all.
- `jspwiki-headings` turns a JSPWiki `!` heading into ATX (`!!!` to `#`, `!!` to `##`, `!` to `###`: more marks, larger heading). A Markdown image `![alt](src)` is not a heading. `JSPWikiConverter` calls the same step, so file import and the funnel read `!` lines one way.
- `jspwiki-italic` turns JSPWiki `''italic''` into `*italic*`. Each `''` toggles, and, as in Apache's parser, a run carries across paragraphs and list items, so it is closed and reopened in every block; `''''` is nothing, and spaces (a no-break space too) move outside the marks so Markdown reads them. A page with an odd `''` count is left alone. Never in code spans or `[{Plugin}]` calls. `JSPWikiConverter` calls the same step.
- `jspwiki-link-leftovers` repairs links the JSPWiki import left half-converted: `url(url)` and `url(url|target='_blank')` with the same address twice become `url`, and `](url|target='_blank')` becomes `](url)`. It also joins a link split over two lines back onto one when the break is at the pipe (`[Long title` then `|url|target='_blank']`, or `[Long title|` then `url|target='_blank']`) and the second line holds the address and the closing `]`; the report lists both lines. Two different addresses, a link broken any other way, anything in code and a line longer than 10,000 characters are left alone, and so is a run of continuation lines that would join into more than 10,000 characters or more than 20 continuation lines (the first line and 20 more). A line is repaired for the doubled-address leftovers before it is tested for a join, so one run does it all: a second run changes nothing. It also repairs a link that lost its opening `[` ([#2451](https://github.com/jwilleke/ngdpbase/issues/2451)), in the shapes seen on real pages, each one needing the `|target='_blank'` leftover: at the start of a line (after an indent, a quote mark, a list marker or a heading marker, which stays in front: `# text|url|target='_blank']` becomes `# [text](url)`), `text|url|target='_blank']` becomes `[text](url)`, where everything before the `|` on the line becomes the link text, so read the dry run's before and after, and the same with no text (`|url|target='_blank']`) becomes the bare address, which renders as a link; and `url|Wikipedia:url|target='_blank'` with no brackets at all, the same address twice, becomes `url` (a `]` right after it goes too, unless an unclosed `[` comes before it on the line, which that `]` closes). The text before the pipe holds no bracket or backtick and does not start with a quote mark, a line right after one with an unclosed `[` is left alone (it may be the second half of a split link), and `[text|url|target='_blank']` that is whole is not touched. Anywhere else on a line, outside an unclosed `[` (#2443), `[text]|url|target='_blank']` becomes `[text](url)`, `word|url|target='_blank']` becomes `word url` (where the link text began is lost with the `[`) and `url|target='_blank']` becomes `url`. The text on the rest of the line is unchanged, and each file's line endings are kept.
- `jspwiki-insert` rewrites JSPWiki's long plugin form, `[{INSERT Name WHERE a=1}]` (INSERT and WHERE optional) and `[{org.apache.wiki.plugin.Name}]`, to `[{Name a=1}]`; only the head changes. Another package, and an escaped `[[{INSERT …}]` example, stay.
- `jspwiki-indent` turns a JSPWiki `;:text` line (a definition with no term: the indentation idiom) into a plain paragraph, each its own.
- `jspwiki-definitions` turns a JSPWiki `;term:def` line into `- __term:__ def`, in the funnel and on file import: `JSPWikiConverter` calls the same step. It runs after `jspwiki-indent`, so a `;:text` line has already become a paragraph; a lone `;`, a `;term` with no `:`, a blank term, a term holding `://` (a URL), code and HTML are left alone. The separator is the first `:` outside `[...]`. A line inside a multi-line `[{Plugin ...}]` call is not skipped (unlike `jspwiki-italic`) and is rewritten if it looks like `;a:b`; this is rare and not handled.
- `style-closers` turns a bare `%%` that closes a style block into `/%`, the only closer NCM writes (the renderer still tolerates `%%`). A `%%` counts as a closer under Apache's rule: not followed by a letter or `(`, with a block open. An inline opener never closed ends with its paragraph; a block-form opener stays open until closed. A `%%` with nothing open is left alone.
- `haddock-tabbed-section` turns a Haddock `%%tabbedSection`, `%%tabs`, `%%pills` or accordion block (`%%accordion[-context][-close]`, `leftAccordion`, `rightAccordion`, `tabbedAccordion`, `pillsAccordion`) holding `%%tab-Name` panes into `[{Tabs}]` with a `[{Tab name='Name'}]` … `[{/Tab}]` per pane (#1344). The opener picks `[{Tabs}]`, `[{Tabs style='pills'}]` or `[{Tabs mode='accordion'}]` (`closed='true'` for `-close`/`-closed`); a context colour is dropped. Panes written as headings (`!Name`) are not converted. It runs after `style-closers`, so the closers are `/%`. A block whose openers and closers do not balance, that holds text outside a pane, or that has no pane is left as written.
- `more-information-footer` removes the JSPWiki "More Information" footer (heading, the "There might be more information…" sentence, the `ReferringPagesPlugin` call); the Referring Pages tab lists the same pages. Only a section whose every line is a footer line goes; one with anything else under the heading stays for review, and the plugin without the heading is valid NCM.
- `PageManager.normalizePageContent(body, { steps? })` runs every step (or the named ones) and returns the new body and what each step changed. `convertPageToNcm(raw)` runs it and then `normalizeExistingPageToNcm`, for Convert to NCM (preview and apply), `POST /api/page/ingest` and the MCP `ngdpbase_create_page` / `ngdpbase_update_page` tools. Each step that changed something is also a `converter-note` warning.
- The door has two halves (#1486). `convertPageToNcm(raw)` is pure. `completeNcmConversion(content, { pageName, uuid }, ctx, { dryRun, localizeImages })` does what writes, after the caller's validation and stale-version checks: it localizes remote images into attachments (AttachmentManager, only when `localizeImages` is set, i.e. interactive Convert to NCM) and moves footnote definitions to the page's list (FootnoteManager; not when the page's footnotes are turned off, #1951). Convert to NCM, ingest, both MCP writes and file import all call it; `funnelCoverage.test.ts` fails if a path reaches either side effect around it.
- Routes and the MCP server never call the fix module or the NCM normalizers themselves (`funnelCoverage.test.ts` enforces it). `ImportManager` runs every step on every file import in an NCM format (HTML, JSPWiki, Markdown, docx) and on URL imports, through `normalizePageContent`, with each step as a `converter-note` warning in the import preview and run notification.
- `scripts/fix-page-markdown.ts` runs the same steps across a page store: the migration of stored pages (#1347). Dry run by default, with a report. `--apply` (server stopped) writes each changed page through `PageManager.savePage` as one version by the system principal, keeping `lastModified`, so the page door reconciles the search index, link graph and rendered cache (#1341). Private pages are reported and never written: a store page is written with its owner's keys, which a migration run does not have. Each page is saved on its own (#2457): one whose save is refused — the HTML policy refusing text the page already carried, such as a `<name>` in prose — is left as it was, named on the console with the reason, and the rest are still written; the exit code is 1 when any page failed. After the writes it reads every page from disk again and runs the same steps read-only: the report and the console give `Left after apply: N`, naming each public page whose save did not throw and that still changes, and the exit code is 1 when N is not 0 (private pages and failed pages are not counted: they are reported on their own). It runs the fix steps only, not `normalizeExistingPageToNcm` or the writing half. It starts from its source (`npx tsx scripts/fix-page-markdown.ts`) or its compiled file (`node dist/scripts/fix-page-markdown.js`); the compiled name did nothing and exited 0 before #1347.
- `scripts/migrate-journal-pages.ts` makes the imported journal pages journal pages ([#2911](https://github.com/jwilleke/ngdpbase/issues/2911)), on the same dry run, `--apply` and re-check pattern. A public page whose title has `journal` (or that is already `system-category: journal`), with no `journal-date` and a valid `YYYY-MM-DD` in the title (the first valid one wins, the rule of `journalDateOf`), gets `system-category: journal`, that `journal-date`, and `audience` set to the value of the required `--audience <name>` (no default: the script refuses without it); `user-keywords`, the body and every other key stay. A page with a `journal-date` and a private page are never touched. From the repo root: `npx tsx scripts/migrate-journal-pages.ts --data <pages dir> --audience <name>` is the dry run, prints the audience it would write, and writes nothing; `--apply --backup <new dir outside the pages dir>` (server stopped) copies the store there, then edits each page's frontmatter through a temporary file renamed over it; `--apply` and `--recheck` also need `--audience <name>`; `--recheck` reads the pages again and exits 1 while any still differs. Remove the backup 7 days after the re-check passes. It edits files, not through `PageManager`, so run a Directory Scan and a Search Index Rebuild afterwards.

What each path runs, as of #1486:

| | File / URL import | Ingest API | MCP create / update | Convert to NCM (More menu, `/admin/convert`) | Migration script |
|---|---|---|---|---|---|
| Front end | format converter + `normalizeToNcm(content, format)` | — | — | — | — |
| Fix steps | yes | yes | yes | yes | yes |
| Links, tables, `ncmVersion` | yes (format-aware funnel) | yes | yes | yes | no |
| Footnotes to the list | yes | yes | yes | yes | no |
| Remote images to attachments | no | no | no | yes | no |
| Preview first | yes | no | no | yes | dry run |
| Saved as | the importer | the caller | `mcp-server` | the converting user | system principal, `lastModified` kept |

- A new step: add a file with a `FixStep`, register it in `FIX_STEPS` (order matters), test it in `src/converters/ncm/fix/__tests__/steps.test.ts` including idempotence, and dry-run it over a real page store before shipping.

The house style itself is recorded in the decision log on [#1271](https://github.com/jwilleke/ngdpbase/issues/1271) and, for authors, on the "Markdown as we use it" page.

## 4. Consumers

- __#501 — JSON → NCM serializer.__ A `json + template → NCM` serializer registered as an `IContentConverter`. The standalone surface (InterWiki/plugin rendering a JSON URL) is a thin consumer of it.
- __#685 — data-ingestion framework.__ Consumes the #501 serializer for record→page-body materialization; #685 owns fetch/schedule/state/change-detection, NCM owns the body format.

Sequencing: NCM normalizer (done) → #501 (re-scoped serializer) → #685.

## 5. Key resolved decisions

- 1 __Remote-image fetch:__ ad/tracker deny-list (`ngdpbase.markdown.ncm.image.ad-deny-list`, seeded); global `ngdpbase.fetch-timeout-ms` (default 30000, not an NCM-scoped key); size/MIME reuse `ngdpbase.attachment.*` with a stricter raster allowlist on top (§2.2).
- 2 __HTML-in-body:__ convert-known → strip-rest + warn — `turndown` converts structural HTML with a clean MD equivalent; `script/style/iframe`/unknown dropped with a structured warning + placeholder. `<img>` is intercepted by the §2.2 rule, not turndown.
- 3 __Lossy-conversion reporting:__ the structured `ConversionResult.warnings` channel (rendered by `admin-import.ejs`); preview+confirm on interactive single-item ops; non-preview paths (bulk import / #685 / MCP) additionally push a per-event summary to `/admin/notifications`. Distinct from __#738__ (aggregate metrics/trend = "fix-if-many").
- 4 __Profile versioning:__ `ncmVersion` frontmatter stamp + explicit-migration only, never silent rewrite-on-read.

__No auto-migration guarantee:__ `PageManager` save/load is untouched by the NCM conversion and the fix steps (§3.5). There is no startup/cron/on-read normalization path. Every NCM invocation is explicit: a single item (import, Convert to NCM apply, ingest, MCP create/update), or the operator-run migration script, which is dry-run by default and writes only with `--apply` on a stopped server (§3.5). (Known accepted caveat: MCP `ngdpbase_update_page` with metadata-only still NCM-normalizes that one page's body — explicit-per-page, not bulk.)

## Known gaps

- [#501](https://github.com/jwilleke/ngdpbase/issues/501)
- [#737](https://github.com/jwilleke/ngdpbase/issues/737)
